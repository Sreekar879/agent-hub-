import { randomUUID } from 'node:crypto';
import { AgentRegistry, RequestError } from './agents.js';

export type TaskStatus = 'pending' | 'running' | 'completed' | 'failed';

export interface Task {
  id: string;
  title: string;
  agentId: string;
  status: TaskStatus;
  dependsOnTaskId: string | null;
  dependencyStatus: TaskStatus | null;
  createdAt: string;
  updatedAt: string;
}

function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RequestError(400, 'Expected a JSON object');
  }
  return input as Record<string, unknown>;
}

/** Persistent task state. Mutations validate fully before changing a record. */
export class TaskRegistry {
  constructor(private readonly agents: AgentRegistry) {}

  private requireAgent(value: unknown): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new RequestError(400, 'agentId must be a nonempty string');
    }
    if (!this.agents.get(value)) throw new RequestError(404, 'Agent not found');
    return value;
  }

  create(input: unknown): Task {
    const body = object(input);
    if (Object.keys(body).some((key) => !['title', 'agentId', 'dependsOnTaskId'].includes(key))) {
      throw new RequestError(400, 'Only title, agentId and dependsOnTaskId are supported');
    }
    if (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > 200) {
      throw new RequestError(400, 'title must contain 1–200 characters');
    }
    const agentId = this.requireAgent(body.agentId);
    const dependency = body.dependsOnTaskId ?? null;
    if (dependency !== null &&
        (typeof dependency !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(dependency))) {
      throw new RequestError(400, 'dependsOnTaskId must be a task ID or null');
    }
    const parent = dependency == null ? null : this.agents.storage.task(dependency);
    if (dependency != null && !parent) throw new RequestError(404, 'Prerequisite task not found');
    const timestamp = new Date().toISOString();
    const task: Task = {
      id: randomUUID(), title: body.title.trim(), agentId, status: 'pending',
      dependsOnTaskId: parent?.id ?? null, dependencyStatus: parent?.status ?? null,
      createdAt: timestamp, updatedAt: timestamp,
    };
    this.agents.storage.addTask(task);
    return { ...task };
  }

  list(): Task[] {
    return this.agents.storage.tasks();
  }

  get(id: string): Task {
    const task = this.agents.storage.task(id);
    if (!task) throw new RequestError(404, 'Task not found');
    return { ...task };
  }

  update(id: string, input: unknown): Task {
    const previous = this.get(id);
    const task = { ...previous };
    const body = object(input);
    const keys = Object.keys(body);
    if (keys.length !== 1 || !keys.every((key) => ['status', 'agentId'].includes(key))) {
      throw new RequestError(400, 'Provide exactly one of status or agentId');
    }
    if ('agentId' in body) {
      const agentId = this.requireAgent(body.agentId);
      if (task.status !== 'pending') throw new RequestError(409, 'Only pending tasks can be reassigned');
      task.agentId = agentId;
    } else {
      const status = body.status;
      if (status !== 'pending' && status !== 'running' && status !== 'completed' && status !== 'failed') {
        throw new RequestError(400, 'Unknown task status');
      }
      const allowed = (task.status === 'pending' && status === 'running') ||
        (task.status === 'running' && (status === 'completed' || status === 'failed'));
      if (!allowed) throw new RequestError(409, `Cannot transition from ${task.status} to ${status}`);
      if (status === 'running' && task.dependsOnTaskId && task.dependencyStatus !== 'completed') {
        throw new RequestError(409, 'Prerequisite task must complete before this task can start');
      }
      task.status = status;
    }
    task.updatedAt = new Date().toISOString();
    if (!this.agents.storage.updateTask(task, previous)) {
      throw new RequestError(409, 'Task changed; fetch it again before retrying');
    }
    return { ...task };
  }
}
