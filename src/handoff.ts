import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareWorkspace, type Workspace } from './workspaces.js';
import { parseValidation, type ValidationReport } from './validation.js';
import { runValidation } from './validation-runner.js';

export interface Handoff {
  id: string;
  workspace: Workspace;
  github: string;
  title: string;
  tree: string;
  validation: ValidationReport;
  createdAt: string;
  approvedAt: string | null;
  commit: string | null;
  pullRequest: string | null;
}
export interface Publisher {
  preflight(): Promise<void>;
  tip(branch: string): Promise<string | null>;
  push(commit: string, branch: string): Promise<void>;
  findPullRequest(branch: string, base: string): Promise<string | null>;
  createPullRequest(branch: string, base: string, title: string, body: string): Promise<string>;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const repositoryName = /^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+$/;
function git(cwd: string, args: string[], index?: string, input?: string, raw = false): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  if (index) env.GIT_INDEX_FILE = index;
  const output = execFileSync('git', args, { cwd, env, input, encoding: 'utf8', timeout: 60000,
    maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  return raw ? output : output.trimEnd();
}
function root(repo: string): string {
  return realpathSync(git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
}
function recordPath(workspace: Workspace, id: string): string {
  if (!uuid.test(id)) throw new Error('Invalid approval ID');
  return join(workspace.repository, 'agent-hub-workspaces', `${workspace.taskId}.handoff-${id}.json`);
}
function save(record: Handoff): void {
  const path = recordPath(record.workspace, record.id);
  writeFileSync(path + '.tmp', JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(path + '.tmp', path);
}
async function locked<T>(workspace: Workspace, action: (lock: string) => Promise<T>): Promise<T> {
  const path = join(workspace.repository, 'agent-hub-workspaces', `${workspace.taskId}.handoff-lock`);
  try { mkdirSync(path, { mode: 0o700 }); }
  catch { throw new Error('Handoff already running or interrupted; inspect the handoff lock before recovery'); }
  try { return await action(path); }
  finally { rmSync(path, { recursive: true }); }
}
function verify(workspace: Workspace, commit: string | null): void {
  prepareWorkspace({ repoPath: workspace.path, taskId: workspace.taskId, baseBranch: workspace.baseBranch });
  const head = git(workspace.path, ['rev-parse', 'HEAD']);
  if (head !== workspace.baseCommit && head !== commit) throw new Error('Task branch changed since review');
  if (git(workspace.path, ['diff', '--cached', '--name-only'])) {
    // Recover an interruption between our ref update and index synchronization only.
    const recovering = commit && head === commit &&
      git(workspace.path, ['write-tree']) === git(workspace.path, ['rev-parse', `${workspace.baseCommit}^{tree}`]);
    if (!recovering) throw new Error('Unreviewed staged changes; unstage them before handoff');
  }
}
// A private index captures complete Git content, including new files, without staging the worktree.
function snapshot(workspace: Workspace, lock: string): string {
  const index = join(lock, 'index');
  try {
    git(workspace.path, ['read-tree', workspace.baseCommit], index);
    git(workspace.path, ['add', '--all', '--', '.'], index);
    if (git(workspace.path, ['ls-files', '--stage'], index).split('\n').some((line) => line.startsWith('160000 '))) {
      throw new Error('Submodules and embedded repositories require manual handoff');
    }
    return git(workspace.path, ['write-tree'], index);
  } finally { rmSync(index, { force: true }); }
}
export async function reviewHandoff(options: { repo: string; taskId: string; github: string; title: string; base?: string },
  signal: AbortSignal = new AbortController().signal): Promise<{ record: Handoff; reviewFile: string; diffFile: string }> {
  if (!repositoryName.test(options.github)) throw new Error('GitHub repository must be owner/name');
  if (!options.title.trim() || options.title.length > 200 || /[\r\n\0]/.test(options.title)) throw new Error('Title must be one nonblank line of at most 200 characters');
  if (!uuid.test(options.taskId)) throw new Error('Task ID must be a UUID');
  // Require an existing coding run; review never creates a new workspace for an arbitrary task.
  const run = JSON.parse(readFileSync(join(root(options.repo), 'agent-hub-workspaces', `${options.taskId}.run.json`), 'utf8'));
  if (run.taskId !== options.taskId || run.status !== 'completed') throw new Error('A completed coding run is required');
  const prior = parseValidation(run.validation);
  if (prior.status !== 'passed') throw new Error('Passing configured validation is required before handoff');
  const workspace = prepareWorkspace({ repoPath: options.repo, taskId: options.taskId, baseBranch: options.base ?? 'main' });
  return locked(workspace, async (lock) => {
    verify(workspace, null);
    const tree = snapshot(workspace, lock);
    if (tree === git(workspace.path, ['rev-parse', `${workspace.baseCommit}^{tree}`])) throw new Error('No changes to publish');
    const validation = await runValidation(prior.checks, workspace.path, signal);
    if (validation.status !== 'passed' || signal.aborted) throw new Error('Review validation failed; no approval created');
    verify(workspace, null);
    if (snapshot(workspace, lock) !== tree) throw new Error('Files changed during validation; review again');
    const record: Handoff = { id: randomUUID(), workspace, github: options.github, title: options.title, tree,
      validation, createdAt: new Date().toISOString(), approvedAt: null, commit: null, pullRequest: null };
    const reviewFile = recordPath(workspace, record.id);
    const diffFile = reviewFile.replace(/\.json$/, '.patch');
    const patch = git(workspace.path, ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', workspace.baseCommit, tree, '--'], undefined, undefined, true);
    writeFileSync(diffFile, patch, { flag: 'wx', mode: 0o600 });
    save(record);
    return { record, reviewFile, diffFile };
  });
}
export async function publishHandoff(options: { repo: string; taskId: string; approval: string; base?: string },
  makePublisher: (record: Handoff) => Publisher = githubPublisher): Promise<Handoff> {
  if (!uuid.test(options.taskId) || !uuid.test(options.approval)) throw new Error('Task and approval IDs must be UUIDs');
  // Check approval existence before workspace preparation can create any artifacts.
  readFileSync(join(root(options.repo), 'agent-hub-workspaces', `${options.taskId}.handoff-${options.approval}.json`));
  const workspace = prepareWorkspace({ repoPath: options.repo, taskId: options.taskId, baseBranch: options.base ?? 'main' });
  return locked(workspace, async (lock) => {
    const record = JSON.parse(readFileSync(recordPath(workspace, options.approval), 'utf8')) as Handoff;
    if (record.id !== options.approval || JSON.stringify(record.workspace) !== JSON.stringify(workspace) ||
        !repositoryName.test(record.github) || !/^[0-9a-f]{40,64}$/.test(record.tree) ||
        parseValidation(record.validation).status !== 'passed') throw new Error('Invalid handoff record');
    if (record.commit && (!/^[0-9a-f]{40,64}$/.test(record.commit) ||
        git(workspace.path, ['rev-parse', `${record.commit}^{tree}`]) !== record.tree ||
        git(workspace.path, ['rev-list', '--parents', '-n', '1', record.commit]) !== `${record.commit} ${workspace.baseCommit}`)) {
      throw new Error('Saved commit does not match the approved tree and base');
    }
    if (record.pullRequest) return record;
    verify(workspace, record.commit);
    if (snapshot(workspace, lock) !== record.tree) throw new Error('Files changed since review; create and approve a new review');
    const publisher = makePublisher(record);
    await publisher.preflight();
    const tip = await publisher.tip(workspace.branch);
    if (tip && tip !== record.commit) throw new Error('Remote task branch already exists with different content');
    record.approvedAt ??= new Date().toISOString();
    if (!record.commit) {
      // Create a commit from the exact reviewed tree. Hooks cannot add unreviewed changes.
      record.commit = git(workspace.path, ['-c', 'commit.gpgsign=false', 'commit-tree', record.tree, '-p', workspace.baseCommit], undefined, record.title + '\n');
      save(record); // Durable before the branch update, so retries reuse the same commit.
    }
    // Recheck after network preflight, including retries of an already-created commit.
    verify(workspace, record.commit);
    if (snapshot(workspace, lock) !== record.tree) throw new Error('Files changed during handoff; publication stopped');
    const head = git(workspace.path, ['rev-parse', 'HEAD']);
    if (head === workspace.baseCommit) {
      git(workspace.path, ['-c', `core.hooksPath=${lock}`, 'update-ref', `refs/heads/${workspace.branch}`, record.commit, workspace.baseCommit]);
    }
    // Only synchronize the task index, including recovery after an interrupted ref update.
    git(workspace.path, ['read-tree', record.commit]);
    if (!tip) await publisher.push(record.commit, workspace.branch);
    record.pullRequest = await publisher.findPullRequest(workspace.branch, workspace.baseBranch)
      ?? await publisher.createPullRequest(workspace.branch, workspace.baseBranch, record.title,
        `Operator-approved Agent Hub task ${workspace.taskId}.\n\nValidation: passed (${record.validation.checks.map((check) => check.name).join(', ')}).\nReviewed tree: ${record.tree}\nCommit: ${record.commit}\n\nReview and merge this pull request separately.`);
    save(record);
    return record;
  });
}

/** Operator credentials only. Never invoked by the HTTP server or agent worker. */
export function githubPublisher(record: Handoff, request: typeof fetch = fetch): Publisher {
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  const url = `https://github.com/${record.github}.git`;
  const api = async (path: string, method = 'GET', body?: unknown): Promise<any> => {
    if (!token) throw new Error('Set GH_TOKEN or GITHUB_TOKEN for operator GitHub access');
    const response = await request(`https://api.github.com/repos/${record.github}${path}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30000), redirect: 'error',
    });
    if (response.status === 404 && path.startsWith('/git/ref/')) return null;
    if (!response.ok) throw new Error(`GitHub ${method} failed (HTTP ${response.status}); retry the same approval after resolving access`);
    return response.json();
  };
  return {
    async preflight() { await api(''); await api(`/branches/${encodeURIComponent(record.workspace.baseBranch)}`); },
    async tip(branch) { return (await api(`/git/ref/heads/${encodeURIComponent(branch)}`))?.object.sha ?? null; },
    async push(commit, branch) {
      // Empty lease means create only: even a concurrent remote branch creation cannot be overwritten.
      git(record.workspace.path, ['-c', 'core.hooksPath=/dev/null', 'push', `--force-with-lease=refs/heads/${branch}:`, url, `${commit}:refs/heads/${branch}`]);
    },
    async findPullRequest(branch, base) {
      const query = new URLSearchParams({ state: 'all', head: `${record.github.split('/')[0]}:${branch}`, base, per_page: '100' });
      const pulls = await api(`/pulls?${query}`);
      if (pulls.length > 1) throw new Error('Multiple pull requests match this task branch; inspect manually');
      const pull = pulls[0];
      if (pull && pull.head.sha !== record.commit) throw new Error('Existing pull request does not match the approved commit');
      return pull?.html_url ?? null;
    },
    async createPullRequest(head, base, title, body) { return (await api('/pulls', 'POST', { head, base, title, body })).html_url; },
  };
}
