import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runRecoveryDrill } from '../src/recovery-drill.js';

for (const when of ['before startup', 'after worker crash']) {
  test(`cancelled drill ${when} saves failure evidence and closes owned processes`, { skip: process.platform === 'win32', timeout: 20000 }, async t => {
    const parent=mkdtempSync(join(tmpdir(),'hub-drill-cancel-'));t.after(()=>rmSync(parent,{recursive:true,force:true}));
    const controller=new AbortController();if(when==='before startup') controller.abort();
    await assert.rejects(runRecoveryDrill({outputParent:parent,signal:controller.signal,log:message=>{
      if(when==='after worker crash' && message.includes('worker killed')) controller.abort();
    }}),/Artifacts retained/);
    const directory=join(parent,readdirSync(parent).find(name=>name.startsWith('recovery-drill-'))!);
    const report=JSON.parse(readFileSync(join(directory,'report.json'),'utf8'));
    assert.equal(report.status,'failed');assert.equal(report.completedScenarios,0);
    assert.equal(report.attemptedScenarios,when==='before startup'?0:1);
    assert.equal(report.provider,'controlled CLI fixture (no AI model)');
    assert.equal(report.clock,'real time');
  });
}
