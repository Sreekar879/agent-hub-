import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConfig } from '../src/config.js';

test('defaults to a loopback listener on port 3000', () => {
  assert.deepEqual(readConfig({}), { host: '127.0.0.1', port: 3000 });
});

test('accepts custom ports and both valid boundaries', () => {
  for (const port of [1, 4000, 65535]) {
    assert.equal(readConfig({ PORT: String(port) }).port, port);
  }
});

test('rejects malformed and out-of-range ports', () => {
  for (const port of ['', '0', '-1', '65536', '3000abc', '3.5', '1e3', ' 3000', 'Infinity']) {
    assert.throws(() => readConfig({ PORT: port }), /PORT must be an integer/);
  }
});
