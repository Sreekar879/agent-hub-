import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';

test('agent cards show heartbeat lifecycle and refresh failures preserve a visible warning', async ({ page, request }) => {
  const name = `Heartbeat-${randomUUID()}`;
  const { agent } = await (await request.post('/agents', {data:{name}})).json();
  const sessionId = randomUUID();
  await page.setViewportSize({width:390,height:844}); await page.goto('/');
  const row = page.locator('.agent-row').filter({hasText:name});
  await expect(row.locator('.badge')).toHaveText('disconnected');
  await expect(row).toContainText('No heartbeat since server startup');
  const report = async (executionId = null, stopped = false) => {
    expect((await request.post(`/agents/${agent.id}/heartbeat`,{data:{sessionId,executionId,stopped}})).status()).toBe(200);
    await page.locator('#refresh').click();
  };
  await report(); await expect(row.locator('.badge')).toHaveText('online');
  const { task } = await (await request.post('/tasks',{data:{title:'Heartbeat test',agentId:agent.id}})).json();
  const { execution } = await (await request.post(`/tasks/${task.id}/executions`,{data:{provider:'codex',agentId:agent.id}})).json();
  await report(execution.id); await expect(row.locator('.badge')).toHaveText('busy');
  await expect(row).toContainText('Last heartbeat');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.route('**/workers',route=>route.abort()); await page.locator('#refresh').click();
  await expect(page.locator('#connection-error')).toBeVisible();
  await page.unroute('**/workers'); await report(null,true);
  await expect(row.locator('.badge')).toHaveText('disconnected');
  await expect(page.locator('#connection-error')).not.toBeVisible();
  await row.screenshot({path:'/tmp/agent-hub-task17a-mobile.png'});
});
