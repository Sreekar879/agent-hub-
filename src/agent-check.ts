import { spawn } from 'node:child_process';

export type Provider = 'codex' | 'claude';

/** Bounded, shell-free CLI invocation. Never prints raw provider event streams. */
export function runProcess(command: string, args: string[], options: {
  cwd: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number; maxBytes?: number; signal?: AbortSignal;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) { reject(new Error('CLI cancelled')); return; }
    const child = spawn(command, args, { cwd: options.cwd, ...(options.env ? { env: options.env } : {}), shell: false,
      detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: Error | undefined;
    const stop = (message: string): void => {
      if (failure) return;
      failure = new Error(message);
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { /* Process may have exited before the signal. */ }
    };
    const abort = (): void => stop('CLI cancelled');
    options.signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => stop('CLI timed out'), options.timeoutMs ?? 180_000);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > (options.maxBytes ?? 4 * 1024 * 1024)) stop('CLI output exceeded limit');
      else chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > (options.maxBytes ?? 4 * 1024 * 1024)) stop('CLI output exceeded limit');
    });
    child.stdin.on('error', () => { /* An early CLI exit can close stdin. */ });
    child.on('error', () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      reject(new Error('Cannot start CLI; check the executable path and installation'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`CLI exited unsuccessfully (${code ?? 'signal'}); check login, account access, and CLI configuration`));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    child.stdin.end(options.input ?? '');
  });
}

export function invocation(provider: Provider): { args: string[]; requiredFlags: string[] } {
  if (provider === 'codex') return {
    args: ['exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check',
      '--sandbox', 'read-only', '--json', '-'],
    requiredFlags: ['--ignore-user-config', '--ephemeral', '--sandbox', '--json'],
  };
  return {
    args: ['-p', '--output-format', 'json', '--tools', '', '--safe-mode',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--setting-sources', '', '--settings', '{"disableAllHooks":true}',
      '--no-session-persistence', '--permission-mode', 'dontAsk'],
    requiredFlags: ['--tools', '--safe-mode', '--strict-mcp-config', '--setting-sources',
      '--settings', '--no-session-persistence', '--permission-mode'],
  };
}

function parseObject(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new Error('CLI returned invalid structured output');
  }
}

/** Accept only a completed response; discard intermediate events and diagnostics. */
export function parseAnswer(provider: Provider, output: string): string {
  let answer = '';
  if (provider === 'claude') {
    const result = parseObject(output);
    if (result.type !== 'result' || result.subtype !== 'success' || result.is_error !== false || typeof result.result !== 'string') {
      throw new Error('Claude did not return a successful result; check authentication and account access');
    }
    answer = result.result;
  } else {
    let completed = false;
    for (const line of output.split('\n').filter((line) => line.trim())) {
      const event = parseObject(line) as { type?: string; item?: { type?: string; text?: string } };
      if (event.type === 'error' || event.type === 'turn.failed') throw new Error('Codex reported a failed run');
      if (event.type === 'turn.completed') completed = true;
      if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') answer = event.item.text;
    }
    if (!completed) throw new Error('Codex did not complete its turn');
  }
  if (!answer.trim()) throw new Error('CLI returned an empty answer');
  return answer.trim();
}

export async function checkAgent(provider: Provider, executable: string, cwd: string, prompt: string, signal?: AbortSignal): Promise<string> {
  const { args, requiredFlags } = invocation(provider);
  const help = await runProcess(executable, provider === 'codex' ? ['exec', '--help'] : ['--help'], { cwd, timeoutMs: 15_000, ...(signal ? { signal } : {}) });
  if (requiredFlags.some((flag) => !help.includes(flag))) {
    throw new Error('CLI lacks required restricted-run options; update it or select a newer executable with CODEX_BIN / CLAUDE_BIN');
  }
  return parseAnswer(provider, await runProcess(executable, args, { cwd, input: prompt, ...(signal ? { signal } : {}) }));
}
