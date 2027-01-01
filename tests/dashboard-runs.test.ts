import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DashboardWorkflows } from '../src/dashboard-workflows.js';
import { createApp } from '../src/server.js';

function fixture(t: TestContext, fail = false) {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-runs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-b', 'main', repo], { stdio: 'pipe' });
  writeFileSync(join(repo, 'README.md'), 'Original\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'fixture'], { cwd: repo, stdio: 'pipe' });
  const executable = join(root, 'cli.mjs');
  writeFileSync(executable, readFileSync('tests/fixtures/workflow-cli.mjs'), { mode: 0o755 });
  const directory = join(root, 'workflows');
  const repositories = [{ id: 'example', name: 'Example', path: repo, baseBranch: 'main', checks: [{ name: 'Check', command: process.execPath, args: ['-e', `setTimeout(() => { console.log('checked'); process.exit(${fail ? 1 : 0}); }, 500)`], timeoutMs: 3000 }] }];
  const service = new DashboardWorkflows(repositories, directory, executable);
  const id = randomUUID(); service.prepare({ repositoryId: 'example', title: 'Update docs', requestId: id });
  const manifest = JSON.parse(readFileSync(join(directory, `${id}.json`), 'utf8')).manifestPath;
  return { root, repo, executable, directory, repositories, service, id, manifest };
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 15000;
  while (!check()) { assert.ok(Date.now() < deadline, 'Timed out'); await new Promise(r => setTimeout(r, 30)); }
}

test('dashboard start is asynchronous, durable and single-attempt, with saved builder/check/review results', async t => {
  const h = fixture(t); t.after(() => h.service.stop());
  h.service.start(h.id, { confirmRun: true }); h.service.start(h.id, { confirmRun: true });
  const other = new DashboardWorkflows(h.repositories, h.directory, h.executable);
  assert.equal(other.start(h.id, { confirmRun: true }).workflow.run?.state, 'untracked');
  await until(() => h.service.detail(h.id).workflow.run?.state === 'validating');
  await until(() => h.service.detail(h.id).workflow.run?.state === 'completed');
  const saved = other.detail(h.id);
  assert.equal(saved.builder?.validation?.status, 'passed');
  assert.equal(saved.reviewer?.review?.verdict, 'no_findings');
  assert.equal(saved.workflow.run?.state, 'completed');
  other.start(h.id, { confirmRun: true });
  assert.equal(readFileSync(join(h.root, 'calls.txt'), 'utf8'), 'builder\nreviewer\n');
  assert.equal(readFileSync(join(h.repo, 'README.md'), 'utf8'), 'Original\n');
});

test('failed checks retain results and never launch reviewer or replay', async t => {
  const h = fixture(t, true); t.after(() => h.service.stop());
  h.service.start(h.id, { confirmRun: true });
  await until(() => h.service.detail(h.id).workflow.run?.state === 'failed');
  assert.equal(h.service.detail(h.id).builder?.validation?.status, 'failed');
  assert.equal(h.service.detail(h.id).reviewer, null);
  h.service.start(h.id, { confirmRun: true });
  assert.equal(readFileSync(join(h.root, 'calls.txt'), 'utf8'), 'builder\n');
});

test('shutdown aborts owned work and restart never replays an interrupted attempt', async t => {
  const h = fixture(t);
  h.service.start(h.id, { confirmRun: true });
  await until(() => h.service.detail(h.id).workflow.run?.state === 'builder');
  await h.service.stop();
  const restarted = new DashboardWorkflows(h.repositories, h.directory, h.executable);
  assert.equal(restarted.start(h.id, { confirmRun: true }).workflow.run?.state, 'failed');
  writeFileSync(join(dirname(h.manifest), 'dashboard-run.json'), JSON.stringify({ state: 'builder', startedAt: 'saved', finishedAt: null }));
  assert.equal(restarted.start(h.id, { confirmRun: true }).workflow.run?.state, 'untracked');
});

test('HTTP run requires explicit confirmation, rejects injected options and recovers duplicate requests', async t => {
  const h = fixture(t);
  const server = createApp({ repositories: h.repositories, workflowDirectory: h.directory, codexExecutable: h.executable });
  t.after(async () => { await server.stopWorkflows(); server.closeRealtime(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/workflows/${h.id}`;
  const post = (body: unknown, origin?: string) => fetch(`${url}/run`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) });
  for (const body of [{}, { confirmRun: false }, { confirmRun: true, executable: 'bad' }]) assert.equal((await post(body)).status, 400);
  assert.equal((await post({ confirmRun: true }, 'https://foreign.invalid')).status, 403);
  assert.equal((await fetch(`${url}/run`)).status, 405);
  const replies = await Promise.all([post({ confirmRun: true }), post({ confirmRun: true })]);
  assert.deepEqual(replies.map(r => r.status), [202, 202]);
  assert.ok((await (await fetch(url)).json()).workflow.run);
});

test('preflight failure is durable even before a worker execution exists', async t => {
  const h = fixture(t);
  const broken = new DashboardWorkflows(h.repositories, h.directory, join(h.root, 'missing-cli'));
  t.after(() => broken.stop());
  broken.start(h.id, { confirmRun: true });
  await until(() => broken.detail(h.id).workflow.run?.state === 'failed');
  assert.equal(broken.detail(h.id).builder, null);
  assert.equal(h.service.start(h.id, { confirmRun: true }).workflow.run?.state, 'failed');
});

test('CLI start and result records prevent dashboard re-execution', t => {
  const h = fixture(t);
  writeFileSync(join(dirname(h.manifest), 'started.json'), '{}');
  assert.equal(h.service.start(h.id, { confirmRun: true }).workflow.run?.state, 'untracked');
  writeFileSync(join(dirname(h.manifest), 'result.json'), JSON.stringify({ status: 'completed', verdict: 'changes_requested' }));
  assert.equal(h.service.start(h.id, { confirmRun: true }).workflow.run?.verdict, 'changes_requested');
});
