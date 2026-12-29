import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export interface Workspace {
  taskId: string;
  repository: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
  path: string;
  createdAt: string;
  state: 'preparing' | 'ready' | 'failed';
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** No shell interpolation, network access, or inherited Git repository overrides. */
function git(cwd: string, args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  try {
    return execFileSync('git', args, { cwd, env, encoding: 'utf8', timeout: 30000,
      maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    throw new Error(`Git operation failed (${args[0]}); check repository access and available disk space`);
  }
}

function directory(path: string): void {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory()) throw new Error(`Expected an ordinary directory: ${path}`);
}
function present(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

function verify(workspace: Workspace, repository: string): void {
  if (workspace.state !== 'ready') throw new Error('Workspace setup was interrupted or failed; inspect its record and Git worktree list before recovery');
  if (!present(workspace.path) || lstatSync(workspace.path).isSymbolicLink()) throw new Error('Recorded workspace is missing or has been replaced');
  if (realpathSync(git(workspace.path, ['rev-parse', '--show-toplevel'])) !== realpathSync(workspace.path)) throw new Error('Recorded path is not a worktree root');
  const common = git(workspace.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (realpathSync(common) !== repository || git(workspace.path, ['symbolic-ref', '--short', 'HEAD']) !== workspace.branch) {
    throw new Error('Recorded workspace no longer matches its repository and branch');
  }
  // A workspace may contain edits and additional commits. Never reset it on reuse.
  git(workspace.path, ['merge-base', '--is-ancestor', workspace.baseCommit, 'HEAD']);
}

/** Prepare one durable, reusable workspace for a task. Never reset or delete existing work. */
export function prepareWorkspace(options: { repoPath: string; taskId: string; baseBranch?: string }): Workspace {
  if (!uuid.test(options.taskId)) throw new Error('Task ID must be a UUID');
  const taskId = options.taskId.toLowerCase();
  const source = realpathSync(resolve(options.repoPath));
  if (git(source, ['rev-parse', '--is-bare-repository']) !== 'false') throw new Error('A non-bare repository is required');
  const repository = realpathSync(git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  // The first worktree is the primary checkout, even when invoked from a linked worktree.
  const primary = git(source, ['worktree', 'list', '--porcelain', '-z']).split('\0')[0];
  if (!primary?.startsWith('worktree ')) throw new Error('Cannot locate the primary checkout');
  const root = realpathSync(primary.slice('worktree '.length));
  const baseBranch = options.baseBranch ?? 'main';
  if (baseBranch.startsWith('-')) throw new Error('Invalid base branch');
  git(source, ['check-ref-format', `refs/heads/${baseBranch}`]);
  const branch = `codex/task-${taskId}`;
  const worktreeRoot = join(dirname(root), `${basename(root)}-agent-hub-worktrees`);
  const path = join(worktreeRoot, taskId);
  const metadataRoot = join(repository, 'agent-hub-workspaces');
  directory(metadataRoot);
  const record = join(metadataRoot, `${taskId}.json`);
  const lock = join(metadataRoot, `${taskId}.lock`);
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch { throw new Error('Workspace setup is already running or an interrupted setup left a lock; inspect before removing it'); }
  try {
    if (present(record)) {
      if (lstatSync(record).isSymbolicLink()) throw new Error('Workspace record must not be a symlink');
      const saved = JSON.parse(readFileSync(record, 'utf8')) as Workspace;
      if (saved.taskId !== taskId || saved.repository !== repository || saved.branch !== branch || saved.path !== path || saved.baseBranch !== baseBranch ||
          typeof saved.baseCommit !== 'string' || !/^[0-9a-f]{40,64}$/.test(saved.baseCommit)) {
        throw new Error('Workspace record does not match the requested task, repository, or base branch');
      }
      verify(saved, repository);
      return saved;
    }
    // Resolve the local branch to an immutable commit before creating anything.
    const baseCommit = git(source, ['rev-parse', '--verify', `refs/heads/${baseBranch}^{commit}`]);
    if (git(source, ['for-each-ref', '--format=%(refname)', `refs/heads/${branch}`])) throw new Error('Task branch already exists without a matching workspace record');
    directory(worktreeRoot);
    if (present(path)) throw new Error('Workspace path already exists; refusing to overwrite it');
    const workspace: Workspace = { taskId, repository, branch, baseBranch, baseCommit, path,
      createdAt: new Date().toISOString(), state: 'preparing' };
    writeFileSync(record, JSON.stringify(workspace, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    const save = (): void => {
      const temporary = join(lock, 'record.json');
      writeFileSync(temporary, JSON.stringify(workspace, null, 2) + '\n', { mode: 0o600 });
      renameSync(temporary, record);
    };
    try {
      git(source, ['-c', `core.hooksPath=${lock}`, 'worktree', 'add', '--no-track', '-b', branch, path, baseCommit]);
      workspace.state = 'ready';
      verify(workspace, repository);
      save();
      return workspace;
    } catch (error) {
      workspace.state = 'failed';
      save();
      throw error;
    }
  } finally {
    // Remove only our empty lock; branches, files, and recovery records are retained.
    rmdirSync(lock);
  }
}
