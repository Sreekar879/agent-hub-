import { randomUUID } from 'node:crypto';
import type { WorkerClient } from './codex-worker.js';
import { HEARTBEAT_INTERVAL_MS } from './presence.js';

/** Serialize reports so a delayed idle heartbeat cannot overwrite a busy report. */
export class HeartbeatReporter {
  private readonly sessionId = randomUUID();
  private executionId: string | null = null;
  private pending: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private warned = false;
  constructor(private readonly client: WorkerClient, private readonly agentId: string,
    private readonly log: (message: string) => void, private readonly intervalMs = HEARTBEAT_INTERVAL_MS) {}
  async start(): Promise<void> { await this.update(null); this.schedule(); }
  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => { void this.send().then(() => this.schedule()); }, this.intervalMs);
    this.timer.unref();
  }
  private send(): Promise<void> {
    this.pending = this.pending.then(async () => {
      try {
        await this.client.request(`/agents/${encodeURIComponent(this.agentId)}/heartbeat`, 'POST', {
          sessionId: this.sessionId, executionId: this.executionId, stopped: this.stopped,
        });
        this.warned = false;
      } catch {
        if (!this.warned) this.log('Worker heartbeat unavailable; dashboard presence may be stale. Task execution is unchanged.');
        this.warned = true;
      }
    });
    return this.pending;
  }
  async update(executionId: string | null): Promise<void> { this.executionId = executionId; await this.send(); }
  async stop(): Promise<void> {
    this.stopped = true; clearTimeout(this.timer); await this.send();
  }
}
