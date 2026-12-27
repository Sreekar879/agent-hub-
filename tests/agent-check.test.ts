import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { checkAgent, invocation, parseAnswer, runProcess } from '../src/agent-check.js';

test('Codex returns only the completed final message', () => {
  const output = [
    { type: 'item.completed', item: { type: 'reasoning', text: 'intermediate' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Agent Hub summary' } },
    { type: 'turn.completed' },
  ].map((event) => JSON.stringify(event)).join('\n');
  assert.equal(parseAnswer('codex', output), 'Agent Hub summary');
  assert.throws(() => parseAnswer('codex', output.replace('{"type":"turn.completed"}', '')));
  assert.throws(() => parseAnswer('codex', output + '\n{"type":"turn.failed"}'));
});

test('Claude requires a successful, nonempty structured result', () => {
  assert.equal(parseAnswer('claude', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: ' Summary ' })), 'Summary');
  for (const result of [{ type: 'result', is_error: true, result: 'Login needed' }, { type: 'result', subtype: 'success', is_error: false, result: '' }, {}]) {
    assert.throws(() => parseAnswer('claude', JSON.stringify(result)));
  }
  assert.throws(() => parseAnswer('claude', 'invalid JSON'));
});

test('invocations enforce read-only Codex and tool-free Claude without permission bypasses', () => {
  const codex = invocation('codex').args;
  assert.equal(codex[codex.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(codex.includes('--ignore-user-config'));
  const claude = invocation('claude').args;
  assert.equal(claude[claude.indexOf('--tools') + 1], '');
  assert.ok(claude.includes('--safe-mode'));
  assert.ok(claude.includes('--strict-mcp-config'));
  assert.ok(![...codex, ...claude].some((arg) => arg.includes('dangerously')));
});

test('subprocess receives literal stdin, with no shell expansion', async () => {
  const input = '$(touch should-not-exist) `echo nope`\nquoted "text"';
  const output = await runProcess(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { cwd: tmpdir(), input });
  assert.equal(output, input);
});

test('subprocess failures do not expose raw provider diagnostics', async () => {
  await assert.rejects(runProcess(process.execPath, ['-e', 'console.error("private diagnostic");process.exit(1)'], { cwd: tmpdir() }), /CLI exited unsuccessfully/);
  await assert.rejects(runProcess('/nonexistent-agent-hub-cli', [], { cwd: tmpdir() }), /Cannot start CLI/);
});

test('subprocess timeout and output limit terminate a runaway CLI', async () => {
  await assert.rejects(runProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: tmpdir(), timeoutMs: 100 }), /timed out/);
  await assert.rejects(runProcess(process.execPath, ['-e', 'process.stdout.write("x".repeat(10000));setInterval(()=>{},1000)'], { cwd: tmpdir(), maxBytes: 100 }), /exceeded limit/);
});


test('malformed provider output never leaks its contents in parser errors', () => {
  for (const provider of ['codex', 'claude'] as const) {
    for (const output of ['private diagnostic text', 'null', '[]']) {
      assert.throws(() => parseAnswer(provider, output), /^Error: CLI returned invalid structured output$/);
    }
  }
});

test('unsupported CLIs fail the capability check before a model invocation', async () => {
  await assert.rejects(checkAgent('claude', process.execPath, tmpdir(), 'Do not run'), /lacks required restricted-run options/);
});
