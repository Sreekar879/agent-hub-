import { readConfig } from './config.js';
import { createApp } from './server.js';

try {
  const { host, port } = readConfig();
  const server = createApp({ databasePath: process.env.DATABASE_PATH ?? 'data/agent-hub.sqlite' });

  server.once('error', (error: NodeJS.ErrnoException) => {
    console.error(`Failed to start Agent Hub: ${error.code ?? error.message}`);
    server.closeRealtime();
    server.closeStorage();
    process.exitCode = 1;
  });

  server.listen(port, host, () => {
    console.log(`Agent Hub listening on http://${host}:${port}`);
  });

  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    server.closeRealtime();
    const deadline = setTimeout(() => server.closeAllConnections(), 5000);
    deadline.unref();
    server.close(() => clearTimeout(deadline));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : 'Failed to start Agent Hub');
  process.exitCode = 1;
}
