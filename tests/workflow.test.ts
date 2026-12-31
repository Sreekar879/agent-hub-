import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { prepareRevision, prepareWorkflow, runWorkflow } from '../src/workflow.js';
import { Storage } from '../src/storage.js';

function fixture(t: TestContext, fail = false) {
  const root=mkdtempSync(join(tmpdir(),'hub workflow '));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const repo=join(root,'repo');execFileSync('git',['init','-b','main',repo],{stdio:'pipe'});
  const git=(args:string[])=>execFileSync('git',args,{cwd:repo,stdio:'pipe'});
  git(['config','user.name','Test']);git(['config','user.email','test@example.invalid']);
  writeFileSync(join(repo,'calculator.cjs'),'module.exports=(a,b)=>a-b;\n');
  writeFileSync(join(repo,'obsolete.txt'),'old');
  writeFileSync(join(repo,'.gitignore'),'node_modules/\n');git(['add','.']);git(['-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','-m','fixture']);
  const check={name:'Addition',command:process.execPath,args:['-e',"require('node:assert/strict').equal(require('./calculator.cjs')(2,3),5)"]};
  const calls=join(root,'calls.txt');const executable=join(root,'controlled-cli.mjs');
  writeFileSync(executable,`#!/usr/bin/env node
import {writeFileSync,appendFileSync,readFileSync,unlinkSync} from 'node:fs';
if(process.argv.includes('--help')) console.log('--ignore-user-config --ephemeral --sandbox --config --json');
else {
 let prompt='';for await(const chunk of process.stdin) prompt+=chunk;
 const coding=process.argv[process.argv.indexOf('--sandbox')+1]==='workspace-write';
 appendFileSync(${JSON.stringify(calls)},coding?'code\\n':'review\\n');
 if(coding && prompt.includes('Saved review:')) {
  if(!prompt.includes('Add regression cases for negative inputs.') || !readFileSync('calculator.cjs','utf8').includes('a+b') || readFileSync('notes.txt','utf8')!=='builder notes') process.exit(2);
  writeFileSync('regression.cjs', 'negative input coverage');
}
 if(coding) {writeFileSync('notes.txt','builder notes');try{unlinkSync('obsolete.txt');}catch{}writeFileSync('calculator.cjs','module.exports=(a,b)=>a+b;\\n');if(${fail})process.exit(1);}
 const text=coding?'Fixed addition.':JSON.stringify({verdict:prompt.includes('regression.cjs')?'no_findings':'changes_requested',summary:'Add broader test coverage.',findings:prompt.includes('regression.cjs')?[]:[{severity:'low',file:'calculator.cjs',line:1,description:'Add regression cases for negative inputs.'}],limitations:[]});
 console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));console.log(JSON.stringify({type:'turn.completed'}));
}
`,{mode:0o755});
  const prepare=()=>prepareWorkflow({repoPath:repo,title:'Fix addition',checks:JSON.stringify([check]),outputParent:root});
  return {root,repo,check,executable,calls,prepare};
}
const silent=()=>{};

test('prepare creates a pinned workspace and linked pending tasks without invoking models',t=>{
  const h=fixture(t);writeFileSync(join(h.repo,'calculator.cjs'),'local uncommitted work');
  const prepared=h.prepare();assert.equal(existsSync(h.calls),false);
  assert.equal(readFileSync(join(h.repo,'calculator.cjs'),'utf8'),'local uncommitted work');
  assert.match(readFileSync(join(prepared.workspacePath,'calculator.cjs'),'utf8'),/a-b/);
  const db=new Storage(prepared.databasePath);
  try {assert.deepEqual(db.tasks().map(t=>t.status),['pending','pending']);assert.equal(db.task(prepared.reviewTaskId)?.dependsOnTaskId,prepared.builderTaskId);}
  finally {db.close();}
  const other=h.prepare();assert.notEqual(other.file,prepared.file);assert.notEqual(other.workspacePath,prepared.workspacePath);
});

test('workflow invokes builder and reviewer once and persists advisory findings',async t=>{
  const h=fixture(t);const prepared=h.prepare();
  const result=await runWorkflow(prepared.file,{executable:h.executable,log:silent});
  assert.equal(result.verdict,'changes_requested');assert.equal(readFileSync(h.calls,'utf8'),'code\nreview\n');
  const before=readFileSync(join(dirname(prepared.file),'result.json'),'utf8');
  await assert.rejects(runWorkflow(prepared.file,{executable:h.executable,log:silent}),/changed|already ran|EEXIST/);
  assert.equal(readFileSync(join(dirname(prepared.file),'result.json'),'utf8'),before);
  const db=new Storage(prepared.databasePath);
  try {assert.deepEqual(db.tasks().map(t=>t.status),['completed','completed']);assert.equal(db.execution(result.reviewExecutionId)?.review?.sourceExecutionId,result.builderExecutionId);}
  finally {db.close();}
  assert.match(readFileSync(join(h.repo,'calculator.cjs'),'utf8'),/a-b/);
});

test('builder failure preserves edits and leaves reviewer pending without model invocation',async t=>{
  const h=fixture(t,true);const prepared=h.prepare();
  await assert.rejects(runWorkflow(prepared.file,{executable:h.executable,log:silent}),/Builder failed/);
  assert.equal(readFileSync(h.calls,'utf8'),'code\n');assert.match(readFileSync(join(prepared.workspacePath,'calculator.cjs'),'utf8'),/a\+b/);
  const db=new Storage(prepared.databasePath);try{assert.deepEqual(db.tasks().map(t=>t.status),['failed','pending']);}finally{db.close();}
});

test('concurrent workflow starts cannot invoke either model twice',async t=>{
  const h=fixture(t);const prepared=h.prepare();
  const outcomes=await Promise.allSettled([1,2].map(()=>runWorkflow(prepared.file,{executable:h.executable,log:silent})));
  assert.equal(outcomes.filter(o=>o.status==='fulfilled').length,1);assert.equal(readFileSync(h.calls,'utf8'),'code\nreview\n');
});

test('invalid checks, changed workspace, and cancellation fail before model execution',async t=>{
  const h=fixture(t);
  assert.throws(()=>prepareWorkflow({repoPath:h.repo,title:'Fix',checks:'[]',outputParent:h.root}),/at least one/);
  assert.throws(()=>prepareWorkflow({repoPath:h.repo,title:'',checks:JSON.stringify([h.check]),outputParent:h.root}),/title/);
  const prepared=h.prepare();const controller=new AbortController();controller.abort();
  await assert.rejects(runWorkflow(prepared.file,{executable:h.executable,signal:controller.signal,log:silent}));
  writeFileSync(join(prepared.workspacePath,'calculator.cjs'),'manual edits');
  await assert.rejects(runWorkflow(prepared.file,{executable:h.executable,log:silent}),/workspace changed/);
  assert.equal(existsSync(h.calls),false);
});


test('revision carries reviewed edits and findings into a fresh builder/reviewer attempt', async t => {
  const h = fixture(t);
  const parent = h.prepare();
  const original = await runWorkflow(parent.file, { executable: h.executable, log: silent });
  const before = readFileSync(join(dirname(parent.file), 'result.json'), 'utf8');
  const child = prepareRevision(parent.file);
  assert.notEqual(child.workspacePath, parent.workspacePath);
  assert.equal(child.revision.reviewExecutionId, original.reviewExecutionId);
  assert.equal(child.revision.parentFile, parent.file);
  assert.equal(readFileSync(h.calls, 'utf8'), 'code\nreview\n');
  assert.equal(readFileSync(join(child.workspacePath, 'notes.txt'), 'utf8'), 'builder notes');
  assert.equal(existsSync(join(child.workspacePath, 'obsolete.txt')), false);
  assert.throws(() => prepareRevision(parent.file), /EEXIST/);
  const result = await runWorkflow(child.file, { executable: h.executable, log: silent });
  assert.equal(result.verdict, 'no_findings');
  assert.equal(result.sourceReviewExecutionId, original.reviewExecutionId);
  assert.equal(readFileSync(h.calls, 'utf8'), 'code\nreview\ncode\nreview\n');
  assert.equal(readFileSync(join(dirname(parent.file), 'result.json'), 'utf8'), before);
  assert.equal(existsSync(join(parent.workspacePath, 'regression.cjs')), false);
  assert.equal(readFileSync(join(h.repo, 'obsolete.txt'), 'utf8'), 'old');
  const db = new Storage(child.databasePath);
  try {
    const build = db.execution(result.builderExecutionId)!;
    assert.equal(build.validation?.status, 'passed');
    assert.match(build.changes!.patch, /a-b/); // Re-review includes the original changes, not only revision edits.
    assert.match(build.changes!.patch, /regression.cjs/);
    assert.equal(db.execution(result.reviewExecutionId)?.review?.sourceExecutionId, build.id);
  } finally { db.close(); }
  assert.throws(() => prepareRevision(child.file), /changes_requested/);
  await assert.rejects(runWorkflow(child.file, { executable: h.executable, log: silent }), /changed|already ran/);
});

test('revision rejects pending work, changed reviewed edits, and a moved base', async t => {
  const h = fixture(t);
  const parent = h.prepare();
  assert.throws(() => prepareRevision(parent.file), /completed builder/);
  await runWorkflow(parent.file, { executable: h.executable, log: silent });
  const source = join(parent.workspacePath, 'calculator.cjs');
  const saved = readFileSync(source, 'utf8');
  writeFileSync(source, 'manual change');
  assert.throws(() => prepareRevision(parent.file), /workspace changed/);
  writeFileSync(source, saved);
  execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-m', 'advance'], { cwd: h.repo, stdio: 'pipe' });
  assert.throws(() => prepareRevision(parent.file), /base branch moved/);
  assert.equal(existsSync(join(dirname(parent.file), 'revision.json')), false);
  assert.equal(readFileSync(h.calls, 'utf8'), 'code\nreview\n');
});

test('revision run rejects edits made after preparation before invoking a model', async t => {
  const h = fixture(t);
  const parent = h.prepare();
  await runWorkflow(parent.file, { executable: h.executable, log: silent });
  const child = prepareRevision(parent.file);
  writeFileSync(join(child.workspacePath, 'notes.txt'), 'unreviewed manual edits');
  await assert.rejects(runWorkflow(child.file, { executable: h.executable, log: silent }), /workspace changed/);
  assert.equal(readFileSync(h.calls, 'utf8'), 'code\nreview\n');
});

test('failed revision validation retains edits and never invokes its reviewer', async t => {
  const h = fixture(t);
  const parent = h.prepare();
  await runWorkflow(parent.file, { executable: h.executable, log: silent });
  const child = prepareRevision(parent.file);
  // Make this invocation regress the checked behavior; the independent host check must catch it.
  writeFileSync(h.executable, readFileSync(h.executable, 'utf8').replace("'module.exports=(a,b)=>a+b;", "'module.exports=(a,b)=>a-b;"));
  await assert.rejects(runWorkflow(child.file, { executable: h.executable, log: silent }), /Builder failed/);
  assert.equal(readFileSync(h.calls, 'utf8'), 'code\nreview\ncode\n');
  assert.equal(existsSync(join(child.workspacePath, 'regression.cjs')), true);
  assert.match(readFileSync(join(parent.workspacePath, 'calculator.cjs'), 'utf8'), /a\+b/);
  const db = new Storage(child.databasePath);
  try {
    assert.equal(db.task(child.builderTaskId)?.status, 'failed');
    assert.equal(db.task(child.reviewTaskId)?.status, 'pending');
    assert.equal(db.executions(child.builderTaskId)[0]?.validation?.status, 'failed');
    assert.equal(db.executions(child.reviewTaskId).length, 0);
  } finally { db.close(); }
  assert.throws(() => prepareRevision(child.file), /completed builder/);
});
