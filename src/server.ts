import { createServer, type Server, type ServerResponse } from 'node:http';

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
export function createApp(): Server {
  return createServer((request, response) => {
    const pathname = (request.url ?? '/').split('?')[0];
    const head = request.method === 'HEAD';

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
  });
}
