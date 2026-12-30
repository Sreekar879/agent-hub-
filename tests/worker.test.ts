import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { runProcess } from '../src/agent-check.js';
import { codexRunner, repositoryContext, runWorker, workerConfig, WorkerClient, type Runner, type WorkerConfig } from '../src/codex-worker.js';
import { createApp } from '../src/server.js';
import type { Execution } from '../src/executions.js';
import type { Task } from '../src/tasks.js';

async function harness(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), 'hub-worker-test-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(join(repo, 'package.json'), '{"name":"fixture-project"}');
  writeFileSync(join(repo, 'README.md'), 'A local coordination project.');
  const executable = join(repo, 'fake-codex.mjs');
  writeFileSync(executable, `#!/usr/bin/env node
if (process.argv.includes('--help')) {
  console.log('--ignore-user-config --ephemeral --sandbox --json');
} else {
  let input='';
  for await (const chunk of process.stdin) input+=chunk;
  if (!input.includes('fixture-project') || !input.includes('Summarize')) process.exit(2);
  if (process.argv[process.argv.indexOf('--sandbox')+1] !== 'read-only') process.exit(3);
  console.log(JSON.stringify({type:'item.completed',item:{type:'reasoning',text:'not a final result'}}));
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'A local coordination project.'}}));
  console.log(JSON.stringify({type:'turn.completed'}));
}
`, { mode: 0o755 });
  const server = createApp({ databasePath: join(repo, 'test.sqlite') });
  t.after(async () => {
    server.closeRealtime();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config: WorkerConfig = { baseUrl, name: 'codex-worker', repoPath: repo, executable, pollMs: 100, once: true, mode: 'read-only', baseBranch: 'main', checks: [] };
  const client = new WorkerClient(baseUrl);
  const agent = await client.register(config.name);
  const task = async (agentId = agent.id) => (await client.request<{ task: Task }>('/tasks', 'POST', { title: 'Summarize this project', agentId })).task;
  const execution = async (taskId: string) => (await client.request<{ executions: Execution[] }>(`/tasks/${taskId}/executions`)).executions[0]!;
  return { config, client, agent, task, execution, repo };
}
function fake(run: Runner['run']): Runner {
  return { prepare: async () => {}, run, close: () => {} };
}
const silent = (): void => {};

test('worker configuration rejects remote origins and invalid options', () => {
  assert.equal(workerConfig({}, []).once, false);
  assert.equal(workerConfig({}, ['--once']).once, true);
  for (const HUB_URL of ['https://127.0.0.1', 'http://example.com', 'http://localhost/path', 'http://user@localhost', 'http://localhost/?key=x']) {
    assert.throws(() => workerConfig({ HUB_URL }, []));
  }
  assert.throws(() => workerConfig({ WORKER_NAME: 'two words' }, []));
  assert.throws(() => workerConfig({ WORKER_POLL_MS: '0' }, []));
  assert.throws(() => workerConfig({}, ['--invalid']));
});

test('real subprocess adapter consumes an assignment and saves only the final answer', async (t) => {
  const h = await harness(t);
  const task = await h.task();
  const before = readFileSync(join(h.repo, 'README.md'), 'utf8');
  const result = await runWorker(h.config, new AbortController().signal, { log: silent });
  assert.deepEqual(result, { processed: 1, failed: 0 });
  const saved = await h.execution(task.id);
  assert.equal(saved.status, 'completed');
  assert.equal(saved.output, 'A local coordination project.');
  assert.equal(saved.provider, 'codex');
  assert.equal(readFileSync(join(h.repo, 'README.md'), 'utf8'), before);
  assert.equal((await h.client.request<{ task: Task }>(`/tasks/${task.id}`)).task.status, 'completed');
});

test('restarts reuse agent identity and skip terminal tasks and other assignments', async (t) => {
  const h = await harness(t);
  const other = await h.client.register('other-worker');
  await h.task(other.id);
  const own = await h.task();
  let calls = 0;
  const runner = fake(async () => { calls++; return 'Done'; });
  await runWorker(h.config, new AbortController().signal, { runner, log: silent });
  const second = await runWorker(h.config, new AbortController().signal, { runner, log: silent });
  assert.equal(second.processed, 0);
  assert.equal(calls, 1);
  assert.equal((await h.client.request<{ agents: unknown[] }>('/agents')).agents.length, 2);
  assert.equal((await h.execution(own.id)).status, 'completed');
});

test('two workers sharing an identity invoke the model only once for one assignment', async (t) => {
  const h = await harness(t);
  await h.task();
  let calls = 0;
  const runner = fake(async () => { calls++; return 'Done'; });
  const results = await Promise.all([1, 2].map(() => runWorker(h.config, new AbortController().signal, { runner, log: silent })));
  assert.equal(calls, 1);
  assert.equal(results.reduce((total, result) => total + result.processed, 0), 1);
});

test('provider failures and oversized answers persist bounded failure messages', async (t) => {
  const h = await harness(t);
  for (const run of [async () => { throw new Error('raw private diagnostic'); }, async () => 'é'.repeat(8193)]) {
    const task = await h.task();
    const result = await runWorker(h.config, new AbortController().signal, { runner: fake(run), log: silent });
    assert.equal(result.failed, 1);
    const execution = await h.execution(task.id);
    assert.equal(execution.status, 'failed');
    assert.equal(execution.output, null);
    assert.ok(!execution.error?.includes('raw private diagnostic'));
  }
});

test('lost result response is reconciled without rerunning Codex', async (t) => {
  const h = await harness(t);
  const task = await h.task();
  let calls = 0;
  class LostResponse extends WorkerClient {
    override async request<T>(path: string, method = 'GET', body?: object): Promise<T> {
      const response = await super.request<T>(path, method, body);
      if (method === 'PATCH') throw new Error('Response lost after commit');
      return response;
    }
  }
  const result = await runWorker(h.config, new AbortController().signal, {
    client: new LostResponse(h.config.baseUrl), runner: fake(async () => { calls++; return 'Done'; }), log: silent,
  });
  assert.equal(result.processed, 1);
  assert.equal(calls, 1);
  assert.equal((await h.execution(task.id)).output, 'Done');
});

test('failed result reporting stops before another task or another model call', async (t) => {
  const h = await harness(t);
  const first = await h.task();
  const second = await h.task();
  let calls = 0;
  class UnavailableResults extends WorkerClient {
    override async request<T>(path: string, method = 'GET', body?: object): Promise<T> {
      if (path.startsWith('/executions/')) throw new Error('Unavailable');
      return super.request<T>(path, method, body);
    }
  }
  await assert.rejects(runWorker({ ...h.config, once: false }, new AbortController().signal, {
    client: new UnavailableResults(h.config.baseUrl), runner: fake(async () => { calls++; return 'Done'; }), log: silent,
  }), /Could not confirm saved result/);
  assert.equal(calls, 1);
  assert.equal((await h.execution(first.id)).status, 'running');
  assert.equal((await h.client.request<{ task: Task }>(`/tasks/${second.id}`)).task.status, 'pending');
});

test('ambiguous claim response never launches Codex', async (t) => {
  const h = await harness(t);
  const task = await h.task();
  let calls = 0;
  class LostClaim extends WorkerClient {
    override async request<T>(path: string, method = 'GET', body?: object): Promise<T> {
      const response = await super.request<T>(path, method, body);
      if (method === 'POST' && path.endsWith('/executions')) throw new Error('Claim response lost');
      return response;
    }
  }
  await assert.rejects(runWorker(h.config, new AbortController().signal, {
    client: new LostClaim(h.config.baseUrl), runner: fake(async () => { calls++; return 'Unexpected'; }), log: silent,
  }), /Could not confirm claim/);
  assert.equal(calls, 0);
  assert.equal((await h.execution(task.id)).status, 'running');
});

test('shutdown cancels an active subprocess and records a failed execution', async (t) => {
  const h = await harness(t);
  const task = await h.task();
  const controller = new AbortController();
  const runner = fake(async (_title, signal) => {
    setTimeout(() => controller.abort(), 150);
    return runProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: h.repo, signal });
  });
  const result = await runWorker(h.config, controller.signal, { runner, log: silent });
  assert.equal(result.failed, 1);
  assert.equal((await h.execution(task.id)).error, 'Worker stopped before completion');
});

test('persistent polling sees later assignments and stops cleanly', async (t) => {
  const h = await harness(t);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
  let saved = 0;
  let queued: Promise<Task> | undefined;
  const result = await runWorker({ ...h.config, once: false }, signal, {
    runner: fake(async () => 'Done'), log: (message) => {
      if (message.includes('registered:')) queued = h.task();
      if (message.includes(': completed.')) { saved++; controller.abort(); }
    },
  });
  await queued;
  assert.equal(saved, 1);
  assert.equal(result.processed, 1);
});

test('context is bounded and CLI preflight failure does not claim a task', async (t) => {
  const h = await harness(t);
  const task = await h.task();
  writeFileSync(join(h.repo, 'README.md'), 'x'.repeat(100000));
  const context = repositoryContext(h.repo);
  assert.ok(context.length < 18000);
  assert.ok(context.includes('[excerpt truncated]'));
  await assert.rejects(runWorker({ ...h.config, executable: '/missing-codex' }, new AbortController().signal, { log: silent }), /Cannot start CLI/);
  assert.equal((await h.client.request<{ task: Task }>(`/tasks/${task.id}`)).task.status, 'pending');
  const runner = codexRunner(h.config);
  runner.close();
});


test('worker CLI handles SIGTERM and saves cancellation before exiting', { timeout: 10000 }, async (t) => {
  const h = await harness(t);
  const task = await h.task();
  writeFileSync(h.config.executable, `#!/usr/bin/env node
if (process.argv.includes('--help')) console.log('--ignore-user-config --ephemeral --sandbox --json');
else { process.stdin.resume(); setInterval(()=>{},1000); }
`, { mode: 0o755 });
  const child = spawn(process.execPath, ['dist/src/worker-cli.js', '--once'], {
    env: { ...process.env, HUB_URL: h.config.baseUrl, WORKER_NAME: h.config.name,
      WORKER_REPO: h.repo, CODEX_BIN: h.config.executable },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const exited = once(child, 'exit');
  child.stderr.resume();
  await new Promise<void>((resolve, reject) => {
    let text = '';
    const deadline = setTimeout(() => reject(new Error('Worker did not claim task')), 5000);
    child.stdout.on('data', (chunk: Buffer) => {
      text += chunk.toString();
      if (text.includes(': running (execution')) { clearTimeout(deadline); resolve(); }
    });
    child.once('error', (error) => { clearTimeout(deadline); reject(error); });
    child.once('exit', () => { clearTimeout(deadline); reject(new Error('Worker exited before claim')); });
  });
  child.kill('SIGTERM');
  const [code] = await exited;
  assert.equal(code, 1);
  assert.equal((await h.execution(task.id)).error, 'Worker stopped before completion');
});

test('workers skip blocked tasks without starving ready work, then pick up released dependencies', async (t) => {
  const h = await harness(t);
  const builder = await h.client.register('builder');
  const parent = await h.task(builder.id);
  const child = (await h.client.request<{ task: Task }>('/tasks', 'POST', { title: 'Review after build', agentId: h.agent.id, dependsOnTaskId: parent.id })).task;
  const ready = await h.task();
  const calls: string[] = [];
  const runner = fake(async (_title, _signal, task) => { calls.push(task.id); return 'Done'; });
  await runWorker(h.config, new AbortController().signal, { runner, log: silent });
  assert.deepEqual(calls, [ready.id]);
  assert.equal((await h.client.request<{ executions: Execution[] }>(`/tasks/${child.id}/executions`)).executions.length, 0);
  const parentRun = await h.client.claim(parent, builder.id); assert.ok(parentRun);
  assert.equal((await runWorker(h.config, new AbortController().signal, { runner, log: silent })).processed, 0);
  await h.client.finish(parentRun.id, { status: 'completed', output: 'Built' });
  assert.equal((await runWorker(h.config, new AbortController().signal, { runner, log: silent })).processed, 1);
  assert.deepEqual(calls, [ready.id, child.id]);
});

test('failed prerequisite never invokes the dependent worker', async (t) => {
  const h = await harness(t); const builder = await h.client.register('builder'); const parent = await h.task(builder.id);
  await h.client.request('/tasks', 'POST', { title: 'Review', agentId: h.agent.id, dependsOnTaskId: parent.id });
  const parentRun = await h.client.claim(parent, builder.id); assert.ok(parentRun);
  await h.client.finish(parentRun.id, { status: 'failed', error: 'Build failed' });
  let calls = 0;
  const result = await runWorker(h.config, new AbortController().signal, { runner: fake(async () => { calls++; return 'Unexpected'; }), log: silent });
  assert.equal(calls, 0); assert.equal(result.processed, 0);
});
