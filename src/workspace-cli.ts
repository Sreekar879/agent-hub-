import { prepareWorkspace } from './workspaces.js';

try {
  const args = process.argv.slice(2);
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]!;
    const value = args[index + 1];
    if (!['--task', '--repo', '--base'].includes(key) || values.has(key) || !value || value.startsWith('--')) {
      throw new Error('Usage: npm run workspace -- --task <UUID> [--repo <path>] [--base <local-branch>]');
    }
    values.set(key, value);
  }
  const taskId = values.get('--task');
  if (!taskId) throw new Error('--task <UUID> is required');
  const workspace = prepareWorkspace({ repoPath: values.get('--repo') ?? '.', taskId,
    baseBranch: values.get('--base') ?? 'main' });
  console.log(JSON.stringify(workspace, null, 2));
} catch (error) {
  console.error(`Workspace preparation failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
  process.exitCode = 1;
}
