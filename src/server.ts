import { createServer, type Server, type ServerResponse } from 'node:http';
import { AgentRegistry, RequestError } from './agents.js';
import { readJson } from './body.js';
import { attachRealtime } from './realtime.js';
import { TaskRegistry } from './tasks.js';
import { serveDashboard } from './dashboard.js';
import { ExecutionRegistry } from './executions.js';
import { Storage } from './storage.js';
import { WorkerPresence } from './presence.js';
import { RecoveryRegistry } from './recovery.js';
import { DashboardWorkflows, type RepositoryConfig } from './dashboard-workflows.js';

export interface AppServer extends Server {
  closeRealtime: () => void;
  closeStorage: () => void;
  stopWorkflows: () => Promise<void>;
}

function json(response: ServerResponse, status: number, body: object, head: boolean): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  response.end(head ? undefined : payload);
}

/** Create an HTTP server without opening a port, so tests own its lifecycle. */
export function createApp(options: { databasePath?: string; now?: () => number; repositories?: RepositoryConfig[]; workflowDirectory?: string; codexExecutable?: string } = {}): AppServer {
  const workflows = new DashboardWorkflows(options.repositories ?? [], options.workflowDirectory ?? 'data/dashboard-workflows', options.codexExecutable);
  const storage = new Storage(options.databasePath);
  const agents = new AgentRegistry(storage);
  const presence = new WorkerPresence(storage, options.now);
  const recovery = new RecoveryRegistry(storage, options.now);
  const tasks = new TaskRegistry(agents);
  const executions = new ExecutionRegistry(storage);
  const server = createServer((request, response) => {
    const pathname = (request.url ?? '/').split('?')[0];
    const head = request.method === 'HEAD';

    try {
      if (serveDashboard(pathname ?? '/', request, response)) return;
      const workflowItem = pathname?.match(/^\/workflows\/([^/]+)(\/run)?$/);
      if (pathname === '/repositories' || pathname === '/workflows' || workflowItem) {
        // Keep filesystem preparation local, including protection against cross-origin browser requests.
        const host = request.headers.host ?? '';
        let local = false;
        try { local = ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(`http://${host}`).hostname); } catch { /* Invalid Host. */ }
        if (!local || (request.headers.origin && request.headers.origin !== `http://${host}`)) {
          request.resume();
          throw new RequestError(403, 'Workflow access requires the local dashboard origin');
        }
        const handle = async (): Promise<void> => {
          if (workflowItem) {
            if (!workflowItem[2] && (request.method === 'GET' || head)) json(response, 200, workflows.detail(workflowItem[1]!), head);
            else if (workflowItem[2] && request.method === 'POST') json(response, 202, workflows.start(workflowItem[1]!, await readJson(request)), false);
            else { response.setHeader('Allow', workflowItem[2] ? 'POST' : 'GET, HEAD'); json(response, 405, { error: 'Method not allowed' }, head); }
          } else if (request.method === 'GET' || head) {
            json(response, 200, pathname === '/repositories' ? { repositories: workflows.catalog() } : { workflows: workflows.list() }, head);
          } else if (pathname === '/workflows' && request.method === 'POST') {
            const result = workflows.prepare(await readJson(request));
            json(response, result.created ? 201 : 200, { workflow: result.workflow }, false);
          } else {
            response.setHeader('Allow', pathname === '/workflows' ? 'GET, HEAD, POST' : 'GET, HEAD');
            json(response, 405, { error: 'Method not allowed' }, head);
          }
        };
        void handle().catch((error: unknown) => {
          if (response.destroyed) return;
          const expected = error instanceof RequestError;
          json(response, expected ? error.status : 500, { error: expected ? error.message : 'Could not access workflow records' }, head);
        });
        return;
      }
      if (pathname === '/messages') {
        if (request.method !== 'GET' && !head) {
          response.setHeader('Allow', 'GET, HEAD');
          json(response, 405, { error: 'Method not allowed' }, false);
          return;
        }
        const params = new URLSearchParams((request.url ?? '').split('?')[1]);
        const raw = params.get('limit') ?? '100';
        if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 100 ||
            [...params.keys()].some((key) => key !== 'limit') || params.getAll('limit').length > 1) {
          throw new RequestError(400, 'Use limit between 1 and 100; no other query parameters are supported');
        }
        json(response, 200, { messages: storage.messages(Number(raw)) }, head);
        return;
      }

      const recoverMatch = pathname?.match(/^\/executions\/([^/]+)\/recovery$/);
      if (pathname === '/recoveries' || recoverMatch) {
        const handle = async (): Promise<void> => {
          if (!recoverMatch && (request.method === 'GET' || head)) json(response, 200, { recoveries: recovery.list() }, head);
          else if (recoverMatch && request.method === 'POST') {
            json(response, 200, recovery.recover(recoverMatch[1]!, await readJson(request)), false);
          } else {
            response.setHeader('Allow', recoverMatch ? 'POST' : 'GET, HEAD');
            json(response, 405, { error: 'Method not allowed' }, head);
          }
        };
        void handle().catch((error: unknown) => {
          if (response.destroyed) return;
          const expected = error instanceof RequestError;
          json(response, expected ? error.status : 500, { error: expected ? error.message : 'Internal server error' }, head);
        });
        return;
      }

      const executionList = pathname?.match(/^\/tasks\/([^/]+)\/executions$/);
      const executionItem = pathname?.match(/^\/executions\/([^/]+)$/);
      if (executionList || executionItem) {
        const taskId = executionList?.[1];
        const id = executionItem?.[1];
        const handle = async (): Promise<void> => {
          if (request.method === 'GET' || head) {
            json(response, 200, taskId ? { executions: executions.list(taskId) } : { execution: executions.get(id!) }, head);
          } else if (request.method === 'POST' && taskId) {
            const execution = executions.start(taskId, await readJson(request));
            response.setHeader('Location', `/executions/${execution.id}`);
            json(response, 201, { execution }, false);
          } else if (request.method === 'PATCH' && id) {
            json(response, 200, { execution: executions.finish(id, await readJson(request, 524288)) }, false);
          } else {
            response.setHeader('Allow', taskId ? 'GET, HEAD, POST' : 'GET, HEAD, PATCH');
            json(response, 405, { error: 'Method not allowed' }, head);
          }
        };
        void handle().catch((error: unknown) => {
          if (response.destroyed) return;
          const expected = error instanceof RequestError;
          json(response, expected ? error.status : 500,
            { error: expected ? error.message : 'Internal server error' }, head);
        });
        return;
      }

      const taskMatch = pathname?.match(/^\/tasks\/([^/]+)$/);
      if (pathname === '/tasks' || taskMatch) {
        const id = taskMatch?.[1];
        const handle = async (): Promise<void> => {
          if (request.method === 'GET' || head) {
            json(response, 200, id ? { task: tasks.get(id) } : { tasks: tasks.list() }, head);
          } else if (request.method === 'POST' && !id) {
            const task = tasks.create(await readJson(request));
            response.setHeader('Location', `/tasks/${task.id}`);
            json(response, 201, { task }, false);
          } else if (request.method === 'PATCH' && id) {
            json(response, 200, { task: tasks.update(id, await readJson(request)) }, false);
          } else {
            response.setHeader('Allow', id ? 'GET, HEAD, PATCH' : 'GET, HEAD, POST');
            json(response, 405, { error: 'Method not allowed' }, head);
          }
        };
        void handle().catch((error: unknown) => {
          if (response.destroyed) return;
          const expected = error instanceof RequestError;
          json(response, expected ? error.status : 500,
            { error: expected ? error.message : 'Internal server error' }, head);
        });
        return;
      }

      const heartbeat = pathname?.match(/^\/agents\/([^/]+)\/heartbeat$/);
      if (pathname === '/workers' || heartbeat) {
        const handle = async (): Promise<void> => {
          if (!heartbeat && (request.method === 'GET' || head)) json(response, 200, { workers: presence.list() }, head);
          else if (heartbeat && request.method === 'POST') {
            presence.report(heartbeat[1]!, await readJson(request));
            json(response, 200, { accepted: true }, false);
          } else {
            response.setHeader('Allow', heartbeat ? 'POST' : 'GET, HEAD');
            json(response, 405, { error: 'Method not allowed' }, head);
          }
        };
        void handle().catch((error: unknown) => {
          if (response.destroyed) return;
          const expected = error instanceof RequestError;
          json(response, expected ? error.status : 500, { error: expected ? error.message : 'Internal server error' }, head);
        });
        return;
      }

      if (pathname === '/agents') {
        if (request.method === 'GET' || head) {
          json(response, 200, { agents: agents.list() }, head);
        } else if (request.method === 'POST') {
          void readJson(request)
            .then((body) => {
              json(response, 201, { agent: agents.register(body) }, false);
            })
            .catch((error: unknown) => {
              if (response.destroyed) return;
              const expected = error instanceof RequestError;
              json(response, expected ? error.status : 500,
                { error: expected ? error.message : 'Internal server error' }, false);
            });
        } else {
          response.setHeader('Allow', 'GET, HEAD, POST');
          json(response, 405, { error: 'Method not allowed' }, false);
        }
        return;
      }

      if (pathname !== '/health') {
        json(response, 404, { error: 'Not found' }, head);
        return;
      }

      if (request.method !== 'GET' && !head) {
        response.setHeader('Allow', 'GET, HEAD');
        json(response, 405, { error: 'Method not allowed' }, false);
        return;
      }

      json(response, 200, { status: 'ok', service: 'agent-hub' }, head);
    } catch (error: unknown) {
      if (response.destroyed) return;
      const expected = error instanceof RequestError;
      json(response, expected ? error.status : 500,
        { error: expected ? error.message : 'Internal server error' }, head);
    }
  }) as AppServer;
  const closeRealtime = attachRealtime(server, agents);
  server.stopWorkflows = () => workflows.stop();
  server.closeRealtime = () => { closeRealtime(); void workflows.stop(); };
  server.once('close', () => { void workflows.stop(); });
  server.closeStorage = () => storage.close();
  server.once('close', server.closeStorage);
  return server;
}
