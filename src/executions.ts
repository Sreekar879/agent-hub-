import { randomUUID } from 'node:crypto';
import { RequestError } from './agents.js';
import type { Storage } from './storage.js';
import { parseChanges, type Changes } from './changes.js';
import { parseValidation, type ValidationReport } from './validation.js';

export type ExecutionResult = ({ status: 'completed'; output: string } | { status: 'failed'; error: string }) & { validation?: ValidationReport; changes?: Changes };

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
    if (Object.keys(body).some((key) => !['provider', 'agentId'].includes(key)) ||
        (body.provider !== 'codex' && body.provider !== 'claude') ||
        typeof body.agentId !== 'string' || !body.agentId.trim()) {
      throw new RequestError(400, 'Provide provider (codex or claude) and agentId only');
    }
    const task = this.storage.task(taskId);
    if (!task) throw new RequestError(404, 'Task not found');
    if (task.status !== 'pending' || task.agentId !== body.agentId) throw new RequestError(409, 'Execution requires a pending task assigned to this agent');
    if (task.dependsOnTaskId && task.dependencyStatus !== 'completed') {
      throw new RequestError(409, 'Prerequisite task must complete before this task can start');
    }
    const execution: Execution = {
      id: randomUUID(), taskId, agentId: task.agentId, provider: body.provider as Execution['provider'],
      status: 'running', output: null, error: null, startedAt: new Date().toISOString(), finishedAt: null, validation: null, changes: null,
    };
    if (!this.storage.startExecution(execution)) throw new RequestError(409, 'Task changed or already has an execution');
    return execution;
  }

  finish(id: string, input: unknown): Execution {
    const body = object(input);
    if (body.status !== 'completed' && body.status !== 'failed') throw new RequestError(400, 'Status must be completed or failed');
    const field = body.status === 'completed' ? 'output' : 'error';
    const text = body[field];
    if (Object.keys(body).some((key) => key !== 'status' && key !== field && key !== 'validation' && key !== 'changes') ||
        typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 16_384) {
      throw new RequestError(400, `Provide status, optional validation/changes, and nonblank ${field}; ${field} must not exceed 16384 UTF-8 bytes`);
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
    const execution: Execution = {
      ...previous, status: body.status, validation, changes, output: field === 'output' ? text : null,
      error: field === 'error' ? text : null,
      finishedAt: new Date(Math.max(Date.now(), Date.parse(previous.startedAt))).toISOString(),
    };
    if (!this.storage.finishExecution(execution)) throw new RequestError(409, 'Execution or task changed; fetch it again');
    return execution;
  }
}
