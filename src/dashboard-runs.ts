import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { RequestError } from './agents.js';
import { runWorkflow } from './workflow.js';

export interface RunStatus {
  state: 'starting' | 'builder' | 'validating' | 'reviewer' | 'completed' | 'failed' | 'untracked';
  startedAt: string | null;
  finishedAt: string | null;
  verdict?: string;
  message?: string;
}
const terminal = (state: string) => state === 'completed' || state === 'failed';

/** Owns model calls independently of browser connections, with a durable no-replay guard. */
export class DashboardRuns {
  private active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private stopping = false;
  constructor(private readonly executable?: string) {}
  status(file: string): RunStatus | null {
    const directory = dirname(file);
    const record = join(directory, 'dashboard-run.json');
    if (existsSync(record)) {
      const saved = JSON.parse(readFileSync(record, 'utf8')) as RunStatus;
      if (!terminal(saved.state) && !this.active.has(file)) return { ...saved, state: 'untracked', message: 'This server does not own the execution. Inspect its process and saved work before recovery; it will not restart automatically.' };
      return saved;
    }
    const result = join(directory, 'result.json');
    if (existsSync(result)) {
      const saved = JSON.parse(readFileSync(result, 'utf8'));
      return { state: saved.status === 'completed' ? 'completed' : 'failed', startedAt: null, finishedAt: null,
        ...(typeof saved.verdict === 'string' ? { verdict: saved.verdict } : {}), message: 'Results from a CLI execution.' };
    }
    if (existsSync(join(directory, 'started.json'))) return { state: 'untracked', startedAt: null, finishedAt: null, message: 'An execution was already started outside this server. Inspect saved work; it will not restart automatically.' };
    return null;
  }
  start(file: string): RunStatus {
    if (this.stopping) throw new RequestError(503, 'Server is stopping');
    const existing = this.status(file);
    if (existing) return existing;
    const directory = dirname(file);
    const record = join(directory, 'dashboard-run.json');
    const status: RunStatus = { state: 'starting', startedAt: new Date().toISOString(), finishedAt: null };
    try { writeFileSync(record, JSON.stringify(status) + '\n', { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return this.status(file)!;
      throw error;
    }
    const controller = new AbortController();
    const save = () => {
      const temporary = `${record}.${randomUUID()}.tmp`;
      writeFileSync(temporary, JSON.stringify(status, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(temporary, record);
    };
    // Schedule after registering ownership. A disconnected HTTP client never cancels a run.
    const done = Promise.resolve().then(async () => {
      try {
        const result = await runWorkflow(file, { ...(this.executable ? { executable: this.executable } : {}), signal: controller.signal,
          log: () => {}, onStage: stage => { status.state = stage; save(); } });
        status.state = 'completed'; status.verdict = result.verdict;
      } catch {
        status.state = 'failed';
        status.message = controller.signal.aborted ? 'Server stopped the workflow. Partial edits are retained; inspect before recovery.'
          : 'Workflow failed. Check CLI login, dependency setup, saved checks, and retained workspace before recovery.';
      } finally {
        status.finishedAt = new Date().toISOString();
        try { save(); } finally { this.active.delete(file); }
      }
    }).catch(() => { /* A failed durable write leaves a nonterminal guard; restart reports untracked. */ });
    this.active.set(file, { controller, done });
    return status;
  }
  async stop(): Promise<void> {
    this.stopping = true;
    const runs = [...this.active.values()];
    runs.forEach(run => run.controller.abort());
    await Promise.all(runs.map(run => run.done));
  }
}
