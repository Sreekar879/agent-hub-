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
      get('workflow-setup').textContent = repositories.length ? 'Prepared only · agents have not started.' : 'No repositories configured. Add a local repository in the server configuration to prepare a workflow.';
      get('workflow-list').replaceChildren(...saved.workflows.map(workflow => {
        const row = text('article', 'task-row', '');
        const copy = text('div', 'task-copy', '');
        const state = workflow.state === 'prepared' ? 'Prepared' : workflow.state === 'failed' ? 'Preparation failed' : 'Preparation needs attention';
        copy.append(text('h3', '', workflow.title), text('p', '', `${workflow.repositoryName} · ${workflow.baseBranch} · ${new Date(workflow.createdAt).toLocaleString()}`));
        copy.append(text('p', '', workflow.state === 'prepared' ? 'Workspace ready · builder → reviewer' : 'Inspect the local preparation records before creating another attempt.'));
        row.append(copy, text('span', `badge ${workflow.state === 'prepared' ? 'pending' : 'failed'}`, state));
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
  void refreshWorkflows();
})();
