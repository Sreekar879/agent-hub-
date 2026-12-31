import assert from 'node:assert/strict';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkerClient } from './codex-worker.js';
import type { Execution } from './executions.js';
import type { Task } from './tasks.js';
import { Storage } from './storage.js';
import { HEARTBEAT_TIMEOUT_MS } from './presence.js';
import { RECOVERY_STARTUP_GRACE_MS } from './recovery.js';
import { prepareWorkspace } from './workspaces.js';

export interface DrillMeasurement {
  scenario: 'worker_crash' | 'worker_and_hub_crash';
  databasePath: string;
  sourceTaskId: string;
  retryTaskId: string;
  sourceExecutionId: string;
  retryExecutionId: string;
  detectionMs: number;
  recoveryRequestMs: number;
  retryCompletionMs: number;
  totalMs: number;
  partialWorkPreserved: boolean;
  duplicateRetries: number;
  lateResultRejected: boolean;
  persisted: boolean;
}
interface RecoveryState { sourceExecutionId: string; eligible: boolean; reason: string; lastHeartbeatAt: string | null }
const initial = 'module.exports = (a, b) => a - b;\n';
const partial = 'module.exports = (a, b) => a + b; // partial fixture edit\n';

/** Real process failures and real timeout windows; no model invocation or accelerated clock. */
export async function runRecoveryDrill(options: { outputParent?: string; signal?: AbortSignal; log?: (message: string) => void } = {}) {
  if (process.platform === 'win32') throw new Error('Recovery process drills currently require macOS or Linux');
  const parent = resolve(options.outputParent ?? 'data'); mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, 'recovery-drill-'));
  const reportPath = join(directory, 'report.json');
  const log = options.log ?? console.log;
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(150000)]) : AbortSignal.timeout(150000);
  const children = new Set<ChildProcess>();
  let fixturePid: number | undefined;
  const measurements: DrillMeasurement[] = [];
  const startedAt = new Date().toISOString();
  const report = (status: string, error?: string) => writeFileSync(reportPath, JSON.stringify({
    status, startedAt, finishedAt: status === 'running' ? null : new Date().toISOString(), platform: process.platform, node: process.version,
    provider: 'controlled CLI fixture (no AI model)', clock: 'real time',
    heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS, startupGraceMs: RECOVERY_STARTUP_GRACE_MS, directory,
    attemptedScenarios, completedScenarios: measurements.length, measurements, ...(error ? { error } : {}),
  }, null, 2) + '\n');
  let attemptedScenarios = 0;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  function child(script: string, args: string[], extra: NodeJS.ProcessEnv, label: string) {
    const fd = openSync(join(directory, `${label}.log`), 'a');
    let processChild: ChildProcess;
    try { processChild = fork(script, args, { env: { ...env, ...extra }, stdio: ['ignore', fd, fd, 'ipc'] }); }
    finally { closeSync(fd); }
    children.add(processChild);
    processChild.on('error', () => {}); // Polling reports startup failure with retained logs.
    return processChild;
  }
  async function waitFor<T>(get: () => Promise<T | undefined> | T | undefined, description: string, timeout = 45000): Promise<T> {
    const start = performance.now();
    while (performance.now() - start < timeout) {
      signal.throwIfAborted();
      const value = await get(); if (value !== undefined) return value;
      await delay(100, undefined, { signal });
    }
    throw new Error(`Timed out waiting for ${description}`);
  }
  async function stop(processChild: ChildProcess, hard = false): Promise<void> {
    if (processChild.exitCode === null && processChild.signalCode === null) processChild.kill(hard ? 'SIGKILL' : 'SIGTERM');
    const until = performance.now() + 5000;
    while (processChild.exitCode === null && processChild.signalCode === null && performance.now() < until) await delay(25);
    if (processChild.exitCode === null && processChild.signalCode === null) {
      processChild.kill('SIGKILL');
      const deadline = performance.now() + 5000;
      while (processChild.exitCode === null && processChild.signalCode === null && performance.now() < deadline) await delay(25);
      if (processChild.exitCode === null && processChild.signalCode === null) throw new Error('Could not stop owned drill process');
    }
    children.delete(processChild);
  }
  function killFixture(): void {
    if (!fixturePid) return;
    try { process.kill(-fixturePid, 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    fixturePid = undefined;
  }
  function git(cwd: string, args: string[]) {
    return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe', timeout: 15000 }).trim();
  }
  const hubScript = join(directory, 'hub-fixture.mjs');
  writeFileSync(hubScript, `import {createApp} from ${JSON.stringify(new URL('./server.js', import.meta.url).href)};
const server=createApp({databasePath:process.argv[2]});
server.listen(0,'127.0.0.1',()=>process.send({url:'http://127.0.0.1:'+server.address().port}));
process.on('SIGTERM',()=>{server.closeRealtime();server.closeAllConnections();server.close(()=>process.exit(0));});
`);
  const cli = join(directory, 'controlled-cli.mjs');
  writeFileSync(cli, `#!/usr/bin/env node
import {writeFileSync} from 'node:fs';
if(process.argv.includes('--help')) console.log('--ignore-user-config --ephemeral --sandbox --config --json');
else {
 for await (const chunk of process.stdin) {}
 if(process.env.DRILL_MODE==='crash') {
  writeFileSync('calculator.cjs',${JSON.stringify(partial)});
  writeFileSync(process.env.DRILL_MARKER,JSON.stringify({pid:process.pid}));
  const parent=process.ppid;
  if(parent===1) process.exit(1);
  setInterval(()=>{try{process.kill(parent,0);}catch{process.exit(0);}},100);
 } else {
  writeFileSync('calculator.cjs','module.exports = (a, b) => a + b;\\n');
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Controlled fixture fixed addition.'}}));
  console.log(JSON.stringify({type:'turn.completed'}));
 }
}
`, { mode: 0o755 });
  async function startHub(databasePath: string, label: string) {
    const hub = child(hubScript, [databasePath], {}, label);
    let url: string | undefined;
    hub.on('message', message => { if (typeof message === 'object' && message && 'url' in message && typeof message.url === 'string') url = message.url; });
    const baseUrl = await waitFor(() => {
      if (hub.exitCode !== null || hub.signalCode !== null) throw new Error('Drill hub exited during startup');
      return url;
    }, 'hub startup', 10000);
    return { hub, baseUrl, client: new WorkerClient(baseUrl) };
  }
  log(`Recovery drill artifacts: ${directory}. Controlled CLI only; no model charges.`);
  report('running');
  try {
    for (const scenario of ['worker_crash', 'worker_and_hub_crash'] as const) {
      signal.throwIfAborted(); attemptedScenarios++; report('running');
      const folder = join(directory, scenario); mkdirSync(folder);
      const repo = join(folder, 'calculator'); mkdirSync(repo);
      const databasePath = join(folder, 'hub.sqlite');
      const marker = join(folder, 'fixture-ready.json');
      git(repo, ['init', '-b', 'main']); git(repo, ['config', 'user.name', 'Recovery Drill']); git(repo, ['config', 'user.email', 'drill@example.invalid']);
      writeFileSync(join(repo, 'calculator.cjs'), initial);
      git(repo, ['add', '.']); git(repo, ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'Initial drill fixture']);
      const check = join(folder, 'check.cjs');
      writeFileSync(check, "const assert=require('node:assert/strict');const add=require(require('node:path').join(process.cwd(),'calculator.cjs'));assert.equal(add(2,3),5);assert.equal(add(-2,3),1);console.log('Independent addition checks passed');\n");
      let hub = await startHub(databasePath, `${scenario}-hub`);
      const agent = await hub.client.register('drill-builder');
      const { task } = await hub.client.request<{ task: Task }>('/tasks', 'POST', { title: 'Controlled crash drill: fix addition', agentId: agent.id });
      const workerEnv = { HUB_URL: hub.baseUrl, WORKER_MODE: 'code', WORKER_NAME: agent.name, WORKER_REPO: repo,
        WORKER_BASE: 'main', CODEX_BIN: cli, WORKER_CHECKS: JSON.stringify([{ name: 'Independent addition check', command: process.execPath, args: [check] }]),
        WORKER_POLL_MS: '100', DRILL_MARKER: marker };
      const worker = child(fileURLToPath(new URL('./worker-cli.js', import.meta.url)), ['--once'], { ...workerEnv, DRILL_MODE: 'crash' }, `${scenario}-crashed-worker`);
      await waitFor(() => {
        if (worker.exitCode !== null || worker.signalCode !== null) throw new Error('Drill worker exited before fault injection');
        if (!existsSync(marker)) return undefined;
        try { return JSON.parse(readFileSync(marker, 'utf8')) as { pid: number }; } catch { return undefined; }
      }, 'partial file edit', 15000).then(value => { assert.ok(Number.isSafeInteger(value.pid) && value.pid > 1); fixturePid = value.pid; });
      const workspace = prepareWorkspace({ repoPath: repo, taskId: task.id });
      const recordPath = join(workspace.repository, 'agent-hub-workspaces', `${task.id}.run.json`);
      const recordBefore = readFileSync(recordPath, 'utf8');
      assert.equal(readFileSync(join(workspace.path, 'calculator.cjs'), 'utf8'), partial);
      const { executions } = await hub.client.request<{ executions: Execution[] }>(`/tasks/${task.id}/executions`);
      const source = executions[0]!; assert.equal(source.status, 'running');
      const failedAt = performance.now();
      await stop(worker, true); killFixture();
      const heartbeatBefore = (await hub.client.request<{ recoveries: RecoveryState[] }>('/recoveries')).recoveries[0]!.lastHeartbeatAt;
      if (scenario === 'worker_and_hub_crash') {
        await stop(hub.hub, true);
        hub = await startHub(databasePath, `${scenario}-restarted-hub`);
        const state = (await hub.client.request<{ recoveries: RecoveryState[] }>('/recoveries')).recoveries[0]!;
        assert.equal(state.reason, 'startup_grace'); assert.equal(state.lastHeartbeatAt, heartbeatBefore);
      }
      const recoveryPath = `/executions/${source.id}/recovery`;
      const early = await fetch(hub.baseUrl + recoveryPath, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"confirmStopped":true}', signal: AbortSignal.timeout(5000) });
      assert.equal(early.status, 409); await early.body?.cancel();
      log(`${scenario}: worker killed; waiting for real heartbeat expiry/startup grace.`);
      await waitFor(async () => {
        const state = (await hub.client.request<{ recoveries: RecoveryState[] }>('/recoveries')).recoveries.find(item => item.sourceExecutionId === source.id);
        return state?.eligible ? state : undefined;
      }, 'recovery eligibility');
      const detectionMs = Math.round(performance.now() - failedAt);
      const requestAt = performance.now();
      const [first, duplicate] = await Promise.all([1, 2].map(() => hub.client.request<{ task: Task }>(recoveryPath, 'POST', { confirmStopped: true })));
      assert.equal(first!.task.id, duplicate!.task.id);
      const recoveryRequestMs = Math.round(performance.now() - requestAt);
      const retryAt = performance.now();
      const replacement = child(fileURLToPath(new URL('./worker-cli.js', import.meta.url)), ['--once'], { ...workerEnv, HUB_URL: hub.baseUrl, DRILL_MODE: 'success' }, `${scenario}-replacement-worker`);
      await waitFor(() => replacement.exitCode !== null || replacement.signalCode !== null ? true : undefined, 'replacement completion', 15000);
      assert.equal(replacement.exitCode, 0); children.delete(replacement);
      const retryCompletionMs = Math.round(performance.now() - retryAt);
      const retry = (await hub.client.request<{ executions: Execution[] }>(`/tasks/${first!.task.id}/executions`)).executions[0]!;
      assert.equal(retry.status, 'completed'); assert.equal(retry.validation?.status, 'passed');
      const late = await fetch(hub.baseUrl + `/executions/${source.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"status":"completed","output":"Late fixture response"}', signal: AbortSignal.timeout(5000) });
      assert.equal(late.status, 409); await late.body?.cancel();
      assert.equal(readFileSync(join(workspace.path, 'calculator.cjs'), 'utf8'), partial);
      assert.equal(readFileSync(recordPath, 'utf8'), recordBefore);
      assert.equal(readFileSync(join(repo, 'calculator.cjs'), 'utf8'), initial);
      assert.equal(git(repo, ['status', '--porcelain']), '');
      const fresh = prepareWorkspace({ repoPath: repo, taskId: first!.task.id });
      assert.notEqual(fresh.path, workspace.path);
      await stop(hub.hub);
      const saved = new Storage(databasePath);
      try {
        assert.equal(saved.tasks().length, 2); assert.equal(saved.recoveries().length, 1);
        assert.equal(saved.execution(source.id)?.status, 'failed');
        assert.deepEqual(saved.execution(retry.id), retry);
        assert.equal(saved.recovery(source.id)?.retryTaskId, first!.task.id);
      } finally { saved.close(); }
      measurements.push({ scenario, databasePath, sourceTaskId: task.id, retryTaskId: first!.task.id,
        sourceExecutionId: source.id, retryExecutionId: retry.id, detectionMs, recoveryRequestMs, retryCompletionMs,
        totalMs: Math.round(performance.now() - failedAt), partialWorkPreserved: true, duplicateRetries: 0, lateResultRejected: true, persisted: true });
      report('running'); log(`${scenario}: passed; detection ${detectionMs} ms, retry completion ${retryCompletionMs} ms.`);
    }
    report('passed'); log(`Passed ${measurements.length}/${attemptedScenarios} controlled scenarios. Report: ${reportPath}`);
    return { directory, reportPath, measurements };
  } catch (error) {
    const message = error instanceof Error && !('stderr' in error) ? error.message : 'Drill subprocess setup failed';
    report('failed', message); throw new Error(`${message}. Artifacts retained at ${directory}`);
  } finally {
    // CLI processes use their own group; stop them separately from their worker.
    killFixture();
    for (const processChild of children) await stop(processChild, true);
  }
}
