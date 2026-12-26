const $ = (id) => document.getElementById(id);
let snapshot = { agents: [], tasks: [], messages: [] };
let loading = false;
let submitting = false;
function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function name(id) { return snapshot.agents.find((agent) => agent.id === id)?.name ?? id; }
function date(value) { return new Date(value).toLocaleString(); }
function empty(id, message) { $(id).replaceChildren(element('p', 'empty', message)); }
function renderTasks() {
  const tasks = snapshot.tasks.filter((task) => $('task-filter').value === 'all' || task.status === $('task-filter').value);
  $('task-list').replaceChildren(...tasks.map((task) => {
    const row = element('article', 'task-row');
    const copy = element('div', 'task-copy');
    copy.append(element('h3', '', task.title), element('p', '', `${name(task.agentId)} · ${date(task.createdAt)}`));
    row.append(element('span', 'task-icon', task.status === 'completed' ? '✓' : '□'), copy, element('span', `badge ${task.status}`, task.status));
    return row;
  }));
  if (!tasks.length) empty('task-list', snapshot.tasks.length ? 'No tasks match this status.' : 'No tasks yet. Register an agent, then create your first assignment.');
}
function render() {
  $('agent-count').textContent = snapshot.agents.length;
  $('active-count').textContent = snapshot.tasks.filter((task) => ['pending', 'running'].includes(task.status)).length;
  $('completed-count').textContent = snapshot.tasks.filter((task) => task.status === 'completed').length;
  $('message-count').textContent = snapshot.messages.length;
  $('open-task').disabled = !snapshot.agents.length;
  renderTasks();
  $('agent-list').replaceChildren(...snapshot.agents.map((agent) => {
    const row = element('div', 'agent-row');
    const copy = element('div', 'agent-copy');
    copy.append(element('strong', '', agent.name), element('small', '', `Registered · ${agent.id.slice(0, 8)}`));
    row.append(element('span', 'avatar', agent.name.slice(0, 2).toUpperCase()), copy);
    return row;
  }));
  if (!snapshot.agents.length) empty('agent-list', 'No registered agents. Run npm run demo or register one through POST /agents.');
  $('message-list').replaceChildren(...[...snapshot.messages].reverse().map((message) => {
    const row = element('article', 'message-row');
    const meta = element('div', 'message-meta');
    const time = element('time', '', date(message.createdAt));
    time.dateTime = message.createdAt;
    meta.append(element('strong', '', name(message.from)), element('span', '', 'to'), element('strong', '', name(message.to)), time);
    row.append(meta, element('p', 'message-body', message.content));
    return row;
  }));
  if (!snapshot.messages.length) empty('message-list', 'No messages yet. Agent handoffs will appear here.');
  if (!submitting) {
    const selected = $('task-agent').value;
    $('task-agent').replaceChildren(...snapshot.agents.map((agent) => {
      const option = element('option', '', agent.name);
      option.value = agent.id;
      return option;
    }));
    if (snapshot.agents.some((agent) => agent.id === selected)) $('task-agent').value = selected;
  }
}
async function api(path, options) {
  const response = await fetch(path, { ...options, signal: AbortSignal.timeout(5000) });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}
async function refresh() {
  if (loading) return;
  loading = true;
  $('refresh').disabled = true;
  try {
    const [agents, tasks, messages] = await Promise.all([api('/agents'), api('/tasks'), api('/messages')]);
    snapshot = { agents: agents.agents, tasks: tasks.tasks, messages: messages.messages };
    render();
    $('connection-error').hidden = true;
    $('sync-status').textContent = `Updated ${new Date().toLocaleTimeString()} · refreshes every 5s`;
  } catch {
    $('connection-error').textContent = 'Unable to refresh the workspace. Check that the server is running, then select Refresh now. Previously loaded data may be out of date.';
    $('connection-error').hidden = false;
    $('sync-status').textContent = 'Workspace unavailable';
  } finally {
    loading = false;
    $('refresh').disabled = false;
  }
}
$('refresh').addEventListener('click', refresh);
$('task-filter').addEventListener('change', renderTasks);
$('open-task').addEventListener('click', () => { $('form-error').hidden = true; $('task-dialog').showModal(); $('task-title').focus(); });
for (const id of ['cancel-task', 'close-dialog']) $(id).addEventListener('click', () => $('task-dialog').close());
$('task-dialog').addEventListener('cancel', (event) => { if (submitting) event.preventDefault(); });
$('task-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submitting) return;
  const title = $('task-title').value.trim();
  if (!title) { $('form-error').textContent = 'Enter a task title.'; $('form-error').hidden = false; return; }
  submitting = true;
  for (const id of ['submit-task', 'cancel-task', 'close-dialog', 'task-title', 'task-agent']) $(id).disabled = true;
  $('submit-task').textContent = 'Creating…';
  $('form-error').hidden = true;
  try {
    await api('/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, agentId: $('task-agent').value }) });
    $('task-dialog').close();
    $('task-form').reset();
    $('notice').textContent = 'Task created.';
    $('notice').hidden = false;
    setTimeout(() => { $('notice').hidden = true; }, 4000);
    await refresh();
  } catch (error) {
    $('form-error').textContent = `Could not create task: ${error.message}`;
    $('form-error').hidden = false;
  } finally {
    submitting = false;
    for (const id of ['submit-task', 'cancel-task', 'close-dialog', 'task-title', 'task-agent']) $(id).disabled = false;
    $('submit-task').textContent = 'Create task';
  }
});
void refresh();
setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
