import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { AgentRegistry } from '../src/agents.js';
import { ExecutionRegistry } from '../src/executions.js';
import { TaskRegistry } from '../src/tasks.js';
import { Storage } from '../src/storage.js';

function fixture(t: TestContext, storage = new Storage()) {
  t.after(() => storage.close()); const agents = new AgentRegistry(storage); const tasks = new TaskRegistry(agents); const runs = new ExecutionRegistry(storage);
  const builder = agents.register({ name: 'builder' }); const reviewer = agents.register({ name: 'reviewer' });
  const parent = tasks.create({ title: 'Build', agentId: builder.id });
  const source = runs.start(parent.id, { provider: 'codex', agentId: builder.id });
  const changes = { branch: 'codex/example', baseCommit: 'a'.repeat(40), patch: '+code', truncated: false };
  const saved = runs.finish(source.id, { status: 'completed', output: 'Built', changes });
  const task = tasks.create({ title: 'Review', agentId: reviewer.id, dependsOnTaskId: parent.id });
  const execution = runs.start(task.id, { provider: 'codex', agentId: reviewer.id });
  const review = { sourceTaskId: parent.id, sourceExecutionId: source.id, scope: 'saved_diff', incomplete: false,
    verdict: 'no_findings', summary: 'No concrete findings.', findings: [], limitations: ['No passing validation report.'] };
  return { storage, tasks, runs, builder, reviewer, parent, source, saved, task, execution, review };
}

test('review finish validates provenance, shape and completion before accepting immutable findings', (t) => {
  const h = fixture(t);
  for (const review of [null, { ...h.review, sourceTaskId: randomUUID() }, { ...h.review, sourceExecutionId: randomUUID() },
    { ...h.review, incomplete: true }, { ...h.review, scope: 'whole_repository' }, { ...h.review, injected: true },
    { ...h.review, summary: 'x'.repeat(2049) }]) {
    assert.throws(() => h.runs.finish(h.execution.id, { status: 'completed', output: 'Review', review }));
    assert.equal(h.runs.get(h.execution.id).status, 'running');
  }
  assert.throws(() => h.runs.finish(h.execution.id, { status: 'failed', error: 'Failed', review: h.review }));
  assert.throws(() => h.runs.finish(h.execution.id, { status: 'completed', output: 'Review', review: h.review, validation: { status: 'not_run', checks: [] } }));
  const saved = h.runs.finish(h.execution.id, { status: 'completed', output: 'Review done', review: h.review });
  assert.deepEqual(saved.review, h.review); assert.equal(h.tasks.get(h.task.id).status, 'completed');
  assert.throws(() => h.runs.finish(h.execution.id, { status: 'completed', output: 'Replace', review: h.review }), /already finished/);
});

test('same-agent and unrelated-source reviews cannot be submitted through the API registry', (t) => {
  const h = fixture(t);
  const selfTask = h.tasks.create({ title: 'Self review', agentId: h.builder.id, dependsOnTaskId: h.parent.id });
  const selfRun = h.runs.start(selfTask.id, { provider: 'codex', agentId: h.builder.id });
  assert.throws(() => h.runs.finish(selfRun.id, { status: 'completed', output: 'Review', review: h.review }), /different agent/);
  const other = h.tasks.create({ title: 'Unrelated', agentId: h.reviewer.id });
  const otherRun = h.runs.start(other.id, { provider: 'codex', agentId: h.reviewer.id });
  assert.throws(() => h.runs.finish(otherRun.id, { status: 'completed', output: 'Review', review: h.review }), /prerequisite/);
});

test('schema v5 migration preserves dependency links and snapshots; new reviews survive reopening v6', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-review-storage-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'hub.sqlite'); const h = fixture(t, new Storage(path)); h.storage.close();
  const db = new DatabaseSync(path); db.exec('DROP TABLE recoveries; DROP TABLE execution_heartbeats; ALTER TABLE executions DROP COLUMN review; PRAGMA user_version = 5;'); db.close();
  const migrated = new Storage(path);
  const runs = new ExecutionRegistry(migrated);
  assert.deepEqual(runs.get(h.source.id), h.saved);
  assert.equal(migrated.task(h.task.id)?.dependsOnTaskId, h.parent.id);
  assert.equal(migrated.task(h.task.id)?.dependencyStatus, 'completed');
  const saved = runs.finish(h.execution.id, { status: 'completed', output: 'Done', review: h.review }); migrated.close();
  const reopened = new Storage(path);
  try { assert.deepEqual(new ExecutionRegistry(reopened).get(h.execution.id), saved); }
  finally { reopened.close(); }
  const version = new DatabaseSync(path); assert.equal(version.prepare('PRAGMA user_version').get()?.user_version, 7); version.close();
});
