export interface CheckCommand {
  name: string;
  command: string;
  args: string[];
  timeoutMs: number;
}
export interface CheckResult extends CheckCommand {
  status: 'passed' | 'failed' | 'timed_out' | 'cancelled' | 'error' | 'output_limit' | 'skipped';
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  log: string;
  logTruncated: boolean;
}
export interface ValidationReport {
  status: 'passed' | 'failed' | 'not_run';
  checks: CheckResult[];
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object');
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new Error('Unknown validation field');
}
function text(value: unknown, limit: number, nonblank = false): value is string {
  return typeof value === 'string' && !value.includes('\0') && Buffer.byteLength(value) <= limit && (!nonblank || !!value.trim());
}
function command(value: unknown): CheckCommand {
  const item = object(value);
  if (!text(item.name, 80, true) || !text(item.command, 512, true) || item.command.startsWith('-') ||
      !Array.isArray(item.args) || item.args.length > 32 || !item.args.every((arg) => text(arg, 1024)) ||
      !Number.isInteger(item.timeoutMs) || (item.timeoutMs as number) < 100 || (item.timeoutMs as number) > 300000) {
    throw new Error('Checks require a name, executable, argument array, and timeoutMs (100–300000)');
  }
  return { name: item.name, command: item.command, args: [...item.args] as string[], timeoutMs: item.timeoutMs as number };
}

/** Configuration comes from the operator, never from task text or model output. */
export function parseChecks(raw: string | undefined): CheckCommand[] {
  if (raw === undefined) return [];
  if (Buffer.byteLength(raw) > 4096) throw new Error('WORKER_CHECKS must not exceed 4096 bytes');
  const items: unknown = JSON.parse(raw);
  if (!Array.isArray(items) || items.length > 5) throw new Error('WORKER_CHECKS must be an array of at most five checks');
  const commands = items.map((item: unknown) => {
    const value = object(item);
    keys(value, ['name', 'command', 'args', 'timeoutMs']);
    return command({ ...value, timeoutMs: value.timeoutMs ?? 60000 });
  });
  if (new Set(commands.map((item) => item.name)).size !== commands.length) throw new Error('Check names must be unique');
  return commands;
}

export function report(checks: CheckResult[]): ValidationReport {
  return { status: checks.length === 0 || checks.every((check) => check.status === 'skipped') ? 'not_run'
    : checks.every((check) => check.status === 'passed') ? 'passed' : 'failed', checks };
}
export function unrunChecks(commands: CheckCommand[]): ValidationReport {
  return report(commands.map((item) => ({ ...item, args: [...item.args], status: 'skipped', exitCode: null,
    signal: null, durationMs: 0, log: '', logTruncated: false })));
}

/** Strict API validation; normalize field order for report-response reconciliation. */
export function parseValidation(input: unknown): ValidationReport {
  if (Buffer.byteLength(JSON.stringify(input) ?? '') > 65536) throw new Error('Validation exceeds 65536 bytes');
  const value = object(input);
  keys(value, ['status', 'checks']);
  if (!Array.isArray(value.checks) || value.checks.length > 5) throw new Error('Invalid validation checks');
  const checks = value.checks.map((raw: unknown): CheckResult => {
    const item = object(raw);
    keys(item, ['name', 'command', 'args', 'timeoutMs', 'status', 'exitCode', 'signal', 'durationMs', 'log', 'logTruncated']);
    const config = command(item);
    if (!['passed', 'failed', 'timed_out', 'cancelled', 'error', 'output_limit', 'skipped'].includes(item.status as string) ||
        !(item.exitCode === null || (Number.isInteger(item.exitCode) && (item.exitCode as number) >= 0 && (item.exitCode as number) <= 255)) ||
        !(item.signal === null || (typeof item.signal === 'string' && /^SIG[A-Z0-9]{1,20}$/.test(item.signal))) ||
        !Number.isInteger(item.durationMs) || (item.durationMs as number) < 0 || (item.durationMs as number) > 86400000 ||
        typeof item.log !== 'string' || Buffer.byteLength(item.log) > 2048 || typeof item.logTruncated !== 'boolean') {
      throw new Error('Invalid validation result');
    }
    if (item.status === 'passed' && (item.exitCode !== 0 || item.signal !== null)) throw new Error('Passed checks require exit code zero');
    if (item.status === 'failed' && (item.exitCode === 0 || (item.exitCode === null && item.signal === null))) throw new Error('Failed checks require an unsuccessful exit');
    if (item.status === 'skipped' && (item.exitCode !== null || item.signal !== null || item.durationMs !== 0 || item.log !== '' || item.logTruncated)) throw new Error('Skipped checks cannot contain results');
    return { ...config, status: item.status as CheckResult['status'], exitCode: item.exitCode as number | null,
      signal: item.signal as string | null, durationMs: item.durationMs as number, log: item.log, logTruncated: item.logTruncated };
  });
  if (new Set(checks.map((item) => item.name)).size !== checks.length) throw new Error('Check names must be unique');
  const result = report(checks);
  if (value.status !== result.status) throw new Error('Validation status does not match check outcomes');
  return result;
}
