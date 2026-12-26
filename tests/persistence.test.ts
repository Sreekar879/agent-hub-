import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';

const moduleUrl = new URL('../src/server.js', import.meta.url).href;

async function boot(t: TestContext, filename: string) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createApp } from ${JSON.stringify(moduleUrl)};
    const server = createApp({ databasePath: process.env.DATABASE_PATH });
    server.listen(0, '127.0.0.1', () => console.log(server.address().port));
  `], { env: { ...process.env, DATABASE_PATH: filename }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server startup timed out')), 5000);
    child.stdout.once('data', (data: Buffer) => { clearTimeout(timer); resolve(Number(data.toString().trim())); });
    child.once('exit', () => { clearTimeout(timer); reject(new Error('Server exited before listening')); });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  const base = `http://127.0.0.1:${port}`;
  const write = (path: string, method: string, body: object) => fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const connect = async (id: string) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    t.after(() => socket.terminate());
    await once(socket, 'open');
    const ready = once(socket, 'message');
    socket.send(JSON.stringify({ type: 'connect', agentId: id }));
    assert.equal(JSON.parse(String((await ready)[0])).type, 'connected');
    return socket;
  };
  return { base, write, connect, crash: async () => { child.kill('SIGKILL'); await exited; } };
}

test('a fresh process recovers agents, completed tasks, and accepted message history after a crash', { timeout: 15000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-restart-'));
  // Child cleanup hooks run before removing files via a nested test scope.
  try {
    await t.test('persist and recover', async (scope) => {
      const file = join(dir, 'hub.sqlite');
      const first = await boot(scope, file);
      const a = await (await first.write('/agents', 'POST', { name: 'sender' })).json() as { agent: { id: string } };
      const b = await (await first.write('/agents', 'POST', { name: 'recipient' })).json() as { agent: { id: string } };
      const created = await (await first.write('/tasks', 'POST', { title: 'Durable task', agentId: b.agent.id })).json() as { task: { id: string } };
      await (await first.write(`/tasks/${created.task.id}`, 'PATCH', { status: 'running' })).text();
      const completed = await (await first.write(`/tasks/${created.task.id}`, 'PATCH', { status: 'completed' })).json();
      const sender = await first.connect(a.agent.id);
      const recipient = await first.connect(b.agent.id);
      const history: unknown[] = [];
      for (const content of ['first message', 'second message']) {
        const received = once(recipient, 'message');
        const ack = once(sender, 'message');
        sender.send(JSON.stringify({ type: 'message', to: b.agent.id, content }));
        const message = JSON.parse(String((await received)[0]));
        history.push(message);
        assert.deepEqual(JSON.parse(String((await ack)[0])), { type: 'sent', messageId: message.id });
      }
      await first.crash();
      const second = await boot(scope, file);
      assert.deepEqual(await (await fetch(second.base + '/agents')).json(), { agents: [a.agent, b.agent] });
      assert.deepEqual(await (await fetch(second.base + `/tasks/${created.task.id}`)).json(), completed);
      assert.deepEqual(await (await fetch(second.base + '/messages')).json(), { messages: history });
      assert.deepEqual(await (await fetch(second.base + '/messages?limit=1')).json(), { messages: history.slice(-1) });
      const duplicate = await second.write('/agents', 'POST', { name: 'SENDER' });
      assert.equal(duplicate.status, 409); await duplicate.text();
      const invalid = await second.write(`/tasks/${created.task.id}`, 'PATCH', { status: 'running' });
      assert.equal(invalid.status, 409); await invalid.text();
      const reconnected = await second.connect(a.agent.id);
      const offline = once(reconnected, 'message');
      reconnected.send(JSON.stringify({ type: 'message', to: b.agent.id, content: 'not accepted' }));
      assert.equal(JSON.parse(String((await offline)[0])).code, 'RECIPIENT_OFFLINE');
      assert.deepEqual(await (await fetch(second.base + '/messages')).json(), { messages: history });
      for (const query of ['limit=0', 'limit=101', 'limit=no', 'limit=1&limit=2', 'other=1']) {
        const response = await fetch(second.base + '/messages?' + query);
        assert.equal(response.status, 400); await response.text();
      }
      const head = await fetch(second.base + '/messages', { method: 'HEAD' });
      assert.equal(head.status, 200); assert.equal(await head.text(), '');
      const post = await second.write('/messages', 'POST', {});
      assert.equal(post.status, 405); await post.text();
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('failed message inserts return STORAGE_ERROR without forwarding or recording a message', { timeout: 10000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-write-failure-'));
  try {
    await t.test('recover after a rejected write', async (scope) => {
      const filename = join(dir, 'hub.sqlite');
      const app = await boot(scope, filename);
      const ids: string[] = [];
      for (const name of ['sender', 'recipient']) {
        const response = await app.write('/agents', 'POST', { name });
        const data = await response.json() as { agent: { id: string } };
        ids.push(data.agent.id);
      }
      const sender = await app.connect(ids[0]!);
      const recipient = await app.connect(ids[1]!);
      const received: unknown[] = [];
      recipient.on('message', (data) => received.push(JSON.parse(data.toString())));
      const db = new DatabaseSync(filename);
      try {
        db.exec(`CREATE TRIGGER reject_message BEFORE INSERT ON messages
          BEGIN SELECT RAISE(ABORT, 'simulated disk write failure'); END`);
        const failure = once(sender, 'message');
        sender.send(JSON.stringify({ type: 'message', to: ids[1], content: 'not saved' }));
        assert.equal(JSON.parse(String((await failure)[0])).code, 'STORAGE_ERROR');
        assert.deepEqual(received, []);
        assert.deepEqual(await (await fetch(app.base + '/messages')).json(), { messages: [] });
        db.exec('DROP TRIGGER reject_message');
        const delivery = once(recipient, 'message');
        const ack = once(sender, 'message');
        sender.send(JSON.stringify({ type: 'message', to: ids[1], content: 'saved' }));
        const message = JSON.parse(String((await delivery)[0]));
        assert.equal(JSON.parse(String((await ack)[0])).type, 'sent');
        assert.deepEqual(await (await fetch(app.base + '/messages')).json(), { messages: [message] });
      } finally { db.close(); }
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
