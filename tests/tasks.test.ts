import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { AgentRegistry, RequestError } from '../src/agents.js';
import { TaskRegistry, type Task, type TaskStatus } from '../src/tasks.js';
import { createApp } from '../src/server.js';

const statuses: TaskStatus[] = ['pending', 'running', 'completed', 'failed'];
for (const from of statuses) {
  for (const to of statuses) {
    test(`task transition ${from} -> ${to}`, (t) => {
      const agents = new AgentRegistry();
      t.after(() => agents.storage.close());
      const agent = agents.register({ name: 'worker' });
      const tasks = new TaskRegistry(agents);
      const task = tasks.create({ title: 'Research', agentId: agent.id });
      if (from !== 'pending') tasks.update(task.id, { status: 'running' });
      if (from === 'completed' || from === 'failed') tasks.update(task.id, { status: from });
      const before = tasks.get(task.id);
      const allowed = (from === 'pending' && to === 'running') ||
        (from === 'running' && (to === 'completed' || to === 'failed'));
      if (allowed) {
        assert.equal(tasks.update(task.id, { status: to }).status, to);
      } else {
        assert.throws(() => tasks.update(task.id, { status: to }),
          (error: unknown) => error instanceof RequestError && error.status === 409);
        assert.deepEqual(tasks.get(task.id), before);
      }
    });
  }
}

async function harness(t: TestContext) {
  const server = createApp();
  t.after(async () => {
    server.closeRealtime();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const write = (path: string, method: string, body: unknown) => fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const register = async (name: string): Promise<string> => {
    const response = await write('/agents', 'POST', { name });
    assert.equal(response.status, 201);
    return ((await response.json()) as { agent: { id: string } }).agent.id;
  };
  const create = async (agentId: string): Promise<Task> => {
    const response = await write('/tasks', 'POST', { title: ' Research topic ', agentId });
    assert.equal(response.status, 201);
    const { task } = await response.json() as { task: Task };
    assert.equal(response.headers.get('location'), `/tasks/${task.id}`);
    return task;
  };
  return { base, write, register, create };
}

test('HTTP create, read, list and complete a task assigned to an offline registered agent', async (t) => {
  const h = await harness(t);
  assert.deepEqual(await (await fetch(h.base + '/tasks')).json(), { tasks: [] });
  const agentId = await h.register('worker');
  const task = await h.create(agentId);
  assert.equal(task.title, 'Research topic');
  assert.equal(task.agentId, agentId);
  assert.equal(task.status, 'pending');
  assert.match(task.id, /^[0-9a-f-]{36}$/);
  assert.equal(new Date(task.createdAt).toISOString(), task.createdAt);
  assert.equal(task.updatedAt, task.createdAt);
  assert.deepEqual(await (await fetch(h.base + `/tasks/${task.id}`)).json(), { task });
  assert.deepEqual(await (await fetch(h.base + '/tasks')).json(), { tasks: [task] });
  for (const status of ['running', 'completed']) {
    const response = await h.write(`/tasks/${task.id}`, 'PATCH', { status });
    assert.equal(response.status, 200);
    const updated = ((await response.json()) as { task: Task }).task;
    assert.equal(updated.status, status);
    assert.equal(updated.createdAt, task.createdAt);
    assert.ok(updated.updatedAt >= task.updatedAt);
  }
});

test('reassigns pending tasks only and preserves state after a rejected update', async (t) => {
  const h = await harness(t);
  const first = await h.register('first');
  const second = await h.register('second');
  const task = await h.create(first);
  let response = await h.write(`/tasks/${task.id}`, 'PATCH', { agentId: second });
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { task: Task }).task.agentId, second);
  response = await h.write(`/tasks/${task.id}`, 'PATCH', { status: 'running' });
  const before = await response.json();
  response = await h.write(`/tasks/${task.id}`, 'PATCH', { agentId: first });
  assert.equal(response.status, 409);
  await response.text();
  assert.deepEqual(await (await fetch(h.base + `/tasks/${task.id}`)).json(), before);
});

test('rejects invalid creation input and unknown assignees without creating tasks', async (t) => {
  const h = await harness(t);
  const agentId = await h.register('worker');
  for (const input of [null, [], {}, { title: 'x' }, { title: '', agentId },
    { title: ' '.repeat(4), agentId }, { title: 2, agentId },
    { title: 'x'.repeat(201), agentId }, { title: 'x', agentId: 3 },
    { title: 'x', agentId, status: 'completed' }]) {
    const response = await h.write('/tasks', 'POST', input);
    assert.equal(response.status, 400);
    await response.text();
  }
  const response = await h.write('/tasks', 'POST', { title: 'x', agentId: 'missing' });
  assert.equal(response.status, 404);
  await response.text();
  assert.deepEqual(await (await fetch(h.base + '/tasks')).json(), { tasks: [] });
  for (const title of ['x', 'x'.repeat(200)]) {
    const valid = await h.write('/tasks', 'POST', { title, agentId });
    assert.equal(valid.status, 201);
    await valid.text();
  }
});

test('invalid patches and missing task IDs return errors without changing state', async (t) => {
  const h = await harness(t);
  const agentId = await h.register('worker');
  const task = await h.create(agentId);
  for (const input of [null, [], {}, { status: 'unknown' }, { title: 'changed' },
    { agentId, status: 'running' }, { status: 1 }, { agentId: '' }]) {
    const response = await h.write(`/tasks/${task.id}`, 'PATCH', input);
    assert.equal(response.status, 400);
    await response.text();
  }
  const missing = await h.write(`/tasks/${task.id}`, 'PATCH', { agentId: 'missing' });
  assert.equal(missing.status, 404);
  await missing.text();
  assert.deepEqual(await (await fetch(h.base + `/tasks/${task.id}`)).json(), { task });
  for (const method of ['GET', 'PATCH']) {
    const response = method === 'GET' ? await fetch(h.base + '/tasks/missing') :
      await h.write('/tasks/missing', 'PATCH', { status: 'running' });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'Task not found' });
  }
});

test('competing terminal updates produce one success and one conflict', async (t) => {
  const h = await harness(t);
  const task = await h.create(await h.register('worker'));
  await (await h.write(`/tasks/${task.id}`, 'PATCH', { status: 'running' })).text();
  const responses = await Promise.all(['completed', 'failed'].map((status) =>
    h.write(`/tasks/${task.id}`, 'PATCH', { status })));
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
  const winner = responses.find((response) => response.status === 200)!;
  const saved = await winner.json();
  for (const response of responses) if (response !== winner) await response.text();
  assert.deepEqual(await (await fetch(h.base + `/tasks/${task.id}`)).json(), saved);
});

test('task routes enforce JSON, body limits, HEAD and method contracts', async (t) => {
  const h = await harness(t);
  const task = await h.create(await h.register('worker'));
  for (const [path, method] of [['/tasks', 'POST'], [`/tasks/${task.id}`, 'PATCH']]) {
    for (const [body, type, expected] of [['{broken', 'application/json', 400],
      ['{}', 'text/plain', 415], ['x'.repeat(9000), 'application/json', 413]] as const) {
      const response = await fetch(h.base + path, { method: method!, headers: { 'Content-Type': type }, body });
      assert.equal(response.status, expected);
      await response.text();
    }
  }
  for (const path of ['/tasks', `/tasks/${task.id}`, '/tasks/missing']) {
    const response = await fetch(h.base + path, { method: 'HEAD' });
    assert.equal(response.status, path.endsWith('missing') ? 404 : 200);
    assert.equal(await response.text(), '');
  }
  for (const [path, allow] of [['/tasks', 'GET, HEAD, POST'], [`/tasks/${task.id}`, 'GET, HEAD, PATCH']]) {
    const response = await fetch(h.base + path, { method: 'DELETE' });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), allow);
    await response.text();
  }
});

test('task storage is isolated between server instances', async (t) => {
  const first = await harness(t);
  const second = await harness(t);
  await first.create(await first.register('worker'));
  assert.deepEqual(await (await fetch(second.base + '/tasks')).json(), { tasks: [] });
});
