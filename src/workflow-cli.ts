import { readFileSync } from 'node:fs';
import { prepareRevision, prepareWorkflow, runWorkflow } from './workflow.js';
const usage = 'Usage: npm run workflow -- prepare --repo <root> --title <task> --checks <JSON-file> [--base <branch>] | run --file <workflow.json> | revise --file <workflow.json>';
const controller = new AbortController(); const stop = () => controller.abort();
process.once('SIGINT', stop); process.once('SIGTERM', stop);
try {
  const [command, ...args] = process.argv.slice(2);
  if (command === '--help' && !args.length) console.log(usage);
  else {
    if (command !== 'prepare' && command !== 'run' && command !== 'revise') throw new Error(usage);
    const values = new Map<string, string>(); const allowed = command === 'prepare' ? ['--repo', '--title', '--checks', '--base'] : ['--file'];
    for (let i = 0; i < args.length; i += 2) {
      const key = args[i]!; const value = args[i + 1];
      if (!allowed.includes(key) || values.has(key) || !value || value.startsWith('--')) throw new Error(usage);
      values.set(key, value);
    }
    if (command === 'prepare') {
      if (!values.has('--repo') || !values.has('--title') || !values.has('--checks')) throw new Error(usage);
      console.log(JSON.stringify(prepareWorkflow({ repoPath: values.get('--repo')!, title: values.get('--title')!,
        checks: readFileSync(values.get('--checks')!, 'utf8'), ...(values.has('--base') ? { baseBranch: values.get('--base')! } : {}) }), null, 2));
      console.log('Prepared only. Install trusted dependencies in the printed worktree if needed. Run with: npm run workflow -- run --file <printed workflow.json>');
    } else {
      if (!values.has('--file')) throw new Error(usage);
      if (command === 'revise') {
        console.log(JSON.stringify(prepareRevision(values.get('--file')!), null, 2));
        console.log('Revision prepared only. Install dependencies in the new worktree, then run its printed workflow.json.');
      } else await runWorkflow(values.get('--file')!, { signal: controller.signal });
    }
  }
} catch (error) { console.error(error instanceof Error && !('stderr' in error) ? error.message : 'Workflow setup failed; check Git access and paths'); process.exitCode = 1; }
finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
