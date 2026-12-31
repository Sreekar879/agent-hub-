import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { runProcess } from './agent-check.js';
import { captureChanges } from './changes.js';
import { runWorker, WorkerClient, workerConfig } from './codex-worker.js';
import type { Execution } from './executions.js';
import { createApp } from './server.js';
import { Storage } from './storage.js';
import type { Task } from './tasks.js';
import { prepareWorkspace } from './workspaces.js';

export interface LiveDemoResult {
  directory: string;
  databasePath: string;
  repository: string;
  workspace: string;
  builderTaskId: string;
  reviewTaskId: string;
  builderExecutionId: string;
  reviewExecutionId: string;
  verdict: string;
  findings: number;
  cliVersion: string;
  validationPassed: boolean;
  primaryUnchanged: boolean;
  savedDiffUnchanged: boolean;
  persisted: boolean;
}
const initialCode = 'function add(a, b) { return a - b; }\nmodule.exports = { add };\n';
const contract = `const assert = require('node:assert/strict');
const { join } = require('node:path');
const { add } = require(join(process.cwd(), 'calculator.cjs'));
for (const [a, b, expected] of [[2,3,5],[-2,3,1],[-2,-3,-5],[0,4,4],[4,0,4],[0.5,0.25,0.75]]) assert.equal(add(a,b),expected);
console.log('Independent calculator contract: 6 cases passed');
`;
function git(cwd: string, args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe', timeout: 15000 }).trim();
}

/** Opt-in live demo: fresh fixture only, two worker loops, actual configured CLI subprocesses. */
export async function runLiveDemo(options: { outputParent?: string; executable?: string; signal?: AbortSignal; log?: (text: string) => void } = {}): Promise<LiveDemoResult> {
  const log = options.log ?? console.log;
  const parent = resolve(options.outputParent ?? 'data'); mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, 'live-agents-'));
  const repository = join(directory, 'calculator'); mkdirSync(repository);
  const databasePath = join(directory, 'hub.sqlite'); const checkPath = join(directory, 'verify-calculator.cjs');
  const evidencePath = join(directory, 'result.json');
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const deadline = setTimeout(() => controller.abort(), 420000); deadline.unref();
  let server: ReturnType<typeof createApp> | undefined;
  let reviewing: Promise<{ result?: { processed: number; failed: number }; error?: unknown }> | undefined;
  const stopServer = async (): Promise<void> => {
    if (!server) return;
    server.closeRealtime();
    if (server.listening) { const closed = new Promise<void>((done) => server!.close(() => done())); server.closeAllConnections(); await closed; }
    else server.closeStorage();
    server = undefined;
  };
  writeFileSync(evidencePath, JSON.stringify({ status: 'starting', directory, databasePath, repository }, null, 2) + '\n');
  log(`Live demo directory: ${directory}`); log(`Saved database: ${databasePath}`);
  try {
    git(repository, ['init', '-b', 'main']); git(repository, ['config', 'user.name', 'Agent Hub Demo']);
    git(repository, ['config', 'user.email', 'demo@example.invalid']); git(repository, ['config', 'commit.gpgsign', 'false']);
    writeFileSync(join(repository, 'calculator.cjs'), initialCode);
    writeFileSync(join(repository, 'README.md'), '# Calculator fixture\nFix add(a,b) to return the numeric sum. Use Node built-in tests; no dependencies.\n');
    writeFileSync(join(repository, 'package.json'), JSON.stringify({ name: 'agent-hub-live-fixture', private: true, scripts: { test: 'node --test' } }, null, 2) + '\n');
    writeFileSync(checkPath, contract);
    git(repository, ['add', '.']); git(repository, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'Initial demo fixture']);
    const originalHead = git(repository, ['rev-parse', 'HEAD']);
    let baselineFailed = false;
    try { await runProcess(process.execPath, [checkPath], { cwd: repository, signal, timeoutMs: 10000 }); }
    catch { if (signal.aborted) throw new Error('Demo cancelled'); baselineFailed = true; }
    if (!baselineFailed) throw new Error('Demo fixture did not reproduce the calculator bug');
    const executable = options.executable ?? process.env.CODEX_BIN ?? 'codex';
    const cliVersion = (await runProcess(executable, ['--version'], { cwd: directory, signal, timeoutMs: 15000 })).trim();
    log(`CLI: ${cliVersion}. Live assignments use your configured Codex account.`);
    server = createApp({ databasePath }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; log(`Temporary demo dashboard: ${baseUrl}`);
    const client = new WorkerClient(baseUrl);
    const builderConfig = workerConfig({ HUB_URL: baseUrl, WORKER_MODE: 'code', WORKER_NAME: 'demo-builder', WORKER_REPO: repository, CODEX_BIN: executable,
      WORKER_POLL_MS: '100', WORKER_CHECKS: JSON.stringify([{ name: 'Independent calculator contract', command: process.execPath, args: [checkPath] },
        { name: 'Repository tests', command: process.execPath, args: ['--test'] }]) }, ['--once']);
    const reviewerConfig = workerConfig({ HUB_URL: baseUrl, WORKER_MODE: 'review', WORKER_NAME: 'demo-reviewer', CODEX_BIN: executable, WORKER_POLL_MS: '100' }, []);
    const builder = await client.register(builderConfig.name); const reviewer = await client.register(reviewerConfig.name);
    const buildTask = (await client.request<{ task: Task }>('/tasks', 'POST', {
      title: 'Fix add(a,b) in calculator.cjs to return a+b. Add Node built-in tests for positive, negative, zero and fractional inputs. No dependencies.', agentId: builder.id,
    })).task;
    const reviewTask = (await client.request<{ task: Task }>('/tasks', 'POST', {
      title: 'Review the calculator implementation and test coverage. Report concrete bugs and evidence limits; do not edit files.', agentId: reviewer.id, dependsOnTaskId: buildTask.id,
    })).task;
    // Exercise the real server gate before either model can run.
    if (await client.claim(reviewTask, reviewer.id)) throw new Error('Prerequisite gate allowed early review');
    log('Verified: reviewer cannot claim work before the builder completes.');
    reviewing = runWorker(reviewerConfig, signal, { log: (message) => {
      log(`[reviewer] ${message}`);
      if (message.startsWith(`Task ${reviewTask.id}: completed.`) || message.startsWith(`Task ${reviewTask.id}: failed.`)) controller.abort();
    } }).then((result) => ({ result }), (error: unknown) => { controller.abort(); return { error }; });
    const built = await runWorker(builderConfig, signal, { log: (message) => log(`[builder] ${message}`) });
    if (built.processed !== 1 || built.failed) throw new Error('Builder failed; inspect the saved execution and retained worktree');
    const reviewed = await reviewing;
    if (reviewed.error || reviewed.result?.processed !== 1 || reviewed.result.failed) throw new Error('Reviewer failed or timed out; inspect the saved executions');
    const build = (await client.request<{ executions: Execution[] }>(`/tasks/${buildTask.id}/executions`)).executions[0]!;
    const review = (await client.request<{ executions: Execution[] }>(`/tasks/${reviewTask.id}/executions`)).executions[0]!;
    if (build.status !== 'completed' || build.validation?.status !== 'passed' || !build.changes || !review.review || review.status !== 'completed' ||
        review.review.sourceExecutionId !== build.id || review.review.sourceTaskId !== buildTask.id ||
        Date.parse(review.startedAt) < Date.parse(build.finishedAt!)) throw new Error('Saved builder/reviewer evidence is inconsistent');
    const workspace = prepareWorkspace({ repoPath: repository, taskId: buildTask.id });
    if (readFileSync(checkPath, 'utf8') !== contract) throw new Error('Independent contract changed');
    // The controller stops only worker loops after the saved review; verification uses its own bounded call.
    await runProcess(process.execPath, [checkPath], { cwd: workspace.path, timeoutMs: 10000 });
    const primaryUnchanged = git(repository, ['rev-parse', 'HEAD']) === originalHead && !git(repository, ['status', '--porcelain']) &&
      readFileSync(join(repository, 'calculator.cjs'), 'utf8') === initialCode;
    const savedDiffUnchanged = git(workspace.path, ['rev-parse', 'HEAD']) === workspace.baseCommit &&
      JSON.stringify(captureChanges(workspace)) === JSON.stringify(build.changes);
    if (!primaryUnchanged || !savedDiffUnchanged) throw new Error('Checkout or saved diff changed unexpectedly');
    await stopServer();
    const reopened = new Storage(databasePath);
    try {
      if (reopened.tasks().length !== 2 || reopened.tasks().some((task) => task.status !== 'completed') ||
          JSON.stringify(reopened.execution(build.id)) !== JSON.stringify(build) || JSON.stringify(reopened.execution(review.id)) !== JSON.stringify(review)) {
        throw new Error('Results did not survive SQLite reopening');
      }
    } finally { reopened.close(); }
    const result: LiveDemoResult = { directory, databasePath, repository, workspace: workspace.path, builderTaskId: buildTask.id, reviewTaskId: reviewTask.id,
      builderExecutionId: build.id, reviewExecutionId: review.id, verdict: review.review.verdict, findings: review.review.findings.length, cliVersion,
      validationPassed: true, primaryUnchanged: true, savedDiffUnchanged: true, persisted: true };
    writeFileSync(evidencePath, JSON.stringify({ status: 'completed', ...result }, null, 2) + '\n');
    log(`Verified: independent checks passed, primary checkout unchanged, saved diff unchanged, results persisted. Review: ${result.verdict}.`);
    log(`Evidence: ${evidencePath}`); return result;
  } catch (error) {
    const message = error instanceof Error && !('stderr' in error) ? error.message : 'Demo Git operation failed';
    writeFileSync(evidencePath, JSON.stringify({ status: 'failed', directory, databasePath, repository, error: message }, null, 2) + '\n');
    throw new Error(`${message}. Artifacts retained at ${directory}`);
  } finally {
    controller.abort(); clearTimeout(deadline); await reviewing; await stopServer();
  }
}
