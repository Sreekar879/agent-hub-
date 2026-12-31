import { RequestError } from './agents.js';
import type { Storage } from './storage.js';

export const HEARTBEAT_INTERVAL_MS = 5000;
export const HEARTBEAT_TIMEOUT_MS = 20000;
interface Session { seen: number; executionId: string | null }
/** Process-local liveness evidence, never a lease or authorization to recover work. */
export class WorkerPresence {
  private readonly sessions = new Map<string, Map<string, Session>>();
  private readonly lastSeen = new Map<string, number>();
  constructor(private readonly storage: Storage, private readonly now = Date.now) {}
  report(agentId: string, input: unknown): void {
    if (!this.storage.agent(agentId)) throw new RequestError(404, 'Agent not found');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RequestError(400, 'Expected heartbeat object');
    const body = input as Record<string, unknown>;
    if (Object.keys(body).some((key) => !['sessionId', 'executionId', 'stopped'].includes(key)) ||
        typeof body.sessionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.sessionId) ||
        (body.executionId !== null && typeof body.executionId !== 'string') ||
        (body.stopped !== undefined && typeof body.stopped !== 'boolean')) throw new RequestError(400, 'Invalid heartbeat');
    if (body.executionId !== null && !body.stopped) {
      const execution = this.storage.execution(body.executionId as string);
      if (!execution || execution.agentId !== agentId) throw new RequestError(409, 'Execution does not belong to this agent');
    }
    const time = this.now();
    if (body.executionId !== null && !body.stopped) {
      const execution = this.storage.execution(body.executionId as string)!;
      if (execution.status === 'running' && !this.storage.renewExecutionHeartbeat(execution.id, agentId, body.sessionId, new Date(time).toISOString())) {
        throw new RequestError(409, 'Execution belongs to another worker session');
      }
    }
    const sessions = this.sessions.get(agentId) ?? new Map<string, Session>();
    for (const [id, session] of sessions) if (time - session.seen >= HEARTBEAT_TIMEOUT_MS) sessions.delete(id);
    if (body.stopped) sessions.delete(body.sessionId);
    else {
      if (!sessions.has(body.sessionId) && sessions.size >= 32) throw new RequestError(409, 'Too many live sessions for agent');
      sessions.set(body.sessionId, { seen: time, executionId: body.executionId as string | null });
    }
    this.sessions.set(agentId, sessions);
    this.lastSeen.set(agentId, time);
  }
  list() {
    const time = this.now();
    return this.storage.agents().map((agent) => {
      const sessions = this.sessions.get(agent.id);
      if (sessions) for (const [id, session] of sessions) if (time - session.seen >= HEARTBEAT_TIMEOUT_MS) sessions.delete(id);
      const active = [...(sessions?.values() ?? [])];
      const executionIds = [...new Set(active.flatMap((session) => session.executionId &&
        this.storage.execution(session.executionId)?.status === 'running' ? [session.executionId] : []))];
      const seen = this.lastSeen.get(agent.id);
      return { agentId: agent.id, status: !active.length ? 'disconnected' : executionIds.length ? 'busy' : 'online',
        lastSeenAt: seen === undefined ? null : new Date(seen).toISOString(), activeSessions: active.length, executionIds };
    });
  }
}
