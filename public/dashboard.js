const $ = (id) => document.getElementById(id);
let snapshot = { agents: [], tasks: [], messages: [], workers: [], recoveries: [] };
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
    if (task.dependsOnTaskId) {
      const parent = snapshot.tasks.find((item) => item.id === task.dependsOnTaskId);
      const state = task.dependencyStatus === 'completed' ? 'Prerequisite completed'
        : task.dependencyStatus === 'failed' ? 'Blocked: prerequisite failed' : 'Waiting for prerequisite';
      copy.append(element('p', 'task-dependency', `${state}: ${parent?.title ?? task.dependsOnTaskId}`));
    }
    const recovery = snapshot.recoveries.find((item) => item.sourceTaskId === task.id);
    if (recovery?.eligible) {
      copy.append(element('p', 'review-warning', 'Execution heartbeat missing. Inspect the worker before retrying.'));
      const recover = element('button', 'text-button recovery-button', 'Recover interrupted work');
      recover.type = 'button'; recover.dataset.executionId = recovery.sourceExecutionId;
      recover.addEventListener('click', () => openRecovery(task, recovery)); copy.append(recover);
    }
    if (recovery?.retryTaskId) copy.append(element('p', 'task-dependency', `Recovered · retry task ${recovery.retryTaskId}`));
    const source = snapshot.recoveries.find((item) => item.retryTaskId === task.id);
    if (source) copy.append(element('p', 'task-dependency', `Retry of task ${source.sourceTaskId}`));
    const review = element('button', 'text-button review-button', 'View results');
    review.type = 'button';
    review.dataset.taskId = task.id;
    review.setAttribute('aria-label', `View results for ${task.title}`);
    review.addEventListener('click', () => openReview(task));
    copy.append(review);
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
    const worker = snapshot.workers.find((item) => item.agentId === agent.id);
    const status = worker?.status ?? 'disconnected';
    copy.append(element('small', '', worker?.lastSeenAt ? `Last heartbeat · ${date(worker.lastSeenAt)}` : 'No heartbeat since server startup'));
    const badge = element('span', `badge ${status === 'busy' ? 'running' : status === 'online' ? 'completed' : ''}`, status);
    row.append(element('span', 'avatar', agent.name.slice(0, 2).toUpperCase()), copy, badge);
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
    const prerequisite = $('task-dependency').value;
    const none = element('option', '', 'None — ready immediately'); none.value = '';
    $('task-dependency').replaceChildren(none, ...snapshot.tasks.map((task) => {
      const option = element('option', '', `${task.title} · ${task.status} · ${task.id.slice(0, 8)}`);
      option.value = task.id; return option;
    }));
    if (snapshot.tasks.some((task) => task.id === prerequisite)) $('task-dependency').value = prerequisite;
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
    const [agents, tasks, messages, workers, recoveries] = await Promise.all([api('/agents'), api('/tasks'), api('/messages'), api('/workers'), api('/recoveries')]);
    snapshot = { agents: agents.agents, tasks: tasks.tasks, messages: messages.messages, workers: workers.workers, recoveries: recoveries.recoveries };
    render();
    if ($('review-dialog').open) void refreshReview();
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
  for (const id of ['submit-task', 'cancel-task', 'close-dialog', 'task-title', 'task-agent', 'task-dependency']) $(id).disabled = true;
  $('submit-task').textContent = 'Creating…';
  $('form-error').hidden = true;
  try {
    await api('/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, agentId: $('task-agent').value, dependsOnTaskId: $('task-dependency').value || null }) });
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
    for (const id of ['submit-task', 'cancel-task', 'close-dialog', 'task-title', 'task-agent', 'task-dependency']) $(id).disabled = false;
    $('submit-task').textContent = 'Create task';
  }
});
void refresh();
setInterval(() => { if (!document.hidden) void refresh(); }, 5000);

// Saved API snapshots only: result paths are never fetched or treated as links.
let selectedTask;
let reviewGeneration = 0;
let reviewRequest = 0;
let lastReview = null;
function block(title, text) {
  const section = element('section', 'review-section');
  section.append(element('h3', '', title), element('pre', 'review-text', text));
  return section;
}
function renderReview(executions) {
  if (!executions.length) { empty('review-content', 'No execution recorded yet. This task may be pending or managed without a worker.'); return; }
  $('review-content').replaceChildren(...executions.map((execution) => {
    const article = element('article', 'execution-review');
    const meta = element('div', 'execution-meta');
    meta.append(element('span', `badge ${execution.status}`, execution.status), element('span', '', `${execution.provider} · ${name(execution.agentId)}`));
    article.append(meta, element('p', 'review-meta', `Execution ${execution.id}`),
      element('p', 'review-meta', `Started ${date(execution.startedAt)} · ${execution.finishedAt ? `Finished ${date(execution.finishedAt)}` : 'Still running'}`));
    if (execution.output) article.append(block('Result', execution.output));
    if (execution.error) article.append(block('Failure', execution.error));
    if (execution.status === 'running') article.append(element('p', 'review-note', 'The worker has not reported a final result. Results refresh while this dialog is open.'));
    if (execution.review) {
      const review = execution.review;
      const section = element('section', 'review-section');
      section.append(element('h3', '', `Code review: ${review.verdict.replaceAll('_', ' ')}`),
        element('p', 'review-note', review.summary),
        element('p', 'review-note', 'Advisory review of the saved diff only. Completion is not approval to merge; the reviewer did not rerun checks.'),
        element('p', 'review-meta', `Builder task: ${review.sourceTaskId} · Execution: ${review.sourceExecutionId}`));
      if (review.incomplete) section.append(element('p', 'review-warning', 'Incomplete evidence: this review cannot establish that all changes were reviewed.'));
      const source = snapshot.tasks.find((item) => item.id === review.sourceTaskId);
      if (source) {
        const button = element('button', 'text-button', 'View builder results'); button.type = 'button';
        button.addEventListener('click', () => openReview(source)); section.append(button);
      }
      for (const finding of review.findings) {
        const item = element('section', 'check-result');
        item.append(element('h3', '', `${finding.severity.toUpperCase()} · ${finding.file}${finding.line === null ? '' : `:${finding.line}`}`),
          element('p', 'review-note', finding.description));
        section.append(item);
      }
      if (!review.findings.length) section.append(element('p', 'review-note', 'No specific findings recorded. This does not certify correctness.'));
      if (review.limitations.length) {
        section.append(element('h3', '', 'Review limitations'));
        const list = element('ul', 'review-note');
        list.append(...review.limitations.map((text) => element('li', '', text))); section.append(list);
      }
      article.append(section); return article;
    }
    const validation = element('section', 'review-section');
    validation.append(element('h3', '', 'Validation'));
    const report = execution.validation;
    validation.append(element('p', 'review-note', report ? `Validation: ${report.status.replaceAll('_', ' ')}` : 'No validation report recorded. This does not mean tests passed.'));
    for (const check of report?.checks ?? []) {
      const details = element('details', 'check-result');
      details.append(element('summary', '', `${check.name} — ${check.status.replaceAll('_', ' ')} · ${check.durationMs} ms`),
        element('pre', 'review-text', JSON.stringify([check.command, ...check.args])),
        element('p', 'review-meta', `Exit: ${check.exitCode ?? '—'} · Signal: ${check.signal ?? '—'} · Timeout: ${check.timeoutMs} ms`),
        element('pre', 'review-text check-log', check.log || '(No captured output)'));
      if (check.logTruncated) details.append(element('p', 'review-warning', 'Log truncated: only a prefix was saved.'));
      validation.append(details);
    }
    article.append(validation);
    const changes = execution.changes;
    if (changes) {
      const diff = element('section', 'review-section');
      diff.append(element('h3', '', 'Code changes'), element('p', 'review-meta', `Branch: ${changes.branch}`),
        element('p', 'review-meta', `Base: ${changes.baseCommit}`),
        element('p', 'review-note', 'Saved snapshot at the end of this run, not a live view. Review before committing or merging.'));
      if (changes.truncated) diff.append(element('p', 'review-warning', 'Incomplete preview: content was truncated or omitted. Inspect the worktree for the full changes.'));
      const pre = element('pre', 'diff-preview');
      pre.tabIndex = 0;
      pre.setAttribute('aria-label', 'Saved code diff');
      for (const line of (changes.patch || '(No changes captured)').split('\n')) {
        pre.append(element('span', line.startsWith('+') ? 'diff-added' : line.startsWith('-') ? 'diff-removed' : line.startsWith('@@') ? 'diff-hunk' : '', line + '\n'));
      }
      diff.append(pre);
      article.append(diff);
    } else article.append(block('Code changes', 'No diff snapshot recorded for this execution. Older runs and read-only runs may not have one.'));
    return article;
  }));
}
function openReview(task) {
  selectedTask = task;
  reviewGeneration++;
  lastReview = null;
  $('review-task').textContent = task.title;
  $('review-error').hidden = true;
  empty('review-content', 'Loading results…');
  $('review-dialog').showModal();
  $('close-review').focus();
  void refreshReview();
}
async function refreshReview() {
  if (!$('review-dialog').open || !selectedTask) return;
  const generation = reviewGeneration;
  const request = ++reviewRequest;
  $('review-status').textContent = 'Refreshing results…';
  $('refresh-review').disabled = true;
  try {
    const { executions } = await api(`/tasks/${encodeURIComponent(selectedTask.id)}/executions`);
    if (generation !== reviewGeneration || request !== reviewRequest || !$('review-dialog').open) return;
    const serialized = JSON.stringify(executions);
    if (serialized !== lastReview) { renderReview(executions); lastReview = serialized; }
    $('review-error').hidden = true;
    $('review-status').textContent = `Updated ${new Date().toLocaleTimeString()}`;
  } catch {
    if (generation !== reviewGeneration || request !== reviewRequest || !$('review-dialog').open) return;
    $('review-error').textContent = 'Could not load results. Previously loaded results may be out of date. Select Refresh results to retry.';
    $('review-error').hidden = false;
    $('review-status').textContent = 'Results unavailable';
  } finally {
    if (generation === reviewGeneration && request === reviewRequest) $('refresh-review').disabled = false;
  }
}
$('refresh-review').addEventListener('click', refreshReview);
$('close-review').addEventListener('click', () => $('review-dialog').close());
$('review-dialog').addEventListener('close', () => {
  reviewGeneration++;
  const button = [...document.querySelectorAll('.review-button')].find((node) => node.dataset.taskId === selectedTask?.id);
  (button ?? $('task-filter')).focus();
});

let recoverySelection;
let recovering = false;
function openRecovery(task, recovery) {
  recoverySelection = recovery;
  $('recovery-task').textContent = task.title;
  $('confirm-stopped').checked = false;
  $('recovery-error').hidden = true;
  $('recovery-dialog').showModal();
  $('confirm-stopped').focus();
}
for (const id of ['close-recovery', 'cancel-recovery']) $(id).addEventListener('click', () => $('recovery-dialog').close());
$('recovery-dialog').addEventListener('cancel', (event) => { if (recovering) event.preventDefault(); });
$('recovery-dialog').addEventListener('close', () => {
  const button = [...document.querySelectorAll('.recovery-button')].find(node => node.dataset.executionId === recoverySelection?.sourceExecutionId);
  (button ?? $('task-filter')).focus();
});
$('recovery-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (recovering || !recoverySelection || !$('confirm-stopped').checked) return;
  recovering = true;
  const selection = recoverySelection;
  for (const id of ['close-recovery', 'cancel-recovery', 'submit-recovery', 'confirm-stopped']) $(id).disabled = true;
  $('recovery-error').hidden = true;
  try {
    const result = await api(`/executions/${encodeURIComponent(selection.sourceExecutionId)}/recovery`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmStopped: true }),
    });
    $('recovery-dialog').close();
    $('notice').textContent = `Retry task created: ${result.task.id}. Original work retained.`;
    $('notice').hidden = false;
    setTimeout(() => { $('notice').hidden = true; }, 8000);
    await refresh();
  } catch (error) {
    $('recovery-error').textContent = `Recovery not confirmed: ${error.message}. Refresh or retry this request; the same execution can create only one retry.`;
    $('recovery-error').hidden = false;
  } finally {
    recovering = false;
    for (const id of ['close-recovery', 'cancel-recovery', 'submit-recovery', 'confirm-stopped']) $(id).disabled = false;
  }
});
