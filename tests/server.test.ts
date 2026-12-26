import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server.js';

async function start(t: TestContext): Promise<string> {
  const server = createApp();
  t.after(async () => {
    const closed = new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('GET /health returns the JSON liveness contract', async (t) => {
  const url = await start(t);
  const response = await fetch(`${url}/health`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { status: 'ok', service: 'agent-hub' });
});

test('health routing ignores query parameters', async (t) => {
  const response = await fetch(`${await start(t)}/health?probe=ci`);
  assert.equal(response.status, 200);
  await response.text();
});

test('HEAD /health returns headers without a body', async (t) => {
  const response = await fetch(`${await start(t)}/health`, { method: 'HEAD' });
  assert.equal(response.status, 200);
  assert.ok(Number(response.headers.get('content-length')) > 0);
  assert.equal(await response.text(), '');
});

test('unknown paths return JSON 404', async (t) => {
  const url = await start(t);
  for (const path of ['/index.html', '/unknown', '/health/extra', '/src/server.ts', '/%2e%2e/package.json']) {
    const response = await fetch(`${url}${path}`);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'Not found' });
  }
});

test('unsupported health methods return 405 with allowed methods', async (t) => {
  const url = await start(t);
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
    const response = await fetch(`${url}/health`, { method });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'GET, HEAD');
    assert.deepEqual(await response.json(), { error: 'Method not allowed' });
  }
});

function register(url: string, body: unknown): Promise<Response> {
  return fetch(`${url}/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
  });
}

test('registers an agent and lists its stable ID, normalized name and timestamp', async (t) => {
  const url = await start(t);
  assert.deepEqual(await (await fetch(`${url}/agents`)).json(), { agents: [] });
  const response = await register(url, { name: ' Researcher_1 ' });
  assert.equal(response.status, 201);
  const result = await response.json() as { agent: { id: string; name: string; createdAt: string } };
  assert.match(result.agent.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(result.agent.name, 'Researcher_1');
  assert.equal(new Date(result.agent.createdAt).toISOString(), result.agent.createdAt);
  assert.deepEqual(await (await fetch(`${url}/agents?view=all`)).json(), { agents: [result.agent] });
});

test('simultaneous case-insensitive duplicates create exactly one registration', async (t) => {
  const url = await start(t);
  const responses = await Promise.all([
    register(url, { name: 'Worker' }), register(url, { name: ' worker ' }),
  ]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
  for (const response of responses) await response.text();
  const result = await (await fetch(`${url}/agents`)).json() as { agents: unknown[] };
  assert.equal(result.agents.length, 1);
});

test('rejects invalid names and payload shapes without creating records', async (t) => {
  const url = await start(t);
  for (const body of [null, [], {}, 'worker', { name: 123 }, { name: '' },
    { name: '   ' }, { name: 'two words' }, { name: '-worker' },
    { name: 'a'.repeat(65) }, { name: 'worker', id: 'spoofed' }]) {
    const response = await register(url, body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(typeof ((await response.json()) as { error: unknown }).error, 'string');
  }
  assert.deepEqual(await (await fetch(`${url}/agents`)).json(), { agents: [] });
});

test('accepts minimum and maximum name lengths with distinct IDs', async (t) => {
  const url = await start(t);
  const ids = new Set<string>();
  for (const name of ['A', 'b'.repeat(64), 'worker-2']) {
    const response = await register(url, { name });
    assert.equal(response.status, 201);
    ids.add(((await response.json()) as { agent: { id: string } }).agent.id);
  }
  assert.equal(ids.size, 3);
});

test('rejects malformed JSON and unsupported content types', async (t) => {
  const url = await start(t);
  for (const body of ['', '{broken']) {
    const response = await fetch(`${url}/agents`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'Request body must be valid JSON' });
  }
  const response = await fetch(`${url}/agents`, { method: 'POST', body: '{"name":"worker"}' });
  assert.equal(response.status, 415);
  await response.text();
});

test('rejects oversized bodies including chunked requests, then remains usable', async (t) => {
  const url = await start(t);
  const response = await register(url, { name: 'a'.repeat(9000) });
  assert.equal(response.status, 413);
  await response.text();
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(`${url}/agents`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
    }, (result) => {
      result.resume();
      result.on('end', () => resolve(result.statusCode));
    });
    request.on('error', reject);
    request.write('{"name":"');
    request.write('a'.repeat(9000));
    request.end('"}');
  });
  assert.equal(status, 413);
  assert.deepEqual(await (await fetch(`${url}/agents`)).json(), { agents: [] });
  const valid = await register(url, { name: 'worker' });
  assert.equal(valid.status, 201);
  await valid.text();
});

test('agent HEAD and unsupported methods advertise the correct contract', async (t) => {
  const url = await start(t);
  const head = await fetch(`${url}/agents`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    const response = await fetch(`${url}/agents`, { method });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'GET, HEAD, POST');
    await response.text();
  }
});

test('registrations are isolated per server instance', async (t) => {
  const first = await start(t);
  const second = await start(t);
  const response = await register(first, { name: 'worker' });
  assert.equal(response.status, 201);
  await response.text();
  assert.deepEqual(await (await fetch(second + '/agents')).json(), { agents: [] });
});

test('dashboard serves only public assets with browser protections and HEAD support', async (t) => {
  const url = await start(t);
  for (const [path, type] of [['/', 'text/html'], ['/dashboard.css', 'text/css'], ['/dashboard.js', 'text/javascript']]) {
    const response = await fetch(`${url}${path}`);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('content-type')?.startsWith(type!));
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
    assert.ok((await response.text()).length > 0);
    const head = await fetch(`${url}${path}`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    const post = await fetch(`${url}${path}`, { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
    await post.text();
  }
});
