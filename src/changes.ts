import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type { Workspace } from './workspaces.js';

export interface Changes {
  branch: string;
  baseCommit: string;
  patch: string;
  truncated: boolean;
}
const limit = 32768;

export function parseChanges(value: unknown): Changes {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected changes object');
  const item = value as Record<string, unknown>;
  if (Object.keys(item).some((key) => !['branch', 'baseCommit', 'patch', 'truncated'].includes(key)) ||
      typeof item.branch !== 'string' || !item.branch.trim() || Buffer.byteLength(item.branch) > 256 ||
      typeof item.baseCommit !== 'string' || !/^[0-9a-f]{40,64}$/.test(item.baseCommit) ||
      typeof item.patch !== 'string' || Buffer.byteLength(item.patch) > limit || typeof item.truncated !== 'boolean') {
    throw new Error('Invalid change snapshot');
  }
  return { branch: item.branch, baseCommit: item.baseCommit, patch: item.patch, truncated: item.truncated };
}

/** A bounded review preview, not an apply-ready patch. Never follows untracked symlinks. */
export function captureChanges(workspace: Workspace): Changes {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const git = (args: string[], maxBuffer = 65536): string => execFileSync('git', args, {
    cwd: workspace.path, env, encoding: 'utf8', timeout: 15000, maxBuffer, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const root = realpathSync(workspace.path);
  if (lstatSync(workspace.path).isSymbolicLink() ||
      realpathSync(git(['rev-parse', '--show-toplevel']).trim()) !== root ||
      realpathSync(git(['rev-parse', '--path-format=absolute', '--git-common-dir']).trim()) !== workspace.repository ||
      git(['symbolic-ref', '--short', 'HEAD']).trim() !== workspace.branch) {
    throw new Error('Workspace identity changed');
  }
  let patch = '';
  let truncated = false;
  const append = (text: string): void => {
    const remaining = limit - Buffer.byteLength(patch);
    if (Buffer.byteLength(text) <= remaining) patch += text;
    else {
      patch += Buffer.from(text).subarray(0, Math.max(0, remaining - 3)).toString('utf8');
      truncated = true;
    }
  };
  try { append(git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', workspace.baseCommit, '--'])); }
  catch (error) {
    const failure = error as { code?: string; stdout?: string };
    if (failure.code !== 'ENOBUFS' || typeof failure.stdout !== 'string') throw error;
    append(failure.stdout); truncated = true;
  }
  if (!truncated) {
    let files: string[];
    try { files = git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean); }
    catch { append('\n[Untracked file list unavailable]\n'); files = []; truncated = true; }
    if (files.length > 100) truncated = true;
    for (const path of files.slice(0, 100)) {
      if (Buffer.byteLength(patch) >= limit - 128) { truncated = true; break; }
      const target = join(root, path);
      const safePath = JSON.stringify(path);
      if (!lstatSync(target).isFile() || lstatSync(target).isSymbolicLink()) {
        append(`\n[Untracked non-regular file omitted: ${safePath}]\n`); truncated = true; continue;
      }
      const resolved = relative(root, realpathSync(target));
      if (resolved === '..' || resolved.startsWith('../') || isAbsolute(resolved)) throw new Error('File escaped worktree');
      const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
      let content: Buffer;
      try {
        if (!fstatSync(fd).isFile()) throw new Error('File is not regular');
        const buffer = Buffer.alloc(limit + 1);
        content = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
      } finally { closeSync(fd); }
      if (content.includes(0)) {
        append(`\n[Untracked binary file omitted: ${safePath}]\n`); truncated = true; continue;
      }
      if (content.length > limit) truncated = true;
      const text = content.toString('utf8');
      append(`\ndiff --git ${safePath} ${safePath}\nnew untracked file\n--- /dev/null\n+++ ${safePath}\n` +
        (text ? text.split('\n').map((line) => `+${line}`).join('\n') + '\n' : '[empty file]\n'));
    }
  }
  return { branch: workspace.branch, baseCommit: workspace.baseCommit, patch, truncated };
}
