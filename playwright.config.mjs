import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/browser',
  workers: 1,
  use: { baseURL: 'http://127.0.0.1:3017', channel: process.env.PLAYWRIGHT_CHANNEL || undefined },
  webServer: {
    command: 'node tests/browser/server.mjs',
    url: 'http://127.0.0.1:3017/health',
    env: { PORT: '3017', DATABASE_PATH: ':memory:' },
    reuseExistingServer: false,
  },
});
