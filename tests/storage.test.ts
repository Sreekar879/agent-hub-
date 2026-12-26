import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Storage } from '../src/storage.js';
import { AgentRegistry } from '../src/agents.js';
import { TaskRegistry } from '../src/tasks.js';

function filename(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'hub-storage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'nested', 'hub.sqlite');
}

test('agents and task reassignment/status survive close and reopen', (t) => {
  const file = filename(t);
  const first = new Storage(file);
  const agents = new AgentRegistry(first);
  const a = agents.register({ name: 'First' });
  const b = agents.register({ name: 'Second' });
  const tasks = new TaskRegistry(agents);
  const task = tasks.create({ title: 'Persist me', agentId: a.id });
  tasks.update(task.id, { agentId: b.id });
  tasks.update(task.id, { status: 'running' });
  const saved = tasks.update(task.id, { status: 'failed' });
  first.close();
  first.close();
  const reopened = new Storage(file);
  try {
    const restored = new AgentRegistry(reopened);
    assert.deepEqual(restored.list().map((a) => ({ ...a })), [a, b]);
    assert.deepEqual(new TaskRegistry(restored).get(task.id), saved);
    assert.throws(() => restored.register({ name: 'FIRST' }), /already registered/);
  } finally { reopened.close(); }
});

test('database enforces references and stale writes cannot overwrite new task state', (t) => {
  const file = filename(t);
  const first = new Storage(file);
  const second = new Storage(file);
  try {
    const agents = new AgentRegistry(first);
    const agent = agents.register({ name: 'worker' });
    const task = new TaskRegistry(agents).create({ title: 'Concurrent', agentId: agent.id });
    assert.equal(second.addAgent({ ...agent, id: 'other', name: 'WORKER' }), false);
    assert.equal(first.updateTask({ ...task, status: 'running' }, task), true);
    assert.equal(second.updateTask({ ...task, status: 'failed' }, task), false);
    assert.equal(second.task(task.id)?.status, 'running');
    assert.throws(() => second.addTask({ ...task, id: 'orphan', agentId: 'missing' }), /FOREIGN KEY/);
    assert.equal(second.task('orphan'), undefined);
  } finally { first.close(); second.close(); }
});

test('corrupt databases and future schema versions fail instead of resetting data', (t) => {
  const file = filename(t);
  const storage = new Storage(file);
  storage.close();
  const db = new DatabaseSync(file);
  db.exec('PRAGMA user_version = 99');
  db.close();
  assert.throws(() => new Storage(file), /Unsupported database schema/);
  const verify = new DatabaseSync(file);
  assert.equal(verify.prepare('PRAGMA user_version').get()?.user_version, 99);
  verify.close();
  const bad = file + '.bad';
  writeFileSync(bad, 'not a SQLite database');
  assert.throws(() => new Storage(bad));
});
