import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Workspace } from './workspaces.js';
import { captureChanges, type Changes } from './changes.js';

interface FileEdit { path: string; content: Buffer | null; mode: number }

/** Reject symlinks and metadata paths in every component, including missing destinations. */
function safePath(root: string, path: string): string {
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git') || path.includes('\\')) {
    throw new Error('Revision contains an unsupported path');
  }
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) {
        throw new Error('Revision supports ordinary files only');
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return current;
}

/** Copy complete, reviewed text edits; never apply the bounded display patch as a Git patch. */
export function collectRevision(workspace: Workspace, saved: Changes): FileEdit[] {
  if (saved.truncated || !saved.patch.trim() || JSON.stringify(captureChanges(workspace)) !== JSON.stringify(saved)) {
    throw new Error('Builder workspace changed or its saved diff is incomplete; inspect it before revising');
  }
  const git = (args: string[]) => execFileSync('git', args, { cwd: workspace.path, encoding: 'utf8',
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    timeout: 15000, maxBuffer: 65536, stdio: 'pipe' });
  if (git(['rev-parse', 'HEAD']).trim() !== workspace.baseCommit || git(['diff', '--cached', '--name-only']).trim()) {
    throw new Error('Builder Git state changed; inspect it before revising');
  }
  const paths = new Set([...git(['diff', '--no-renames', '--name-only', '-z', workspace.baseCommit, '--']).split('\0'),
    ...git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0')].filter(Boolean));
  if (paths.size > 100) throw new Error('Revision exceeds 100 files');
  let bytes = 0;
  const edits: FileEdit[] = [];
  for (const path of paths) {
    const source = safePath(workspace.path, path);
    try {
      const stat = lstatSync(source);
      bytes += stat.size;
      if (bytes > 4 * 1024 * 1024) throw new Error('Revision exceeds 4 MiB');
      const content = readFileSync(source);
      if (content.includes(0)) throw new Error('Binary revisions require manual handling');
      edits.push({ path, content, mode: stat.mode & 0o777 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      edits.push({ path, content: null, mode: 0 });
    }
  }
  if (JSON.stringify(captureChanges(workspace)) !== JSON.stringify(saved)) throw new Error('Builder changed while copying revision');
  return edits;
}

export function seedRevision(workspace: Workspace, edits: FileEdit[], saved: Changes): Changes {
  // Validate all paths before mutating anything; partial failures retain the new worktree.
  const paths = edits.map(edit => safePath(workspace.path, edit.path));
  edits.forEach((edit, index) => {
    const target = paths[index]!;
    if (edit.content === null) { unlinkSync(target); return; }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, edit.content); chmodSync(target, edit.mode);
  });
  const changes = captureChanges(workspace);
  if (changes.baseCommit !== saved.baseCommit || changes.patch !== saved.patch || changes.truncated) {
    throw new Error('Copied revision does not match reviewed changes; inspect retained worktree');
  }
  return changes;
}
