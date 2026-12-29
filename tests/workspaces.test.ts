import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { prepareWorkspace } from '../src/workspaces.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function repository(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hub-workspaces-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repository with spaces');
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test Worker');
  git(repo, 'config', 'user.email', 'worker@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'file.txt'), 'original\n');
  git(repo, 'add', 'file.txt');
  git(repo, 'commit', '-m', 'Initial');
  return { repo, root, taskId: randomUUID() };
}
function snapshot(repo: string) {
  return {
    head: git(repo, 'rev-parse', 'HEAD'), branch: git(repo, 'symbolic-ref', '--short', 'HEAD'),
    status: git(repo, 'status', '--porcelain=v1', '-uall'),
    staged: git(repo, 'diff', '--cached'), unstaged: git(repo, 'diff'),
  };
}

test('creates an isolated branch from a pinned base while preserving dirty main checkout and index', (t) => {
  const h = repository(t);
  writeFileSync(join(h.repo, 'file.txt'), 'staged\n');
  git(h.repo, 'add', 'file.txt');
  writeFileSync(join(h.repo, 'file.txt'), 'unstaged\n');
  writeFileSync(join(h.repo, 'untracked.txt'), 'keep me');
  const before = snapshot(h.repo);
  const workspace = prepareWorkspace({ repoPath: h.repo, taskId: h.taskId });
  assert.equal(workspace.state, 'ready');
  assert.equal(workspace.baseCommit, before.head);
  assert.equal(workspace.branch, `codex/task-${h.taskId}`);
  assert.equal(git(workspace.path, 'branch', '--show-current'), workspace.branch);
  assert.equal(readFileSync(join(workspace.path, 'file.txt'), 'utf8'), 'original\n');
  assert.equal(existsSync(join(workspace.path, 'untracked.txt')), false);
  writeFileSync(join(workspace.path, 'file.txt'), 'isolated edit');
  assert.deepEqual(snapshot(h.repo), before);
  assert.equal(readFileSync(join(h.repo, 'file.txt'), 'utf8'), 'unstaged\n');
  assert.equal(readFileSync(join(h.repo, 'untracked.txt'), 'utf8'), 'keep me');
});

test('repeated preparation preserves workspace edits and commits even after main advances', (t) => {
  const h = repository(t);
  const first = prepareWorkspace({ repoPath: h.repo, taskId: h.taskId });
  writeFileSync(join(first.path, 'file.txt'), 'workspace commit');
  git(first.path, 'add', 'file.txt');
  git(first.path, 'commit', '-m', 'Workspace change');
  writeFileSync(join(first.path, 'local.txt'), 'keep this');
  writeFileSync(join(h.repo, 'main.txt'), 'main advances');
  git(h.repo, 'add', 'main.txt');
  git(h.repo, 'commit', '-m', 'Advance main');
  const before = snapshot(first.path);
  assert.deepEqual(prepareWorkspace({ repoPath: h.repo, taskId: h.taskId }), first);
  assert.deepEqual(snapshot(first.path), before);
  assert.equal(existsSync(join(first.path, 'main.txt')), false);
  assert.equal(readFileSync(join(first.path, 'local.txt'), 'utf8'), 'keep this');
});

test('different tasks receive different branches and linked-worktree calls reuse the same record', (t) => {
  const h = repository(t);
  const first = prepareWorkspace({ repoPath: h.repo, taskId: h.taskId });
  const second = prepareWorkspace({ repoPath: first.path, taskId: randomUUID() });
  assert.notEqual(first.branch, second.branch);
  assert.notEqual(first.path, second.path);
  assert.deepEqual(prepareWorkspace({ repoPath: second.path, taskId: h.taskId }), first);
});

test('refuses existing branches and directories without overwriting their contents', (t) => {
  const h = repository(t);
  git(h.repo, 'branch', `codex/task-${h.taskId}`);
  assert.throws(() => prepareWorkspace({ repoPath: h.repo, taskId: h.taskId }), /branch already exists/);
  const other = randomUUID();
  const path = join(h.root, 'repository with spaces-agent-hub-worktrees', other);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'keep.txt'), 'existing');
  assert.throws(() => prepareWorkspace({ repoPath: h.repo, taskId: other }), /path already exists/);
  assert.equal(readFileSync(join(path, 'keep.txt'), 'utf8'), 'existing');
});

test('invalid IDs, missing base branches, bare repositories and malformed options fail', (t) => {
  const h = repository(t);
  const before = snapshot(h.repo);
  for (const taskId of ['../escape', '--force', 'not-a-uuid']) assert.throws(() => prepareWorkspace({ repoPath: h.repo, taskId }), /UUID/);
  for (const baseBranch of ['missing', '--force', 'main~1']) assert.throws(() => prepareWorkspace({ repoPath: h.repo, taskId: h.taskId, baseBranch }));
  const bare = join(h.root, 'bare.git');
  git(h.root, 'init', '--bare', bare);
  assert.throws(() => prepareWorkspace({ repoPath: bare, taskId: h.taskId }), /non-bare/);
  assert.deepEqual(snapshot(h.repo), before);
});

test('refuses symlink workspace roots, tampered records, and missing or switched worktrees', (t) => {
  const h = repository(t);
  const root = join(h.root, 'repository with spaces-agent-hub-worktrees');
  const target = join(h.root, 'unrelated');
  mkdirSync(target);
  symlinkSync(target, root);
  assert.throws(() => prepareWorkspace({ repoPath: h.repo, taskId: h.taskId }), /ordinary directory/);
  rmSync(root);
  const workspace = prepareWorkspace({ repoPath: h.repo, taskId: h.taskId });
  const record = join(h.repo, '.git', 'agent-hub-workspaces', `${h.taskId}.json`);
  writeFileSync(record, JSON.stringify({ ...workspace, path: target }));
  assert.throws(() => prepareWorkspace({ repoPath: h.repo, taskId: h.taskId }), /record does not match/);
  writeFileSync(record, JSON.stringify(workspace));
  git(workspace.path, 'checkout', '--detach');
  assert.throws(() => prepareWorkspace({ repoPath: h.repo, taskId: h.taskId }));
  git(h.repo, 'worktree', 'remove', workspace.path);
  assert.throws(() => prepareWorkspace({ repoPath: h.repo, taskId: h.taskId }), /missing/);
});

test('an interrupted setup lock blocks recreation and never deletes the existing lock', (t) => {
  const h = repository(t);
  const lock = join(h.repo, '.git', 'agent-hub-workspaces', `${h.taskId}.lock`);
  mkdirSync(lock, { recursive: true });
  assert.throws(() => prepareWorkspace({ repoPath: h.repo, taskId: h.taskId }), /already running/);
  assert.equal(existsSync(lock), true);
});

test('workspace creation disables checkout hooks', (t) => {
  const h = repository(t);
  const marker = join(h.root, 'hook-ran');
  writeFileSync(join(h.repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\nprintf hook > '${marker}'\n`, { mode: 0o755 });
  prepareWorkspace({ repoPath: h.repo, taskId: h.taskId });
  assert.equal(existsSync(marker), false);
});

test('CLI accepts paths with spaces and persists metadata for subsequent processes', (t) => {
  const h = repository(t);
  const cli = resolve('dist/src/workspace-cli.js');
  const args = [cli, '--task', h.taskId, '--repo', h.repo];
  const first = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }));
  const second = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }));
  assert.deepEqual(second, first);
  assert.throws(() => execFileSync(process.execPath, [cli, '--task', h.taskId, '--task', h.taskId], { stdio: 'pipe' }));
});

test('concurrent CLI requests produce one workspace without clobbering each other', async (t) => {
  const h = repository(t);
  const cli = resolve('dist/src/workspace-cli.js');
  const invoke = () => new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, '--repo', h.repo, '--task', h.taskId], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('close', resolve);
  });
  const results = await Promise.all([invoke(), invoke()]);
  assert.ok(results.includes(0));
  assert.ok(results.every((code) => code === 0 || code === 1));
  const workspace = prepareWorkspace({ repoPath: h.repo, taskId: h.taskId });
  assert.equal(git(workspace.path, 'branch', '--show-current'), workspace.branch);
  assert.equal(git(h.repo, 'worktree', 'list', '--porcelain').split('worktree ').length - 1, 2);
});

test('custom local base is pinned and cannot be changed on reuse', (t) => {
  const h = repository(t);
  git(h.repo, 'checkout', '-b', 'release/example');
  writeFileSync(join(h.repo, 'release.txt'), 'release content');
  git(h.repo, 'add', 'release.txt');
  git(h.repo, 'commit', '-m', 'Release base');
  const commit = git(h.repo, 'rev-parse', 'HEAD');
  git(h.repo, 'checkout', 'main');
  const workspace = prepareWorkspace({ repoPath: h.repo, taskId: h.taskId, baseBranch: 'release/example' });
  assert.equal(workspace.baseCommit, commit);
  assert.equal(readFileSync(join(workspace.path, 'release.txt'), 'utf8'), 'release content');
  assert.throws(() => prepareWorkspace({ repoPath: h.repo, taskId: h.taskId }), /record does not match/);
});

test('checkout failure preserves recovery metadata and leaves the primary checkout unchanged', (t) => {
  const h = repository(t);
  writeFileSync(join(h.repo, '.gitattributes'), '*.txt filter=fail\n');
  git(h.repo, 'add', '.gitattributes');
  git(h.repo, 'commit', '-m', 'Attributes');
  git(h.repo, 'config', 'filter.fail.clean', 'cat');
  git(h.repo, 'config', 'filter.fail.smudge', 'false');
  git(h.repo, 'config', 'filter.fail.required', 'true');
  const before = snapshot(h.repo);
  assert.throws(() => prepareWorkspace({ repoPath: h.repo, taskId: h.taskId }), /Git operation failed/);
  const record = join(h.repo, '.git', 'agent-hub-workspaces', `${h.taskId}.json`);
  assert.equal(JSON.parse(readFileSync(record, 'utf8')).state, 'failed');
  assert.throws(() => prepareWorkspace({ repoPath: h.repo, taskId: h.taskId }), /interrupted or failed/);
  assert.deepEqual(snapshot(h.repo), before);
});
