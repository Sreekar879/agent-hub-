import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { runWorker, workerConfig, WorkerClient } from '../src/codex-worker.js';
import { createApp } from '../src/server.js';
import type { Task } from '../src/tasks.js';
import type { Execution } from '../src/executions.js';
import { parseFindings, parseReview } from '../src/reviews.js';

const findings = { verdict: 'changes_requested', summary: 'Addition subtracts its operands.', findings: [
  { severity: 'high', file: 'calculator.js', line: 1, description: 'Return a + b; the saved change subtracts b.' }], limitations: [] };
const changes = { branch: 'codex/task-example', baseCommit: 'a'.repeat(40), patch: 'diff --git a/calculator.js b/calculator.js\n@@ -1 +1 @@\n-return a + b;\n+return a - b;\n', truncated: false };
const validation = { status: 'passed', checks: [{ name: 'smoke', command: 'node', args: ['--test'], timeoutMs: 60000,
  status: 'passed', exitCode: 0, signal: null, durationMs: 25, log: 'smoke passed', logTruncated: false }] };
async function fixture(t: TestContext, answer: unknown = findings) {
  const root = mkdtempSync(join(tmpdir(), 'hub-review-test-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = join(root, 'fake-codex.mjs'); const prompt = join(root, 'prompt'); const called = join(root, 'called');
  writeFileSync(executable, `#!/usr/bin/env node
import {writeFileSync, appendFileSync} from 'node:fs';
if (process.argv.includes('--help')) console.log('--ignore-user-config --ephemeral --sandbox --config --json');
else {
  const args=process.argv;
  if (args[args.indexOf('--sandbox')+1]!=='read-only' || !args.includes('approval_policy="never"') || !args.includes('web_search="disabled"')) process.exit(3);
  if (!process.cwd().includes('agent-hub-review-')) process.exit(4);
  let input=''; for await (const chunk of process.stdin) input+=chunk;
  writeFileSync(${JSON.stringify(prompt)},input); appendFileSync(${JSON.stringify(called)},'call\\n');
  console.log(JSON.stringify({type:'item.completed',item:{type:'reasoning',text:'private intermediate output'}}));
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(typeof answer === 'string' ? answer : JSON.stringify(answer))}}}));
  console.log(JSON.stringify({type:'turn.completed'}));
}
`, { mode: 0o755 });
  const server = createApp({ databasePath: join(root, 'hub.sqlite') });
  t.after(async () => { server.closeRealtime(); const closed = new Promise<void>((resolve) => server.close(() => resolve())); server.closeAllConnections(); await closed; });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config = workerConfig({ WORKER_MODE: 'review', CODEX_BIN: executable, HUB_URL: baseUrl, WORKER_REPO: '/missing-and-not-used' }, ['--once']);
  const client = new WorkerClient(baseUrl); const builder = await client.register('builder'); const reviewer = await client.register(config.name);
  const parent = (await client.request<{ task: Task }>('/tasks', 'POST', { title: 'Implement calculator', agentId: builder.id })).task;
  const task = (await client.request<{ task: Task }>('/tasks', 'POST', { title: 'Review calculator', agentId: reviewer.id, dependsOnTaskId: parent.id })).task;
  const finishBuilder = async (extras: object = { changes, validation }) => {
    const run = await client.claim(parent, builder.id); assert.ok(run);
    await client.request(`/executions/${run.id}`, 'PATCH', { status: 'completed', output: 'Builder summary', ...extras }); return run;
  };
  const execution = async () => (await client.request<{ executions: Execution[] }>(`/tasks/${task.id}/executions`)).executions[0];
  const run = (customClient = client) => runWorker(config, new AbortController().signal, { client: customClient, log: () => {} });
  return { root, prompt, called, config, client, builder, reviewer, parent, task, finishBuilder, execution, run };
}

test('review mode is opt-in, has a distinct identity and rejects operator check execution', () => {
  assert.equal(workerConfig({ WORKER_MODE: 'review' }, []).name, 'codex-reviewer');
  assert.throws(() => workerConfig({ WORKER_MODE: 'review', WORKER_CHECKS: '[{"name":"check","command":"node","args":[]}]' }, []), /requires WORKER_MODE=code/);
});

test('review worker waits, consumes saved builder diff/checks, and records structured findings with provenance', async (t) => {
  const h = await fixture(t);
  assert.equal((await h.run()).processed, 0); assert.equal(existsSync(h.called), false);
  const source = await h.finishBuilder();
  assert.deepEqual(await h.run(), { processed: 1, failed: 0 });
  const saved = (await h.execution())!;
  assert.equal(saved.review?.sourceTaskId, h.parent.id); assert.equal(saved.review?.sourceExecutionId, source.id);
  assert.equal(saved.review?.verdict, 'changes_requested'); assert.equal(saved.status, 'completed');
  assert.equal(saved.review?.findings[0]?.line, 1); assert.equal(saved.validation, null); assert.equal(saved.changes, null);
  const prompt = readFileSync(h.prompt, 'utf8');
  assert.ok(prompt.includes('return a - b;')); assert.ok(prompt.includes('smoke passed')); assert.ok(prompt.includes('Builder summary'));
  assert.ok(!JSON.stringify(saved).includes('private intermediate output'));
  assert.equal((await h.run()).processed, 0); assert.equal(readFileSync(h.called, 'utf8'), 'call\n');
  const parent = await h.client.request<{ task: Task }>(`/tasks/${h.parent.id}`); assert.equal(parent.task.status, 'completed');
});

test('truncated diff cannot receive a no-findings verdict and missing validation is explicit', async (t) => {
  const h = await fixture(t, { verdict: 'no_findings', summary: 'No visible bugs.', findings: [], limitations: [] });
  await h.finishBuilder({ changes: { ...changes, truncated: true } }); await h.run();
  const review = (await h.execution())!.review!;
  assert.equal(review.verdict, 'inconclusive'); assert.equal(review.incomplete, true);
  assert.ok(review.limitations.some((text) => text.includes('incomplete')));
  assert.ok(review.limitations.some((text) => text.includes('No passing validation')));
});

test('empty diff is inconclusive; a complete preview can report no findings without merge approval', async (t) => {
  for (const patch of ['', 'Binary files a/image.png and b/image.png differ', changes.patch]) {
    const h = await fixture(t, { verdict: 'no_findings', summary: 'No visible bugs.', findings: [], limitations: [] });
    await h.finishBuilder({ changes: { ...changes, patch }, validation }); await h.run();
    assert.equal((await h.execution())!.review?.verdict, patch === changes.patch ? 'no_findings' : 'inconclusive');
    assert.match((await h.execution())!.output!, /not approval to merge/);
  }
});

test('manual completion, missing code snapshots and same-agent review fail before model invocation', async (t) => {
  for (const mode of ['manual', 'missing', 'same-agent']) {
    const h = await fixture(t);
    if (mode === 'manual') {
      await h.client.request(`/tasks/${h.parent.id}`, 'PATCH', { status: 'running' });
      await h.client.request(`/tasks/${h.parent.id}`, 'PATCH', { status: 'completed' });
    } else await h.finishBuilder(mode === 'missing' ? {} : { changes });
    if (mode === 'same-agent') await h.client.request(`/tasks/${h.task.id}`, 'PATCH', { agentId: h.builder.id });
    const config = mode === 'same-agent' ? { ...h.config, name: h.builder.name } : h.config;
    const result = await runWorker(config, new AbortController().signal, { log: () => {} });
    assert.equal(result.failed, 1); assert.equal(existsSync(h.called), false); assert.equal((await h.execution())!.review, null);
  }
});

test('malformed/oversized model results fail without storing raw output or intermediate reasoning', async (t) => {
  for (const answer of ['invalid secret diagnostic', 'x'.repeat(12001), { ...findings, unexpected: 'secret' }, { ...findings, limitations: Array(7).fill('extra limitation') }]) {
    const h = await fixture(t, answer); await h.finishBuilder();
    assert.equal((await h.run()).failed, 1);
    const saved = (await h.execution())!; assert.equal(saved.review, null);
    assert.ok(!JSON.stringify(saved).includes('secret')); assert.ok(!JSON.stringify(saved).includes('intermediate'));
  }
});

test('lost report responses preserve structured review and do not repeat model calls', async (t) => {
  const h = await fixture(t); await h.finishBuilder();
  class LostResponse extends WorkerClient {
    override async request<T>(path: string, method = 'GET', body?: object): Promise<T> {
      const response = await super.request<T>(path, method, body);
      if (method === 'PATCH') throw new Error('Lost response'); return response;
    }
  }
  assert.equal((await h.run(new LostResponse(h.config.baseUrl))).processed, 1);
  assert.equal((await h.execution())!.review?.verdict, 'changes_requested');
  assert.equal(readFileSync(h.called, 'utf8'), 'call\n');
});

test('review parser rejects contradictory, oversized and extra fields', () => {
  for (const value of [null, [], { ...findings, verdict: 'approved' }, { ...findings, findings: [] },
    { ...findings, verdict: 'no_findings' }, { ...findings, summary: 'x'.repeat(2049) },
    { ...findings, findings: [{ ...findings.findings[0], line: -1 }] }]) assert.throws(() => parseFindings(value));
  const review = { ...findings, sourceTaskId: 'a'.repeat(36), sourceExecutionId: 'a'.repeat(36), scope: 'saved_diff', incomplete: false };
  assert.throws(() => parseReview(review));
});

test('review task without a prerequisite fails visibly without calling the model', async (t) => {
  const h = await fixture(t);
  const independent = (await h.client.request<{ task: Task }>('/tasks', 'POST', { title: 'Missing builder', agentId: h.reviewer.id })).task;
  assert.equal((await h.run()).failed, 1);
  const { executions } = await h.client.request<{ executions: Execution[] }>(`/tasks/${independent.id}/executions`);
  assert.match(executions[0]!.error!, /requires a prerequisite builder/);
  assert.equal(existsSync(h.called), false);
});
