import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { AgentRegistry } from '../src/agents.js';
import { ExecutionRegistry, type Execution } from '../src/executions.js';
import { Storage } from '../src/storage.js';
import { TaskRegistry } from '../src/tasks.js';
import { createApp } from '../src/server.js';

function file(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'hub-executions-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'hub.sqlite');
}
function setup(storage: Storage) {
  const agents = new AgentRegistry(storage);
  const agent = agents.register({ name: 'worker' });
  const tasks = new TaskRegistry(agents);
  const task = tasks.create({ title: 'Summarize the project', agentId: agent.id });
  return { agent, task, tasks, runs: new ExecutionRegistry(storage) };
}
async function harness(t: TestContext) {
  const server = createApp();
  t.after(async () => {
    server.closeRealtime();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const write = (path: string, method: string, body: unknown) => fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const { agent } = await (await write('/agents', 'POST', { name: 'worker' })).json() as { agent: { id: string } };
  const { task } = await (await write('/tasks', 'POST', { title: 'Summarize', agentId: agent.id })).json() as { task: { id: string } };
  const path = `/tasks/${task.id}/executions`;
  return { base, write, agent, task, path };
}

for (const status of ['completed', 'failed'] as const) {
  test(`HTTP execution ${status} records result and updates task atomically`, async (t) => {
    const h = await harness(t);
    assert.deepEqual(await (await fetch(h.base + h.path)).json(), { executions: [] });
    const start = await h.write(h.path, 'POST', { provider: 'codex', agentId: h.agent.id });
    assert.equal(start.status, 201);
    const { execution } = await start.json() as { execution: Execution };
    assert.equal(start.headers.get('location'), `/executions/${execution.id}`);
    assert.equal(execution.status, 'running');
    assert.equal(execution.output, null);
    assert.equal(execution.finishedAt, null);
    assert.equal((await (await fetch(`${h.base}/tasks/${h.task.id}`)).json()).task.status, 'running');
    const text = status === 'completed' ? 'Agent Hub coordinates workers.\n' : 'Provider timed out';
    const patch = { status, [status === 'completed' ? 'output' : 'error']: text };
    const finished = await h.write(`/executions/${execution.id}`, 'PATCH', patch);
    assert.equal(finished.status, 200);
    const result = (await finished.json()).execution as Execution;
    assert.equal(result[status === 'completed' ? 'output' : 'error'], text);
    assert.ok(result.finishedAt! >= result.startedAt);
    assert.equal((await (await fetch(`${h.base}/tasks/${h.task.id}`)).json()).task.status, status);
    assert.deepEqual((await (await fetch(h.base + h.path)).json()).executions, [result]);
    assert.equal((await h.write(`/executions/${execution.id}`, 'PATCH', patch)).status, 409);
    assert.equal((await h.write(h.path, 'POST', { provider: 'codex', agentId: h.agent.id })).status, 409);
  });
}

test('competing starts/finishes produce one winner and active execution blocks direct task updates', async (t) => {
  const h = await harness(t);
  const starts = await Promise.all([h.write(h.path, 'POST', { provider: 'codex', agentId: h.agent.id }), h.write(h.path, 'POST', { provider: 'claude', agentId: h.agent.id })]);
  assert.deepEqual(starts.map((r) => r.status).sort(), [201, 409]);
  const bodies = await Promise.all(starts.map((r) => r.json()));
  const run = bodies.find((b) => b.execution).execution as Execution;
  assert.equal((await h.write(`/tasks/${h.task.id}`, 'PATCH', { status: 'completed' })).status, 409);
  const ends = await Promise.all([
    h.write(`/executions/${run.id}`, 'PATCH', { status: 'completed', output: 'Done' }),
    h.write(`/executions/${run.id}`, 'PATCH', { status: 'failed', error: 'Failed' }),
  ]);
  assert.deepEqual(ends.map((r) => r.status).sort(), [200, 409]);
  const task = (await (await fetch(`${h.base}/tasks/${h.task.id}`)).json()).task;
  const execution = (await (await fetch(`${h.base}/executions/${run.id}`)).json()).execution;
  assert.equal(task.status, execution.status);
});

test('validation rejects malformed results, spoofed metadata and UTF-8 overflow without changes', async (t) => {
  const h = await harness(t);
  for (const body of [null, [], {}, { provider: 'other', agentId: h.agent.id }, { provider: { toString: 'invalid' }, agentId: h.agent.id }, { provider: 'codex', agentId: h.agent.id, startedAt: 'fake' }]) {
    assert.equal((await h.write(h.path, 'POST', body)).status, 400);
  }
  assert.equal((await h.write(h.path, 'POST', { provider: 'codex', agentId: 'other' })).status, 409);
  const { execution } = await (await h.write(h.path, 'POST', { provider: 'codex', agentId: h.agent.id })).json() as { execution: Execution };
  const path = `/executions/${execution.id}`;
  for (const body of [null, {}, { status: 'running' }, { status: 'completed', output: ' ' }, { status: 'failed', output: 'wrong' },
    { status: 'completed', output: 'ok', error: 'no' }, { status: 'completed', output: 'ok', finishedAt: 'fake' },
    { status: 'completed', output: 'é'.repeat(8193) }]) {
    assert.equal((await h.write(path, 'PATCH', body)).status, 400);
  }
  assert.deepEqual((await (await fetch(h.base + path)).json()).execution, execution);
  const output = '\u0001'.repeat(16384); // Escaped JSON is larger than the old generic 8 KiB limit.
  assert.equal((await h.write(path, 'PATCH', { status: 'completed', output })).status, 200);
});

test('execution routes enforce missing records, methods, content type, JSON and body limits', async (t) => {
  const h = await harness(t);
  for (const path of ['/tasks/missing/executions', '/executions/missing']) assert.equal((await fetch(h.base + path)).status, 404);
  const start = await h.write(h.path, 'POST', { provider: 'claude', agentId: h.agent.id });
  const { execution } = await start.json() as { execution: Execution };
  for (const path of [h.path, `/executions/${execution.id}`]) {
    const head = await fetch(h.base + path, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    const response = await fetch(h.base + path, { method: 'DELETE' });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), path === h.path ? 'GET, HEAD, POST' : 'GET, HEAD, PATCH');
  }
  const path = `${h.base}/executions/${execution.id}`;
  assert.equal((await fetch(path, { method: 'PATCH', body: '{}' })).status, 415);
  assert.equal((await fetch(path, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{broken' })).status, 400);
  assert.equal((await h.write(`/executions/${execution.id}`, 'PATCH', { status: 'completed', output: 'x'.repeat(524288) })).status, 413);
});

test('running executions and terminal results survive reopening the database', (t) => {
  const path = file(t);
  const first = new Storage(path);
  const h = setup(first);
  const run = h.runs.start(h.task.id, { provider: 'codex', agentId: h.agent.id });
  first.close();
  const second = new Storage(path);
  const runs = new ExecutionRegistry(second);
  assert.deepEqual(runs.get(run.id), run);
  assert.equal(second.task(h.task.id)?.status, 'running');
  const saved = runs.finish(run.id, { status: 'failed', error: 'Worker stopped; manually marked failed' });
  second.close();
  const third = new Storage(path);
  try {
    assert.deepEqual(new ExecutionRegistry(third).get(run.id), saved);
    assert.equal(third.task(h.task.id)?.status, 'failed');
  } finally { third.close(); }
});

test('two database connections reject stale execution writes', (t) => {
  const path = file(t);
  const first = new Storage(path);
  const second = new Storage(path);
  try {
    const h = setup(first);
    const run = h.runs.start(h.task.id, { provider: 'codex', agentId: h.agent.id });
    assert.equal(second.startExecution({ ...run, id: 'duplicate' }), false);
    const done = h.runs.finish(run.id, { status: 'completed', output: 'Done' });
    assert.equal(second.finishExecution({ ...done, status: 'failed', output: null, error: 'Late failure' }), false);
    assert.deepEqual(new ExecutionRegistry(second).get(run.id), done);
  } finally { first.close(); second.close(); }
});

test('failed inserts and task writes roll back both execution and task changes', (t) => {
  const path = file(t);
  const storage = new Storage(path);
  const db = new DatabaseSync(path);
  try {
    const h = setup(storage);
    db.exec("CREATE TRIGGER reject_start BEFORE INSERT ON executions BEGIN SELECT RAISE(ABORT, 'test insert failure'); END;");
    assert.throws(() => h.runs.start(h.task.id, { provider: 'codex', agentId: h.agent.id }), /test insert failure/);
    assert.equal(h.tasks.get(h.task.id).status, 'pending');
    assert.deepEqual(h.runs.list(h.task.id), []);
    db.exec('DROP TRIGGER reject_start');
    const run = h.runs.start(h.task.id, { provider: 'codex', agentId: h.agent.id });
    db.exec("CREATE TRIGGER reject_finish BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'test update failure'); END;");
    assert.throws(() => h.runs.finish(run.id, { status: 'completed', output: 'Done' }), /test update failure/);
    assert.deepEqual(h.runs.get(run.id), run);
    assert.equal(h.tasks.get(h.task.id).status, 'running');
  } finally { db.close(); storage.close(); }
});

test('schema v1 migration preserves agents, tasks and messages and supports new executions', (t) => {
  const path = file(t);
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, createdAt TEXT NOT NULL) STRICT;
    CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, agentId TEXT NOT NULL REFERENCES agents(id),
      status TEXT NOT NULL CHECK(status IN ('pending','running','completed','failed')), createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL) STRICT;
    CREATE TABLE messages (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      sender TEXT NOT NULL REFERENCES agents(id), recipient TEXT NOT NULL REFERENCES agents(id), content TEXT NOT NULL, createdAt TEXT NOT NULL) STRICT;
    INSERT INTO agents VALUES ('a','worker','2026-01-01T00:00:00.000Z');
    INSERT INTO tasks VALUES ('t','Legacy task','a','pending','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
    INSERT INTO messages (id,sender,recipient,content,createdAt) VALUES ('m','a','a','Legacy message','2026-01-01T00:00:00.000Z');
    PRAGMA user_version = 1;
  `);
  db.close();
  const storage = new Storage(path);
  try {
    assert.equal(storage.agent('a')?.name, 'worker');
    assert.equal(storage.task('t')?.title, 'Legacy task');
    assert.equal(storage.messages(100)[0]?.content, 'Legacy message');
    const runs = new ExecutionRegistry(storage);
    assert.equal(runs.start('t', { provider: 'codex', agentId: 'a' }).status, 'running');
    const verify = new DatabaseSync(path);
    assert.equal(verify.prepare('PRAGMA user_version').get()?.user_version, 7);
    verify.close();
  } finally { storage.close(); }
});

const passedValidation = {
  status: 'passed', checks: [{ name: 'tests', command: 'node', args: ['--test'], timeoutMs: 60000,
    status: 'passed', exitCode: 0, signal: null, durationMs: 25, log: '1 test passed\n', logTruncated: false }],
};

test('execution API validates structured check results and rejects contradictory success', async (t) => {
  const h = await harness(t);
  const { execution } = await (await h.write(h.path, 'POST', { provider: 'codex', agentId: h.agent.id })).json() as { execution: Execution };
  const path = `/executions/${execution.id}`;
  const failed = { status: 'failed', checks: [{ ...passedValidation.checks[0], status: 'failed', exitCode: 1 }] };
  for (const validation of [null, {}, { ...passedValidation, status: 'failed' },
    { ...passedValidation, checks: [{ ...passedValidation.checks[0], log: 'x'.repeat(2049) }] }, failed]) {
    assert.equal((await h.write(path, 'PATCH', { status: 'completed', output: 'Done', validation })).status, 400);
  }
  assert.equal((await h.write(path, 'PATCH', { status: 'failed', error: 'Tests failed', validation: failed })).status, 200);
  assert.deepEqual((await (await fetch(h.base + path)).json()).execution.validation, failed);
  assert.equal((await (await fetch(`${h.base}/tasks/${h.task.id}`)).json()).task.status, 'failed');
});

test('structured validation and logs survive reopening SQLite', (t) => {
  const path = file(t);
  const first = new Storage(path);
  const h = setup(first);
  const run = h.runs.start(h.task.id, { provider: 'codex', agentId: h.agent.id });
  const saved = h.runs.finish(run.id, { status: 'completed', output: 'Done', validation: passedValidation });
  first.close();
  const second = new Storage(path);
  try { assert.deepEqual(new ExecutionRegistry(second).get(run.id), saved); }
  finally { second.close(); }
});

test('schema v2 migration preserves existing execution results with null validation', (t) => {
  const path = file(t);
  const original = new Storage(path);
  const h = setup(original);
  const run = h.runs.start(h.task.id, { provider: 'codex', agentId: h.agent.id });
  const saved = h.runs.finish(run.id, { status: 'completed', output: 'Legacy answer' });
  original.close();
  const db = new DatabaseSync(path);
  db.exec('DROP TABLE recoveries; DROP TABLE execution_heartbeats; ALTER TABLE executions DROP COLUMN review; ALTER TABLE tasks DROP COLUMN dependsOnTaskId; ALTER TABLE executions DROP COLUMN changes; ALTER TABLE executions DROP COLUMN validation; PRAGMA user_version = 2;');
  db.close();
  const migrated = new Storage(path);
  try {
    assert.deepEqual(new ExecutionRegistry(migrated).get(run.id), saved);
    assert.equal(migrated.task(h.task.id)?.status, 'completed');
    assert.equal(migrated.agent(h.agent.id)?.name, h.agent.name);
  } finally { migrated.close(); }
});

test('change snapshots survive SQLite reopening and schema v3 migration preserves validation', (t) => {
  const path = file(t);
  const first = new Storage(path);
  const h = setup(first);
  const run = h.runs.start(h.task.id, { provider: 'codex', agentId: h.agent.id });
  const saved = h.runs.finish(run.id, { status: 'completed', output: 'Done', validation: passedValidation });
  first.close();
  const db = new DatabaseSync(path);
  db.exec('DROP TABLE recoveries; DROP TABLE execution_heartbeats; ALTER TABLE executions DROP COLUMN review; ALTER TABLE tasks DROP COLUMN dependsOnTaskId; ALTER TABLE executions DROP COLUMN changes; PRAGMA user_version = 3;'); db.close();
  const migrated = new Storage(path);
  assert.deepEqual(new ExecutionRegistry(migrated).get(run.id), saved);
  const agent = migrated.agent(h.agent.id)!;
  const tasks = new TaskRegistry(new AgentRegistry(migrated));
  const next = tasks.create({ title: 'Changes', agentId: agent.id });
  const runs = new ExecutionRegistry(migrated);
  const started = runs.start(next.id, { provider: 'codex', agentId: agent.id });
  const changes = { branch: 'codex/task-test', baseCommit: 'a'.repeat(40), patch: '-old\n+new\n', truncated: false };
  const result = runs.finish(started.id, { status: 'failed', error: 'Test failed', changes });
  migrated.close();
  const reopened = new Storage(path);
  try { assert.deepEqual(new ExecutionRegistry(reopened).get(started.id), result); }
  finally { reopened.close(); }
});

test('change snapshot API rejects unexpected fields and stores only submitted preview data', async (t) => {
  const h = await harness(t);
  const { execution } = await (await h.write(h.path, 'POST', { provider: 'codex', agentId: h.agent.id })).json() as { execution: Execution };
  const path = `/executions/${execution.id}`;
  const changes = { branch: 'test', baseCommit: 'a'.repeat(40), patch: '<script>inert</script>', truncated: true };
  for (const bad of [null, { ...changes, path: '/etc/passwd' }, { ...changes, patch: 'x'.repeat(32769) }]) {
    assert.equal((await h.write(path, 'PATCH', { status: 'completed', output: 'Done', changes: bad })).status, 400);
  }
  assert.equal((await h.write(path, 'PATCH', { status: 'completed', output: 'Done', changes })).status, 200);
  assert.deepEqual((await (await fetch(h.base + path)).json()).execution.changes, changes);
});
