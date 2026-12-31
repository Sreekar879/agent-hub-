import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { AgentRegistry } from '../src/agents.js';
import { ExecutionRegistry } from '../src/executions.js';
import { TaskRegistry } from '../src/tasks.js';
import { Storage } from '../src/storage.js';
import { WorkerPresence, HEARTBEAT_TIMEOUT_MS } from '../src/presence.js';
import { HeartbeatReporter } from '../src/worker-presence.js';
import { WorkerClient, runWorker, workerConfig } from '../src/codex-worker.js';
import { createApp } from '../src/server.js';

test('presence expires without mutating work, aggregates sessions and resets on restart', (t) => {
  const storage = new Storage(); t.after(() => storage.close());
  const agents = new AgentRegistry(storage); const agent = agents.register({ name: 'builder' });
  const task = new TaskRegistry(agents).create({ title: 'Build', agentId: agent.id });
  const executions = new ExecutionRegistry(storage);
  const execution = executions.start(task.id, { agentId: agent.id, provider: 'codex' });
  let now = 100000; const presence = new WorkerPresence(storage, () => now);
  const first = randomUUID(); const second = randomUUID();
  assert.equal(presence.list()[0]?.status, 'disconnected');
  assert.equal(presence.list()[0]?.lastSeenAt, null);
  presence.report(agent.id, { sessionId: first, executionId: execution.id });
  presence.report(agent.id, { sessionId: second, executionId: null });
  assert.equal(presence.list()[0]?.status, 'busy');
  assert.equal(presence.list()[0]?.activeSessions, 2);
  presence.report(agent.id, { sessionId: second, executionId: null, stopped: true });
  assert.equal(presence.list()[0]?.status, 'busy');
  now += HEARTBEAT_TIMEOUT_MS - 1;
  assert.equal(presence.list()[0]?.status, 'busy');
  now++;
  assert.equal(presence.list()[0]?.status, 'disconnected');
  assert.equal(storage.execution(execution.id)?.status, 'running');
  assert.equal(storage.task(task.id)?.status, 'running');
  presence.report(agent.id, { sessionId: second, executionId: null });
  presence.report(agent.id, { sessionId: first, executionId: null, stopped: true });
  assert.equal(presence.list()[0]?.status, 'online');
  assert.equal(new WorkerPresence(storage).list()[0]?.status, 'disconnected');
  assert.equal(new WorkerPresence(storage).list()[0]?.lastSeenAt, null);
});

test('heartbeat rejects invalid input and foreign executions; terminal reports are not busy', (t) => {
  const storage = new Storage(); t.after(() => storage.close());
  const agents = new AgentRegistry(storage); const a = agents.register({name: 'a'}); const b = agents.register({name: 'b'});
  const task = new TaskRegistry(agents).create({ title: 'Build', agentId: a.id });
  const executions = new ExecutionRegistry(storage); const e = executions.start(task.id, {agentId:a.id,provider:'codex'});
  const presence = new WorkerPresence(storage); const sessionId = randomUUID();
  for (const input of [null, [], {}, {sessionId:'bad',executionId:null}, {sessionId,executionId:4}, {sessionId,executionId:null,extra:true}, {sessionId,executionId:null,stopped:'yes'}]) {
    assert.throws(() => presence.report(a.id, input), /heartbeat|object/);
  }
  assert.throws(() => presence.report('missing', {sessionId,executionId:null}), /not found/);
  assert.throws(() => presence.report(b.id, {sessionId,executionId:e.id}), /belong/);
  executions.finish(e.id, {status:'completed',output:'Done'});
  presence.report(a.id, {sessionId,executionId:e.id});
  assert.equal(presence.list()[0]?.status,'online');
  for (let i=0;i<31;i++) presence.report(a.id,{sessionId:randomUUID(),executionId:null});
  assert.throws(() => presence.report(a.id,{sessionId:randomUUID(),executionId:null}),/Too many/);
});

test('reporter renews during work, serializes requests and stops without late online reports', async () => {
  const reports: Record<string, unknown>[] = []; let concurrent = 0; let peak = 0;
  const client = { async request(_path: string, _method: string, body: Record<string,unknown>) {
    concurrent++; peak = Math.max(peak, concurrent); await delay(5); reports.push(body); concurrent--; return {};
  } } as unknown as WorkerClient;
  const reporter = new HeartbeatReporter(client, 'agent', () => {}, 10);
  await reporter.start(); await reporter.update('execution'); await delay(55);
  await reporter.stop(); const count = reports.length; await delay(30);
  assert.equal(peak, 1); assert.equal(reports.length,count);
  assert.ok(reports.filter((r) => r.executionId === 'execution' && !r.stopped).length >= 2);
  assert.equal(reports.at(-1)?.stopped,true);
  assert.equal(new Set(reports.map((r) => r.sessionId)).size,1);
});

test('heartbeat failures are contained and later reports resume', async () => {
  let calls = 0; const logs: string[] = [];
  const client = { async request() { if (++calls <= 2) throw new Error('Unavailable'); return {}; } } as unknown as WorkerClient;
  const reporter = new HeartbeatReporter(client, 'agent', (line) => logs.push(line), 10000);
  await reporter.start(); await reporter.update('execution'); await reporter.update(null); await reporter.stop();
  assert.equal(calls,4); assert.equal(logs.length,1);
});

test('HTTP worker lifecycle shows busy during invocation then disconnected on shutdown', async (t) => {
  const server = createApp(); server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(async () => {server.closeRealtime(); const closed = new Promise<void>(resolve => server.close(() => resolve())); server.closeAllConnections(); await closed;});
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new WorkerClient(baseUrl); const agent = await client.register('worker');
  const config = workerConfig({HUB_URL:baseUrl,WORKER_NAME:'worker'},['--once']);
  await client.request('/tasks','POST',{title:'Test',agentId:agent.id});
  const states = async () => (await client.request<{workers:{status:string;activeSessions:number}[]}>('/workers')).workers;
  assert.equal((await states())[0]?.status,'disconnected');
  const result = await runWorker(config,new AbortController().signal,{client,log:()=>{},runner:{prepare:async()=>{},close:()=>{},run:async()=>{
    assert.equal((await states())[0]?.status,'busy'); return 'Done';
  }}});
  assert.equal(result.processed,1); assert.equal((await states())[0]?.status,'disconnected');
  const head = await fetch(baseUrl+'/workers',{method:'HEAD'}); assert.equal(head.status,200); assert.equal(await head.text(),'');
  const bad = await fetch(baseUrl+`/agents/${agent.id}/heartbeat`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}); assert.equal(bad.status,400);
  assert.equal((await fetch(baseUrl+'/workers',{method:'POST'})).status,405);
  assert.equal((await fetch(baseUrl+`/agents/${agent.id}/heartbeat`)).status,405);
});
