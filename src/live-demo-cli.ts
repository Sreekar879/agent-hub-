import { runLiveDemo } from './live-demo.js';

const args = process.argv.slice(2);
if (args.length) {
  if (args.length === 1 && args[0] === '--help') console.log('npm run demo:agents — runs two live Codex workers in a fresh calculator fixture and saves SQLite/results under data/. Uses your Codex account. CODEX_BIN overrides the CLI. No commit/push of agent changes.');
  else { console.error('Usage: npm run demo:agents [-- --help]'); process.exitCode = 1; }
} else {
  const controller = new AbortController(); const stop = (): void => controller.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    const result = await runLiveDemo({ signal: controller.signal });
    console.log(`Demo complete. Inspect the saved run by starting the hub with DATABASE_PATH=${JSON.stringify(result.databasePath)} on an available port.`);
  } catch (error) { console.error(error instanceof Error ? error.message : 'Live demo failed'); process.exitCode = 1; }
  finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
}
