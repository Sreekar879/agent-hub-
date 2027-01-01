(() => {
  const get = id => document.getElementById(id);
  const text = (tag, className, value) => {
    const node = document.createElement(tag); node.className = className; node.textContent = value; return node;
  };
  let repositories = [];
  let refreshing = false;
  let submitting = false;
  let attempt;
  try { attempt = JSON.parse(sessionStorage.getItem('workflow-attempt') ?? 'null'); } catch { /* Storage may be disabled. */ }
  if (!attempt || typeof attempt.title !== 'string' || typeof attempt.repositoryId !== 'string' || typeof attempt.requestId !== 'string') attempt = null;
  const persist = () => { try { if (attempt) sessionStorage.setItem('workflow-attempt', JSON.stringify(attempt)); else sessionStorage.removeItem('workflow-attempt'); } catch { /* In-memory retries still retain their ID. */ } };
  async function request(path, options) {
    const response = await fetch(path, { ...options, signal: AbortSignal.timeout(60000) });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
    return body;
  }
  function describe() {
    const repo = repositories.find(repo => repo.id === get('workflow-repository').value);
    get('workflow-checks').textContent = repo ? `Base: ${repo.baseBranch} · Checks: ${repo.checks.join(', ')}` : '';
  }
  async function refreshWorkflows() {
    if (refreshing || submitting) return;
    refreshing = true;
    try {
      const [catalog, saved] = await Promise.all([request('/repositories'), request('/workflows')]);
      repositories = catalog.repositories;
      const selected = get('workflow-repository').value || attempt?.repositoryId;
      get('workflow-repository').replaceChildren(...repositories.map(repo => {
        const option = text('option', '', repo.name); option.value = repo.id; return option;
      }));
      if (repositories.some(repo => repo.id === selected)) get('workflow-repository').value = selected;
      describe();
      get('open-workflow').disabled = !repositories.length;
      get('workflow-setup').textContent = repositories.length ? 'Prepare a workspace, then open it to start and monitor Codex.' : 'No repositories configured. Add a local repository in the server configuration to prepare a workflow.';
      get('workflow-list').replaceChildren(...saved.workflows.map(workflow => {
        const row = text('article', 'task-row', '');
        const copy = text('div', 'task-copy', '');
        const state = workflow.run ? workflow.run.state : workflow.state === 'prepared' ? 'Prepared' : workflow.state === 'failed' ? 'Preparation failed' : 'Preparation needs attention';
        copy.append(text('h3', '', workflow.title), text('p', '', `${workflow.repositoryName} · ${workflow.baseBranch} · ${new Date(workflow.createdAt).toLocaleString()}`));
        copy.append(text('p', '', workflow.state === 'prepared' ? 'Workspace ready · builder → reviewer' : 'Inspect the local preparation records before creating another attempt.'));
        row.append(copy, text('span', `badge ${workflow.run?.state === 'completed' ? 'completed' : workflow.run?.state === 'failed' || workflow.state === 'failed' ? 'failed' : 'pending'}`, state));
        const view = text('button', 'secondary', 'View workflow');
        view.addEventListener('click', () => openRun(workflow.id)); row.append(view);
        return row;
      }));
      if (!saved.workflows.length) get('workflow-list').append(text('p', 'empty', 'No workflows yet. Choose a repository and describe a coding task.'));
      get('workflow-load-error').hidden = true;
    } catch {
      get('workflow-load-error').textContent = 'Could not refresh workflows. Previously loaded information may be out of date. Select Refresh now to retry.';
      get('workflow-load-error').hidden = false;
    } finally { refreshing = false; }
  }
  get('open-workflow').addEventListener('click', () => {
    if (attempt) {
      get('workflow-title').value = attempt.title;
      if (repositories.some(repo => repo.id === attempt.repositoryId)) get('workflow-repository').value = attempt.repositoryId;
    }
    describe(); get('workflow-form-error').hidden = true;
    get('workflow-dialog').showModal(); get('workflow-title').focus();
  });
  get('workflow-repository').addEventListener('change', describe);
  for (const id of ['close-workflow', 'cancel-workflow']) get(id).addEventListener('click', () => get('workflow-dialog').close());
  get('workflow-dialog').addEventListener('cancel', event => { if (submitting) event.preventDefault(); });
  get('workflow-dialog').addEventListener('close', () => get('open-workflow').focus());
  get('workflow-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (submitting) return;
    const title = get('workflow-title').value.trim();
    const repositoryId = get('workflow-repository').value;
    if (!title || !repositoryId) return;
    if (!attempt || attempt.title !== title || attempt.repositoryId !== repositoryId) attempt = { title, repositoryId, requestId: crypto.randomUUID() };
    persist(); submitting = true;
    const controls = ['workflow-title', 'workflow-repository', 'submit-workflow', 'close-workflow', 'cancel-workflow'];
    controls.forEach(id => { get(id).disabled = true; });
    get('submit-workflow').textContent = 'Preparing…'; get('workflow-form-error').hidden = true;
    try {
      const { workflow } = await request('/workflows', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(attempt) });
      if (workflow.state !== 'prepared') throw new Error('This preparation needs attention. Inspect its local records before creating another attempt.');
      attempt = null; persist(); get('workflow-dialog').close(); get('workflow-form').reset();
      get('workflow-notice').textContent = 'Workflow prepared. The workspace and builder/reviewer tasks are ready; agents have not started.';
    } catch (error) {
      get('workflow-form-error').textContent = `Preparation not confirmed: ${error.message} Retrying the same task will recover its existing preparation.`;
      get('workflow-form-error').hidden = false;
    } finally {
      submitting = false; controls.forEach(id => { get(id).disabled = false; });
      get('submit-workflow').textContent = 'Prepare workflow'; void refreshWorkflows();
    }
  });
  get('refresh').addEventListener('click', refreshWorkflows);
  let selectedRun = null;
  let runVersion = 0;
  let loadingRun = false;
  let startingRun = false;
  let lastContent = '';
  const labels = { starting: 'Starting Codex…', builder: 'Builder working…', validating: 'Running validation checks…', reviewer: 'Reviewer working…', completed: 'Workflow completed', failed: 'Workflow failed', untracked: 'Execution needs inspection' };
  function renderRun(data) {
    const run = data.workflow.run;
    get('workflow-run-status').textContent = run ? `${labels[run.state]}${run.verdict ? ' · ' + run.verdict.replaceAll('_', ' ') : ''}${run.message ? '. ' + run.message : ''}` : data.workflow.state === 'prepared' ? 'Prepared · agents have not started' : 'Preparation needs inspection';
    get('start-workflow-run').disabled = startingRun || !!run || data.workflow.state !== 'prepared';
    const content = JSON.stringify([data.workspacePath, data.checks, data.builder, data.reviewer]);
    if (content === lastContent) return;
    lastContent = content;
    const nodes = [text('h3', '', data.workflow.title), text('p', 'workflow-path', `Workspace: ${data.workspacePath || 'Not available'}`), text('p', '', `Checks: ${data.checks.join(', ')}`)];
    for (const [name, execution] of [['Builder', data.builder], ['Reviewer', data.reviewer]]) {
      nodes.push(text('h3', '', `${name}: ${execution?.status || 'Not started'}`));
      if (!execution) continue;
      if (execution.output) nodes.push(text('p', 'workflow-output', execution.output));
      if (execution.error) nodes.push(text('p', 'error', execution.error));
      if (execution.validation) {
        const section = text('details', '', ''); section.append(text('summary', '', 'Validation results'));
        section.append(text('p', '', `Validation: ${execution.validation.status}`));
        for (const check of execution.validation.checks) {
          section.append(text('h4', '', `${check.name}: ${check.status} · ${check.durationMs} ms`), text('pre', 'workflow-output', check.log || 'No log output.'));
          if (check.logTruncated) section.append(text('p', '', 'Log truncated; inspect local records for context.'));
        }
        nodes.push(section);
      }
      if (execution.changes) {
        const section = text('details', '', ''); section.append(text('summary', '', 'Code changes'));
        section.append(text('p', 'workflow-path', `Branch: ${execution.changes.branch} · Base: ${execution.changes.baseCommit}`));
        section.append(text('p', '', execution.changes.truncated ? 'Preview truncated. Inspect the full worktree before merging.' : 'Saved diff preview; inspect new or binary files in the worktree.'));
        section.append(text('pre', 'workflow-output', execution.changes.patch || 'No saved diff.')); nodes.push(section);
      }
      if (execution.review) {
        const review = execution.review;
        nodes.push(text('h4', '', `Review: ${review.verdict.replaceAll('_', ' ')}`), text('p', 'workflow-output', review.summary));
        for (const finding of review.findings) nodes.push(text('p', 'workflow-output', `${finding.severity}: ${finding.file}${finding.line ? ':' + finding.line : ''} — ${finding.description}`));
        for (const limitation of review.limitations) nodes.push(text('p', 'workflow-output', `Limitation: ${limitation}`));
        nodes.push(text('p', 'workflow-path', `Reviewed saved execution: ${review.sourceExecutionId}${review.incomplete ? ' · Incomplete evidence' : ''}`));
      }
    }
    get('workflow-run-content').replaceChildren(...nodes);
  }
  async function refreshRun() {
    if (!selectedRun || loadingRun || startingRun) return;
    const id = selectedRun; const version = runVersion; loadingRun = true;
    try {
      const data = await request(`/workflows/${id}`);
      if (selectedRun !== id || startingRun || version !== runVersion) return;
      renderRun(data); get('workflow-run-error').hidden = true;
    } catch {
      if (selectedRun === id && version === runVersion) { get('workflow-run-error').textContent = 'Could not refresh. Saved results may be out of date. Refresh results to retry.'; get('workflow-run-error').hidden = false; }
    } finally { loadingRun = false; }
  }
  function openRun(id) {
    selectedRun = id; runVersion++; lastContent = '';
    get('workflow-run-content').replaceChildren(); get('workflow-run-status').textContent = 'Loading workflow…';
    get('start-workflow-run').disabled = true; get('workflow-run-error').hidden = true;
    get('workflow-run-dialog').showModal(); void refreshRun();
  }
  get('close-workflow-run').addEventListener('click', () => get('workflow-run-dialog').close());
  get('workflow-run-dialog').addEventListener('close', () => { selectedRun = null; runVersion++; void refreshWorkflows(); get('open-workflow').focus(); });
  get('refresh-workflow-run').addEventListener('click', refreshRun);
  get('start-workflow-run').addEventListener('click', async () => {
    if (!selectedRun || startingRun) return;
    const id = selectedRun; runVersion++; startingRun = true; get('start-workflow-run').disabled = true;
    try {
      const data = await request(`/workflows/${id}/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmRun: true }) });
      if (selectedRun === id) { renderRun(data); get('workflow-run-error').hidden = true; }
    } catch {
      if (selectedRun === id) { get('workflow-run-error').textContent = 'Start response unavailable. Refresh results to recover status; repeated requests cannot start this workflow twice.'; get('workflow-run-error').hidden = false; }
    } finally { startingRun = false; void refreshWorkflows(); }
  });
  setInterval(() => { if (!document.hidden && selectedRun) void refreshRun(); }, 2000);
  void refreshWorkflows();
})();
