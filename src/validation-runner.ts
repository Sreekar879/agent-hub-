import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { report, unrunChecks, type CheckCommand, type CheckResult, type ValidationReport } from './validation.js';

function runCheck(check: CheckCommand, cwd: string, signal: AbortSignal): Promise<CheckResult> {
  const initial = unrunChecks([check]).checks[0]!;
  if (signal.aborted) return Promise.resolve({ ...initial, status: 'cancelled' });
  return new Promise((resolve) => {
    const started = performance.now();
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const child = spawn(check.command, check.args, { cwd, env, shell: false,
      detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let failure: CheckResult['status'] | undefined;
    let total = 0;
    let log = Buffer.alloc(0);
    const kill = (): void => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { /* Already exited. */ }
    };
    const stop = (status: CheckResult['status']): void => { failure ??= status; kill(); };
    const cancel = (): void => stop('cancelled');
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    const timer = setTimeout(() => stop('timed_out'), check.timeoutMs);
    const collect = (chunk: Buffer): void => {
      total += chunk.length;
      if (log.length < 1533) log = Buffer.concat([log, chunk.subarray(0, 1533 - log.length)]);
      if (total > 256 * 1024) stop('output_limit');
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', () => { failure ??= 'error'; });
    child.once('exit', () => { kill(); }); // Stop descendants that retained stdout/stderr pipes.
    child.once('close', (exitCode, exitSignal) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      resolve({ ...check, args: [...check.args], status: failure ?? (exitCode === 0 ? 'passed' : 'failed'),
        exitCode: exitCode !== null && exitCode >= 0 && exitCode <= 255 ? exitCode : null, signal: exitSignal, durationMs: Math.round(performance.now() - started),
        log: log.toString('utf8'), logTruncated: total > log.length });
    });
  });
}

/** Sequential, fail-fast operator commands. Each result can be durably checkpointed. */
export async function runValidation(commands: CheckCommand[], cwd: string, signal: AbortSignal,
  onProgress: (value: ValidationReport) => void = () => {}): Promise<ValidationReport> {
  const checks = unrunChecks(commands).checks;
  for (let index = 0; index < commands.length; index++) {
    checks[index] = await runCheck(commands[index]!, cwd, signal);
    onProgress(report(checks));
    if (checks[index]!.status !== 'passed') break;
  }
  return report(checks);
}
