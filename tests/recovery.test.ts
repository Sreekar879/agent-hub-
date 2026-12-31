import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { AgentRegistry } from '../src/agents.js';
import { ExecutionRegistry } from '../src/executions.js';
import { TaskRegistry } from '../src/tasks.js';
import { Storage } from '../src/storage.js';
import { RecoveryRegistry } from '../src/recovery.js';
import { WorkerPresence } from '../src/presence.js';
import { createApp } from '../src/server.js';
import { WorkerClient, runWorker, workerConfig } from '../src/codex-worker.js';
import type { Task } from '../src/tasks.js';
import { prepareWorkspace } from '../src/workspaces.js';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'hub-recovery-')); t.after(() => rmSync(directory, {recursive:true,force:true}));
  const path = join(directory,'hub.sqlite'); const storage = new Storage(path); t.after(() => storage.close());
  const agents = new AgentRegistry(storage); const agent = agents.register({name:'builder'});
  const tasks = new TaskRegistry(agents); const task = tasks.create({title:'Fix fixture',agentId:agent.id});
  const runs = new ExecutionRegistry(storage); const sessionId = randomUUID();
  const execution = runs.start(task.id,{agentId:agent.id,provider:'codex',sessionId});
  let now = Date.now(); const clock = () => now;
  const recovery = new RecoveryRegistry(storage,clock);
  return { directory,path,storage,agent,tasks,task,runs,sessionId,execution,recovery,clock,advance:(ms=31000)=>{now+=ms;} };
}
const confirmed = {confirmStopped:true};

test('stale recovery is atomic, durable, idempotent, and rejects late completions', (t) => {
  const h=fixture(t); const child=h.tasks.create({title:'Review',agentId:h.agent.id,dependsOnTaskId:h.task.id});
  assert.throws(()=>h.recovery.recover(h.execution.id,confirmed),/startup grace/);
  h.advance(); assert.equal(h.recovery.list()[0]?.eligible,true);
  const second=new Storage(h.path); t.after(()=>second.close()); const other=new RecoveryRegistry(second,h.clock); h.advance();
  const first=h.recovery.recover(h.execution.id,confirmed);
  assert.equal(h.storage.execution(h.execution.id)?.status,'failed');
  assert.equal(h.storage.task(h.task.id)?.status,'failed');
  assert.equal(first.task.status,'pending'); assert.notEqual(first.task.id,h.task.id);
  assert.equal(first.task.title,h.task.title); assert.equal(first.task.agentId,h.agent.id);
  assert.equal(h.storage.task(child.id)?.dependsOnTaskId,h.task.id);
  assert.equal(h.storage.task(child.id)?.dependencyStatus,'failed');
  assert.deepEqual(other.recover(h.execution.id,confirmed),first);
  assert.equal(h.storage.tasks().length,3);
  const retryRun=new ExecutionRegistry(second).start(first.task.id,{agentId:h.agent.id,provider:'codex'});
  assert.throws(()=>h.runs.finish(h.execution.id,{status:'completed',output:'Late answer'}),/already finished/);
  assert.equal(second.execution(retryRun.id)?.status,'running');
  new ExecutionRegistry(second).finish(retryRun.id,{status:'completed',output:'New answer'});
  assert.equal(h.storage.execution(retryRun.id)?.output,'New answer');
  assert.throws(()=>h.tasks.update(h.task.id,{status:'running'}),/Cannot transition/);
  h.storage.close(); const reopened=new Storage(h.path); t.after(()=>reopened.close());
  assert.equal(reopened.recovery(h.execution.id)?.retryTaskId,first.task.id);
  assert.equal(reopened.execution(h.execution.id)?.status,'failed');
  assert.equal(reopened.execution(retryRun.id)?.output,'New answer');
});

test('fresh heartbeat and completed-result races prevent stale recovery, with session ownership', (t) => {
  const h=fixture(t); h.advance(); assert.equal(h.recovery.list()[0]?.eligible,true);
  const second=new Storage(h.path); t.after(()=>second.close());
  const presence=new WorkerPresence(second,h.clock);
  assert.throws(()=>presence.report(h.agent.id,{sessionId:randomUUID(),executionId:h.execution.id}),/another worker session/);
  presence.report(h.agent.id,{sessionId:h.sessionId,executionId:h.execution.id});
  assert.equal(h.recovery.list()[0]?.eligible,false);
  assert.throws(()=>h.recovery.recover(h.execution.id,confirmed),/active or changed/);
  h.advance(19999); assert.equal(h.recovery.list()[0]?.eligible,false);
  h.advance(1); assert.equal(h.recovery.list()[0]?.eligible,true);
  new ExecutionRegistry(second).finish(h.execution.id,{status:'completed',output:'Won before recovery'});
  assert.throws(()=>h.recovery.recover(h.execution.id,confirmed),/Only interrupted/);
  assert.equal(h.storage.tasks().length,1); assert.equal(h.storage.recoveries().length,0);
});

test('restart grants grace and preserves durable heartbeat rather than using agent online state', (t) => {
  const h=fixture(t); h.advance();
  new WorkerPresence(h.storage,h.clock).report(h.agent.id,{sessionId:h.sessionId,executionId:h.execution.id});
  const lastSeen=h.storage.executionHeartbeat(h.execution.id)?.lastSeenAt;
  h.storage.close(); const reopened=new Storage(h.path); t.after(()=>reopened.close());
  assert.equal(reopened.executionHeartbeat(h.execution.id)?.lastSeenAt,lastSeen);
  const recovery=new RecoveryRegistry(reopened,h.clock);
  h.advance(20000); assert.equal(recovery.list()[0]?.reason,'startup_grace');
  assert.throws(()=>recovery.recover(h.execution.id,confirmed),/startup grace/);
  h.advance(10000); assert.equal(recovery.list()[0]?.eligible,true);
  // A different idle session for the same agent cannot keep abandoned execution alive.
  new WorkerPresence(reopened,h.clock).report(h.agent.id,{sessionId:randomUUID(),executionId:null});
  assert.equal(recovery.list()[0]?.eligible,true);
  assert.equal(recovery.recover(h.execution.id,confirmed).task.status,'pending');
});

test('recovery rejects missing confirmation and preserves prerequisite on fresh retry', (t) => {
  const h=fixture(t); h.advance();
  for(const input of [null,{},[],{confirmStopped:false},{confirmStopped:true,extra:1}]) assert.throws(()=>h.recovery.recover(h.execution.id,input),/Confirm/);
  assert.throws(()=>h.recovery.recover('missing',confirmed),/not found/);
  h.runs.finish(h.execution.id,{status:'completed',output:'Builder ready'});
  const child=h.tasks.create({title:'Review',agentId:h.agent.id,dependsOnTaskId:h.task.id});
  const review=h.runs.start(child.id,{agentId:h.agent.id,provider:'codex'});h.advance();
  const recovered=h.recovery.recover(review.id,confirmed);
  assert.equal(recovered.task.dependsOnTaskId,h.task.id);assert.equal(recovered.task.dependencyStatus,'completed');
});

test('schema v6 migration preserves executions and initializes legacy heartbeat evidence', (t) => {
  const h=fixture(t); const before=h.storage.execution(h.execution.id); h.storage.close();
  const db=new DatabaseSync(h.path);db.exec('DROP TABLE recoveries; DROP TABLE execution_heartbeats; PRAGMA user_version = 6;');db.close();
  const migrated=new Storage(h.path);t.after(()=>migrated.close());
  assert.deepEqual(migrated.execution(h.execution.id),before);
  assert.deepEqual({...migrated.executionHeartbeat(h.execution.id)}, {sessionId:null,lastSeenAt:h.execution.startedAt});
  const recovery=new RecoveryRegistry(migrated,h.clock);h.advance();
  assert.equal(recovery.list()[0]?.trackedSession,false);
  assert.equal(recovery.recover(h.execution.id,confirmed).task.status,'pending');
  const verify=new DatabaseSync(h.path);assert.equal(verify.prepare('PRAGMA user_version').get()?.user_version,7);verify.close();
});

test('retry worktree is fresh and partial edits plus original run records remain intact', (t) => {
  const h=fixture(t); const repo=join(h.directory,'repo');
  execFileSync('git',['init','-b','main',repo],{stdio:'pipe'});
  const git=(args:string[])=>execFileSync('git',args,{cwd:repo,stdio:'pipe'});
  git(['config','user.name','Test']);git(['config','user.email','test@example.invalid']);
  writeFileSync(join(repo,'fixture.txt'),'original');git(['add','.']);git(['-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','-m','fixture']);
  const old=prepareWorkspace({repoPath:repo,taskId:h.task.id});
  writeFileSync(join(old.path,'fixture.txt'),'partial edits');
  const record=join(old.repository,'agent-hub-workspaces',`${h.task.id}.run.json`);writeFileSync(record,'{"status":"running"}');
  h.advance();const retry=h.recovery.recover(h.execution.id,confirmed);
  const fresh=prepareWorkspace({repoPath:repo,taskId:retry.task.id});
  assert.notEqual(fresh.path,old.path);assert.notEqual(fresh.branch,old.branch);
  assert.equal(readFileSync(join(fresh.path,'fixture.txt'),'utf8'),'original');
  assert.equal(readFileSync(join(old.path,'fixture.txt'),'utf8'),'partial edits');
  assert.equal(readFileSync(record,'utf8'),'{"status":"running"}');
  assert.equal(readFileSync(join(repo,'fixture.txt'),'utf8'),'original');
});

test('HTTP recovery fences a delayed worker result while a fresh worker completes the retry', async (t) => {
  let now=Date.now();const server=createApp({now:()=>now});server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeRealtime();const closed=new Promise<void>(resolve=>server.close(()=>resolve()));server.closeAllConnections();await closed;});
  const baseUrl=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;const client=new WorkerClient(baseUrl);
  const agent=await client.register('worker');const {task}=await client.request<{task:Task}>('/tasks','POST',{title:'Delayed work',agentId:agent.id});
  const config=workerConfig({HUB_URL:baseUrl,WORKER_NAME:'worker'},['--once']);
  let entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;});
  let release!:(value:string)=>void;const answer=new Promise<string>(resolve=>{release=resolve;});
  let calls=0;
  const old=runWorker(config,new AbortController().signal,{log:()=>{},runner:{prepare:async()=>{},close:()=>{},run:async()=>{calls++;entered();return answer;}}});
  // Attach rejection handling before releasing the delayed runner.
  const oldOutcome=old.then(()=>null,error=>error as Error);
  await started;now+=31000;
  const {recoveries}=await client.request<{recoveries:{sourceExecutionId:string;eligible:boolean}[]}>('/recoveries');
  assert.equal(recoveries[0]?.eligible,true);const id=recoveries[0]!.sourceExecutionId;
  const path=`/executions/${id}/recovery`;
  const invalid=await fetch(baseUrl+path,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});assert.equal(invalid.status,400);
  const [a,b]=await Promise.all([client.request<{task:Task}>(path,'POST',confirmed),client.request<{task:Task}>(path,'POST',confirmed)]);
  assert.equal(a.task.id,b.task.id);assert.notEqual(a.task.id,task.id);
  await runWorker(config,new AbortController().signal,{log:()=>{},runner:{prepare:async()=>{},close:()=>{},run:async()=>{calls++;return 'Fresh result';}}});
  release('Stale result');assert.match((await oldOutcome)?.message??'',/Could not confirm saved result/);
  assert.equal(calls,2);
  const tasks=await client.request<{tasks:Task[]}>('/tasks');assert.deepEqual(tasks.tasks.map(t=>t.status),['failed','completed']);
  const head=await fetch(baseUrl+'/recoveries',{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'');
  assert.equal((await fetch(baseUrl+'/recoveries',{method:'POST'})).status,405);
  assert.equal((await fetch(baseUrl+path)).status,405);
});

test('failed retry creation rolls back the terminal fence and task changes', (t) => {
  const h=fixture(t); h.advance();
  // Force an insertion collision after the transaction has updated the original.
  assert.throws(()=>h.storage.recoverExecution(h.execution.id,{...h.task,status:'pending'},
    new Date(h.clock()-20000).toISOString(),new Date(h.clock()).toISOString()),/UNIQUE/);
  assert.equal(h.storage.execution(h.execution.id)?.status,'running');
  assert.equal(h.storage.task(h.task.id)?.status,'running');
  assert.equal(h.storage.recoveries().length,0);
  assert.equal(h.recovery.recover(h.execution.id,confirmed).task.status,'pending');
});
