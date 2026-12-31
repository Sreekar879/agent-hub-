import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { AgentRegistry, RequestError } from '../src/agents.js';
import { ExecutionRegistry } from '../src/executions.js';
import { createApp } from '../src/server.js';
import { Storage } from '../src/storage.js';
import { TaskRegistry, type Task } from '../src/tasks.js';

function fixture(t: TestContext, storage = new Storage()) {
  t.after(() => storage.close());
  const agents = new AgentRegistry(storage);
  const builder = agents.register({ name: 'builder' });
  const reviewer = agents.register({ name: 'reviewer' });
  const tasks = new TaskRegistry(agents); const runs = new ExecutionRegistry(storage);
  const parent = tasks.create({ title: 'Build feature', agentId: builder.id });
  const child = tasks.create({ title: 'Review feature', agentId: reviewer.id, dependsOnTaskId: parent.id });
  return { storage, builder, reviewer, tasks, runs, parent, child };
}
function file(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'hub-dependencies-'));
  t.after(() => rmSync(dir, { recursive: true, force: true })); return join(dir, 'hub.sqlite');
}
function conflict(action: () => unknown): void {
  assert.throws(action, (error: unknown) => error instanceof RequestError && error.status === 409);
}

test('dependencies wait through pending/running and unlock only after completed execution', (t) => {
  const h = fixture(t);
  assert.equal(h.parent.dependsOnTaskId, null); assert.equal(h.parent.dependencyStatus, null);
  for (const state of ['pending', 'running']) {
    assert.equal(h.tasks.get(h.child.id).dependencyStatus, state);
    conflict(() => h.tasks.update(h.child.id, { status: 'running' }));
    conflict(() => h.runs.start(h.child.id, { provider: 'codex', agentId: h.reviewer.id }));
    assert.deepEqual(h.runs.list(h.child.id), []);
    if (state === 'pending') h.runs.start(h.parent.id, { provider: 'codex', agentId: h.builder.id });
  }
  h.runs.finish(h.runs.list(h.parent.id)[0]!.id, { status: 'completed', output: 'Built' });
  assert.equal(h.tasks.get(h.child.id).dependencyStatus, 'completed');
  assert.equal(h.tasks.list().find((task) => task.id === h.child.id)?.dependencyStatus, 'completed');
  assert.equal(h.runs.start(h.child.id, { provider: 'codex', agentId: h.reviewer.id }).status, 'running');
  conflict(() => h.runs.start(h.child.id, { provider: 'codex', agentId: h.reviewer.id }));
});

test('failed prerequisite remains blocked and reassignment cannot bypass it', (t) => {
  const h = fixture(t);
  const execution = h.runs.start(h.parent.id, { provider: 'codex', agentId: h.builder.id });
  h.runs.finish(execution.id, { status: 'failed', error: 'Build failed' });
  const reassigned = h.tasks.update(h.child.id, { agentId: h.builder.id });
  assert.equal(reassigned.dependsOnTaskId, h.parent.id); assert.equal(reassigned.dependencyStatus, 'failed');
  conflict(() => h.tasks.update(h.child.id, { status: 'running' }));
  conflict(() => h.runs.start(h.child.id, { provider: 'codex', agentId: h.builder.id }));
  assert.equal(h.tasks.get(h.child.id).status, 'pending');
});

test('immutable existing prerequisites form chains without cycles and support fan-out', (t) => {
  const h = fixture(t);
  const next = h.tasks.create({ title: 'Follow up', agentId: h.builder.id, dependsOnTaskId: h.child.id });
  const sibling = h.tasks.create({ title: 'Second review', agentId: h.reviewer.id, dependsOnTaskId: h.parent.id });
  for (const body of [{ dependsOnTaskId: h.child.id }, { dependsOnTaskId: null }, { status: 'running', dependsOnTaskId: null }]) {
    assert.throws(() => h.tasks.update(h.parent.id, body), /exactly one/);
  }
  h.tasks.update(h.parent.id, { status: 'running' }); h.tasks.update(h.parent.id, { status: 'completed' });
  h.tasks.update(h.child.id, { status: 'running' }); h.tasks.update(sibling.id, { status: 'running' });
  conflict(() => h.tasks.update(next.id, { status: 'running' }));
  h.tasks.update(h.child.id, { status: 'completed' });
  assert.equal(h.tasks.update(next.id, { status: 'running' }).status, 'running');
});

test('dependency validation rejects invalid, unknown and caller-selected self IDs without partial tasks', (t) => {
  const h = fixture(t);
  for (const dependsOnTaskId of ['', 42, {}, [], true, 'not-an-id']) {
    assert.throws(() => h.tasks.create({ title: 'Invalid', agentId: h.reviewer.id, dependsOnTaskId }), /task ID or null/);
  }
  assert.throws(() => h.tasks.create({ title: 'Unknown', agentId: h.reviewer.id, dependsOnTaskId: randomUUID() }), /Prerequisite task not found/);
  const id = randomUUID();
  assert.throws(() => h.tasks.create({ id, title: 'Self', agentId: h.reviewer.id, dependsOnTaskId: id }), /Only title/);
  assert.equal(h.tasks.list().length, 2);
  assert.equal(h.tasks.create({ title: 'Independent', agentId: h.reviewer.id, dependsOnTaskId: null }).dependencyStatus, null);
});

test('database guards reject blocked claims and direct transitions across connections', (t) => {
  const path = file(t); const h = fixture(t, new Storage(path)); const second = new Storage(path); t.after(() => second.close());
  const parentRun = h.runs.start(h.parent.id, { provider: 'codex', agentId: h.builder.id });
  const candidate = { ...parentRun, id: randomUUID(), taskId: h.child.id, agentId: h.reviewer.id };
  assert.equal(second.startExecution(candidate), false);
  assert.equal(second.updateTask({ ...h.child, status: 'running' }, h.child), false);
  assert.equal(second.execution(candidate.id), undefined);
  assert.equal(second.task(h.child.id)?.status, 'pending');
  new ExecutionRegistry(second).finish(parentRun.id, { status: 'completed', output: 'Ready' });
  assert.equal(h.storage.startExecution(candidate), true);
  assert.equal(second.startExecution({ ...candidate, id: randomUUID() }), false);
  assert.equal(second.executions(h.child.id).length, 1);
  assert.throws(() => second.addTask({ ...h.child, id: 'orphan', dependsOnTaskId: randomUUID() }), /FOREIGN KEY/);
  assert.throws(() => second.addTask({ ...h.child, id: 'self', dependsOnTaskId: 'self' }), /CHECK/);
});

test('dependency links and current prerequisite status survive restart', (t) => {
  const path = file(t); const h = fixture(t, new Storage(path));
  h.tasks.update(h.parent.id, { status: 'running' }); h.storage.close();
  const reopened = new Storage(path); t.after(() => reopened.close());
  const tasks = new TaskRegistry(new AgentRegistry(reopened));
  assert.equal(tasks.get(h.child.id).dependsOnTaskId, h.parent.id);
  assert.equal(tasks.get(h.child.id).dependencyStatus, 'running');
  conflict(() => tasks.update(h.child.id, { status: 'running' }));
  tasks.update(h.parent.id, { status: 'completed' });
  assert.equal(tasks.update(h.child.id, { status: 'running' }).status, 'running');
});

test('schema v4 migration preserves legacy data and reopening v5 is idempotent', (t) => {
  const path = file(t); const h = fixture(t, new Storage(path));
  const run = h.runs.start(h.parent.id, { provider: 'codex', agentId: h.builder.id });
  const changes = { branch: 'codex/example', baseCommit: 'a'.repeat(40), patch: '+example', truncated: false };
  const saved = h.runs.finish(run.id, { status: 'completed', output: 'Done', changes, validation: { status: 'not_run', checks: [] } });
  const message = { type: 'message', id: randomUUID(), from: h.builder.id, to: h.reviewer.id, content: 'Ready', createdAt: new Date().toISOString() };
  h.storage.addMessage(message); h.storage.close();
  const db = new DatabaseSync(path); db.exec('DROP TABLE recoveries; DROP TABLE execution_heartbeats; ALTER TABLE executions DROP COLUMN review; ALTER TABLE tasks DROP COLUMN dependsOnTaskId; PRAGMA user_version = 4;'); db.close();
  for (let index = 0; index < 2; index++) {
    const storage = new Storage(path);
    try {
      assert.deepEqual(new ExecutionRegistry(storage).get(run.id), saved);
      assert.equal(storage.task(h.child.id)?.dependsOnTaskId, null);
      assert.equal(storage.task(h.child.id)?.dependencyStatus, null);
      assert.equal(storage.agent(h.builder.id)?.name, 'builder');
      assert.deepEqual(storage.messages(10).map((item) => ({ ...item })), [message]);
    } finally { storage.close(); }
  }
  const verify = new DatabaseSync(path); assert.equal(verify.prepare('PRAGMA user_version').get()?.user_version, 7); verify.close();
});

test('HTTP exposes dependencies and enforces them on PATCH and competing execution claims', async (t) => {
  const server = createApp(); t.after(async () => {
    server.closeRealtime(); const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections(); await closed;
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const write = (path: string, method: string, body: object) => fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const { agent } = await (await write('/agents', 'POST', { name: 'worker' })).json();
  const { task: parent } = await (await write('/tasks', 'POST', { title: 'Parent', agentId: agent.id })).json() as { task: Task };
  const created = await write('/tasks', 'POST', { title: 'Child', agentId: agent.id, dependsOnTaskId: parent.id });
  assert.equal(created.status, 201); const { task: child } = await created.json() as { task: Task };
  assert.equal(child.dependencyStatus, 'pending');
  assert.equal((await write(`/tasks/${child.id}`, 'PATCH', { status: 'running' })).status, 409);
  assert.equal((await write(`/tasks/${child.id}/executions`, 'POST', { agentId: agent.id, provider: 'codex' })).status, 409);
  assert.equal((await write(`/tasks/${child.id}`, 'PATCH', { dependsOnTaskId: null })).status, 400);
  assert.equal((await write('/tasks', 'POST', { title: 'Bad', agentId: agent.id, dependsOnTaskId: randomUUID() })).status, 404);
  const { execution } = await (await write(`/tasks/${parent.id}/executions`, 'POST', { agentId: agent.id, provider: 'codex' })).json();
  await write(`/executions/${execution.id}`, 'PATCH', { status: 'completed', output: 'Done' });
  const read = await (await fetch(`${base}/tasks/${child.id}`)).json(); assert.equal(read.task.dependencyStatus, 'completed');
  const claims = await Promise.all([1, 2].map(() => write(`/tasks/${child.id}/executions`, 'POST', { agentId: agent.id, provider: 'codex' })));
  assert.deepEqual(claims.map((response) => response.status).sort(), [201, 409]);
});
