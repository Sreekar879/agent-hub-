import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { AgentRegistry } from './agents.js';
import { TaskRegistry } from './tasks.js';
import { Storage } from './storage.js';
import { prepareWorkspace } from './workspaces.js';
import { parseChecks, type CheckCommand } from './validation.js';
import { createApp } from './server.js';
import { runWorker, workerConfig, WorkerClient } from './codex-worker.js';
import { runProcess } from './agent-check.js';
import type { Execution } from './executions.js';
import { codingRunner } from './coding-runner.js';
import { captureChanges, parseChanges, type Changes } from './changes.js';
import { parseReview, type Review } from './reviews.js';
import { collectRevision, seedRevision } from './revision-workspace.js';

interface Workflow {
  revision?: { parentFile: string; reviewExecutionId: string; review: Review; changes: Changes };
  version: 1;
  repository: string;
  baseBranch: string;
  title: string;
  checks: CheckCommand[];
  builderAgentId: string;
  reviewerAgentId: string;
  builderTaskId: string;
  reviewTaskId: string;
  workspacePath: string;
}
function git(repo: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe', timeout: 15000,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))) }).trim();
}

/** Prepare one real repository workflow, without invoking a model or installing dependencies. */
export function prepareWorkflow(options: { repoPath: string; title: string; checks: string; baseBranch?: string; outputParent?: string }) {
  const repository = realpathSync(resolve(options.repoPath));
  const baseBranch = options.baseBranch ?? 'main';
  const title = options.title.trim();
  const checks = parseChecks(options.checks);
  if (!title || title.length > 200) throw new Error('Task title must contain 1–200 characters');
  if (!checks.length) throw new Error('Repository workflows require at least one configured check');
  if (git(repository, ['rev-parse', '--is-bare-repository']) !== 'false') throw new Error('Choose a non-bare Git repository');
  if (realpathSync(git(repository, ['rev-parse', '--show-toplevel'])) !== repository) throw new Error('Use the repository root, not a subdirectory');
  git(repository, ['check-ref-format', `refs/heads/${baseBranch}`]);
  git(repository, ['rev-parse', '--verify', `refs/heads/${baseBranch}^{commit}`]);
  const parent = resolve(options.outputParent ?? 'data'); mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, 'workflow-'));
  const file = join(directory, 'workflow.json');
  const databasePath = join(directory, 'hub.sqlite');
  const storage = new Storage(databasePath);
  try {
    const agents = new AgentRegistry(storage); const tasks = new TaskRegistry(agents);
    const builder = agents.register({ name: 'workflow-builder' });
    const reviewer = agents.register({ name: 'workflow-reviewer' });
    const build = tasks.create({ title, agentId: builder.id });
    const review = tasks.create({ title: 'Review the prerequisite code changes and tests for correctness. Report concrete bugs and evidence limitations; do not edit files.', agentId: reviewer.id, dependsOnTaskId: build.id });
    const workspace = prepareWorkspace({ repoPath: repository, taskId: build.id, baseBranch });
    const workflow: Workflow = { version: 1, repository, baseBranch, title, checks, builderAgentId: builder.id,
      reviewerAgentId: reviewer.id, builderTaskId: build.id, reviewTaskId: review.id, workspacePath: workspace.path };
    writeFileSync(file, JSON.stringify(workflow, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return { file, databasePath, ...workflow };
  } catch {
    throw new Error(`Workflow preparation failed. Partial database/worktree records are retained at ${directory}; inspect before trying a new workflow.`);
  } finally { storage.close(); }
}

export function loadWorkflow(file: string): Workflow {
  const text = readFileSync(file, 'utf8');
  if (Buffer.byteLength(text) > 131072) throw new Error('Workflow manifest is too large');
  const value = JSON.parse(text) as Workflow;
  if (!value || value.version !== 1 || typeof value.repository !== 'string' || typeof value.baseBranch !== 'string' ||
      typeof value.title !== 'string' || !value.title.trim() || value.title.length > 200 || typeof value.workspacePath !== 'string' ||
      [value.builderAgentId, value.reviewerAgentId, value.builderTaskId, value.reviewTaskId].some(id => typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id))) {
    throw new Error('Invalid workflow manifest');
  }
  if (value.revision) {
    if (typeof value.revision.parentFile !== 'string' || typeof value.revision.reviewExecutionId !== 'string') throw new Error('Invalid revision provenance');
    value.revision.review = parseReview(value.revision.review);
    value.revision.changes = parseChanges(value.revision.changes);
    if (value.revision.review.verdict !== 'changes_requested' || value.revision.changes.truncated) throw new Error('Revision requires complete changes and requested findings');
  }
  value.checks = parseChecks(JSON.stringify(value.checks));
  if (!value.checks.length) throw new Error('Workflow must retain configured checks');
  return value;
}

/** Prepare one explicit revision, preserving the previous attempt and its evidence. */
export function prepareRevision(filePath: string) {
  const parentFile = resolve(filePath);
  const previous = loadWorkflow(parentFile);
  const storage = new Storage(join(dirname(parentFile), 'hub.sqlite'));
  let build: Execution;
  let review: Execution;
  try {
    const builds = storage.executions(previous.builderTaskId);
    const reviews = storage.executions(previous.reviewTaskId);
    if (builds.length !== 1 || reviews.length !== 1 || builds[0]?.status !== 'completed' || reviews[0]?.status !== 'completed' ||
        storage.task(previous.builderTaskId)?.status !== 'completed' || storage.task(previous.reviewTaskId)?.status !== 'completed' ||
        storage.task(previous.reviewTaskId)?.dependsOnTaskId !== previous.builderTaskId ||
        builds[0].agentId !== previous.builderAgentId || reviews[0].agentId !== previous.reviewerAgentId ||
        builds[0].validation?.status !== 'passed' || !builds[0].changes ||
        reviews[0].review?.sourceExecutionId !== builds[0].id || reviews[0].review?.sourceTaskId !== previous.builderTaskId ||
        reviews[0].review.verdict !== 'changes_requested') {
      throw new Error('Revision requires a completed builder with passing checks and a linked changes_requested review');
    }
    build = builds[0]; review = reviews[0];
  } finally { storage.close(); }
  const source = prepareWorkspace({ repoPath: previous.repository, taskId: previous.builderTaskId, baseBranch: previous.baseBranch });
  if (source.path !== previous.workspacePath || git(source.path, ['rev-parse', `refs/heads/${previous.baseBranch}`]) !== source.baseCommit) {
    throw new Error('Selected base branch moved; prepare a new workflow or restore the pinned local base before revising');
  }
  const edits = collectRevision(source, build.changes!);
  // One child per attempt. Failed preparation retains this marker and any partial artifacts.
  const marker = join(dirname(parentFile), 'revision.json');
  writeFileSync(marker, JSON.stringify({ status: 'preparing', reviewExecutionId: review.id }) + '\n', { flag: 'wx', mode: 0o600 });
  const child = prepareWorkflow({ repoPath: previous.repository, title: previous.title, checks: JSON.stringify(previous.checks),
    baseBranch: previous.baseBranch, outputParent: dirname(dirname(parentFile)) });
  writeFileSync(marker, JSON.stringify({ status: 'preparing', childFile: child.file, reviewExecutionId: review.id }) + '\n');
  const workspace = prepareWorkspace({ repoPath: child.repository, taskId: child.builderTaskId, baseBranch: child.baseBranch });
  const childManifest = loadWorkflow(child.file);
  // A partially seeded child must never be runnable as a fresh, empty workflow.
  writeFileSync(child.file, JSON.stringify({ version: 0, error: 'Revision preparation incomplete; inspect retained worktree' }) + '\n');
  const changes = seedRevision(workspace, edits, build.changes!);
  const revision = { parentFile, reviewExecutionId: review.id, review: parseReview(review.review), changes };
  const workflow: Workflow = { ...childManifest, revision };
  const serialized = JSON.stringify(workflow, null, 2) + '\n';
  if (Buffer.byteLength(serialized) > 131072) throw new Error('Revision manifest exceeds size limit; inspect retained artifacts');
  writeFileSync(child.file, serialized);
  writeFileSync(marker, JSON.stringify({ status: 'prepared', childFile: child.file, reviewExecutionId: review.id }) + '\n');
  return { ...child, revision };
}

/** Explicit execution uses existing coding/review workers and their durable no-replay guards. */
export async function runWorkflow(filePath: string, options: { executable?: string; signal?: AbortSignal; log?: (message: string) => void; onStage?: (stage: 'builder' | 'validating' | 'reviewer') => void } = {}) {
  const file = resolve(filePath); const directory = dirname(file); const databasePath = join(directory, 'hub.sqlite');
  const workflow = loadWorkflow(file); const log = options.log ?? console.log;
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(390000 + workflow.checks.reduce((sum, check) => sum + check.timeoutMs, 0))])
    : AbortSignal.timeout(390000 + workflow.checks.reduce((sum, check) => sum + check.timeoutMs, 0));
  signal.throwIfAborted();
  const workspace = prepareWorkspace({ repoPath: workflow.repository, taskId: workflow.builderTaskId, baseBranch: workflow.baseBranch });
  if (workspace.path !== workflow.workspacePath || git(workspace.path, ['rev-parse', 'HEAD']) !== workspace.baseCommit || git(workspace.path, ['diff', '--cached', '--name-only']) ||
      (workflow.revision ? JSON.stringify(captureChanges(workspace)) !== JSON.stringify(workflow.revision.changes)
        : git(workspace.path, ['status', '--porcelain']))) {
    throw new Error('Prepared workspace changed; inspect it before starting. Ignored dependency installations are allowed.');
  }
  const stored = new Storage(databasePath);
  try {
    const build = stored.task(workflow.builderTaskId); const review = stored.task(workflow.reviewTaskId);
    if (!build || !review || build.status !== 'pending' || review.status !== 'pending' || build.title !== workflow.title || build.agentId !== workflow.builderAgentId ||
        review.agentId !== workflow.reviewerAgentId || review.dependsOnTaskId !== build.id || workflow.builderAgentId === workflow.reviewerAgentId ||
        stored.tasks().length !== 2 || stored.executions(build.id).length || stored.executions(review.id).length) {
      throw new Error('Workflow tasks changed or already ran; inspect saved results instead of replaying');
    }
  } finally { stored.close(); }
  const executable = options.executable ?? process.env.CODEX_BIN ?? 'codex';
  const help = await runProcess(executable, ['exec', '--help'], { cwd: directory, timeoutMs: 15000, signal });
  if (['--ignore-user-config', '--ephemeral', '--sandbox', '--config', '--json'].some(flag => !help.includes(flag))) throw new Error('Codex CLI lacks required workflow options');
  signal.throwIfAborted();
  // Never silently replay a workflow after an ambiguous interruption or failed response.
  writeFileSync(join(directory, 'started.json'), JSON.stringify({ startedAt: new Date().toISOString() }) + '\n', { flag: 'wx', mode: 0o600 });
  const server = createApp({ databasePath });
  const evidencePath = join(directory, 'result.json');
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    log(`Workflow dashboard: ${baseUrl}. Live Codex assignments use your configured account.`);
    log(`Builder workspace: ${workspace.path}`);
    const client = new WorkerClient(baseUrl);
    const builder = workerConfig({ HUB_URL: baseUrl, WORKER_MODE: 'code', WORKER_NAME: 'workflow-builder', WORKER_REPO: workflow.repository,
      WORKER_BASE: workflow.baseBranch, WORKER_CHECKS: JSON.stringify(workflow.checks), CODEX_BIN: executable }, ['--once']);
    const reviewer = workerConfig({ HUB_URL: baseUrl, WORKER_MODE: 'review', WORKER_NAME: 'workflow-reviewer', CODEX_BIN: executable }, ['--once']);
    options.onStage?.('builder');
    const built = await runWorker(builder, signal, { client, runner: codingRunner(builder, workflow.revision, () => options.onStage?.('validating')), log: message => log(`[builder] ${message}`) });
    if (built.processed !== 1 || built.failed) throw new Error('Builder failed; review saved validation/results and retained worktree. Reviewer remains pending.');
    options.onStage?.('reviewer');
    const reviewed = await runWorker(reviewer, signal, { client, log: message => log(`[reviewer] ${message}`) });
    if (reviewed.processed !== 1 || reviewed.failed) throw new Error('Reviewer failed; inspect the saved execution. Builder changes are retained.');
    const build = (await client.request<{ executions: Execution[] }>(`/tasks/${workflow.builderTaskId}/executions`)).executions[0]!;
    const review = (await client.request<{ executions: Execution[] }>(`/tasks/${workflow.reviewTaskId}/executions`)).executions[0]!;
    if (build.validation?.status !== 'passed' || !review.review || review.review.sourceExecutionId !== build.id) throw new Error('Workflow evidence is incomplete');
    const result = { status: 'completed', ...(workflow.revision ? { parentFile: workflow.revision.parentFile, sourceReviewExecutionId: workflow.revision.reviewExecutionId } : {}), databasePath, workspacePath: workspace.path, builderTaskId: workflow.builderTaskId,
      reviewTaskId: workflow.reviewTaskId, builderExecutionId: build.id, reviewExecutionId: review.id, verdict: review.review.verdict };
    writeFileSync(evidencePath, JSON.stringify(result, null, 2) + '\n');
    log(`Workflow finished. Review verdict: ${result.verdict}. Saved results: ${evidencePath}`);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Workflow failed';
    writeFileSync(evidencePath, JSON.stringify({ status: 'failed', error: message, databasePath, workspacePath: workspace.path }, null, 2) + '\n');
    throw new Error(`${message} Artifacts: ${directory}`);
  } finally {
    server.closeRealtime();
    if (server.listening) { const closed = new Promise<void>(done => server.close(() => done())); server.closeAllConnections(); await closed; }
    else server.closeStorage();
  }
}
