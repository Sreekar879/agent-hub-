import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';

async function assignment(request, title = 'Review a coding task') {
  const { agent } = await (await request.post('/agents', { data: { name: `review-${randomUUID()}` } })).json();
  const { task } = await (await request.post('/tasks', { data: { title, agentId: agent.id } })).json();
  const start = async () => (await (await request.post(`/tasks/${task.id}/executions`, { data: { provider: 'codex', agentId: agent.id } })).json()).execution;
  return { task, start };
}
const changes = { branch: 'codex/task-example', baseCommit: 'a'.repeat(40), patch: 'diff --git a/code.js b/code.js\n@@ -1 +1 @@\n-return a - b;\n+return a + b;\n', truncated: false };
const validation = { status: 'passed', checks: [{ name: 'unit tests', command: 'node', args: ['--test'], timeoutMs: 60000,
  status: 'passed', exitCode: 0, signal: null, durationMs: 42, log: 'All tests passed', logTruncated: false }] };

test('review shows stored results, check logs and diffs as inert text and restores keyboard focus', async ({ page, request }) => {
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  const h = await assignment(request);
  const execution = await h.start();
  const hostile = '<img src=x onerror="window.injected=true">';
  expect((await request.patch(`/executions/${execution.id}`, { data: { status: 'completed', output: hostile,
    validation: { ...validation, checks: [{ ...validation.checks[0], log: hostile }] },
    changes: { ...changes, patch: changes.patch + '+' + hostile } } })).status()).toBe(200);
  await page.goto('/');
  const button = page.locator(`[data-task-id="${h.task.id}"]`);
  await button.focus(); await page.keyboard.press('Enter');
  await expect(page.locator('#review-content')).toContainText(hostile);
  await expect(page.locator('#review-content')).toContainText('Validation: passed');
  await page.locator('.check-result summary').click();
  await expect(page.locator('.check-log')).toHaveText(hostile);
  await expect(page.locator('.diff-preview')).toContainText('+return a + b;');
  await expect(page.locator('#review-dialog img')).toHaveCount(0);
  expect(await page.evaluate(() => window.injected)).toBeUndefined();
  await page.locator('#refresh-review').click();
  await expect(page.locator('.check-result')).toHaveAttribute('open', '');
  await page.keyboard.press('Escape');
  await expect(page.locator('#review-dialog')).not.toBeVisible();
  await expect(button).toBeFocused();
  expect(errors).toEqual([]);
});

test('review updates pending and running tasks and distinguishes legacy missing reports', async ({ page, request }) => {
  const h = await assignment(request, 'Read-only question');
  await page.goto('/'); await page.locator(`[data-task-id="${h.task.id}"]`).click();
  await expect(page.locator('#review-content')).toContainText('No execution recorded yet');
  const execution = await h.start();
  await expect(page.locator('#review-content')).toContainText('Still running', { timeout: 8000 });
  await request.patch(`/executions/${execution.id}`, { data: { status: 'completed', output: 'Read-only answer' } });
  await page.locator('#refresh-review').click();
  await expect(page.locator('#review-content')).toContainText('Read-only answer');
  await expect(page.locator('#review-content')).toContainText('No validation report recorded');
  await expect(page.locator('#review-content')).toContainText('No diff snapshot recorded');
});

test('review preserves stale data on fetch failure and ignores late responses for a closed task', async ({ page, request }) => {
  const first = await assignment(request, 'First task'); const second = await assignment(request, 'Second task');
  const run = await second.start();
  await request.patch(`/executions/${run.id}`, { data: { status: 'completed', output: 'Second result' } });
  const firstPath = `**/tasks/${first.task.id}/executions`;
  let release; const gate = new Promise((resolve) => { release = resolve; });
  let entered; const waiting = new Promise((resolve) => { entered = resolve; });
  await page.route(firstPath, async (route) => { entered(); await gate; await route.fulfill({ json: { executions: [] } }); });
  await page.goto('/'); await page.locator(`[data-task-id="${first.task.id}"]`).click(); await waiting;
  await page.locator('#close-review').click(); await page.locator(`[data-task-id="${second.task.id}"]`).click();
  await expect(page.locator('#review-content')).toContainText('Second result');
  const response = page.waitForResponse((value) => value.url().endsWith(`/tasks/${first.task.id}/executions`));
  release(); await response;
  await expect(page.locator('#review-content')).toContainText('Second result');
  const secondPath = `**/tasks/${second.task.id}/executions`;
  await page.route(secondPath, (route) => route.abort()); await page.locator('#refresh-review').click();
  await expect(page.locator('#review-error')).toBeVisible();
  await expect(page.locator('#review-content')).toContainText('Second result');
  await page.unroute(secondPath); await page.locator('#refresh-review').click();
  await expect(page.locator('#review-error')).not.toBeVisible();
});

test('mobile review shows failed checks and incomplete diff notices without page overflow', async ({ page, request }) => {
  const h = await assignment(request, 'Fix calculator addition'); const execution = await h.start();
  const failed = { status: 'failed', checks: [{ ...validation.checks[0], status: 'failed', exitCode: 1, log: 'Expected 5 but received -1', logTruncated: true }] };
  await request.patch(`/executions/${execution.id}`, { data: { status: 'failed', error: 'Validation failed. Partial edits were retained.', validation: failed, changes: { ...changes, truncated: true } } });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/'); await page.locator(`[data-task-id="${h.task.id}"]`).click();
  await expect(page.locator('#review-content')).toContainText('Validation: failed');
  await page.locator('.check-result summary').click();
  await expect(page.locator('#review-content')).toContainText('Log truncated');
  await expect(page.locator('#review-content')).toContainText('Incomplete preview');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await page.locator('#review-dialog').evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: '/tmp/agent-hub-task14-mobile.png' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: '/tmp/agent-hub-task14-desktop.png' });
});
