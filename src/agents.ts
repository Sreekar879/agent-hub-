import { randomUUID } from 'node:crypto';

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

/** Per-server, in-memory registration; persistence is a later milestone. */
export class AgentRegistry {
  private readonly agents = new Map<string, Agent>();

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
    const key = name.toLowerCase();
    if (this.agents.has(key)) {
      throw new RequestError(409, 'An agent with that name is already registered');
    }
    const agent: Agent = { id: randomUUID(), name, createdAt: new Date().toISOString() };
    this.agents.set(key, agent);
    return { ...agent };
  }

  list(): Agent[] {
    return [...this.agents.values()].map((agent) => ({ ...agent }));
  }

  get(id: string): Agent | undefined {
    const agent = [...this.agents.values()].find((candidate) => candidate.id === id);
    return agent ? { ...agent } : undefined;
  }
}
