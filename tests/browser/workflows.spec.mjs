import { test, expect } from '@playwright/test';

test('prepares a real isolated workflow and recovers a lost POST response without duplicates', async ({ page, request }) => {
  await page.goto('/');
  await expect(page.locator('#open-workflow')).toBeEnabled();
  await page.locator('#open-workflow').click();
  await expect(page.getByLabel('Coding task', { exact: true })).toBeFocused();
  await expect(page.locator('#workflow-checks')).toContainText('Unit tests');
  const title = '<img src=x onerror="window.injected=true"> Inventory fix';
  await page.getByLabel('Coding task', { exact: true }).fill(title);
  let first = true;
  const ids = [];
  await page.route('**/workflows', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    ids.push(route.request().postDataJSON().requestId);
    if (first) { first = false; await route.fetch(); await route.abort(); }
    else await route.continue();
  });
  await page.locator('#submit-workflow').click();
  await expect(page.locator('#workflow-form-error')).toContainText('Preparation not confirmed');
  await expect(page.getByLabel('Coding task', { exact: true })).toHaveValue(title);
  await page.reload(); // The idempotency key survives an ambiguous response and reload.
  await page.locator('#open-workflow').click();
  await expect(page.getByLabel('Coding task', { exact: true })).toHaveValue(title);
  await page.locator('#submit-workflow').click();
  await expect(page.locator('#workflow-dialog')).not.toBeVisible();
  await expect(page.locator('#workflow-list')).toContainText(title);
  await expect(page.locator('#workflow-notice')).toContainText('agents have not started');
  expect(ids).toHaveLength(2); expect(ids[0]).toBe(ids[1]);
  const saved = await (await request.get('/workflows')).json();
  expect(saved.workflows.filter(w => w.title === title)).toHaveLength(1);
  await expect(page.locator('#workflow-list img')).toHaveCount(0);
  expect(await page.evaluate(() => window.injected)).toBeUndefined();
});

test('workflow form fits mobile and preserves saved rows when refresh fails', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.locator('#open-workflow')).toBeEnabled();
  await page.locator('#open-workflow').click();
  await page.getByLabel('Coding task', { exact: true }).fill('Mobile workflow');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.locator('#open-workflow')).toBeFocused();
  const before = await page.locator('#workflow-list').innerText();
  await page.route('**/repositories', route => route.abort());
  await page.locator('#refresh').click();
  await expect(page.locator('#workflow-load-error')).toBeVisible();
  await expect(page.locator('#workflow-list')).toHaveText(before, { useInnerText: true });
  await page.unroute('**/repositories');
  await page.locator('#refresh').click();
  await expect(page.locator('#workflow-load-error')).not.toBeVisible();
});

test('empty repository configuration explains setup and disables preparation', async ({ page }) => {
  await page.route('**/repositories', route => route.fulfill({ json: { repositories: [] } }));
  await page.goto('/');
  await expect(page.locator('#workflow-setup')).toContainText('No repositories configured');
  await expect(page.locator('#open-workflow')).toBeDisabled();
});

test('starts a prepared workflow, recovers a lost response, and displays saved results on mobile', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const title = `Run fixture ${Date.now()}`;
  const prepared = await (await request.post('/workflows', { data: { repositoryId: 'fixture', title, requestId: crypto.randomUUID() } })).json();
  const id = prepared.workflow.id;
  await page.goto('/');
  await page.locator('#workflow-list article').filter({ hasText: title }).getByRole('button', { name: 'View workflow' }).click();
  await expect(page.locator('#workflow-run-content')).toContainText('Workspace:');
  await expect(page.locator('#start-workflow-run')).toBeEnabled();
  await page.route(`**/workflows/${id}/run`, async route => { await route.fetch(); await route.abort(); });
  await page.locator('#start-workflow-run').click();
  await expect(page.locator('#start-workflow-run')).toBeDisabled();
  await expect(page.locator('#workflow-run-status')).toContainText('Workflow completed', { timeout: 20000 });
  await expect(page.locator('#workflow-run-content')).toContainText('Updated README. <img src=x>');
  await expect(page.locator('#workflow-run-content img')).toHaveCount(0);
  await page.getByText('Validation results', { exact: true }).click();
  await expect(page.locator('#workflow-run-content')).toContainText('passed');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const before = await page.locator('#workflow-run-content').innerText();
  await page.route(`**/workflows/${id}`, route => route.abort());
  await page.locator('#refresh-workflow-run').click();
  await expect(page.locator('#workflow-run-error')).toBeVisible();
  await expect(page.locator('#workflow-run-content')).toHaveText(before, { useInnerText: true });
  await page.unroute(`**/workflows/${id}`);
  await page.reload();
  await page.locator('#workflow-list article').filter({ hasText: title }).getByRole('button', { name: 'View workflow' }).click();
  await expect(page.locator('#workflow-run-status')).toContainText('Workflow completed');
  await expect(page.locator('#start-workflow-run')).toBeDisabled();
});
