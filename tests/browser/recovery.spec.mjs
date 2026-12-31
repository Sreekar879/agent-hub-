import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';

test('recovery requires stopped confirmation and lost responses do not create duplicate retries', async ({page,request}) => {
  test.setTimeout(65000);
  const {agent}=await (await request.post('/agents',{data:{name:`Recovery-${randomUUID()}`}})).json();
  const title=`Interrupted ${randomUUID()}`;
  const {task}=await (await request.post('/tasks',{data:{title,agentId:agent.id}})).json();
  const {execution}=await (await request.post(`/tasks/${task.id}/executions`,{data:{provider:'codex',agentId:agent.id,sessionId:randomUUID()}})).json();
  await page.setViewportSize({width:390,height:844}); await page.goto('/');
  const row=page.locator('.task-row').filter({has:page.getByRole('heading',{name:title,exact:true})});
  await expect(row.getByRole('button',{name:'Recover interrupted work'})).toBeVisible({timeout:40000});
  await row.getByRole('button',{name:'Recover interrupted work'}).click();
  let posts=0; let retryId;
  await page.route(`**/executions/${execution.id}/recovery`,async route=>{
    posts++;
    if(posts===1){const response=await route.fetch();expect(response.status()).toBe(200);retryId=(await response.json()).task.id;await route.abort();}
    else await route.continue();
  });
  await page.locator('#submit-recovery').click();
  await expect(page.locator('#recovery-dialog')).toBeVisible();expect(posts).toBe(0);
  await page.locator('#confirm-stopped').check();
  await page.locator('#submit-recovery').click();
  await expect(page.locator('#recovery-error')).toContainText('Recovery not confirmed');
  await expect(page.locator('#confirm-stopped')).toBeChecked();
  await page.locator('#recovery-dialog').screenshot({path:'/tmp/agent-hub-task17b-recovery-mobile.png'});
  expect(await page.locator('#recovery-dialog').evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
  await page.locator('#submit-recovery').click();
  await expect(page.locator('#recovery-dialog')).not.toBeVisible();
  const {tasks}=await (await request.get('/tasks')).json();
  const matching=tasks.filter(t=>t.title===title);expect(matching).toHaveLength(2);
  expect(matching.find(t=>t.id===task.id).status).toBe('failed');
  expect(matching.find(t=>t.id===retryId).status).toBe('pending');
  await expect(page.locator('#task-list')).toContainText(`Retry of task ${task.id}`);
  await expect(page.locator('#task-list')).toContainText(`Recovered · retry task ${retryId}`);
});

test('stale dashboard action cannot recover a currently active execution', async ({page,request}) => {
  const {agent}=await (await request.post('/agents',{data:{name:`Active-${randomUUID()}`}})).json();
  const {task}=await (await request.post('/tasks',{data:{title:`Active ${randomUUID()}`,agentId:agent.id}})).json();
  const {execution}=await (await request.post(`/tasks/${task.id}/executions`,{data:{provider:'codex',agentId:agent.id}})).json();
  // A deliberately stale UI snapshot; the real server must reject the mutation.
  await page.route('**/recoveries',async route=>{
    const response=await route.fetch();const body=await response.json();
    body.recoveries=body.recoveries.map(item=>item.sourceExecutionId===execution.id?{...item,eligible:true}:item);
    await route.fulfill({response,json:body});
  });
  await page.goto('/');
  await page.locator(`[data-execution-id="${execution.id}"]`).click();
  await page.locator('#confirm-stopped').check();await page.locator('#submit-recovery').click();
  await expect(page.locator('#recovery-error')).toContainText('Execution is active or changed');
  expect((await (await request.get(`/executions/${execution.id}`)).json()).execution.status).toBe('running');
  await page.locator('#cancel-recovery').click();await expect(page.locator('#recovery-dialog')).not.toBeVisible();
});
