import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server.js';
import { DashboardWorkflows, readRepositories, type RepositoryConfig } from '../src/dashboard-workflows.js';
import { Storage } from '../src/storage.js';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-workflows-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-b', 'main', repo], { stdio: 'pipe' });
  writeFileSync(join(repo, 'README.md'), 'Original\n');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'fixture'], { cwd: repo, stdio: 'pipe' });
  const repositories: RepositoryConfig[] = [{ id: 'example', name: 'Example', path: repo, baseBranch: 'main', checks: [{ name: 'Check', command: process.execPath, args: ['-e', 'process.exit(99)'], timeoutMs: 1000 }] }];
  return { root, repo, repositories, directory: join(root, 'workflows') };
}
async function start(t: TestContext, repositories: RepositoryConfig[], directory: string) {
  const server = createApp({ repositories, workflowDirectory: directory });
  t.after(async () => { server.closeRealtime(); const closed = new Promise<void>(done => server.close(() => done())); server.closeAllConnections(); await closed; });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('configured repository API prepares durable isolated tasks without executing checks or agents', async t => {
  const h = fixture(t); const url = await start(t, h.repositories, h.directory);
  const catalog = await (await fetch(`${url}/repositories`)).json();
  assert.deepEqual(catalog.repositories, [{ id: 'example', name: 'Example', baseBranch: 'main', checks: ['Check'] }]);
  writeFileSync(join(h.repo, 'README.md'), 'Uncommitted work');
  const body = { repositoryId: 'example', title: '<img src=x> Fix docs', requestId: randomUUID() };
  const submit = () => fetch(`${url}/workflows`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify(body) });
  const responses = await Promise.all([submit(), submit()]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 201]);
  const saved = await responses[0]!.json();
  assert.equal(saved.workflow.state, 'prepared'); assert.equal(saved.workflow.manifestPath, undefined);
  assert.equal(new DashboardWorkflows(h.repositories, h.directory).list().length, 1);
  assert.equal(new DashboardWorkflows([], h.directory).prepare(body).created, false);
  const entry = JSON.parse(readFileSync(join(h.directory, `${body.requestId}.json`), 'utf8'));
  const manifest = JSON.parse(readFileSync(entry.manifestPath, 'utf8'));
  assert.equal(readFileSync(join(manifest.workspacePath, 'README.md'), 'utf8'), 'Original\n');
  assert.equal(readFileSync(join(h.repo, 'README.md'), 'utf8'), 'Uncommitted work');
  const db = new Storage(join(dirname(entry.manifestPath), 'hub.sqlite'));
  try {
    assert.equal(db.tasks().length, 2); assert.ok(db.tasks().every(task => task.status === 'pending'));
    assert.equal(db.task(manifest.reviewTaskId)?.dependsOnTaskId, manifest.builderTaskId);
    assert.equal(db.executions(manifest.builderTaskId).length, 0);
  } finally { db.close(); }
  const conflict = await fetch(`${url}/workflows`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, title: 'Different' }) });
  assert.equal(conflict.status, 409);
});

test('workflow endpoints reject unconfigured paths, invalid requests, and foreign origins', async t => {
  const h = fixture(t); const url = await start(t, h.repositories, h.directory);
  const body = { repositoryId: 'example', title: 'Fix docs', requestId: randomUUID() };
  for (const invalid of [{ ...body, path: h.repo }, { ...body, checks: [] }, { ...body, repositoryId: '../repo' }, { ...body, title: ' ' }, { ...body, requestId: '../oops' }]) {
    const response = await fetch(`${url}/workflows`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(invalid) });
    assert.equal(response.status, 400);
  }
  const foreign = await fetch(`${url}/workflows`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' }, body: JSON.stringify(body) });
  assert.equal(foreign.status, 403);
  const foreignHost = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(`${url}/repositories`, { headers: { Host: 'evil.example' } }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject); request.end();
  });
  assert.equal(foreignHost, 403);
  assert.equal((await fetch(`${url}/workflows`, { method: 'DELETE' })).status, 405);
  assert.equal(await (await fetch(`${url}/workflows`, { method: 'HEAD' })).text(), '');
  assert.deepEqual((await (await fetch(`${url}/workflows`)).json()).workflows, []);
});

test('failed preparation remains visible and cannot be repeated with the same request ID', t => {
  const h = fixture(t); h.repositories[0]!.baseBranch = 'missing';
  const service = new DashboardWorkflows(h.repositories, h.directory);
  const body = { repositoryId: 'example', title: 'Fix', requestId: randomUUID() };
  assert.throws(() => service.prepare(body), /Preparation failed/);
  assert.equal(service.list()[0]?.state, 'failed');
  assert.equal(service.prepare(body).workflow.state, 'failed');
});

test('repository configuration resolves relative paths and rejects duplicate IDs and arbitrary fields', t => {
  const h = fixture(t); const file = join(h.root, 'repositories.json');
  writeFileSync(file, JSON.stringify([{ ...h.repositories[0], path: './repo' }]));
  assert.equal(readRepositories(file)[0]?.path, h.repo);
  writeFileSync(file, JSON.stringify([h.repositories[0], h.repositories[0]]));
  assert.throws(() => readRepositories(file), /duplicate/);
  writeFileSync(file, JSON.stringify([{ ...h.repositories[0], command: 'arbitrary' }]));
  assert.throws(() => readRepositories(file), /Invalid/);
  assert.deepEqual(readRepositories(), []);
});
