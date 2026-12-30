import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Agent } from './agents.js';
import type { Execution } from './executions.js';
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
      if (version !== 0 && version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== 5 && version !== 6) throw new Error('Unsupported database schema version');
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
      if (version === 0 || version === 1) {
        this.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE executions (
            id TEXT PRIMARY KEY,
            taskId TEXT NOT NULL UNIQUE REFERENCES tasks(id),
            agentId TEXT NOT NULL REFERENCES agents(id),
            provider TEXT NOT NULL CHECK(provider IN ('codex', 'claude')),
            status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed')),
            output TEXT, error TEXT, startedAt TEXT NOT NULL, finishedAt TEXT,
            CHECK (
              (status = 'running' AND output IS NULL AND error IS NULL AND finishedAt IS NULL) OR
              (status = 'completed' AND output IS NOT NULL AND error IS NULL AND finishedAt IS NOT NULL) OR
              (status = 'failed' AND output IS NULL AND error IS NOT NULL AND finishedAt IS NOT NULL)
            )
          ) STRICT;
          PRAGMA user_version = 2;
          COMMIT;
        `);
      }
      if (version === 0 || version === 1 || version === 2) {
        this.db.exec(`
          BEGIN IMMEDIATE;
          ALTER TABLE executions ADD COLUMN validation TEXT;
          PRAGMA user_version = 3;
          COMMIT;
        `);
      }
      if (version === 0 || version === 1 || version === 2 || version === 3) {
        this.db.exec(`BEGIN IMMEDIATE;
          ALTER TABLE executions ADD COLUMN changes TEXT;
          PRAGMA user_version = 4;
          COMMIT;`);
      }
      if (version !== 5 && version !== 6) {
        this.db.exec(`BEGIN IMMEDIATE;
          ALTER TABLE tasks ADD COLUMN dependsOnTaskId TEXT REFERENCES tasks(id)
            CHECK(dependsOnTaskId IS NULL OR dependsOnTaskId != id);
          PRAGMA user_version = 5;
          COMMIT;`);
      }
      if (version !== 6) {
        this.db.exec(`BEGIN IMMEDIATE;
          ALTER TABLE executions ADD COLUMN review TEXT;
          PRAGMA user_version = 6;
          COMMIT;`);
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
    this.db.prepare('INSERT INTO tasks (id, title, agentId, status, createdAt, updatedAt, dependsOnTaskId) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(task.id, task.title, task.agentId, task.status, task.createdAt, task.updatedAt, task.dependsOnTaskId);
  }

  tasks(): Task[] {
    return this.db.prepare(`SELECT t.*, p.status AS dependencyStatus FROM tasks t
      LEFT JOIN tasks p ON p.id = t.dependsOnTaskId ORDER BY t.rowid`).all() as unknown as Task[];
  }

  task(id: string): Task | undefined {
    return this.db.prepare(`SELECT t.*, p.status AS dependencyStatus FROM tasks t
      LEFT JOIN tasks p ON p.id = t.dependsOnTaskId WHERE t.id = ?`).get(id) as unknown as Task | undefined;
  }

  updateTask(task: Task, previous: Task): boolean {
    // Compare the state used during validation, including reassignment, in one write.
    return this.db.prepare(`UPDATE tasks SET agentId = ?, status = ?, updatedAt = ?
      WHERE id = ? AND status = ? AND agentId = ?
      AND (? != 'running' OR dependsOnTaskId IS NULL OR
        EXISTS (SELECT 1 FROM tasks parent WHERE parent.id = tasks.dependsOnTaskId AND parent.status = 'completed'))
      AND NOT EXISTS (SELECT 1 FROM executions WHERE taskId = tasks.id AND status = 'running')`).run(
      task.agentId, task.status, task.updatedAt, task.id, previous.status, previous.agentId, task.status,
    ).changes === 1;
  }


  executions(taskId: string): Execution[] {
    return this.db.prepare('SELECT * FROM executions WHERE taskId = ? ORDER BY rowid').all(taskId).map((row) => this.decodeExecution(row));
  }

  execution(id: string): Execution | undefined {
    const row = this.db.prepare('SELECT * FROM executions WHERE id = ?').get(id);
    return row ? this.decodeExecution(row) : undefined;
  }

  private decodeExecution(row: Record<string, unknown>): Execution {
    return { ...row, validation: row.validation === null ? null : JSON.parse(row.validation as string),
      changes: row.changes === null ? null : JSON.parse(row.changes as string),
      review: row.review === null ? null : JSON.parse(row.review as string) } as Execution;
  }

  private transaction(action: () => boolean): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const success = action();
      this.db.exec(success ? 'COMMIT' : 'ROLLBACK');
      return success;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  startExecution(execution: Execution): boolean {
    return this.transaction(() => {
      const changed = this.db.prepare(`UPDATE tasks SET status = 'running', updatedAt = ?
        WHERE id = ? AND agentId = ? AND status = 'pending'
        AND (dependsOnTaskId IS NULL OR EXISTS
          (SELECT 1 FROM tasks parent WHERE parent.id = tasks.dependsOnTaskId AND parent.status = 'completed'))
        AND NOT EXISTS (SELECT 1 FROM executions WHERE taskId = tasks.id)`)
        .run(execution.startedAt, execution.taskId, execution.agentId).changes;
      if (changed !== 1) return false;
      this.db.prepare(`INSERT INTO executions (id, taskId, agentId, provider, status, output, error, startedAt, finishedAt)
        VALUES (?, ?, ?, ?, 'running', NULL, NULL, ?, NULL)`)
        .run(execution.id, execution.taskId, execution.agentId, execution.provider, execution.startedAt);
      return true;
    });
  }

  finishExecution(execution: Execution): boolean {
    return this.transaction(() => {
      const changed = this.db.prepare(`UPDATE executions SET status = ?, output = ?, error = ?, finishedAt = ?, validation = ?, changes = ?, review = ?
        WHERE id = ? AND taskId = ? AND agentId = ? AND status = 'running'`)
        .run(execution.status, execution.output, execution.error, execution.finishedAt,
          execution.validation === null ? null : JSON.stringify(execution.validation),
          execution.changes === null ? null : JSON.stringify(execution.changes),
          execution.review === null ? null : JSON.stringify(execution.review),
          execution.id, execution.taskId, execution.agentId).changes;
      if (changed !== 1) return false;
      return this.db.prepare(`UPDATE tasks SET status = ?, updatedAt = ?
        WHERE id = ? AND agentId = ? AND status = 'running'`)
        .run(execution.status, execution.finishedAt, execution.taskId, execution.agentId).changes === 1;
    });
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
