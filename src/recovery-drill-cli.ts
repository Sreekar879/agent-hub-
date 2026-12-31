import { runRecoveryDrill } from './recovery-drill.js';
const args = process.argv.slice(2);
if (args.length) {
  if (args.length === 1 && args[0] === '--help') console.log('npm run test:recovery — real worker/hub crash drills with a controlled CLI, real timeout windows, and saved JSON measurements. macOS/Linux; no model charges. Takes about 65 seconds.');
  else { console.error('Usage: npm run test:recovery [-- --help]'); process.exitCode = 1; }
} else {
  const controller = new AbortController(); const stop = () => controller.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try { await runRecoveryDrill({ signal: controller.signal }); }
  catch (error) { console.error(error instanceof Error ? error.message : 'Recovery drill failed'); process.exitCode = 1; }
  finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
}
