import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runLiveDemo } from '../src/live-demo.js';
import { Storage } from '../src/storage.js';

function fixture(t: TestContext, behavior = 'success') {
  const root = mkdtempSync(join(tmpdir(), 'hub-live-demo-test-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = join(root, 'fake-codex.mjs');
  writeFileSync(executable, `#!/usr/bin/env node
import {writeFileSync} from 'node:fs';
if(process.argv.includes('--version')) console.log('codex controlled test fixture');
else if(process.argv.includes('--help')) console.log('--ignore-user-config --ephemeral --sandbox --config --json');
else {
 let prompt='';for await(const chunk of process.stdin) prompt+=chunk;
 const coding=process.argv[process.argv.indexOf('--sandbox')+1]==='workspace-write';
 let answer;
 if(coding){
  writeFileSync('calculator.cjs','function add(a,b){ return a+b; }\\nmodule.exports={add};\\n');
  writeFileSync('calculator.test.cjs',"const {test}=require('node:test'); const assert=require('node:assert/strict'); const {add}=require('./calculator.cjs'); test('addition',()=>assert.equal(add(2,3),5));\\n");
  if(${JSON.stringify(behavior)}==='builder-fails') process.exit(1);
  answer='Fixed addition and added a test.';
 } else {
  if(!prompt.includes('return a+b') || !prompt.includes('Independent calculator contract: 6 cases passed')) process.exit(2);
  answer=${JSON.stringify(behavior)}==='review-fails' ? 'malformed' : JSON.stringify({verdict:'changes_requested',summary:'The implementation adds correctly but coverage is incomplete.',findings:[{severity:'low',file:'calculator.test.cjs',line:1,description:'Add explicit tests for negative and fractional operands.'}],limitations:[]});
 }
 console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:answer}}));console.log(JSON.stringify({type:'turn.completed'}));
}
`, { mode: 0o755 });
  return { root, executable };
}
const silent = (): void => {};

test('live demo orchestration gates review, verifies actual edits and persists advisory findings', { timeout: 30000 }, async (t) => {
  const h = fixture(t); const result = await runLiveDemo({ outputParent: h.root, executable: h.executable, log: silent });
  assert.equal(result.cliVersion, 'codex controlled test fixture');
  assert.equal(result.validationPassed, true); assert.equal(result.primaryUnchanged, true); assert.equal(result.savedDiffUnchanged, true); assert.equal(result.persisted, true);
  assert.equal(result.verdict, 'changes_requested'); assert.equal(result.findings, 1);
  const saved = JSON.parse(readFileSync(join(result.directory, 'result.json'), 'utf8')); assert.equal(saved.status, 'completed');
  const db = new Storage(result.databasePath);
  try {
    assert.deepEqual(db.agents().map((agent) => agent.name), ['demo-builder', 'demo-reviewer']);
    assert.equal(db.tasks().length, 2); assert.equal(db.task(result.reviewTaskId)?.dependsOnTaskId, result.builderTaskId);
    assert.equal(db.execution(result.builderExecutionId)?.validation?.checks.length, 2);
    assert.equal(db.execution(result.reviewExecutionId)?.review?.sourceExecutionId, result.builderExecutionId);
  } finally { db.close(); }
  assert.match(readFileSync(join(result.repository, 'calculator.cjs'), 'utf8'), /a - b/);
  assert.match(readFileSync(join(result.workspace, 'calculator.cjs'), 'utf8'), /a\+b/);
});

test('repeated demo runs retain independent fixture repositories and databases', { timeout: 30000 }, async (t) => {
  const h = fixture(t);
  const first = await runLiveDemo({ outputParent: h.root, executable: h.executable, log: silent });
  const second = await runLiveDemo({ outputParent: h.root, executable: h.executable, log: silent });
  assert.notEqual(first.databasePath, second.databasePath); assert.notEqual(first.builderTaskId, second.builderTaskId);
  assert.equal(JSON.parse(readFileSync(join(first.directory, 'result.json'), 'utf8')).status, 'completed');
});

for (const behavior of ['builder-fails', 'review-fails']) {
  test(`demo retains failed execution evidence and closes workers on ${behavior}`, { timeout: 30000 }, async (t) => {
    const h = fixture(t, behavior);
    await assert.rejects(runLiveDemo({ outputParent: h.root, executable: h.executable, log: silent }), /Artifacts retained/);
    const directory = join(h.root, readdirSync(h.root).find((path) => path.startsWith('live-agents-'))!);
    assert.equal(JSON.parse(readFileSync(join(directory, 'result.json'), 'utf8')).status, 'failed');
    const storage = new Storage(join(directory, 'hub.sqlite'));
    try {
      assert.deepEqual(storage.tasks().map((task) => task.status), behavior === 'builder-fails' ? ['failed', 'pending'] : ['completed', 'failed']);
    } finally { storage.close(); }
  });
}

test('cancelled demo exits without starting models and retains a failure report', async (t) => {
  const h = fixture(t); const controller = new AbortController(); controller.abort();
  await assert.rejects(runLiveDemo({ outputParent: h.root, executable: h.executable, signal: controller.signal, log: silent }), /Demo cancelled/);
  const directory = join(h.root, readdirSync(h.root).find((path) => path.startsWith('live-agents-'))!);
  assert.equal(JSON.parse(readFileSync(join(directory, 'result.json'), 'utf8')).status, 'failed');
});
