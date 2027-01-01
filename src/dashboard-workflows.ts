import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { RequestError } from './agents.js';
import { parseChecks, type CheckCommand } from './validation.js';
import { DashboardRuns } from './dashboard-runs.js';
import { Storage } from './storage.js';
import { loadWorkflow, prepareWorkflow } from './workflow.js';

export interface RepositoryConfig {
  id: string;
  name: string;
  path: string;
  baseBranch: string;
  checks: CheckCommand[];
}
interface WorkflowEntry {
  id: string;
  repositoryId: string;
  repositoryName: string;
  baseBranch: string;
  title: string;
  createdAt: string;
  state: 'preparing' | 'prepared' | 'failed';
  manifestPath?: string;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Operator configuration only: the browser cannot supply filesystem paths or commands. */
export function readRepositories(file?: string): RepositoryConfig[] {
  if (!file) return [];
  const path = resolve(file);
  const raw = readFileSync(path, 'utf8');
  if (Buffer.byteLength(raw) > 65536) throw new Error('Repository configuration exceeds 64 KiB');
  const items: unknown = JSON.parse(raw);
  if (!Array.isArray(items) || items.length > 20) throw new Error('Configure at most 20 repositories');
  const ids = new Set<string>();
  return items.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        Object.keys(item).some(key => !['id', 'name', 'path', 'baseBranch', 'checks'].includes(key)) ||
        typeof item.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(item.id) || ids.has(item.id) ||
        typeof item.name !== 'string' || !item.name.trim() || item.name.length > 80 ||
        typeof item.path !== 'string' || !item.path.trim() || item.path.includes('\0') ||
        (item.baseBranch !== undefined && (typeof item.baseBranch !== 'string' || !item.baseBranch.trim()))) {
      throw new Error('Invalid repository configuration or duplicate ID');
    }
    ids.add(item.id);
    const checks = parseChecks(JSON.stringify(item.checks));
    if (!checks.length) throw new Error('Each repository requires at least one check');
    return { id: item.id, name: item.name.trim(), path: resolve(dirname(path), item.path), baseBranch: item.baseBranch ?? 'main', checks };
  });
}

export class DashboardWorkflows {
  private readonly directory: string;
  private readonly runs: DashboardRuns;
  constructor(private readonly repositories: RepositoryConfig[], directory: string, executable?: string) {
    this.directory = resolve(directory);
    this.runs = new DashboardRuns(executable);
  }
  catalog() {
    return this.repositories.map(({ id, name, baseBranch, checks }) => ({ id, name, baseBranch, checks: checks.map(check => check.name) }));
  }
  private publicEntry(entry: WorkflowEntry) {
    const { manifestPath: _path, ...visible } = entry;
    return { ...visible, run: entry.manifestPath ? this.runs.status(entry.manifestPath) : null };
  }
  list() {
    let files: string[];
    try { files = readdirSync(this.directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    return files.filter(file => file.endsWith('.json') && uuid.test(file.slice(0, -5)))
      .map(file => this.publicEntry(JSON.parse(readFileSync(join(this.directory, file), 'utf8')) as WorkflowEntry))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  private entry(id: string): WorkflowEntry {
    if (!uuid.test(id)) throw new RequestError(400, 'Invalid workflow ID');
    try { return JSON.parse(readFileSync(join(this.directory, `${id}.json`), 'utf8')) as WorkflowEntry; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new RequestError(404, 'Workflow not found'); throw error; }
  }
  detail(id: string) {
    const entry = this.entry(id);
    if (!entry.manifestPath) return { workflow: this.publicEntry(entry), workspacePath: null, checks: [], builder: null, reviewer: null };
    const manifest = loadWorkflow(entry.manifestPath);
    const storage = new Storage(join(dirname(entry.manifestPath), 'hub.sqlite'));
    try {
      return { workflow: this.publicEntry(entry), workspacePath: manifest.workspacePath, checks: manifest.checks.map(check => check.name),
        builder: storage.executions(manifest.builderTaskId).at(-1) ?? null, reviewer: storage.executions(manifest.reviewTaskId).at(-1) ?? null };
    } finally { storage.close(); }
  }
  start(id: string, input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1 ||
        (input as { confirmRun?: unknown }).confirmRun !== true) throw new RequestError(400, 'Provide confirmRun: true to start Codex');
    const entry = this.entry(id);
    if (entry.state !== 'prepared' || !entry.manifestPath) throw new RequestError(409, 'Workflow must be prepared before starting');
    this.runs.start(entry.manifestPath);
    return this.detail(id);
  }
  stop() { return this.runs.stop(); }
  prepare(input: unknown): { workflow: Omit<WorkflowEntry, 'manifestPath'>; created: boolean } {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RequestError(400, 'Provide repositoryId, title and requestId');
    const value = input as Record<string, unknown>;
    if (Object.keys(value).some(key => !['repositoryId', 'title', 'requestId'].includes(key)) ||
        typeof value.requestId !== 'string' || !uuid.test(value.requestId) || typeof value.repositoryId !== 'string' ||
        typeof value.title !== 'string' || !value.title.trim() || value.title.trim().length > 200) {
      throw new RequestError(400, 'Provide a configured repository, a title of 1–200 characters, and a UUID v4 requestId');
    }
    const title = value.title.trim();
    const record = join(this.directory, `${value.requestId}.json`);
    // Check before configuration lookup so a retry can recover its result after configuration changes.
    try {
      const existing = JSON.parse(readFileSync(record, 'utf8')) as WorkflowEntry;
      if (existing.repositoryId !== value.repositoryId || existing.title !== title) throw new RequestError(409, 'This requestId already belongs to another workflow');
      return { workflow: this.publicEntry(existing), created: false };
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const repo = this.repositories.find(repo => repo.id === value.repositoryId);
    if (!repo) throw new RequestError(400, 'Select a configured repository');
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const entry: WorkflowEntry = { id: value.requestId, repositoryId: repo.id, repositoryName: repo.name, baseBranch: repo.baseBranch,
      title, createdAt: new Date().toISOString(), state: 'preparing' };
    try { writeFileSync(record, JSON.stringify(entry) + '\n', { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return this.prepare(input);
      throw error;
    }
    const save = () => {
      const temporary = join(this.directory, `${entry.id}.${randomUUID()}.tmp`);
      writeFileSync(temporary, JSON.stringify(entry, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(temporary, record);
    };
    try {
      const prepared = prepareWorkflow({ repoPath: repo.path, title, baseBranch: repo.baseBranch, checks: JSON.stringify(repo.checks), outputParent: join(this.directory, entry.id) });
      entry.manifestPath = prepared.file;
      entry.state = 'prepared';
      save();
      return { workflow: this.publicEntry(entry), created: true };
    } catch {
      entry.state = 'failed'; save();
      throw new RequestError(500, 'Preparation failed. Inspect the local workflow records before creating another attempt.');
    }
  }
}
