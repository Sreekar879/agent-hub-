import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { captureChanges } from '../src/changes.js';
import { collectRevision } from '../src/revision-workspace.js';
import { prepareWorkspace } from '../src/workspaces.js';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'revision-files-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-b', 'main', repo], { stdio: 'pipe' });
  writeFileSync(join(repo, 'file.txt'), 'original\n');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'fixture'], { cwd: repo, stdio: 'pipe' });
  return prepareWorkspace({ repoPath: repo, taskId: randomUUID() });
}

test('revision refuses symlinks and binary contents even when the display diff fits', t => {
  const workspace = fixture(t);
  const file = join(workspace.path, 'file.txt');
  unlinkSync(file);
  symlinkSync('/nonexistent-external-file', file);
  assert.throws(() => collectRevision(workspace, captureChanges(workspace)), /ordinary files/);
  unlinkSync(file);
  writeFileSync(file, Buffer.from([0, 1, 2, 3]));
  assert.throws(() => collectRevision(workspace, captureChanges(workspace)), /Binary revisions/);
});

test('revision refuses truncated saved evidence instead of copying partially reviewed content', t => {
  const workspace = fixture(t);
  writeFileSync(join(workspace.path, 'file.txt'), 'changed line\n'.repeat(5000));
  const changes = captureChanges(workspace);
  assert.equal(changes.truncated, true);
  assert.throws(() => collectRevision(workspace, changes), /incomplete/);
});
