/** Read local server configuration, rejecting invalid ports before startup. */
export function readConfig(env: NodeJS.ProcessEnv = process.env): { host: string; port: number } {
  const rawPort = env.PORT ?? '3000';
  if (!/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  return { host: '127.0.0.1', port: Number(rawPort) };
}
