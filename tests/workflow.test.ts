import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { prepareWorkflow, runWorkflow } from '../src/workflow.js';
import { Storage } from '../src/storage.js';

function fixture(t: TestContext, fail = false) {
  const root=mkdtempSync(join(tmpdir(),'hub workflow '));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const repo=join(root,'repo');execFileSync('git',['init','-b','main',repo],{stdio:'pipe'});
  const git=(args:string[])=>execFileSync('git',args,{cwd:repo,stdio:'pipe'});
  git(['config','user.name','Test']);git(['config','user.email','test@example.invalid']);
  writeFileSync(join(repo,'calculator.cjs'),'module.exports=(a,b)=>a-b;\n');
  writeFileSync(join(repo,'.gitignore'),'node_modules/\n');git(['add','.']);git(['-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','-m','fixture']);
  const check={name:'Addition',command:process.execPath,args:['-e',"require('node:assert/strict').equal(require('./calculator.cjs')(2,3),5)"]};
  const calls=join(root,'calls.txt');const executable=join(root,'controlled-cli.mjs');
  writeFileSync(executable,`#!/usr/bin/env node
import {writeFileSync,appendFileSync} from 'node:fs';
if(process.argv.includes('--help')) console.log('--ignore-user-config --ephemeral --sandbox --config --json');
else {
 let prompt='';for await(const chunk of process.stdin) prompt+=chunk;
 const coding=process.argv[process.argv.indexOf('--sandbox')+1]==='workspace-write';
 appendFileSync(${JSON.stringify(calls)},coding?'code\\n':'review\\n');
 if(coding) {writeFileSync('calculator.cjs','module.exports=(a,b)=>a+b;\\n');if(${fail})process.exit(1);}
 const text=coding?'Fixed addition.':JSON.stringify({verdict:'changes_requested',summary:'Add broader test coverage.',findings:[{severity:'low',file:'calculator.cjs',line:1,description:'Add regression cases for negative inputs.'}],limitations:[]});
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
