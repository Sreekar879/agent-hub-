import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { codingRunner } from '../src/coding-runner.js';
import { runWorker, workerConfig, WorkerClient } from '../src/codex-worker.js';
import type { Execution } from '../src/executions.js';
import { createApp } from '../src/server.js';
import type { Task } from '../src/tasks.js';
import { prepareWorkspace } from '../src/workspaces.js';

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
}
async function harness(t: TestContext, behavior = 'success') {
  const root = mkdtempSync(join(tmpdir(), 'hub-coding-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo with spaces');
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'example.txt'), 'original\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Initial');
  const executable = join(root, 'fake-codex.mjs');
  writeFileSync(executable, `#!/usr/bin/env node
import {writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
if (process.argv.includes('--help')) console.log('--ignore-user-config --ephemeral --sandbox --config --json');
else {
  let input=''; for await (const chunk of process.stdin) input+=chunk;
  const args=process.argv;
  if (args[args.indexOf('--sandbox')+1]!=='workspace-write' || !args.includes('approval_policy="never"') || !args.includes('sandbox_workspace_write.network_access=false')) process.exit(3);
  if (!input.includes('Update example') || !process.cwd().includes('-agent-hub-worktrees')) process.exit(4);
  writeFileSync('example.txt','updated\\n'); writeFileSync('new.txt','new file\\n');
  writeFileSync(${JSON.stringify(join(root, 'invoked'))}, 'yes');
  if (${JSON.stringify(behavior)}==='failure') process.exit(1);
  if (${JSON.stringify(behavior)}==='commit') {
    execFileSync('git',['add','.']); execFileSync('git',['commit','-m','Unexpected commit']);
  }
  if (${JSON.stringify(behavior)}==='wait') await new Promise(()=>{setInterval(()=>{},1000)});
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${behavior === 'large' ? "'é'.repeat(20000)" : "'Updated example and added a file.'"}}}));
  console.log(JSON.stringify({type:'turn.completed'}));
}
`, { mode: 0o755 });
  const server = createApp({ databasePath: join(root, 'test.sqlite') });
  t.after(async () => {
    server.closeRealtime();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config = workerConfig({ HUB_URL: baseUrl, WORKER_REPO: repo, WORKER_MODE: 'code', CODEX_BIN: executable }, ['--once']);
  const client = new WorkerClient(baseUrl);
  const agent = await client.register(config.name);
  const task = (await client.request<{ task: Task }>('/tasks', 'POST', { title: 'Update example and add new.txt', agentId: agent.id })).task;
  const execution = async () => (await client.request<{ executions: Execution[] }>(`/tasks/${task.id}/executions`)).executions[0]!;
  const record = () => JSON.parse(readFileSync(join(repo, '.git', 'agent-hub-workspaces', `${task.id}.run.json`), 'utf8'));
  return { config, client, task, execution, record, repo, root };
}
const silent = (): void => {};

test('coding is opt-in with a distinct default identity and validated configuration', () => {
  assert.equal(workerConfig({}, []).mode, 'read-only');
  assert.equal(workerConfig({ WORKER_MODE: 'code' }, []).name, 'codex-coder');
  assert.equal(workerConfig({ WORKER_MODE: 'code', WORKER_BASE: 'release/example' }, []).baseBranch, 'release/example');
  assert.throws(() => workerConfig({ WORKER_MODE: 'unknown' }, []));
  assert.throws(() => workerConfig({ WORKER_CHECKS: '[{}]' }, []));
  assert.throws(() => workerConfig({ WORKER_CHECKS: '[{"name":"tests","command":"npm","args":["test"]}]' }, []));
  assert.throws(() => workerConfig({ WORKER_BASE: '--force' }, []));
});

test('coding edits only a task worktree, saves a review result and preserves dirty primary files', async (t) => {
  const h = await harness(t);
  writeFileSync(join(h.repo, 'example.txt'), 'staged\n');
  git(h.repo, 'add', 'example.txt');
  writeFileSync(join(h.repo, 'example.txt'), 'unstaged\n');
  writeFileSync(join(h.repo, 'local.txt'), 'keep\n');
  const before = [git(h.repo, 'status', '--porcelain'), git(h.repo, 'diff', '--cached'), git(h.repo, 'diff'), git(h.repo, 'rev-parse', 'HEAD')];
  assert.deepEqual(await runWorker(h.config, new AbortController().signal, { log: silent }), { processed: 1, failed: 0 });
  const saved = await h.execution();
  assert.equal(saved.status, 'completed');
  assert.match(saved.output!, /changes require review/);
  assert.match(saved.output!, /new.txt/);
  const record = h.record();
  assert.equal(record.output, saved.output);
  assert.deepEqual(saved.changes, record.changes);
  assert.match(saved.changes!.patch, /\+updated/);
  assert.match(saved.changes!.patch, /\+new file/);
  assert.equal(record.status, 'completed');
  assert.equal(readFileSync(join(record.workspace.path, 'example.txt'), 'utf8'), 'updated\n');
  assert.deepEqual([git(h.repo, 'status', '--porcelain'), git(h.repo, 'diff', '--cached'), git(h.repo, 'diff'), git(h.repo, 'rev-parse', 'HEAD')], before);
  assert.equal(readFileSync(join(h.repo, 'local.txt'), 'utf8'), 'keep\n');
  assert.equal((await runWorker(h.config, new AbortController().signal, { log: silent })).processed, 0);
  await assert.rejects(codingRunner(h.config).run(h.task.title, new AbortController().signal, h.task), /EEXIST/);
  assert.equal(h.record().status, 'completed');
});

test('failed provider calls retain partial edits and cannot be replayed', async (t) => {
  const h = await harness(t, 'failure');
  assert.equal((await runWorker(h.config, new AbortController().signal, { log: silent })).failed, 1);
  assert.equal((await h.execution()).status, 'failed');
  const record = h.record();
  assert.equal(record.status, 'failed');
  assert.match((await h.execution()).changes!.patch, /\+updated/);
  assert.equal(readFileSync(join(record.workspace.path, 'new.txt'), 'utf8'), 'new file\n');
  await assert.rejects(codingRunner(h.config).run(h.task.title, new AbortController().signal, h.task), /EEXIST/);
});

test('existing workspace edits are retained and block a model call', async (t) => {
  const h = await harness(t);
  const workspace = prepareWorkspace({ repoPath: h.repo, taskId: h.task.id });
  writeFileSync(join(workspace.path, 'example.txt'), 'user edit');
  assert.equal((await runWorker(h.config, new AbortController().signal, { log: silent })).failed, 1);
  assert.equal(existsSync(join(h.root, 'invoked')), false);
  assert.equal(readFileSync(join(workspace.path, 'example.txt'), 'utf8'), 'user edit');
});

test('unexpected commits fail verification without deleting the work', async (t) => {
  const h = await harness(t, 'commit');
  assert.equal((await runWorker(h.config, new AbortController().signal, { log: silent })).failed, 1);
  assert.equal(h.record().status, 'failed');
  assert.notEqual(git(h.record().workspace.path, 'rev-parse', 'HEAD'), git(h.repo, 'rev-parse', 'HEAD'));
});

test('large summaries are bounded before saving and reporting', async (t) => {
  const h = await harness(t, 'large');
  assert.equal((await runWorker(h.config, new AbortController().signal, { log: silent })).failed, 0);
  const output = (await h.execution()).output!;
  assert.ok(Buffer.byteLength(output) <= 16384);
  assert.match(output, /truncated/);
});

test('invalid coding base fails before claiming a task', async (t) => {
  const h = await harness(t);
  await assert.rejects(runWorker({ ...h.config, baseBranch: 'missing' }, new AbortController().signal, { log: silent }));
  assert.equal(await h.execution(), undefined);
  assert.equal(existsSync(join(h.root, 'invoked')), false);
});

test('unconfirmed result reporting preserves the local coding result', async (t) => {
  const h = await harness(t);
  class Unavailable extends WorkerClient {
    override async request<T>(path: string, method = 'GET', body?: object): Promise<T> {
      if (path.startsWith('/executions/')) throw new Error('Unavailable');
      return super.request<T>(path, method, body);
    }
  }
  await assert.rejects(runWorker(h.config, new AbortController().signal, {
    client: new Unavailable(h.config.baseUrl), log: silent,
  }), /Could not confirm saved result/);
  assert.equal(h.record().status, 'completed');
  assert.equal((await h.execution()).status, 'running');
});

test('cancellation retains partial edits and a failed local run record', async (t) => {
  const h = await harness(t, 'wait');
  const controller = new AbortController();
  const timer = setInterval(() => {
    if (existsSync(join(h.root, 'invoked'))) controller.abort();
  }, 20);
  t.after(() => clearInterval(timer));
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
  assert.equal((await runWorker(h.config, signal, { log: silent })).failed, 1);
  assert.equal(h.record().status, 'failed');
  assert.match(h.record().error, /cancelled/);
  assert.equal(readFileSync(join(h.record().workspace.path, 'example.txt'), 'utf8'), 'updated\n');
  assert.equal((await h.execution()).error, 'Worker stopped before completion');
});

test('competing coding workers claim and edit a task only once', async (t) => {
  const h = await harness(t);
  const results = await Promise.all([1, 2].map(() => runWorker(h.config, new AbortController().signal, { log: silent })));
  assert.equal(results.reduce((sum, value) => sum + value.processed, 0), 1);
  assert.equal(results.reduce((sum, value) => sum + value.failed, 0), 0);
  assert.equal(h.record().status, 'completed');
});

function check(code: string, name = 'tests') {
  return { name, command: process.execPath, args: ['-e', code], timeoutMs: 5000 };
}

test('configured validation checks the edited files and saves outcomes in hub and local record', async (t) => {
  const h = await harness(t);
  h.config.checks = [check('const fs=require("node:fs"); if(fs.readFileSync("example.txt","utf8")!=="updated\\n")process.exit(1); console.log("edit verified")')];
  const result = await runWorker(h.config, new AbortController().signal, { log: silent });
  assert.equal(result.failed, 0);
  const execution = await h.execution();
  assert.equal(execution.validation?.status, 'passed');
  assert.match(execution.validation!.checks[0]!.log, /edit verified/);
  assert.deepEqual(execution.validation, h.record().validation);
  assert.match(execution.output!, /Validation: passed/);
});

test('validation failures fail the task, retain logs and skip remaining commands', async (t) => {
  const h = await harness(t);
  h.config.checks = [check('console.error("test assertion failed");process.exit(2)'), check('process.exit(0)', 'later')];
  assert.equal((await runWorker(h.config, new AbortController().signal, { log: silent })).failed, 1);
  const execution = await h.execution();
  assert.equal(execution.status, 'failed');
  assert.equal(execution.validation?.status, 'failed');
  assert.equal(execution.validation!.checks[1]!.status, 'skipped');
  assert.match(execution.validation!.checks[0]!.log, /test assertion failed/);
  assert.deepEqual(execution.validation, h.record().validation);
  assert.equal((await h.client.request<{ task: Task }>(`/tasks/${h.task.id}`)).task.status, 'failed');
  assert.equal(readFileSync(join(h.record().workspace.path, 'example.txt'), 'utf8'), 'updated\n');
});

test('provider failure records configured checks as not run', async (t) => {
  const h = await harness(t, 'failure');
  h.config.checks = [check('process.exit(0)')];
  await runWorker(h.config, new AbortController().signal, { log: silent });
  assert.equal((await h.execution()).validation?.status, 'not_run');
  assert.equal((await h.execution()).validation?.checks[0]?.status, 'skipped');
});

test('validation cancellation saves the interrupted outcome and preserves edits', async (t) => {
  const h = await harness(t);
  const workspace = prepareWorkspace({ repoPath: h.repo, taskId: h.task.id });
  h.config.checks = [check('require("node:fs").writeFileSync("validating.txt","yes");setInterval(()=>{},1000)')];
  const controller = new AbortController();
  const timer = setInterval(() => {
    if (existsSync(join(workspace.path, 'validating.txt'))) controller.abort();
  }, 20);
  t.after(() => clearInterval(timer));
  const result = await runWorker(h.config, AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]), { log: silent });
  assert.equal(result.failed, 1);
  assert.equal((await h.execution()).validation?.checks[0]?.status, 'cancelled');
  assert.deepEqual((await h.execution()).validation, h.record().validation);
});

test('validation Git mutations fail final verification without deleting work', async (t) => {
  const h = await harness(t);
  h.config.checks = [check('const {execFileSync:g}=require("node:child_process");g("git",["add","."]);g("git",["commit","-m","unexpected"]);')];
  assert.equal((await runWorker(h.config, new AbortController().signal, { log: silent })).failed, 1);
  assert.equal((await h.execution()).validation?.status, 'passed');
  assert.equal(h.record().status, 'failed');
  assert.notEqual(git(h.record().workspace.path, 'rev-parse', 'HEAD'), git(h.repo, 'rev-parse', 'HEAD'));
});

test('lost report responses reconcile validation without running commands twice', async (t) => {
  const h = await harness(t);
  h.config.checks = [check('require("node:fs").appendFileSync("checks.txt","run\\n");console.log("passed")')];
  class LostResponse extends WorkerClient {
    override async request<T>(path: string, method = 'GET', body?: object): Promise<T> {
      const value = await super.request<T>(path, method, body);
      if (method === 'PATCH') throw new Error('Response lost');
      return value;
    }
  }
  assert.equal((await runWorker(h.config, new AbortController().signal, { client: new LostResponse(h.config.baseUrl), log: silent })).failed, 0);
  assert.deepEqual((await h.execution()).validation, h.record().validation);
  assert.equal(readFileSync(join(h.record().workspace.path, 'checks.txt'), 'utf8'), 'run\n');
});

test('builder and separate review subprocess exchange real captured edits without changing either checkout', async (t) => {
  const h = await harness(t);
  const reviewerCli = join(h.root, 'fake-reviewer.mjs');
  writeFileSync(reviewerCli, `#!/usr/bin/env node
if (process.argv.includes('--help')) console.log('--ignore-user-config --ephemeral --sandbox --config --json');
else {
  let input=''; for await (const chunk of process.stdin) input+=chunk;
  const args=process.argv;
  if (args[args.indexOf('--sandbox')+1]!=='read-only' || !input.includes('+updated') || !input.includes('+new file')) process.exit(4);
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({verdict:'no_findings',summary:'The saved text changes match the assignment.',findings:[],limitations:['No checks configured for this fixture.']})}}));
  console.log(JSON.stringify({type:'turn.completed'}));
}
`, { mode: 0o755 });
  const reviewConfig = workerConfig({ HUB_URL: h.config.baseUrl, WORKER_MODE: 'review', CODEX_BIN: reviewerCli }, ['--once']);
  const reviewer = await h.client.register(reviewConfig.name);
  const reviewTask = (await h.client.request<{ task: Task }>('/tasks', 'POST', { title: 'Review the text edits', agentId: reviewer.id, dependsOnTaskId: h.task.id })).task;
  assert.equal((await runWorker(reviewConfig, new AbortController().signal, { log: silent })).processed, 0);
  assert.equal((await runWorker(h.config, new AbortController().signal, { log: silent })).processed, 1);
  const workspace = h.record().workspace.path;
  const before = [git(h.repo, 'status', '--porcelain'), git(workspace, 'diff'), git(workspace, 'status', '--porcelain'), readFileSync(join(workspace, 'new.txt'), 'utf8')];
  assert.equal((await runWorker(reviewConfig, new AbortController().signal, { log: silent })).processed, 1);
  const { executions } = await h.client.request<{ executions: Execution[] }>(`/tasks/${reviewTask.id}/executions`);
  assert.equal(executions[0]!.review?.sourceExecutionId, (await h.execution()).id);
  assert.equal(executions[0]!.review?.verdict, 'no_findings');
  assert.deepEqual([git(h.repo, 'status', '--porcelain'), git(workspace, 'diff'), git(workspace, 'status', '--porcelain'), readFileSync(join(workspace, 'new.txt'), 'utf8')], before);
  assert.equal(readFileSync(join(h.repo, 'example.txt'), 'utf8'), 'original\n');
});
