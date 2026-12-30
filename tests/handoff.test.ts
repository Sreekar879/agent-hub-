import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { prepareWorkspace } from '../src/workspaces.js';
import { publishHandoff, reviewHandoff, githubPublisher, type Handoff, type Publisher } from '../src/handoff.js';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hub-handoff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'); mkdirSync(repo);
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  git(repo, 'init', '-b', 'main'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'file.txt'), 'before\n'); writeFileSync(join(repo, '.gitignore'), 'ignored\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-m', 'Initial');
  const taskId = randomUUID(); const workspace = prepareWorkspace({ repoPath: repo, taskId });
  writeFileSync(join(workspace.path, 'file.txt'), 'after\n'); writeFileSync(join(workspace.path, 'new.txt'), 'new\n');
  writeFileSync(join(workspace.path, 'ignored'), 'private\n');
  const check = { name: 'content', command: process.execPath, args: ['-e', "require('node:assert/strict').equal(require('node:fs').readFileSync('file.txt','utf8'),'after\\n')"], timeoutMs: 10000,
    status: 'passed', exitCode: 0, signal: null, durationMs: 1, log: '', logTruncated: false };
  const run = { taskId, status: 'completed', validation: { status: 'passed', checks: [check] } };
  const runPath = join(workspace.repository, 'agent-hub-workspaces', `${taskId}.run.json`);
  const saveRun = (): void => writeFileSync(runPath, JSON.stringify(run)); saveRun();
  const options = { repo, taskId, github: 'example/project', title: 'Fix task' };
  const remote = join(root, 'remote.git'); git(root, 'init', '--bare', remote);
  let pushes = 0; let creates = 0; let failPush = false; let loseResponse = false;
  let pull: string | null = null;
  const publisher: Publisher = {
    async preflight() {},
    async tip(branch) { return git(repo, 'ls-remote', remote, `refs/heads/${branch}`).split('\t')[0] || null; },
    async push(commit, branch) {
      pushes++;
      if (failPush) throw new Error('push unavailable');
      git(repo, 'push', `--force-with-lease=refs/heads/${branch}:`, remote, `${commit}:refs/heads/${branch}`);
    },
    async findPullRequest() { return pull; },
    async createPullRequest() { creates++; pull = 'https://github.com/example/project/pull/1'; if (loseResponse) throw new Error('response lost'); return pull; },
  };
  return { repo, workspace, options, git, run, saveRun, publisher, remote,
    counts: () => ({ pushes, creates }), failPush: (value: boolean) => { failPush = value; }, loseResponse: () => { loseResponse = true; } };
}
function publish(h: ReturnType<typeof fixture>, record: Handoff) {
  return publishHandoff({ repo: h.repo, taskId: record.workspace.taskId, approval: record.id }, () => h.publisher);
}

test('review reruns checks, saves full patch, and leaves both indexes and branches untouched', async (t) => {
  const h = fixture(t);
  writeFileSync(join(h.repo, 'file.txt'), 'primary staged\n'); h.git(h.repo, 'add', 'file.txt');
  writeFileSync(join(h.repo, 'file.txt'), 'primary unstaged\n');
  const before = h.git(h.repo, 'diff', '--cached') + h.git(h.repo, 'diff');
  const review = await reviewHandoff(h.options);
  assert.equal(review.record.validation.status, 'passed');
  assert.equal(review.record.commit, null);
  assert.match(readFileSync(review.diffFile, 'utf8'), /\+after/);
  assert.match(readFileSync(review.diffFile, 'utf8'), /\+new/);
  assert.doesNotMatch(readFileSync(review.diffFile, 'utf8'), /private/);
  assert.equal(h.git(h.workspace.path, 'diff', '--cached'), '');
  assert.equal(h.git(h.workspace.path, 'rev-parse', 'HEAD'), h.workspace.baseCommit);
  const result = await publish(h, review.record);
  assert.equal(h.git(h.workspace.path, 'rev-parse', 'HEAD^{tree}'), review.record.tree);
  assert.equal(h.git(h.workspace.path, 'status', '--porcelain'), '');
  assert.equal(h.git(h.repo, 'rev-parse', 'HEAD'), h.workspace.baseCommit);
  assert.equal(h.git(h.repo, 'diff', '--cached') + h.git(h.repo, 'diff'), before);
  assert.equal(result.pullRequest, 'https://github.com/example/project/pull/1');
  await publish(h, review.record);
  assert.deepEqual(h.counts(), { pushes: 1, creates: 1 });
});

test('publish requires a real approval and refuses edits made after review', async (t) => {
  const h = fixture(t);
  await assert.rejects(publishHandoff({ repo: h.repo, taskId: h.options.taskId, approval: randomUUID() }, () => h.publisher));
  const { record } = await reviewHandoff(h.options);
  writeFileSync(join(h.workspace.path, 'new.txt'), 'changed after review');
  await assert.rejects(publish(h, record), /Files changed since review/);
  assert.deepEqual(h.counts(), { pushes: 0, creates: 0 });
  assert.equal(h.git(h.workspace.path, 'rev-parse', 'HEAD'), h.workspace.baseCommit);
});

test('newly failing validation and validation that edits files cannot receive approval', async (t) => {
  const h = fixture(t);
  h.run.validation.checks[0]!.args = ['-e', 'process.exit(1)']; h.saveRun();
  await assert.rejects(reviewHandoff(h.options), /validation failed/);
  h.run.validation.checks[0]!.args = ['-e', "require('node:fs').writeFileSync('new.txt','modified')"]; h.saveRun();
  await assert.rejects(reviewHandoff(h.options), /Files changed during validation/);
});

test('failed runs and absent configured checks cannot receive approval', async (t) => {
  const h = fixture(t);
  h.run.status = 'failed'; h.saveRun(); await assert.rejects(reviewHandoff(h.options), /completed coding run/);
  h.run.status = 'completed'; h.run.validation = { status: 'not_run', checks: [] }; h.saveRun();
  await assert.rejects(reviewHandoff(h.options), /Passing configured validation/);
});

test('staged changes and branch switches cannot bypass review', async (t) => {
  const h = fixture(t);
  h.git(h.workspace.path, 'add', 'file.txt'); await assert.rejects(reviewHandoff(h.options), /staged changes/);
  h.git(h.workspace.path, 'reset', 'HEAD', '--', 'file.txt');
  const { record } = await reviewHandoff(h.options);
  h.git(h.workspace.path, 'checkout', '--detach');
  await assert.rejects(publish(h, record));
  assert.deepEqual(h.counts(), { pushes: 0, creates: 0 });
});

test('push failure retries reuse the durable commit and lost PR responses are reconciled', async (t) => {
  const h = fixture(t); const { record, reviewFile } = await reviewHandoff(h.options);
  h.failPush(true); await assert.rejects(publish(h, record), /push unavailable/);
  const commit = (JSON.parse(readFileSync(reviewFile, 'utf8')) as Handoff).commit;
  assert.ok(commit); assert.equal(h.git(h.workspace.path, 'rev-parse', 'HEAD'), commit);
  h.failPush(false); h.loseResponse(); await assert.rejects(publish(h, record), /response lost/);
  const result = await publish(h, record);
  assert.equal(result.commit, commit);
  assert.deepEqual(h.counts(), { pushes: 2, creates: 1 });
});

test('remote branch collision is rejected without changing the local task branch', async (t) => {
  const h = fixture(t); const { record } = await reviewHandoff(h.options);
  h.git(h.repo, 'push', h.remote, `${h.workspace.baseCommit}:refs/heads/${h.workspace.branch}`);
  await assert.rejects(publish(h, record), /Remote task branch already exists/);
  assert.equal(h.git(h.workspace.path, 'rev-parse', 'HEAD'), h.workspace.baseCommit);
});

test('edits during network preflight cannot enter the approved commit', async (t) => {
  const h = fixture(t); const { record } = await reviewHandoff(h.options);
  h.publisher.preflight = async () => { writeFileSync(join(h.workspace.path, 'new.txt'), 'late changes'); };
  await assert.rejects(publish(h, record), /Files changed during handoff/);
  assert.deepEqual(h.counts(), { pushes: 0, creates: 0 });
});


test('retry repairs an interrupted index synchronization without recreating the commit', async (t) => {
  const h = fixture(t); const { record, reviewFile } = await reviewHandoff(h.options);
  h.failPush(true); await assert.rejects(publish(h, record));
  const commit = (JSON.parse(readFileSync(reviewFile, 'utf8')) as Handoff).commit;
  h.git(h.workspace.path, 'read-tree', h.workspace.baseCommit);
  h.failPush(false);
  const result = await publish(h, record);
  assert.equal(result.commit, commit);
  assert.equal(h.git(h.workspace.path, 'status', '--porcelain'), '');
});

test('empty worktrees and embedded repositories are rejected', async (t) => {
  const h = fixture(t);
  h.git(h.workspace.path, 'restore', 'file.txt'); rmSync(join(h.workspace.path, 'new.txt'));
  await assert.rejects(reviewHandoff(h.options), /No changes/);
  const nested = join(h.workspace.path, 'nested'); mkdirSync(nested);
  h.git(nested, 'init', '-b', 'main'); h.git(nested, 'config', 'user.name', 'Test'); h.git(nested, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(nested, 'file'), 'nested'); h.git(nested, 'add', '.'); h.git(nested, '-c', 'commit.gpgsign=false', 'commit', '-m', 'Nested');
  await assert.rejects(reviewHandoff(h.options), /embedded repositories/);
});

test('GitHub adapter sends scoped requests and reconciles matching PRs without creating duplicates', async (t) => {
  const h = fixture(t); const { record } = await reviewHandoff(h.options); record.commit = 'a'.repeat(40);
  const priorToken = process.env.GH_TOKEN; process.env.GH_TOKEN = 'test-only-token';
  t.after(() => { if (priorToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = priorToken; });
  const calls: Array<{ url: string; options: RequestInit | undefined }> = [];
  const request: typeof fetch = async (input, options) => {
    const url = String(input); calls.push({ url, options });
    if (url.includes('/git/ref/')) return new Response('{}', { status: 404 });
    if (url.includes('/pulls?')) return Response.json([{ head: { sha: record.commit }, html_url: 'https://github.com/example/project/pull/2' }]);
    if (options?.method === 'POST') return Response.json({ html_url: 'https://github.com/example/project/pull/3' });
    return Response.json({});
  };
  const publisher = githubPublisher(record, request);
  await publisher.preflight(); assert.equal(await publisher.tip(record.workspace.branch), null);
  assert.equal(await publisher.findPullRequest(record.workspace.branch, 'main'), 'https://github.com/example/project/pull/2');
  await publisher.createPullRequest(record.workspace.branch, 'main', record.title, 'review body');
  assert.ok(calls.every(({ url, options }) => url.startsWith('https://api.github.com/repos/example/project') &&
    new Headers(options?.headers).get('Authorization') === 'Bearer test-only-token' && options?.redirect === 'error'));
  const post = calls.find(({ options }) => options?.method === 'POST')!;
  assert.deepEqual(JSON.parse(post.options!.body as string), { head: record.workspace.branch, base: 'main', title: record.title, body: 'review body' });
  const denied = githubPublisher(record, async () => new Response('secret diagnostic', { status: 403 }));
  await assert.rejects(denied.preflight(), (error: Error) => error.message.includes('HTTP 403') && !error.message.includes('secret'));
});


test('CLI writes a review and requires an explicit approval argument to publish', (t) => {
  const h = fixture(t);
  const cli = fileURLToPath(new URL('../src/handoff-cli.js', import.meta.url));
  const result = JSON.parse(execFileSync(process.execPath, [cli, 'review', '--repo', h.repo, '--task', h.options.taskId,
    '--github', h.options.github, '--title', 'A title with spaces'], { encoding: 'utf8', timeout: 30000 }));
  assert.equal(result.record.title, 'A title with spaces');
  assert.match(result.instruction, /Inspect the full patch/);
  assert.throws(() => execFileSync(process.execPath, [cli, 'publish', '--repo', h.repo, '--task', h.options.taskId], { stdio: 'pipe' }),
    (error: unknown) => String((error as { stderr: Buffer }).stderr).includes('--approve is required'));
  assert.equal(h.git(h.workspace.path, 'rev-parse', 'HEAD'), h.workspace.baseCommit);
});

test('concurrent publications serialize and a remote creation race cannot overwrite a branch', async (t) => {
  const h = fixture(t); const { record } = await reviewHandoff(h.options);
  let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void; const started = new Promise<void>((resolve) => { entered = resolve; });
  h.publisher.preflight = async () => { entered(); await gate; };
  const first = publish(h, record); await started;
  await assert.rejects(publish(h, record), /Handoff already running/);
  const originalPush = h.publisher.push;
  h.publisher.push = async (commit, branch) => {
    h.git(h.repo, 'push', h.remote, `${h.workspace.baseCommit}:refs/heads/${branch}`);
    await originalPush(commit, branch);
  };
  release(); await assert.rejects(first);
  assert.equal(await h.publisher.tip(h.workspace.branch), h.workspace.baseCommit);
  assert.equal(h.counts().creates, 0);
});


test('review patch preserves binary files, deletions and trailing whitespace', async (t) => {
  const h = fixture(t);
  writeFileSync(join(h.workspace.path, 'binary'), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(h.workspace.path, 'z-last.txt'), 'trailing spaces   \n');
  rmSync(join(h.workspace.path, '.gitignore'));
  const result = await reviewHandoff(h.options);
  const patch = readFileSync(result.diffFile, 'utf8');
  assert.match(patch, /GIT binary patch/);
  assert.match(patch, /deleted file mode/);
  assert.ok(patch.includes('+trailing spaces   \n'));
  // The saved full patch recreates the exact reviewed tree in a separate index.
  const index = join(h.workspace.repository, 'patch-test-index');
  const env = { ...process.env, GIT_INDEX_FILE: index };
  execFileSync('git', ['read-tree', h.workspace.baseCommit], { cwd: h.repo, env });
  execFileSync('git', ['apply', '--cached', '--binary', result.diffFile], { cwd: h.repo, env, stdio: 'pipe' });
  assert.equal(execFileSync('git', ['write-tree'], { cwd: h.repo, env, encoding: 'utf8' }).trim(), result.record.tree);
});
