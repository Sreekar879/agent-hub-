import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../src/index.js', import.meta.url));

async function expectStartupFailure(port: string, message: RegExp): Promise<void> {
  await assert.rejects(
    exec(process.execPath, [entry], {
      env: { ...process.env, PORT: port, DATABASE_PATH: ':memory:' },
      timeout: 5000,
    }),
    (error: unknown) => {
      const failure = error as { code: number; stderr: string };
      assert.equal(failure.code, 1);
      assert.match(failure.stderr, message);
      return true;
    },
  );
}

test('entry point exits nonzero for invalid configuration', async () => {
  await expectStartupFailure('invalid', /PORT must be an integer/);
});

test('entry point reports a port already in use', async (t) => {
  const occupied = createServer();
  t.after(() => new Promise<void>((resolve) => occupied.close(() => resolve())));
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const port = (occupied.address() as AddressInfo).port;
  await expectStartupFailure(String(port), /Failed to start Agent Hub: EADDRINUSE/);
});
