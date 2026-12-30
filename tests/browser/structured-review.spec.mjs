import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';

test('structured review presents findings, scope and source without interpreting model text as markup', async ({ page, request }) => {
  const suffix = randomUUID();
  const { agent: builder } = await (await request.post('/agents', { data: { name: `builder-${suffix}` } })).json();
  const { agent: reviewer } = await (await request.post('/agents', { data: { name: `reviewer-${suffix}` } })).json();
  const { task: parent } = await (await request.post('/tasks', { data: { title: `Build ${suffix}`, agentId: builder.id } })).json();
  const { execution: source } = await (await request.post(`/tasks/${parent.id}/executions`, { data: { provider: 'codex', agentId: builder.id } })).json();
  await request.patch(`/executions/${source.id}`, { data: { status: 'completed', output: 'Builder output', changes: { branch: 'codex/example', baseCommit: 'a'.repeat(40), patch: '+bug', truncated: true } } });
  const { task } = await (await request.post('/tasks', { data: { title: `Review ${suffix}`, agentId: reviewer.id, dependsOnTaskId: parent.id } })).json();
  const { execution } = await (await request.post(`/tasks/${task.id}/executions`, { data: { provider: 'codex', agentId: reviewer.id } })).json();
  const hostile = '<img src=x onerror="window.injected=true">';
  const review = { sourceTaskId: parent.id, sourceExecutionId: source.id, scope: 'saved_diff', incomplete: true,
    verdict: 'changes_requested', summary: 'Fix the changed logic.', findings: [{ severity: 'high', file: hostile, line: 3, description: hostile }], limitations: [hostile, 'Truncated evidence'] };
  expect((await request.patch(`/executions/${execution.id}`, { data: { status: 'completed', output: 'Review done', review } })).status()).toBe(200);
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/');
  await page.locator(`[data-task-id="${task.id}"]`).click();
  await expect(page.locator('#review-content')).toContainText('Code review: changes requested');
  await expect(page.locator('#review-content')).toContainText('not approval to merge');
  await expect(page.locator('#review-content')).toContainText('Incomplete evidence');
  await expect(page.locator('#review-content')).toContainText(source.id);
  await expect(page.locator('#review-content')).toContainText(hostile);
  await expect(page.locator('#review-content img')).toHaveCount(0); expect(await page.evaluate(() => window.injected)).toBeUndefined();
  expect(await page.locator('#review-dialog').evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: '/tmp/agent-hub-task16b-review-mobile.png' });
  await page.getByRole('button', { name: 'View builder results' }).click();
  await expect(page.locator('#review-task')).toHaveText(parent.title);
  await expect(page.locator('#review-content')).toContainText('Builder output');
  await page.keyboard.press('Escape'); await expect(page.locator(`[data-task-id="${parent.id}"]`)).toBeFocused();
});
