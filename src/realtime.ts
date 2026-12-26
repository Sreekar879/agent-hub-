import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { AgentRegistry } from './agents.js';

const MAX_BUFFERED_BYTES = 64 * 1024;

function send(socket: WebSocket, event: object): void {
  if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
    socket.terminate();
    return;
  }
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
}

function error(socket: WebSocket, code: string, message: string): void {
  send(socket, { type: 'error', code, message });
}

/** Attach a local-only messaging transport; returns an explicit shutdown hook. */
export function attachRealtime(server: Server, agents: AgentRegistry): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const connections = new Map<string, WebSocket>();
  let stopping = false;

  server.on('upgrade', (request, socket, head) => {
    if (stopping || request.url !== '/ws') {
      socket.end(`HTTP/1.1 ${stopping ? '503 Service Unavailable' : '404 Not Found'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(request, socket, head, (client) => wss.emit('connection', client));
  });

  wss.on('connection', (socket) => {
    let agentId: string | undefined;
    const connectDeadline = setTimeout(() => {
      socket.close(1008, 'Connect within 5 seconds');
      // Do not leave an unresponsive peer waiting for the default close timeout.
      const deadline = setTimeout(() => socket.terminate(), 1000);
      deadline.unref();
      socket.once('close', () => clearTimeout(deadline));
    }, 5000);
    connectDeadline.unref();

    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      clearTimeout(connectDeadline);
      if (agentId && connections.get(agentId) === socket) connections.delete(agentId);
    });

    socket.on('message', (data, binary) => {
      try {
        if (binary) {
          error(socket, 'INVALID_MESSAGE', 'Send a JSON text frame');
          return;
        }
        let event: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(data.toString());
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
          event = parsed as Record<string, unknown>;
        } catch {
          error(socket, 'INVALID_MESSAGE', 'Send a JSON object');
          return;
        }

        if (!agentId) {
          if (event.type !== 'connect' || typeof event.agentId !== 'string' ||
              Object.keys(event).some((key) => !['type', 'agentId'].includes(key))) {
            error(socket, 'CONNECT_REQUIRED', 'First send {type: "connect", agentId}');
            return;
          }
          if (!agents.get(event.agentId)) {
            error(socket, 'AGENT_NOT_FOUND', 'Register the agent with POST /agents first');
            return;
          }
          const existing = connections.get(event.agentId);
          if (existing && existing.readyState !== WebSocket.CLOSED) {
            error(socket, 'ALREADY_CONNECTED', 'This agent already has a connection');
            return;
          }
          agentId = event.agentId;
          connections.set(agentId, socket);
          clearTimeout(connectDeadline);
          send(socket, { type: 'connected', agentId });
          return;
        }

        if (event.type !== 'message' || typeof event.to !== 'string' ||
            typeof event.content !== 'string' || !event.content.trim() ||
            Buffer.byteLength(event.content) > 4096 ||
            Object.keys(event).some((key) => !['type', 'to', 'content'].includes(key))) {
          error(socket, 'INVALID_MESSAGE', 'Send {type: "message", to, content} with 1–4096 bytes of nonblank content');
          return;
        }
        if (!agents.get(event.to)) {
          error(socket, 'AGENT_NOT_FOUND', 'Recipient is not registered');
          return;
        }
        const recipient = connections.get(event.to);
        if (!recipient || recipient.readyState !== WebSocket.OPEN) {
          error(socket, 'RECIPIENT_OFFLINE', 'Recipient is not connected');
          return;
        }
        if (recipient.bufferedAmount > MAX_BUFFERED_BYTES) {
          error(socket, 'RECIPIENT_BUSY', 'Recipient has too much queued data; try later');
          return;
        }
        const message = {
          type: 'message', id: randomUUID(), from: agentId, to: event.to,
          content: event.content, createdAt: new Date().toISOString(),
        };
        agents.storage.addMessage(message);
        recipient.send(JSON.stringify(message), (failure) => {
          if (failure) error(socket, 'DELIVERY_FAILED', 'Could not write to recipient connection');
          else send(socket, { type: 'sent', messageId: message.id });
        });
      } catch {
        error(socket, 'STORAGE_ERROR', 'Could not access message storage; message may not have been sent');
      }
    });
  });

  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    for (const socket of wss.clients) socket.close(1001, 'Server shutting down');
    const deadline = setTimeout(() => {
      for (const socket of wss.clients) socket.terminate();
    }, 1000);
    deadline.unref();
    wss.close(() => clearTimeout(deadline));
  };
  server.once('close', shutdown);
  return shutdown;
}
