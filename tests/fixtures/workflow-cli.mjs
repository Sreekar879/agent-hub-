#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
if (process.argv.includes('--help')) console.log('--ignore-user-config --ephemeral --sandbox --config --json');
else {
  for await (const chunk of process.stdin) { /* consume task input */ }
  const builder = process.argv[process.argv.indexOf('--sandbox') + 1] === 'workspace-write';
  appendFileSync(new URL('./calls.txt', import.meta.url), builder ? 'builder\n' : 'reviewer\n');
  await new Promise(resolve => setTimeout(resolve, 600));
  if (builder) writeFileSync('README.md', 'Updated by controlled test agent\n');
  const text = builder ? 'Updated README. <img src=x>' : JSON.stringify({ verdict: 'no_findings', summary: 'Checked saved changes.', findings: [], limitations: ['Controlled test agent'] });
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
  console.log(JSON.stringify({ type: 'turn.completed' }));
}
