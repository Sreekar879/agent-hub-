import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { runDemo } from '../src/demo.js';
import { DemoClient } from '../src/demo-client.js';
import { createApp } from '../src/server.js';
import { Storage } from '../src/storage.js';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../src/demo-cli.js', import.meta.url));

function directory(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'hub-demo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('two simulated agents complete the workflow and persist both handoffs', { timeout: 15000 }, async (t) => {
  const file = join(directory(t), 'demo.sqlite');
  const logs: string[] = [];
  const result = await runDemo(file, (line) => logs.push(line));
  assert.equal(result.summary, '3 of 4 sample builds passed (75% success).');
  assert.equal(result.messageCount, 2);
  assert.equal(result.databasePath, file);
  assert.equal(result.tasks.length, 2);
  assert.ok(result.tasks.every((task) => task.status === 'completed'));
  assert.ok(logs.includes('Researcher: running'));
  assert.ok(logs.includes('Writer: completed'));
  const stored = new Storage(file);
  try {
    const agents = stored.agents();
    assert.deepEqual(agents.map((agent) => agent.name), ['demo-researcher', 'demo-writer']);
    assert.deepEqual(stored.tasks(), result.tasks);
    const messages = stored.messages(100);
    assert.equal(messages[0]?.from, agents[0]?.id);
    assert.equal(messages[0]?.to, agents[1]?.id);
    assert.deepEqual(JSON.parse(messages[0]!.content), { total: 4, passed: 3 });
    assert.equal(messages[1]?.from, agents[1]?.id);
    assert.equal(messages[1]?.to, agents[0]?.id);
    assert.equal(messages[1]?.content, result.summary);
  } finally { stored.close(); }
});

test('demo CLI is repeatable, exits cleanly and leaves separate databases', { timeout: 20000 }, async (t) => {
  const cwd = directory(t);
  for (let run = 0; run < 2; run++) {
    const result = await exec(process.execPath, [entry], { cwd, timeout: 8000 });
    assert.match(result.stdout, /3 of 4 sample builds passed \(75% success\)/);
    assert.match(result.stdout, /2 completed tasks, 2 messages/);
    assert.match(result.stdout, /Demo complete/);
  }
  const files = readdirSync(join(cwd, 'data')).filter((file) => file.endsWith('.sqlite'));
  assert.equal(files.length, 2);
  for (const file of files) {
    const storage = new Storage(join(cwd, 'data', file));
    try { assert.equal(storage.tasks().length, 2); } finally { storage.close(); }
  }
});

test('demo CLI exits nonzero when the database cannot be created', async (t) => {
  const cwd = directory(t);
  writeFileSync(join(cwd, 'data'), 'A file prevents creating the data directory');
  await assert.rejects(exec(process.execPath, [entry], { cwd, timeout: 8000 }), (error: unknown) => {
    const failure = error as { code: number; stderr: string; stdout: string };
    assert.equal(failure.code, 1);
    assert.match(failure.stderr, /Demo failed/);
    assert.doesNotMatch(failure.stdout, /Demo complete/);
    return true;
  });
});

test('demo clients reject server errors instead of treating them as successful connections', async (t) => {
  const server = createApp();
  let client: DemoClient | undefined;
  t.after(async () => {
    client?.close();
    server.closeRealtime();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  client = new DemoClient(new WebSocket(`ws://127.0.0.1:${port}/ws`));
  await assert.rejects(client.bind('unregistered'), /Register the agent/);
  await assert.rejects(client.next('message'), /Register the agent/);
});
