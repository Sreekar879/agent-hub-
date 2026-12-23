import assert from 'node:assert/strict';
import { once } from 'node:events';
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
  for (const path of ['/', '/agents', '/health/extra']) {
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
