import { randomUUID } from 'node:crypto';
import { RequestError } from './agents.js';
import type { Storage } from './storage.js';
import { parseReview, reviewIncomplete, type Review } from './reviews.js';
import { parseChanges, type Changes } from './changes.js';
import { parseValidation, type ValidationReport } from './validation.js';

export type ExecutionResult = ({ status: 'completed'; output: string } | { status: 'failed'; error: string }) & { validation?: ValidationReport; changes?: Changes; review?: Review };

export interface Execution {
  id: string;
  taskId: string;
  agentId: string;
  provider: 'codex' | 'claude';
  status: 'running' | 'completed' | 'failed';
  output: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  validation: ValidationReport | null;
  changes: Changes | null;
  review: Review | null;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RequestError(400, 'Expected a JSON object');
  return value as Record<string, unknown>;
}

export class ExecutionRegistry {
  constructor(private readonly storage: Storage) {}

  list(taskId: string): Execution[] {
    if (!this.storage.task(taskId)) throw new RequestError(404, 'Task not found');
    return this.storage.executions(taskId);
  }

  get(id: string): Execution {
    const execution = this.storage.execution(id);
    if (!execution) throw new RequestError(404, 'Execution not found');
    return { ...execution };
  }

  start(taskId: string, input: unknown): Execution {
    const body = object(input);
    if (Object.keys(body).some((key) => !['provider', 'agentId', 'sessionId'].includes(key)) ||
        (body.provider !== 'codex' && body.provider !== 'claude') ||
        typeof body.agentId !== 'string' || !body.agentId.trim() ||
        (body.sessionId !== undefined && (typeof body.sessionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.sessionId)))) {
      throw new RequestError(400, 'Provide provider (codex or claude), agentId and optional UUID v4 sessionId');
    }
    const task = this.storage.task(taskId);
    if (!task) throw new RequestError(404, 'Task not found');
    if (task.status !== 'pending' || task.agentId !== body.agentId) throw new RequestError(409, 'Execution requires a pending task assigned to this agent');
    if (task.dependsOnTaskId && task.dependencyStatus !== 'completed') {
      throw new RequestError(409, 'Prerequisite task must complete before this task can start');
    }
    const execution: Execution = {
      id: randomUUID(), taskId, agentId: task.agentId, provider: body.provider as Execution['provider'],
      status: 'running', output: null, error: null, startedAt: new Date().toISOString(), finishedAt: null, validation: null, changes: null, review: null,
    };
    if (!this.storage.startExecution(execution, body.sessionId as string | undefined ?? null)) throw new RequestError(409, 'Task changed or already has an execution');
    return execution;
  }

  finish(id: string, input: unknown): Execution {
    const body = object(input);
    if (body.status !== 'completed' && body.status !== 'failed') throw new RequestError(400, 'Status must be completed or failed');
    const field = body.status === 'completed' ? 'output' : 'error';
    const text = body[field];
    if (Object.keys(body).some((key) => key !== 'status' && key !== field && key !== 'validation' && key !== 'changes' && key !== 'review') ||
        typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 16_384) {
      throw new RequestError(400, `Provide status, optional validation/changes/review, and nonblank ${field}; ${field} must not exceed 16384 UTF-8 bytes`);
    }
    let validation: ValidationReport | null = null;
    if (body.validation !== undefined) {
      try { validation = parseValidation(body.validation); }
      catch { throw new RequestError(400, 'Invalid validation report'); }
      if (body.status === 'completed' && validation.status === 'failed') throw new RequestError(400, 'Failed validation requires a failed execution');
    }
    let changes: Changes | null = null;
    if (body.changes !== undefined) {
      try { changes = parseChanges(body.changes); }
      catch { throw new RequestError(400, 'Invalid change snapshot'); }
    }
    const previous = this.get(id);
    if (previous.status !== 'running') throw new RequestError(409, 'Execution is already finished');
    let review: Review | null = null;
    if (body.review !== undefined) {
      try { review = parseReview(body.review); }
      catch { throw new RequestError(400, 'Invalid review report'); }
      const task = this.storage.task(previous.taskId)!;
      const source = this.storage.execution(review.sourceExecutionId);
      if (body.status !== 'completed' || changes !== null || validation !== null ||
          task.dependsOnTaskId !== review.sourceTaskId || !source || source.taskId !== review.sourceTaskId ||
          source.status !== 'completed' || !source.changes || source.review || source.agentId === previous.agentId ||
          review.incomplete !== reviewIncomplete(source.changes)) {
        throw new RequestError(400, 'Review must reference the completed prerequisite code execution from a different agent');
      }
    }
    const execution: Execution = {
      ...previous, status: body.status, validation, changes, review, output: field === 'output' ? text : null,
      error: field === 'error' ? text : null,
      finishedAt: new Date(Math.max(Date.now(), Date.parse(previous.startedAt))).toISOString(),
    };
    if (!this.storage.finishExecution(execution)) throw new RequestError(409, 'Execution or task changed; fetch it again');
    return execution;
  }
}
