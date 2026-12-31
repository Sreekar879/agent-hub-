import { randomUUID } from 'node:crypto';
import { RequestError } from './agents.js';
import { HEARTBEAT_TIMEOUT_MS } from './presence.js';
import type { Storage } from './storage.js';
import type { Task } from './tasks.js';

export interface RecoveryRecord {
  sourceExecutionId: string;
  sourceTaskId: string;
  retryTaskId: string;
  recoveredAt: string;
}
export const RECOVERY_STARTUP_GRACE_MS = 30000;

/** Explicit operator recovery; heartbeat expiry alone never retries model work. */
export class RecoveryRegistry {
  private readonly startedAt: number;
  constructor(private readonly storage: Storage, private readonly now = Date.now) { this.startedAt = now(); }
  list() {
    const now = this.now();
    const running = this.storage.runningExecutions().map(execution => {
      const heartbeat = this.storage.executionHeartbeat(execution.id);
      const lastHeartbeatAt = heartbeat?.lastSeenAt ?? execution.startedAt;
      const reason = now - this.startedAt < RECOVERY_STARTUP_GRACE_MS ? 'startup_grace'
        : now - Date.parse(lastHeartbeatAt) < HEARTBEAT_TIMEOUT_MS ? 'recent_heartbeat' : 'stale';
      return { sourceExecutionId: execution.id, sourceTaskId: execution.taskId, retryTaskId: null as string | null,
        recoveredAt: null as string | null, lastHeartbeatAt, trackedSession: heartbeat?.sessionId != null,
        eligible: reason === 'stale', reason };
    });
    return [...running, ...this.storage.recoveries().map(record => ({ ...record, lastHeartbeatAt: null,
      trackedSession: false, eligible: false, reason: 'recovered' }))];
  }
  recover(id: string, input: unknown): { recovery: RecoveryRecord; task: Task } {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).length !== 1 || !('confirmStopped' in input) || input.confirmStopped !== true) {
      throw new RequestError(400, 'Confirm the original worker and its child processes are stopped with confirmStopped:true');
    }
    const previous = this.storage.recovery(id);
    if (previous) return { recovery: previous, task: this.storage.task(previous.retryTaskId)! };
    const execution = this.storage.execution(id);
    if (!execution) throw new RequestError(404, 'Execution not found');
    if (execution.status !== 'running') throw new RequestError(409, 'Only interrupted running executions can be recovered');
    const now = this.now();
    if (now - this.startedAt < RECOVERY_STARTUP_GRACE_MS) throw new RequestError(409, 'Wait for the 30-second server startup grace period');
    const timestamp = new Date(now).toISOString();
    const original = this.storage.task(execution.taskId)!;
    const retry: Task = { ...original, id: randomUUID(), status: 'pending', createdAt: timestamp, updatedAt: timestamp };
    const recovery = this.storage.recoverExecution(id, retry, new Date(now - HEARTBEAT_TIMEOUT_MS).toISOString(), timestamp);
    if (!recovery) throw new RequestError(409, 'Execution is active or changed; refresh before recovering');
    return { recovery, task: this.storage.task(recovery.retryTaskId)! };
  }
}
