# Agent Hub

A small, local agent coordination project built incrementally in TypeScript.

Inspired by Agent Relay's coordination use case, this is an independent implementation,
not a fork. The service currently provides an HTTP foundation and in-memory agent
registration. Messaging and task execution are not implemented yet.

## Run locally

Requires Node.js 22 or newer and npm. There are no runtime dependencies or API keys.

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
2. Agent registration and listing (this PR).
3. WebSocket connections and message delivery.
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
