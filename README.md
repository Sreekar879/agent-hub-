# Agent Hub

A small, local agent coordination project built incrementally in TypeScript.

Inspired by Agent Relay's coordination use case, this is an independent implementation,
not a fork. The service currently provides an HTTP foundation, in-memory agent
registration, and live WebSocket messaging. Task execution is not implemented yet.

## Run locally

Requires Node.js 22 or newer and npm. The WebSocket transport uses `ws`; no API keys are needed.

```sh
npm ci
npm run check
npm start
```

`npm run check` type-checks the code, builds it, and runs the tests. When starting
without running checks first, run `npm run build` before `npm start`.

In another terminal:

```sh
curl -i http://127.0.0.1:3000/health
```

Expected: HTTP 200 and `{"status":"ok","service":"agent-hub"}`.
This is a liveness endpoint: it confirms the HTTP process responds, not that agents
or external services are healthy. `HEAD /health` returns the same headers without
a body; other methods return 405, and unknown paths return JSON 404 responses.

Set `PORT` to an integer from 1 through 65535 to change the port:

```sh
PORT=4000 npm start
```

The server binds to `127.0.0.1` for local development. Stop it with Ctrl+C.
`npm run dev` builds once and watches the compiled JavaScript; after editing TypeScript,
run `npm run build` in a second terminal to trigger a restart.

## Layout

```text
src/config.ts       Validated environment configuration
src/server.ts       HTTP routes; no port opened on import
src/agents.ts       In-memory agent registry and registration validation
src/body.ts         Bounded JSON request parsing
src/realtime.ts     WebSocket identity binding and direct message routing
src/index.ts        Process startup and shutdown
tests/              Configuration and real HTTP integration tests
.github/workflows/  CI checks on pull requests and main
```

## Small-task workflow

Each task uses its own `codex/task-N-description` branch and pull request into `main`.
Run `npm run check` before pushing. CI repeats the checks on Node 22 and 24.
Review the diff and wait for CI to pass before merging; start the next task from
updated `main`. CI is configured here, but branch protection must be configured
separately in GitHub if merges should be technically blocked on failing checks.

1. Foundation: TypeScript, health endpoint, tests, CI (complete).
2. Agent registration and listing (complete).
3. WebSocket connections and message delivery (this PR).
4. Task assignment and validated status transitions.
5. SQLite persistence and restart tests.
6. Two simulated agents completing a workflow.

## Register and list agents

```sh
curl -i http://127.0.0.1:3000/agents \
  -H 'Content-Type: application/json' \
  -d '{"name":"researcher"}'
curl http://127.0.0.1:3000/agents
```

`POST /agents` returns HTTP 201 with `{"agent":{"id":"<UUID>","name":"researcher","createdAt":"<ISO timestamp>"}}`.
`GET /agents` returns `{"agents":[...]}` in registration order, or an empty array initially.
`HEAD /agents` is also supported. Names are trimmed, 1–64 ASCII letters/digits/underscores/hyphens,
and must start with a letter or digit. Duplicate detection is case-insensitive;
the original capitalization is retained. Only the `name` field is accepted.

| Status | Meaning |
| --- | --- |
| 400 | Invalid JSON, name or payload fields |
| 409 | Name already registered |
| 413 | Request exceeds 8 KiB |
| 415 | Content-Type is not application/json |
| 405 | Unsupported method (Allow lists supported methods) |

Failures return `{"error":"<description>"}`. Registration assigns an identity only;
it does not establish a live connection or run an AI model. Records disappear on
server restart. Persistence is task 5. The local API has no authentication.

## Connect agents and send messages

Connect to `ws://127.0.0.1:3000/ws`, then send a JSON text frame within five seconds:

```json
{"type":"connect","agentId":"<id returned by POST /agents>"}
```

The server replies with `{"type":"connected","agentId":"..."}`. Each registered
agent can have one live connection. Closing it releases the identity for reconnecting.
Once connected, send a message to another connected agent:

```json
{"type":"message","to":"<recipient agent id>","content":"Research is ready"}
```

The recipient receives:

```json
{
  "type": "message",
  "id": "<server-generated UUID>",
  "from": "<sender agent id>",
  "to": "<recipient agent id>",
  "content": "Research is ready",
  "createdAt": "<ISO timestamp>"
}
```

The sender receives `{"type":"sent","messageId":"..."}` after the server writes
the message to the recipient socket. This is **not** proof that the receiving agent
processed the message. There are no automatic retries, offline queues, or message history.
The server assigns `from`; clients cannot override it or switch identities on a bound socket.

Errors have the form `{"type":"error","code":"RECIPIENT_OFFLINE","message":"..."}`.
Other codes include `CONNECT_REQUIRED`, `AGENT_NOT_FOUND`, `ALREADY_CONNECTED`,
`INVALID_MESSAGE`, `RECIPIENT_BUSY`, and `DELIVERY_FAILED`.
Message content must be nonblank and at most 4096 UTF-8 bytes. Frames exceeding
16 KiB close the socket (1009); binary frames are rejected. Connections without an
identity close with 1008, and server shutdown closes peers with 1001.
Slow recipients with more than 64 KiB buffered are rejected rather than queued further.

To try two clients against the running server, run this from the project directory:

```sh
node --input-type=module <<'JS'
import { once } from 'node:events';
import WebSocket from 'ws';

async function connect(name) {
  const response = await fetch('http://127.0.0.1:3000/agents', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  if (!response.ok) throw new Error(await response.text());
  const { agent } = await response.json();
  const socket = new WebSocket('ws://127.0.0.1:3000/ws');
  await once(socket, 'open');
  const connected = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'connect', agentId: agent.id }));
  await connected;
  return { agent, socket };
}
const suffix = Date.now();
const a = await connect(`researcher-${suffix}`);
const b = await connect(`writer-${suffix}`);
const received = once(b.socket, 'message');
const sent = once(a.socket, 'message');
a.socket.send(JSON.stringify({ type: 'message', to: b.agent.id, content: 'Research is ready' }));
console.log('Received:', String((await received)[0]));
console.log('Acknowledgement:', String((await sent)[0]));
a.socket.close();
b.socket.close();
JS
```

This remains a trusted local development API: IDs are identifiers, not credentials.
Anyone able to reach the server can list IDs and connect as an available agent.
Authentication and authorization are not part of this milestone.
