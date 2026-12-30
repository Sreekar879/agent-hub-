import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';

test('dashboard creates a dependent task, preserves its selection on failure, and shows prerequisite progress', async ({ page, request }) => {
  const suffix = randomUUID();
  const { agent: builder } = await (await request.post('/agents', { data: { name: `builder-${suffix}` } })).json();
  const { agent: reviewer } = await (await request.post('/agents', { data: { name: `reviewer-${suffix}` } })).json();
  const title = '<img src=x onerror="window.injected=true">';
  const { task: parent } = await (await request.post('/tasks', { data: { title, agentId: builder.id } })).json();
  await page.goto('/'); await page.locator('#open-task').click();
  await page.getByLabel('Task title').fill(`Review ${suffix}`);
  await page.getByLabel('Assign to').selectOption(reviewer.id);
  await page.getByLabel('Wait for task (optional)').selectOption(parent.id);
  await page.route('**/tasks', async (route) => {
    if (route.request().method() === 'POST') await route.fulfill({ status: 503, json: { error: 'Try again' } });
    else await route.continue();
  });
  await page.locator('#submit-task').click(); await expect(page.locator('#form-error')).toContainText('Try again');
  await expect(page.locator('#task-dependency')).toHaveValue(parent.id);
  const { execution } = await (await request.post(`/tasks/${parent.id}/executions`, { data: { provider: 'codex', agentId: builder.id } })).json();
  await expect(page.locator(`#task-dependency option[value="${parent.id}"]`)).toContainText('running', { timeout: 8000 });
  await expect(page.locator('#task-dependency')).toHaveValue(parent.id);
  await page.unroute('**/tasks'); await page.locator('#submit-task').click();
  await expect(page.locator('#task-dialog')).not.toBeVisible();
  const row = page.locator('.task-row').filter({ has: page.getByRole('heading', { name: `Review ${suffix}`, exact: true }) });
  await expect(row).toContainText(`Waiting for prerequisite: ${title}`);
  await expect(row.locator('img')).toHaveCount(0); expect(await page.evaluate(() => window.injected)).toBeUndefined();
  const { tasks } = await (await request.get('/tasks')).json();
  const child = tasks.find((task) => task.title === `Review ${suffix}`);
  expect(child.dependsOnTaskId).toBe(parent.id); expect(child.agentId).toBe(reviewer.id);
  expect((await request.post(`/tasks/${child.id}/executions`, { data: { provider: 'codex', agentId: reviewer.id } })).status()).toBe(409);
  await request.patch(`/executions/${execution.id}`, { data: { status: 'completed', output: 'Built' } });
  await page.locator('#refresh').click(); await expect(row).toContainText(`Prerequisite completed: ${title}`);
  await expect(row.locator('.badge')).toHaveText('pending');
  expect((await request.post(`/tasks/${child.id}/executions`, { data: { provider: 'codex', agentId: reviewer.id } })).status()).toBe(201);
});

test('failed prerequisite is explained and long dependency choices fit the mobile form', async ({ page, request }) => {
  const { agent } = await (await request.post('/agents', { data: { name: `mobile-${randomUUID()}` } })).json();
  const { task: parent } = await (await request.post('/tasks', { data: { title: 'Long title '.repeat(18), agentId: agent.id } })).json();
  const { task: child } = await (await request.post('/tasks', { data: { title: `Blocked ${randomUUID()}`, agentId: agent.id, dependsOnTaskId: parent.id } })).json();
  await request.patch(`/tasks/${parent.id}`, { data: { status: 'running' } });
  await request.patch(`/tasks/${parent.id}`, { data: { status: 'failed' } });
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/');
  const row = page.locator('.task-row').filter({ has: page.getByRole('heading', { name: child.title, exact: true }) });
  await expect(row).toContainText('Blocked: prerequisite failed');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('#open-task').click(); await page.locator('#task-dependency').selectOption(parent.id);
  expect(await page.locator('#task-dialog').evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: '/tmp/agent-hub-task16a-mobile.png' });
  await page.keyboard.press('Escape'); await expect(page.locator('#task-dialog')).not.toBeVisible();
});
