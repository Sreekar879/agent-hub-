import { createServer, type Server, type ServerResponse } from 'node:http';
import { AgentRegistry, RequestError } from './agents.js';
import { readJson } from './body.js';
import { attachRealtime } from './realtime.js';

export interface AppServer extends Server {
  closeRealtime: () => void;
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
export function createApp(): AppServer {
  const agents = new AgentRegistry();
  const server = createServer((request, response) => {
    const pathname = (request.url ?? '/').split('?')[0];
    const head = request.method === 'HEAD';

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
  }) as AppServer;
  server.closeRealtime = attachRealtime(server, agents);
  return server;
}
