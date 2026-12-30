import { publishHandoff, reviewHandoff } from './handoff.js';

try {
  const [action, ...args] = process.argv.slice(2);
  if (action !== 'review' && action !== 'publish') throw new Error('Use handoff review or handoff publish');
  const allowed = action === 'review' ? ['--repo', '--task', '--base', '--github', '--title'] : ['--repo', '--task', '--base', '--approve'];
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]!; const value = args[index + 1];
    if (!allowed.includes(key) || values.has(key) || !value || value.startsWith('--')) throw new Error('Invalid or duplicate handoff arguments');
    values.set(key, value);
  }
  const required = (key: string): string => {
    const value = values.get(key); if (!value) throw new Error(`${key} is required`); return value;
  };
  const options = { repo: values.get('--repo') ?? '.', taskId: required('--task'), base: values.get('--base') ?? 'main' };
  if (action === 'review') {
    const controller = new AbortController();
    const stop = (): void => controller.abort();
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    try {
      const result = await reviewHandoff({ ...options, github: required('--github'), title: required('--title') }, controller.signal);
      console.log(JSON.stringify({ ...result, instruction: 'Inspect the full patch and review JSON. Publish only if you approve the exact files and GitHub destination, using --approve with this review ID.' }, null, 2));
    } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
  } else console.log(JSON.stringify(await publishHandoff({ ...options, approval: required('--approve') }), null, 2));
} catch (error) {
  // Do not print raw subprocess errors, which can include credential-helper output.
  console.error(`Handoff failed: ${error instanceof Error && !('stderr' in error) ? error.message : 'Git operation failed; inspect local Git state and authentication before retrying the same approval'}`);
  process.exitCode = 1;
}
