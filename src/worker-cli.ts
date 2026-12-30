import { runWorker, workerConfig } from './codex-worker.js';

const controller = new AbortController();
const stop = (): void => { controller.abort(); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  const config = workerConfig(process.env, process.argv.slice(2));
  console.log(config.mode === 'code'
    ? `Codex coding worker: ${config.baseUrl}. Edits isolated task worktrees from ${config.repoPath} (${config.baseBranch}); ${config.checks.length} validation check(s) configured; assignments may consume Codex usage.`
    : config.mode === 'review' ? `Codex review worker: ${config.baseUrl}. Reviews saved prerequisite diffs and validation reports without editing the builder worktree; assignments may consume Codex usage.`
    : `Codex worker: ${config.baseUrl}. Sends bounded README.md and package.json excerpts from ${config.repoPath}; assignments may consume Codex usage.`);
  const result = await runWorker(config, controller.signal);
  if (result.failed) process.exitCode = 1;
} catch (error) {
  console.error(`Worker stopped: ${error instanceof Error ? error.message : 'Unexpected failure'}`);
  process.exitCode = 1;
} finally {
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
}
