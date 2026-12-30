import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { captureChanges, parseChanges } from '../src/changes.js';
import { prepareWorkspace } from '../src/workspaces.js';
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hub-changes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'); mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', encoding: 'utf8' });
  git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid'); git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'file.txt'), 'before\n'); writeFileSync(join(repo, 'removed.txt'), 'remove me\n');
  writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n');
  git('add', '.'); git('commit', '-m', 'Initial');
  return { root, repo, git, workspace: prepareWorkspace({ repoPath: repo, taskId: randomUUID() }) };
}
test('snapshots modified, deleted and new files without staging or invoking external diff drivers', (t) => {
  const h = fixture(t);
  writeFileSync(join(h.workspace.path, 'file.txt'), 'after\n');
  rmSync(join(h.workspace.path, 'removed.txt'));
  writeFileSync(join(h.workspace.path, 'new name.txt'), 'new content\n');
  writeFileSync(join(h.workspace.path, 'ignored.txt'), 'not captured');
  const hook = join(h.root, 'diff-hook');
  writeFileSync(hook, `#!/bin/sh\ntouch '${join(h.root, 'hook-ran')}'\n`, { mode: 0o755 });
  h.git('config', 'diff.external', hook);
  const changes = captureChanges(h.workspace);
  assert.match(changes.patch, /-before/); assert.match(changes.patch, /\+after/);
  assert.match(changes.patch, /-remove me/); assert.match(changes.patch, /\+new content/);
  assert.ok(!changes.patch.includes('not captured'));
  assert.equal(changes.truncated, false);
  assert.equal(existsSync(join(h.root, 'hook-ran')), false);
  assert.deepEqual(parseChanges(changes), changes);
  assert.equal(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: h.workspace.path, encoding: 'utf8' }), '');
});
test('large tracked changes produce a bounded explicit incomplete preview', (t) => {
  const h = fixture(t);
  writeFileSync(join(h.workspace.path, 'file.txt'), 'x'.repeat(200000));
  const changes = captureChanges(h.workspace);
  assert.equal(changes.truncated, true);
  assert.ok(Buffer.byteLength(changes.patch) <= 32768);
});
test('untracked symlinks and binary files are omitted without reading external content', (t) => {
  const h = fixture(t);
  const outside = join(h.root, 'secret'); writeFileSync(outside, 'OUTSIDE_SECRET');
  symlinkSync(outside, join(h.workspace.path, 'link'));
  writeFileSync(join(h.workspace.path, 'binary'), Buffer.from([0, 1, 2]));
  const changes = captureChanges(h.workspace);
  assert.equal(changes.truncated, true);
  assert.match(changes.patch, /omitted/);
  assert.ok(!changes.patch.includes('OUTSIDE_SECRET'));
});
test('no-change snapshots are empty and malformed snapshots are rejected', (t) => {
  const h = fixture(t);
  const changes = captureChanges(h.workspace);
  assert.equal(changes.patch, ''); assert.equal(changes.truncated, false);
  for (const invalid of [null, {}, { ...changes, filePath: '/etc/passwd' }, { ...changes, baseCommit: 'bad' },
    { ...changes, patch: 'x'.repeat(32769) }, { ...changes, truncated: 'false' }]) assert.throws(() => parseChanges(invalid));
});

test('a switched worktree is not mislabeled as the task branch', (t) => {
  const h = fixture(t);
  execFileSync('git', ['checkout', '--detach'], { cwd: h.workspace.path, stdio: 'pipe' });
  assert.throws(() => captureChanges(h.workspace));
});
