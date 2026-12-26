import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { DemoClient } from './demo-client.js';
import { createApp } from './server.js';
import { Storage } from './storage.js';
import type { Agent } from './agents.js';
import type { Task } from './tasks.js';

export interface DemoResult {
  summary: string;
  tasks: Task[];
  messageCount: number;
  databasePath: string;
}

/** Run deterministic simulated agents over real HTTP/WebSocket APIs and verify saved results. */
export async function runDemo(databasePath: string, log: (line: string) => void = console.log): Promise<DemoResult> {
  const server = createApp({ databasePath });
  const clients: DemoClient[] = [];
  let closed = false;
  const stop = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const client of clients) client.close();
    server.closeRealtime();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    server.closeStorage();
  };

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    async function api<T>(path: string, method = 'GET', body?: object): Promise<T> {
      const response = await fetch(base + path, {
        method, signal: AbortSignal.timeout(5000),
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${await response.text()}`);
      return await response.json() as T;
    }
    const register = async (name: string) => (await api<{ agent: Agent }>('/agents', 'POST', { name })).agent;
    const researcher = await register('demo-researcher');
    const writer = await register('demo-writer');
    const connect = async (agent: Agent) => {
      const client = new DemoClient(new WebSocket(`ws://127.0.0.1:${port}/ws`));
      clients.push(client);
      await client.bind(agent.id);
      return client;
    };
    const researcherClient = await connect(researcher);
    const writerClient = await connect(writer);
    const researchTask = (await api<{ task: Task }>('/tasks', 'POST', {
      title: 'Analyze sample build results', agentId: researcher.id,
    })).task;
    const writingTask = (await api<{ task: Task }>('/tasks', 'POST', {
      title: 'Write a summary from the research', agentId: writer.id,
    })).task;
    const status = async (task: Task, value: 'running' | 'completed' | 'failed') => {
      await api(`/tasks/${task.id}`, 'PATCH', { status: value });
      log(`${task.agentId === researcher.id ? 'Researcher' : 'Writer'}: ${value}`);
    };
    log('Two simulated agents connected; two pending tasks assigned. No AI API calls.');

    async function research(): Promise<void> {
      await status(researchTask, 'running');
      try {
        const sampleBuilds = ['passed', 'passed', 'failed', 'passed'];
        const facts = { total: sampleBuilds.length, passed: sampleBuilds.filter((value) => value === 'passed').length };
        await researcherClient.send(writer.id, JSON.stringify(facts));
        log('Researcher: sent build results to Writer.');
        await status(researchTask, 'completed');
      } catch (error) {
        await status(researchTask, 'failed');
        throw error;
      }
    }
    async function write(): Promise<string> {
      const message = await writerClient.next('message');
      if (message.from !== researcher.id || !message.content) throw new Error('Unexpected research message');
      await status(writingTask, 'running');
      try {
        const facts = JSON.parse(message.content) as { total: number; passed: number };
        if (!Number.isInteger(facts.total) || !Number.isInteger(facts.passed) ||
            facts.total <= 0 || facts.passed < 0 || facts.passed > facts.total) throw new Error('Invalid build results');
        const summary = `${facts.passed} of ${facts.total} sample builds passed (${Math.round(facts.passed / facts.total * 100)}% success).`;
        await writerClient.send(researcher.id, summary);
        await status(writingTask, 'completed');
        return summary;
      } catch (error) {
        await status(writingTask, 'failed');
        throw error;
      }
    }

    // Start the receiving worker before publishing research. Each reports progress via HTTP.
    const writerWork = write();
    const researchWork = research();
    const outcomes = await Promise.allSettled([writerWork, researchWork]);
    for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
    const summary = (outcomes[0] as PromiseFulfilledResult<string>).value;
    const reply = await researcherClient.next('message');
    if (reply.from !== writer.id || reply.content !== summary) throw new Error('Summary handoff failed');
    const { tasks } = await api<{ tasks: Task[] }>('/tasks');
    if (tasks.length !== 2 || tasks.some((task) => task.status !== 'completed')) throw new Error('Tasks did not complete');
    await stop();

    // Reopen the file after server shutdown to verify durable results, not just API responses.
    const storage = new Storage(databasePath);
    try {
      const savedTasks = storage.tasks();
      const messages = storage.messages(100);
      if (savedTasks.length !== 2 || savedTasks.some((task) => task.status !== 'completed') ||
          messages.length !== 2 || messages[1]?.content !== summary) throw new Error('Saved workflow verification failed');
      log(`Summary: ${summary}`);
      log('Verified after reopening SQLite: 2 completed tasks, 2 messages.');
      return { summary, tasks: savedTasks, messageCount: messages.length, databasePath };
    } finally { storage.close(); }
  } finally { await stop(); }
}
