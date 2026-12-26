import { test, expect } from '@playwright/test';

test('shows empty state, creates tasks, filters and renders untrusted titles as text', async ({ page, request }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await expect(page.locator('#agent-count')).toHaveText('0');
  await expect(page.locator('#open-task')).toBeDisabled();
  const response = await request.post('/agents', { data: { name: 'DashboardWorker' } });
  expect(response.status()).toBe(201);
  await page.getByRole('button', { name: 'Refresh now' }).click();
  await expect(page.locator('#agent-count')).toHaveText('1');
  await page.locator('#open-task').click();
  const title = '<img src=x onerror="window.injected=true">';
  await page.getByLabel('Task title').fill(title);
  await page.locator('#submit-task').click();
  await expect(page.locator('#task-dialog')).not.toBeVisible();
  await expect(page.locator('#task-list')).toContainText(title);
  expect(await page.evaluate(() => window.injected)).toBeUndefined();
  await expect(page.locator('#task-list img')).toHaveCount(0);
  await page.getByLabel('Filter tasks').selectOption('completed');
  await expect(page.locator('#task-list')).toContainText('No tasks match');
  await page.getByLabel('Filter tasks').selectOption('pending');
  await expect(page.locator('#task-list')).toContainText(title);
  const { tasks } = await (await request.get('/tasks')).json();
  await request.patch(`/tasks/${tasks[0].id}`, { data: { status: 'running' } });
  await request.patch(`/tasks/${tasks[0].id}`, { data: { status: 'completed' } });
  await expect(page.locator('#completed-count')).toHaveText('1', { timeout: 8000 });
  await expect(page.locator('#task-list')).toContainText('No tasks match');
  expect(errors).toEqual([]);
});

test('preserves entered task after a failed submission and recovers from a refresh failure', async ({ page, request }) => {
  await request.post('/agents', { data: { name: `Worker-${Date.now()}` } });
  await page.goto('/');
  await expect(page.locator('#open-task')).toBeEnabled();
  await page.route('**/tasks', async (route) => {
    if (route.request().method() === 'POST') await route.fulfill({ status: 500, json: { error: 'Temporary failure' } });
    else await route.continue();
  });
  await page.locator('#open-task').click();
  await page.getByLabel('Task title').fill('Retry this assignment');
  await page.locator('#submit-task').click();
  await expect(page.locator('#form-error')).toContainText('Temporary failure');
  await expect(page.getByLabel('Task title')).toHaveValue('Retry this assignment');
  await page.unroute('**/tasks');
  await page.locator('#submit-task').click();
  await expect(page.locator('#task-dialog')).not.toBeVisible();
  await expect(page.locator('#task-list')).toContainText('Retry this assignment');
  await page.route('**/agents', (route) => route.abort());
  await page.locator('#refresh').click();
  await expect(page.locator('#connection-error')).toBeVisible();
  await expect(page.locator('#task-list')).toContainText('Retry this assignment');
  await page.unroute('**/agents');
  await page.locator('#refresh').click();
  await expect(page.locator('#connection-error')).not.toBeVisible();
});

test('fits a mobile viewport and opens a keyboard-accessible form', async ({ page, request }) => {
  await request.post('/agents', { data: { name: `Worker-${Date.now()}` } });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.locator('#open-task')).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('#open-task').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Task title')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#task-dialog')).not.toBeVisible();
});
