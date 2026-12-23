import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { createApp } from '../src/server.js';

type Event = Record<string, unknown>;

async function harness(t: TestContext) {
  const server = createApp();
  const clients: WebSocket[] = [];
  t.after(async () => {
    for (const client of clients) client.terminate();
    server.closeRealtime();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;

  async function register(name: string): Promise<string> {
    const response = await fetch(`${url}/agents`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    assert.equal(response.status, 201);
    return ((await response.json()) as { agent: { id: string } }).agent.id;
  }

  async function open() {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    clients.push(socket);
    const queued: Event[] = [];
    let waiter: ((event: Event) => void) | undefined;
    socket.on('message', (data) => {
      const event = JSON.parse(data.toString()) as Event;
      if (waiter) { const resolve = waiter; waiter = undefined; resolve(event); }
      else queued.push(event);
    });
    await once(socket, 'open');
    const next = (): Promise<Event> => {
      const event = queued.shift();
      if (event) return Promise.resolve(event);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiter = undefined; reject(new Error('No WebSocket event')); }, 2000);
        waiter = (value) => { clearTimeout(timer); resolve(value); };
      });
    };
    return { socket, next, send: (event: object) => socket.send(JSON.stringify(event)) };
  }

  async function connect(id: string) {
    const client = await open();
    client.send({ type: 'connect', agentId: id });
    assert.deepEqual(await client.next(), { type: 'connected', agentId: id });
    return client;
  }
  return { server, port, register, open, connect };
}

test('delivers direct messages with server-assigned sender and matching acknowledgement', async (t) => {
  const h = await harness(t);
  const firstId = await h.register('researcher');
  const secondId = await h.register('writer');
  const first = await h.connect(firstId);
  const second = await h.connect(secondId);
  first.send({ type: 'message', to: secondId, content: 'Research is ready' });
  const received = await second.next();
  assert.equal(received.type, 'message');
  assert.equal(received.from, firstId);
  assert.equal(received.to, secondId);
  assert.equal(received.content, 'Research is ready');
  assert.match(String(received.id), /^[0-9a-f-]{36}$/);
  assert.equal(new Date(String(received.createdAt)).toISOString(), received.createdAt);
  assert.deepEqual(await first.next(), { type: 'sent', messageId: received.id });
  second.send({ type: 'message', to: firstId, content: 'Thanks' });
  assert.equal((await first.next()).content, 'Thanks');
  assert.equal((await second.next()).type, 'sent');
});

test('requires a registered identity before messages and prevents duplicate connections', async (t) => {
  const h = await harness(t);
  const client = await h.open();
  client.send({ type: 'message', to: 'missing', content: 'hello' });
  assert.equal((await client.next()).code, 'CONNECT_REQUIRED');
  client.send({ type: 'connect', agentId: 'missing' });
  assert.equal((await client.next()).code, 'AGENT_NOT_FOUND');
  const id = await h.register('worker');
  await h.connect(id);
  client.send({ type: 'connect', agentId: id });
  assert.equal((await client.next()).code, 'ALREADY_CONNECTED');
});

test('reports offline and unknown recipients without claiming a send', async (t) => {
  const h = await harness(t);
  const first = await h.connect(await h.register('sender'));
  const offline = await h.register('offline');
  first.send({ type: 'message', to: offline, content: 'hello' });
  assert.equal((await first.next()).code, 'RECIPIENT_OFFLINE');
  first.send({ type: 'message', to: 'missing', content: 'hello' });
  assert.equal((await first.next()).code, 'AGENT_NOT_FOUND');
});

test('rejects invalid frames and sender spoofing while preserving the connection', async (t) => {
  const h = await harness(t);
  const id = await h.register('worker');
  const client = await h.connect(id);
  for (const text of ['{broken', 'null', '[]', JSON.stringify({ type: 'unknown' }),
    JSON.stringify({ type: 'message', to: id, content: ' ' }),
    JSON.stringify({ type: 'message', to: id, content: 'x'.repeat(4097) }),
    JSON.stringify({ type: 'message', to: id, content: 'hello', from: 'spoofed' }),
    JSON.stringify({ type: 'connect', agentId: 'another' })]) {
    client.socket.send(text);
    assert.equal((await client.next()).code, 'INVALID_MESSAGE');
  }
  client.socket.send(Buffer.from('{}'));
  assert.equal((await client.next()).code, 'INVALID_MESSAGE');
  client.send({ type: 'message', to: id, content: 'x'.repeat(4096) });
  assert.equal((await client.next()).content, 'x'.repeat(4096));
  assert.equal((await client.next()).type, 'sent');
});

test('disconnect releases the identity for reconnecting and subsequent delivery', async (t) => {
  const h = await harness(t);
  const id = await h.register('worker');
  const client = await h.connect(id);
  client.socket.close();
  await once(client.socket, 'close');
  const replacement = await h.connect(id);
  replacement.send({ type: 'message', to: id, content: 'reconnected' });
  assert.equal((await replacement.next()).content, 'reconnected');
  assert.equal((await replacement.next()).type, 'sent');
});

test('oversized frames close the client and leave the server usable', async (t) => {
  const h = await harness(t);
  const client = await h.connect(await h.register('large'));
  const closed = once(client.socket, 'close');
  client.socket.send('x'.repeat(17 * 1024));
  assert.equal((await closed)[0], 1009);
  await h.connect(await h.register('healthy'));
});

test('unknown WebSocket routes return HTTP 404', async (t) => {
  const h = await harness(t);
  await new Promise<void>((resolve, reject) => {
    const client = new WebSocket(`ws://127.0.0.1:${h.port}/wrong`);
    client.on('error', reject);
    client.on('unexpected-response', (_request, response) => {
      response.resume();
      try { assert.equal(response.statusCode, 404); resolve(); }
      catch (error) { reject(error); }
      client.removeListener('error', reject);
      client.on('error', () => {});
      client.terminate();
    });
  });
});

test('shutdown closes connected peers with a going-away status', async (t) => {
  const h = await harness(t);
  const client = await h.connect(await h.register('worker'));
  const closed = once(client.socket, 'close');
  h.server.closeRealtime();
  assert.equal((await closed)[0], 1001);
});

test('connections without an identity expire', { timeout: 8000 }, async (t) => {
  const h = await harness(t);
  const client = await h.open();
  assert.equal((await once(client.socket, 'close'))[0], 1008);
});
