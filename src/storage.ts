import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Agent } from './agents.js';
import type { Task } from './tasks.js';

export interface Message {
  type: string;
  id: string;
  from: string;
  to: string;
  content: string;
  createdAt: string;
}

/** SQLite is the source of truth; :memory: keeps tests isolated. */
export class Storage {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(filename = ':memory:') {
    if (!filename.trim()) throw new Error('Database path must not be empty');
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    try {
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
      const version = this.db.prepare('PRAGMA user_version').get()?.user_version;
      if (version !== 0 && version !== 1) throw new Error('Unsupported database schema version');
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      if (version === 0) {
        this.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE agents (
            id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
            createdAt TEXT NOT NULL
          ) STRICT;
          CREATE TABLE tasks (
            id TEXT PRIMARY KEY, title TEXT NOT NULL,
            agentId TEXT NOT NULL REFERENCES agents(id),
            status TEXT NOT NULL CHECK(status IN ('pending', 'running', 'completed', 'failed')),
            createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
          ) STRICT;
          CREATE TABLE messages (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            id TEXT NOT NULL UNIQUE, sender TEXT NOT NULL REFERENCES agents(id),
            recipient TEXT NOT NULL REFERENCES agents(id),
            content TEXT NOT NULL, createdAt TEXT NOT NULL
          ) STRICT;
          PRAGMA user_version = 1;
          COMMIT;
        `);
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    if (!this.closed) { this.db.close(); this.closed = true; }
  }

  addAgent(agent: Agent): boolean {
    return this.db.prepare('INSERT INTO agents VALUES (?, ?, ?) ON CONFLICT(name) DO NOTHING')
      .run(agent.id, agent.name, agent.createdAt).changes === 1;
  }

  agents(): Agent[] {
    return this.db.prepare('SELECT * FROM agents ORDER BY rowid').all() as unknown as Agent[];
  }

  agent(id: string): Agent | undefined {
    return this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as unknown as Agent | undefined;
  }

  addTask(task: Task): void {
    this.db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?)')
      .run(task.id, task.title, task.agentId, task.status, task.createdAt, task.updatedAt);
  }

  tasks(): Task[] {
    return this.db.prepare('SELECT * FROM tasks ORDER BY rowid').all() as unknown as Task[];
  }

  task(id: string): Task | undefined {
    return this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as unknown as Task | undefined;
  }

  updateTask(task: Task, previous: Task): boolean {
    // Compare the state used during validation, including reassignment, in one write.
    return this.db.prepare(`UPDATE tasks SET agentId = ?, status = ?, updatedAt = ?
      WHERE id = ? AND status = ? AND agentId = ?`).run(
      task.agentId, task.status, task.updatedAt, task.id, previous.status, previous.agentId,
    ).changes === 1;
  }

  addMessage(message: Message): void {
    this.db.prepare('INSERT INTO messages (id, sender, recipient, content, createdAt) VALUES (?, ?, ?, ?, ?)')
      .run(message.id, message.from, message.to, message.content, message.createdAt);
  }

  messages(limit: number): Message[] {
    return this.db.prepare(`SELECT 'message' AS type, id, sender AS "from", recipient AS "to", content, createdAt
      FROM (SELECT * FROM messages ORDER BY sequence DESC LIMIT ?) ORDER BY sequence ASC`)
      .all(limit) as unknown as Message[];
  }
}
