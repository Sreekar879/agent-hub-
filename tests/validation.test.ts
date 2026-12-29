import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseChecks, parseValidation, type CheckCommand } from '../src/validation.js';
import { runValidation } from '../src/validation-runner.js';

function directory(t: TestContext): string {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-validation-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}
function node(code: string, timeoutMs = 5000): CheckCommand {
  return { name: 'tests', command: process.execPath, args: ['-e', code], timeoutMs };
}

test('operator check configuration is bounded, strict and independent of shell syntax', () => {
  assert.deepEqual(parseChecks(undefined), []);
  const check = { name: 'tests', command: 'npm', args: ['test'] };
  assert.equal(parseChecks(JSON.stringify([check]))[0]?.timeoutMs, 60000);
  for (const value of ['bad json', '{}', '[null]', JSON.stringify([{ ...check, shell: true }]),
    JSON.stringify([{ ...check, args: 'test' }]), JSON.stringify([{ ...check, command: '' }]),
    JSON.stringify([{ ...check, timeoutMs: 0 }]), JSON.stringify([{ ...check, timeoutMs: 300001 }]),
    JSON.stringify([check, check]), JSON.stringify(Array(6).fill(check)), ' '.repeat(4097)]) {
    assert.throws(() => parseChecks(value));
  }
});

test('validation captures actual output, exit codes, duration, and literal arguments in its worktree', async (t) => {
  const cwd = directory(t);
  const check = node('console.log(process.cwd()); console.error(process.argv[1]);');
  check.args.push('$(echo injected); & | literal');
  const result = await runValidation([check], cwd, new AbortController().signal);
  assert.equal(result.status, 'passed');
  assert.equal(result.checks[0]?.exitCode, 0);
  assert.match(result.checks[0]!.log, /literal/);
  assert.ok(result.checks[0]!.log.includes(cwd));
  assert.ok(result.checks[0]!.durationMs >= 0);
  assert.deepEqual(parseValidation(result), result);
});

test('failing checks stop subsequent checks and keep their failure logs', async (t) => {
  const result = await runValidation([node('console.error("assertion failed");process.exit(7)'),
    { ...node('throw new Error("must not run")'), name: 'second' }], directory(t), new AbortController().signal);
  assert.equal(result.status, 'failed');
  assert.equal(result.checks[0]?.exitCode, 7);
  assert.match(result.checks[0]!.log, /assertion failed/);
  assert.equal(result.checks[1]?.status, 'skipped');
  assert.deepEqual(parseValidation(result), result);
});

for (const reason of ['timed_out', 'cancelled', 'error', 'output_limit'] as const) {
  test(`validation records ${reason} and remains API-serializable`, async (t) => {
    const controller = new AbortController();
    const check = reason === 'output_limit' ? node('process.stdout.write("x".repeat(400000));setInterval(()=>{},1000)')
      : node('setInterval(()=>{},1000)', reason === 'timed_out' ? 150 : 5000);
    if (reason === 'error') check.command = '/missing-validation-executable';
    const timer = reason === 'cancelled' ? setTimeout(() => controller.abort(), 150) : undefined;
    t.after(() => { if (timer) clearTimeout(timer); });
    const result = await runValidation([check], directory(t), controller.signal);
    assert.equal(result.status, 'failed');
    assert.equal(result.checks[0]?.status, reason);
    assert.ok(Buffer.byteLength(result.checks[0]!.log) <= 2048);
    assert.deepEqual(parseValidation(result), result);
  });
}

test('large logs are bounded without treating ordinary truncation as a test failure', async (t) => {
  const result = await runValidation([node('console.log("é".repeat(5000))')], directory(t), new AbortController().signal);
  assert.equal(result.status, 'passed');
  assert.equal(result.checks[0]?.logTruncated, true);
  assert.ok(Buffer.byteLength(result.checks[0]!.log) <= 2048);
  assert.deepEqual(parseValidation(result), result);
});

test('no checks are not_run and already-cancelled checks never execute', async (t) => {
  const cwd = directory(t);
  assert.deepEqual(await runValidation([], cwd, new AbortController().signal), { status: 'not_run', checks: [] });
  const result = await runValidation([node('process.exit(9)')], cwd, AbortSignal.abort());
  assert.equal(result.checks[0]?.status, 'cancelled');
  assert.equal(result.checks[0]?.exitCode, null);
});

test('report validation rejects contradictory outcomes, spoofed fields, and oversized logs', async (t) => {
  const result = await runValidation([node('')], directory(t), new AbortController().signal);
  const check = result.checks[0]!;
  for (const value of [null, {}, { ...result, status: 'failed' }, { ...result, unexpected: true },
    { ...result, checks: [{ ...check, exitCode: 2 }] }, { ...result, checks: [{ ...check, log: 'x'.repeat(2049) }] },
    { status: 'not_run', checks: [{ ...check, status: 'skipped' }] }, { ...result, checks: [check, check] }]) {
    assert.throws(() => parseValidation(value));
  }
});
