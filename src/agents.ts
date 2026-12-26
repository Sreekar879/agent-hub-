import { randomUUID } from 'node:crypto';
import { Storage } from './storage.js';

export interface Agent {
  id: string;
  name: string;
  createdAt: string;
}

/** An expected request failure that can be safely returned to the caller. */
export class RequestError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

/** Validated agent registration backed by SQLite. */
export class AgentRegistry {
  constructor(readonly storage = new Storage()) {}

  register(input: unknown): Agent {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new RequestError(400, 'Expected an object with a name');
    }
    if (Object.keys(input).some((key) => key !== 'name')) {
      throw new RequestError(400, 'Only the name field is supported');
    }
    const name = 'name' in input && typeof input.name === 'string' ? input.name.trim() : '';
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) {
      throw new RequestError(400, 'Name must be 1–64 letters, digits, underscores or hyphens, starting with a letter or digit');
    }
    const agent: Agent = { id: randomUUID(), name, createdAt: new Date().toISOString() };
    if (!this.storage.addAgent(agent)) {
      throw new RequestError(409, 'An agent with that name is already registered');
    }
    return { ...agent };
  }

  list(): Agent[] {
    return this.storage.agents();
  }

  get(id: string): Agent | undefined {
    return this.storage.agent(id);
  }
}
