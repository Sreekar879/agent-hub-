# Agent Hub

A small, local agent coordination project built incrementally in TypeScript.

Inspired by Agent Relay's coordination use case, this is an independent implementation,
not a fork. The service currently provides an HTTP foundation, persistent agent
registration, live WebSocket messaging, and task assignment/status tracking.
Agents perform the work themselves; the hub records and routes it. An optional
Codex worker handles repository questions, isolated coding tasks, and saved-diff reviews.
A builder and reviewer can coordinate through task dependencies.

## Prepare and run workflows from the dashboard (Tasks 19A–19B)

Configure the local repositories the dashboard may use, then start the server:

```sh
HUB_REPOSITORIES_FILE=examples/repositories.example.json npm run dev
```

The example expects TextQuest beside the Agent Hub checkout. Edit the configuration
for your own repositories: each entry has a unique `id`, display `name`, local Git
root `path`, optional `baseBranch` (defaults to `main`), and nonempty `checks` array
in the same format as `examples/textquest-checks.json`. Relative repository paths
resolve from the configuration file's directory. Configuration is read at startup;
restart the server to change it. No repositories are enabled by default.

Under **Repository workflows**, select **New workflow**, choose a configured
repository, and describe the coding task. **Prepare workflow** creates an isolated
worktree, dedicated database, and linked pending builder/reviewer tasks. It does
not run checks, install dependencies, or call a model. The workflow appears as
**Prepared**; existing task-board data still refers to the dashboard's own database.
Select **View workflow** to see its workspace path and checks. Install trusted dependencies
in that workspace first (see the TextQuest example below). Then select **Start Codex
workflow** to explicitly launch the builder, validation checks, and reviewer. Set
`CODEX_BIN` when starting the server if the authenticated Codex CLI is not on PATH.
Starting uses that CLI account and its model allowance. The dialog polls every two
seconds while open, showing the current phase and saved output, check logs, code
changes, and review findings. It does not stream intermediate model reasoning.
A completed run means both agents finished; inspect the review verdict and changes
before merging. A `changes_requested` verdict is not an approval.

Each workflow has one durable execution attempt. Duplicate start requests and lost
responses recover the same attempt. Closing the browser does not stop work. Graceful
server shutdown aborts active calls and retains partial work. After an abrupt restart,
nonterminal attempts appear as needing inspection and are never restarted automatically.
An already-started CLI workflow also cannot be relaunched from the dashboard. Failures,
including missing CLI/login/dependencies, require inspection before another workflow is
prepared. Dashboard revision controls are planned for Task 19C.

Preparation records live in `data/dashboard-workflows` by default. Set
`HUB_WORKFLOW_DIRECTORY` to choose another persistent directory. Each request has
a UUID record pointing to its CLI-compatible `workflow.json`; artifacts are grouped
under a matching UUID directory, including partial preparation failures. Its prepared
tasks and database remain in that workflow directory. Records survive server restarts.
The dashboard list includes saved execution status; open a workflow for current progress.
CLI execution remains available with the recorded manifest after dependency setup.

The browser sends only a configured repository ID, task title, and UUID request ID;
filesystem paths, base branches, and check commands come from operator configuration.
The workflow endpoints require a loopback Host and reject foreign browser origins.
These checks are not authentication against other local processes.

- `GET /repositories`: configured display names, base branches, and check names.
- `GET /workflows`: saved preparation records and execution status without local paths.
- `GET /workflows/<id>`: workspace path, configured check names, and saved builder/reviewer executions.
- `POST /workflows/<id>/run`: `{ "confirmRun": true }`; returns 202 with the existing or newly started attempt. No paths, commands, or CLI options are accepted.
- `POST /workflows`: `{ "repositoryId": "textquest", "title": "Fix inventory errors", "requestId": "<UUID v4>" }`.

A successful new request returns 201; replaying the same request returns the existing
record with 200. Reusing its ID for different input returns 409. The form retains
its request ID across ambiguous failures and page reloads in the same tab. If tab
storage is unavailable, retries retain their ID only until the page is reloaded.
Failed or interrupted preparation is retained for inspection and never silently
restarted. Inspect the request record and local worktree records before creating a
new attempt. Do not remove records merely to bypass this guard.

## Run a task against your own repository (Task 18A)

Prepare one coding request and a dependent review in a dedicated database:

```sh
npm run workflow -- prepare --repo ../TextQuest --base main \
  --title "Handle failed or malformed inventory API responses in InventoryBox without crashing; add focused regression tests and fix the existing InventoryBox tests." \
  --checks examples/textquest-checks.json
```

The repository must already be cloned with the chosen local base branch. Preparation
pins that branch's commit, creates an isolated builder worktree, and prints a
`data/workflow-*/workflow.json` manifest and database path. Uncommitted changes in
the original checkout are not copied. Preparation does not call a model or install
dependencies. For TextQuest, install its locked frontend dependencies in the printed
worktree before execution:

```sh
npm --prefix "<workspacePath>/ReactFrontend/ChooseYourOwnAdventure" ci --ignore-scripts
npm run workflow -- run --file data/workflow-<suffix>/workflow.json
```

Replace placeholders with the paths printed by preparation. `run` uses your logged-in
Codex CLI (`CODEX_BIN` may select its executable), consumes account usage, and starts
a temporary local dashboard at the printed address. Checks are trusted operator
commands executed in the worktree on the host; inspect their configuration and the
repository before running. The TextQuest example checks inventory tests and the
frontend production build; it does not validate the Java backend or entire game.

The builder runs first. Only a successful build with passing configured checks
unblocks the reviewer, which reviews the saved diff and evidence using the existing
review worker. Review is advisory: `changes_requested` is retained in `result.json`
and does not trigger automatic revisions. This step does not commit, push, or merge
changes. Inspect the saved diff, validation logs, and review before accepting work.

The server closes at the end; the database, worktree, and `result.json` remain.
To browse saved task executions afterward, start the dashboard with
`DATABASE_PATH=data/workflow-<suffix>/hub.sqlite npm start` (choose `PORT` if needed).
The workflow has a durable single-start guard: interrupted or failed runs cannot
silently replay model calls. Inspect retained work and use the existing explicit
recovery tools or prepare a new workflow. A new workflow starts from its selected
base, not the previous worktree's partial edits. For a review-driven revision, use the explicit command below.

## Prepare a revision from review findings (Task 18B)

When a workflow finishes with `changes_requested`, prepare its next attempt:

```sh
npm run workflow -- revise --file data/workflow-<previous>/workflow.json
# Install trusted dependencies in the NEW printed worktree, then:
npm run workflow -- run --file data/workflow-<revision>/workflow.json
```

`revise` makes no model calls. It copies the reviewed edits into a fresh worktree,
creates new builder/reviewer tasks and a separate database, and saves the original
review findings and execution ID in the child manifest. The original worktree,
results, and database remain intact. `revision.json` in the parent points to the
child; the child manifest and result point back to the parent and source review.

The revision builder receives the original task plus the saved findings. Checks
run again, and the second reviewer sees the cumulative diff against the original
base, including the first attempt's edits. Review remains advisory: `no_findings`
is not merge approval, and another `changes_requested` requires another explicit
`revise` command. There is no unattended loop or automatic commit/push/merge.
Ignored dependencies and build outputs are not copied; install dependencies in
each new worktree before running it.

Preparation requires a completed builder with passing validation and a linked
`changes_requested` review. It rejects edits made after review, changed Git state,
and a moved local base branch. Only complete saved diffs of ordinary text files
are supported (at most 100 files and 4 MiB of changed file contents); binary files,
symlinks, submodules, and incomplete diffs need manual handling. The display diff
is used to verify copied contents, never applied as a patch. Changes after revision
preparation also block execution.

Each parent allows one child, and each child retains the normal single-start guard.
If preparation is interrupted, inspect its `revision.json` and any retained child
worktree before recovery; do not blindly delete the guard or restart model calls.
A failed revision retains partial edits and leaves its reviewer pending.

## Real repository walkthrough (Task 18C)

See the [TextQuest walkthrough](docs/textquest-demo.md) for a real inventory bug,
baseline failures, builder/reviewer execution, and an explicit revision from saved
findings. It documents the measured outcome and limits separately from the
controlled test fixtures used in CI.

## Run the complete demo

Requires Node.js 22.13+ and npm. From the project directory:

```sh
npm ci
npm run demo
```

The demo starts its own local server on an available port, registers two simulated
agents, and assigns each a task. No API keys, external services, or separately
running server are needed.

1. The researcher analyzes four fixed sample build outcomes (three passed, one failed).
2. It sends its findings to the writer through a real WebSocket connection.
3. The writer creates a summary from the received data and sends it back.
4. Both agents report `running` and `completed` through the task API.
5. The demo closes the clients/server, reopens SQLite, and verifies two completed
   tasks and both messages.

The final output includes:

```text
Summary: 3 of 4 sample builds passed (75% success).
Verified after reopening SQLite: 2 completed tasks, 2 messages.
Demo complete. Server and clients stopped; the database is saved.
```

Each run prints a fresh `data/demo-<UUID>.sqlite` path. Repeated runs are isolated
from one another and from `data/agent-hub.sqlite`. To inspect a saved demo using
the existing API, copy the printed path:

```sh
DATABASE_PATH='/absolute/path/from/demo-output.sqlite' npm start
# In another terminal:
curl http://127.0.0.1:3000/agents
curl http://127.0.0.1:3000/tasks
curl http://127.0.0.1:3000/messages
```

These agents are deterministic TypeScript functions, not AI models. Their work
runs in the demo client; the hub provides registration, routing, task tracking,
and persistence. The 75% is a result for the four sample builds, not a benchmark
of Agent Hub. Failures produce a nonzero exit code; waits are bounded and resources
are closed. Demo databases remain under the gitignored `data/` directory.

## Run two real Codex agents (Task 16C)

```sh
npm run demo:agents
# Optional CLI override:
CODEX_BIN=/absolute/path/to/codex npm run demo:agents
```

Requires Git, Node.js 22.13+, installed project dependencies, and a compatible
Codex CLI with a working login. This opt-in command makes real model requests
using your configured Codex account. `npm run demo` remains the simulated demo;
normal tests and CI do not call paid models.

The command creates a fresh calculator repository and SQLite database under
`data/live-agents-*/`. It starts two worker loops in one orchestrator process;
each assignment invokes a separate Codex CLI subprocess:

1. The server rejects an early reviewer claim while the builder is pending.
2. The builder fixes an addition bug and adds tests in its isolated Git worktree.
3. The host runs a six-case contract kept outside the worktree, then `node --test`.
4. Once the builder completes, the reviewer reads its saved diff and check results
   and returns structured findings with links to the source execution IDs.
5. The demo verifies that the primary checkout and saved diff remain unchanged,
   reruns the independent contract, and reopens SQLite to verify both results.

The reviewer reviews saved evidence, not the live repository. Its verdict is
advisory: a completed demo may report `changes_requested` or `inconclusive`.
Completion does not require a favorable review and is not proof of general code
correctness. The fixed fixture is intentionally small; this is a coordination
smoke test, not a benchmark. Both agents use Codex; Claude is not invoked.

Each run retains `result.json`, `hub.sqlite`, the fixture repository, and the
builder worktree, including on failure. The command stops its temporary server
and workers on completion. It creates the fixture's initial commit but does not
commit, push, or merge agent changes. Existing project/demo databases are not
used. Cancellation and a seven-minute overall deadline stop worker activity;
failed workflows are retained without automatically retrying model calls.

To inspect a saved run, copy the printed database path and use an available port:

```sh
DATABASE_PATH='/absolute/path/to/live-agents-XXXXXX/hub.sqlite' PORT=3001 npm start
```

Open http://127.0.0.1:3001/ and select **View results** for the builder's diff and
checks or the reviewer's findings. The review dialog can open the builder result.
`result.json` also records both task/execution IDs and the builder worktree path.
The `data/` directory is gitignored; these artifacts stay local.

Live validation on December 30, 2026 with Codex CLI 0.163.0-alpha.11.1:
the builder fixed addition and added four passing tests; the independent six-case
contract passed. A separate Codex invocation reviewed the saved evidence and
returned `no_findings`, explicitly noting its evidence-only scope. Both completed
executions survived reopening SQLite; the primary checkout and captured diff
remained unchanged. This records one successful run, not a reliability guarantee.

Automated orchestration tests use a controlled CLI fixture to cover dependency
gating, findings that request changes, repeated-run isolation, failed builders,
malformed reviews, cancellation, and persistence without model charges.

## Run locally

Requires Node.js 22.13 or newer and npm. The WebSocket transport uses `ws`; no API keys are needed.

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

## Codex worker (Task 10)

The optional worker polls Agent Hub for assignments and runs real Codex requests.
Start the server and worker in separate terminals from this project directory:

```sh
# Terminal 1 (restart an older server to load the execution API):
npm run build
npm start

# Terminal 2 (requires a compatible Codex CLI and working login):
npm run worker
```

Open http://127.0.0.1:3000/, refresh the dashboard, and select **Create task**.
Assign a question such as "Summarize this project's purpose and limitations" to
**codex-worker**. The worker prints its registered ID and execution-result URL.
Task status changes from pending to running to completed or failed. Read the
saved output through `GET /tasks/<task-id>/executions` or the printed
`GET /executions/<execution-id>` URL; select View results on its dashboard task row.

This milestone answers **read-only questions from file excerpts**. At startup it
reads up to 8 KiB of `package.json` and 16 KiB of `README.md` from `WORKER_REPO`.
Only that snapshot and each assigned question are placed in the prompt. Codex
runs in a temporary directory with a read-only sandbox, ignores user config,
and is instructed to use no tools or change files. It does not inspect the full
source tree or implement code changes. Restart the worker to refresh its snapshot.
Tasks needing unavailable context or edits receive an explanation of the limitation;
`completed` means a final answer was saved, not that requested code was changed.
Each assignment may consume your Codex account usage. Claude is never invoked.

```sh
# One poll, processing at most one assignment (exits if none are pending):
npm run worker -- --once

# Optional configuration:
HUB_URL=http://127.0.0.1:4000 WORKER_NAME=codex-reader \
  WORKER_REPO=/absolute/path/to/project npm run worker
```

`HUB_URL` defaults to `http://127.0.0.1:3000` and must be a loopback HTTP origin.
`WORKER_NAME` defaults to `codex-worker`; restarts reuse the same registered name
(case insensitive). `WORKER_REPO` defaults to the current directory. `CODEX_BIN`
selects a CLI executable path; it is not a shell command. `WORKER_POLL_MS` defaults
to 2000 and accepts 100–60000. The preflight checks CLI capabilities before
registering or claiming work. Registration is not proof of a live process.

The worker handles one task at a time and claims it through the transactional
execution-start API before invoking Codex. Competing workers cannot both claim
the same task. Terminal tasks, other agents' tasks, and already-running tasks
are skipped. The CLI has a three-minute timeout and 4 MiB output limit. Empty or
over-16-KiB final answers are reported as failures without silently truncating.
Only the final answer or a generic error is stored, never intermediate events.

Ctrl+C/SIGTERM stops polling, cancels an active Codex subprocess, and attempts to
save a failed execution. HTTP calls have five-second deadlines. If a final report's
response is lost, the worker reads the saved execution and retries reporting up
to three times; it does not rerun Codex. If the claim or saved result cannot be
confirmed, it exits instead of taking another task. An abrupt crash or unavailable
hub can leave a running execution and lose an unsaved answer. There are no leases,
automatic recovery, or automatic task retries. Task 17B below provides an explicit
recovery action for stale running executions after the old worker is stopped. Worker identity is not
authentication; run this only with the trusted local hub.

Validation on December 28, 2026: a task created through the browser dashboard was
completed by real Codex, displayed as completed, and its saved answer survived
reopening SQLite. Tracked/nonignored project files were unchanged. Automated
worker tests use simulated subprocesses and cover competing claims, cancellation,
provider errors, oversized output, and lost claim/report responses without model
charges. Live demo databases are stored in the gitignored `data/` directory.

## Worker heartbeats and live status (Task 17A)

Workers now report presence at startup, on execution transitions, approximately
every five seconds while polling or running a model/check, and on graceful shutdown.
The dashboard's agent cards show:

- **online**: at least one recent worker session, with no reported running execution.
- **busy**: a recent session reports an execution that the hub still records as running.
- **disconnected**: no session has reported within 20 seconds, or all sessions stopped.

Each worker process uses a random session ID. Multiple processes sharing one
registered agent are aggregated; stopping an older process does not disconnect
another live session. Reports are serialized, and each agent supports at most
32 live sessions. A heartbeat is evidence of worker process responsiveness, not
proof that its model is progressing. A stalled process may remain busy while
its heartbeat loop still runs. WebSocket messaging connections are independent.

`GET /workers` (also HEAD) returns `{"workers":[...]}` for all registered agents.
Each item contains `agentId`, `status`, `lastSeenAt`, `activeSessions`, and the
reported running `executionIds`. Presence is computed on each read. The dashboard
refreshes it with the existing polling cycle and shows a warning if refresh fails.
`lastSeenAt` is server receipt time, including graceful shutdown; null means no
report since this server started. Agent registration alone does not imply online.

```sh
curl http://127.0.0.1:3000/workers
# Worker protocol (sessionId must be a fresh UUID v4 per process):
curl -X POST http://127.0.0.1:3000/agents/<agent-id>/heartbeat \
  -H 'Content-Type: application/json' \
  -d '{"sessionId":"<process-uuid>","executionId":null}'
# During work, executionId identifies this agent's execution.
# On graceful exit, send the same sessionId with executionId:null and stopped:true.
```

Presence is intentionally process-local: restarting the hub clears it, and workers
become visible again on their next successful report. Agent last-seen history is not persisted. Task 17B separately persists
per-execution heartbeat evidence for controlled recovery. Heartbeat failures produce a
bounded warning and later reports retry, without cancelling or repeating model
work. Existing workers must be restarted to enable reporting.

This milestone is **observability only**. Expiry does not fail tasks, release a
claim, grant a lease, or schedule retries. An interrupted execution can still be
running in SQLite even when its worker is disconnected. Task 17B below adds explicit recovery and protection
against late results using durable per-execution heartbeat evidence. The existing trusted-local API has no
authentication; session and agent IDs are identifiers, not credentials.

Automated tests cover expiry at the timeout boundary, concurrent sessions,
invalid reports, server-reset semantics, ongoing renewals, serialized shutdown,
reporting failures, and the worker's busy-to-disconnected lifecycle. Browser tests
exercise status transitions, failed refreshes, and mobile layout without models.

## Controlled recovery of interrupted executions (Task 17B)

A worker crash can leave an execution recorded as running. The hub now persists
an execution's last heartbeat and worker session in SQLite. After **20 seconds**
without an execution heartbeat, the task board offers **Recover interrupted work**.
Every server startup also imposes a **30-second grace period**, allowing surviving
workers to reconnect before recovery becomes eligible. Idle heartbeats from another
process using the same agent name do not renew an abandoned execution.

Before recovering, inspect the original worktree and local `.run.json` record,
and confirm the old worker **and its child model/validation processes have stopped**.
The dialog requires this confirmation. A missing heartbeat can mean a network
failure, not a dead process; the hub does not terminate processes or roll back
external side effects. A graceful worker cancellation that already saved `failed`
is terminal, not an interrupted running execution; create a new task for that case.

Recovery makes one atomic SQLite transaction:

1. Recheck that the source execution is still running and its heartbeat is stale.
2. Mark that execution and its task failed, preserving any saved evidence.
3. Create one pending task with a new ID, the same title, assignee and prerequisite.
4. Save a durable link between the original execution/task and the retry task.

The retry can be claimed immediately by a running worker and can consume model
usage. Coding mode creates a **fresh worktree from its configured local base**.
Original partial edits, branches and local run records remain untouched; they are
not copied or resumed. Inspect them before deciding whether a fresh retry is
appropriate. The base branch may have advanced since the original attempt.
Existing downstream tasks still depend on the failed original, so they remain
blocked; explicitly create new downstream tasks referencing the retry as needed.

Late completion reports to the original execution receive HTTP 409. It never
becomes running again, and its execution ID cannot overwrite the retry result.
Concurrent recovery requests and retries after a lost response return the same
retry task; they cannot create multiple retries for one source execution. A fresh
heartbeat or completed result that wins the transaction prevents recovery.
There is no automatic task retry, model replay, process killing, or lease-based
cancellation. Session IDs remain identifiers within the trusted-local API.

```sh
# Running executions with eligibility/reason, plus completed recovery links:
curl http://127.0.0.1:3000/recoveries
# Only after inspecting work and confirming all old worker processes are stopped:
curl -X POST http://127.0.0.1:3000/executions/<execution-id>/recovery \
  -H 'Content-Type: application/json' \
  -d '{"confirmStopped":true}'
```

GET/HEAD `/recoveries` includes `sourceExecutionId`, `sourceTaskId`, `retryTaskId`,
`recoveredAt`, `lastHeartbeatAt`, `trackedSession`, `eligible`, and `reason`
(`startup_grace`, `recent_heartbeat`, `stale`, or `recovered`). POST recovery returns
HTTP 200 with `{recovery, task}` on both the first success and idempotent repeats.
It rejects missing confirmation with 400, missing executions with 404, and active,
terminal, or startup-grace executions with 409. A repeat of an already successful
recovery returns its existing retry even after restart or retry completion.

Execution-start requests now accept optional `sessionId` (UUID v4); current workers
supply it. Only that session can renew the execution heartbeat. Legacy running
executions migrate with their start time and no session; their first valid busy
heartbeat binds a session. `trackedSession:false` flags missing session evidence,
so operator inspection is especially important for legacy workers. The dashboard's
agent presence still resets on restart, but execution heartbeat evidence persists.

SQLite schema **7** adds heartbeat and recovery tables, preserving prior records.
Stop the server and back up its database before upgrading; older versions reject
v7. Tests use isolated databases and cover migration, restart grace, expiry,
heartbeat/completion races, duplicate requests, delayed worker results, retained
partial files, fresh worktrees, and browser confirmation/error handling.

## Repeatable crash drills and measurements (Task 17C)

```sh
npm run test:recovery
```

Requires macOS or Linux, Git, Node.js 22.13+ and installed project dependencies.
The command takes about 65 seconds and starts its own isolated subprocesses,
fixture repositories and databases. It never connects to your existing hub or
calls an AI provider. A controlled CLI executable replaces Codex while the real
coding worker, heartbeat protocol, validation runner and recovery API run normally.

Two scenarios use actual `SIGKILL` failures and the production timeout windows:

1. Kill a coding worker after a partial edit, then recover and complete a fresh task.
2. Kill that worker and the hub, reopen the same SQLite database, observe restart
   grace, then recover and complete a fresh task.

Only processes created by the drill are targeted. The controlled CLI process is
stopped separately; it also exits if its worker disappears. The harness knows
these fixture processes were stopped before submitting recovery confirmation.
This automated confirmation is specific to the drill, not a replacement for
operator inspection of real workers.

Each scenario rejects premature recovery, checks the durable heartbeat after a
hub restart, submits duplicate recovery requests, runs an independent addition
check on the retry, rejects a late original result, and verifies retained partial
files/run records and results after SQLite reopening. It asserts one failed
original, one completed retry, and exactly one recovery link. A nonzero exit code
indicates a failed or cancelled drill; artifacts are retained for inspection.

`data/recovery-drill-*/report.json` contains environment information, scenario
counts, task/execution IDs, verification outcomes, and these monotonic timings:

| Measurement | Start and end |
| --- | --- |
| `detectionMs` | Worker kill requested → recovery eligibility observed |
| `recoveryRequestMs` | Two concurrent recovery requests started → both returned |
| `retryCompletionMs` | Replacement worker launched → its process exited successfully |
| `totalMs` | Worker kill requested → all scenario verification completed |

The harness polls every 100 ms. Detection includes remaining server startup grace
(and hub restart time in scenario two), not just the 20-second heartbeat timeout.
Retry completion measures a deterministic fixture, **not model generation latency**.
These are two local smoke-test scenarios, not production availability, throughput,
or a statistically representative success-rate benchmark. Reports state attempted
and completed scenario counts without extrapolating reliability percentages.

Example local run on December 31, 2026 (macOS, Node 24.22.0):

| Scenario | Eligibility observed | Recovery requests | Fixture retry | Total verification |
| --- | ---: | ---: | ---: | ---: |
| Worker crash | 29,085 ms | 3 ms | 504 ms | 29,662 ms |
| Worker and hub crash | 30,214 ms | 9 ms | 506 ms | 30,800 ms |

Both attempted scenarios passed all assertions: zero duplicate retry tasks,
rejected late results, retained partial files, and persisted final results.
These observations are one controlled run; timings vary by machine and load.

CI runs the drill on Node 22 and 24 and uploads `report.json` as
`recovery-drill-node-22` / `recovery-drill-node-24` artifacts with seven-day retention,
including failure reports when available. Normal backend tests separately cover
cancellation before startup and after fault injection. Local artifacts stay under
gitignored `data/`; fixture logs and databases remain beside the report.

## Isolated Git workspaces (Task 11)

Prepare a dedicated branch and worktree for a task independently of the worker. Run from Agent Hub, using a task UUID returned by `GET /tasks`:

```sh
npm run workspace -- --task <task-uuid> --repo /absolute/path/to/repository
# Optional local base branch (defaults to main):
npm run workspace -- --task <task-uuid> --repo /absolute/path/to/repository --base release/example
```

The command returns JSON with the task ID, branch, worktree path, base branch,
pinned base commit, creation time, and setup state. The branch is
`codex/task-<task-uuid>`. Files live in a sibling directory of the primary checkout:
`<repository-name>-agent-hub-worktrees/<task-uuid>`. A record is saved in the Git
common directory under `agent-hub-workspaces/<task-uuid>.json`, so subsequent
processes and linked worktrees can reuse it. Records are local Git metadata,
not committed files or SQLite records.

The base must be an existing **local branch with a commit**. No fetch is performed.
The new worktree starts from that branch's pinned commit, not staged, unstaged,
untracked, or ignored files in your current checkout. Dirty checkouts are allowed;
workspace preparation preserves their files, index, and checked-out branch.
Repository checkout hooks are disabled for preparation. Git checkout filters can
still run, so use a trusted repository. Submodules and dependencies are not
installed automatically.

Repeating the same command returns the existing workspace after checking its
repository, branch, and base ancestry. It preserves any edits and commits made
there, even if the source base branch has since advanced. Passing a different
base for an existing task, or encountering an unrecorded branch/directory, fails
without resetting or overwriting it. Different repositories can use the same task
UUID independently. Worktrees share Git objects and references: this isolates
working files and indexes, **not operating-system permissions**.

A per-task lock prevents overlapping setup. A crash may leave a `.lock` directory
or a record with `preparing`/`failed` state. The command stops in those cases rather
than deleting partial work. Inspect `git worktree list`, the recorded branch/path,
and the JSON record; confirm no setup process is running before manually removing
an orphaned lock. Removing a lock alone does not recover a failed record. Preserve
any changes and resolve the partial setup deliberately, or use a new task UUID.
There is no automatic branch, worktree, or recovery-record deletion.

This command prepares the workspace only. It does not validate the task against
a running hub, claim it, change task status, run Codex, edit code, commit, push,
or merge. Coding mode below uses this same workspace layer after claiming an
assignment.

## Codex coding worker (Task 12)

Start the hub, then explicitly enable coding mode in a second terminal:

```sh
WORKER_MODE=code WORKER_REPO=/absolute/path/to/trusted/repository npm run worker
# Optional: use another local base branch and process at most one pending task.
WORKER_MODE=code WORKER_REPO=/absolute/path/to/trusted/repository \
  WORKER_BASE=main npm run worker -- --once
```

The default agent name is `codex-coder`, distinct from the default read-only
`codex-worker`. Assign a small, concrete coding task to `codex-coder` through the
dashboard or `POST /tasks`. Use distinct `WORKER_NAME` values for different
repositories or modes. `WORKER_MODE` defaults to `read-only`; `WORKER_BASE`
defaults to an existing local `main` branch. Source/base and CLI capability checks
run before claiming tasks. No fetch occurs, so update your local base first.

After a confirmed claim, the worker prepares the task's branch/worktree and runs
Codex there. It requires a clean task workspace at its pinned base commit;
pre-existing edits or commits cause failure and are preserved. The primary
checkout can be dirty. Codex receives the task title and can inspect the full
worktree, edit files, and run local commands. This may send repository content to
your Codex provider and consume account usage. Use only trusted repositories and
assignments, with your existing Codex login.

The invocation uses `workspace-write`, `approval_policy="never"`, command network
access off, no additional writable roots, and web search disabled. It ignores
user config and uses an ephemeral session. These options follow the
[official OpenAI sandbox guidance](https://learn.chatgpt.com/docs/agent-approvals-security?surface=cli).
The sandbox limits writes, not all reads; worktrees share Git metadata and are
not separate containers. Repository instructions/configuration and managed CLI
policy still need to be trusted. The worker does not enable a full-access fallback
when sandboxed actions fail. The model is instructed to leave uncommitted edits,
avoid staging/branch changes, and not install dependencies or publish anything.
Post-run checks reject a changed branch, new commits, or staged changes without
resetting or deleting them. These checks are detection, not rollback.

On success, `GET /executions/<id>` contains a bounded final summary, changed-file
status (including untracked files), worktree path, branch, and base commit. Large
summaries/status lists are explicitly truncated. Inspect files with
`git -C <workspace-path> diff` and `git -C <workspace-path> status --short`;
untracked files must be opened separately. The dashboard task row’s View results button opens the saved output,
validation report, and diff preview.

A local `<task-uuid>.run.json` record in the Git common directory's
`agent-hub-workspaces/` folder is created exclusively before invoking Codex and
saved atomically before HTTP reporting. It retains the final result if the hub
becomes unavailable. Existing run records prevent another model invocation for
that task, even across hub instances. Failed/cancelled runs keep partial edits
and a failure record; abrupt process termination can leave a `running` or
`validating` record. No worktree or run record is automatically deleted. Inspect both the
local record and hub execution before manually resolving interrupted work;
create a new task for a deliberate new attempt. Do not remove records merely to
force retries. A report failure stops the worker without rerunning the model.

`completed` means Codex finished, all configured checks passed (if any), and the
result was saved. It does **not** prove the implementation is correct or changes
were merged. A run can finish with no edits or a description of a blocker. See
Task 13 below for independent check outcomes. The Codex subprocess retains its
three-minute timeout and 4 MiB output bound; validation commands have separate
timeouts. Cancellation and one-task-at-a-time behavior remain in place. It does not automatically commit, push, merge, or invoke Claude.

Validation on December 29, 2026: real Codex fixed a calculator fixture in a task
worktree; independent Node checks verified positive and negative sums, the saved
execution matched the local run record, and the primary checkout remained
unchanged. Automated tests cover partial failures, cancellation, competing
workers, replay prevention, dirty workspaces, unexpected commits, bounded
results, and unavailable result reporting without model charges.

## Configured validation and saved test results (Task 13)

Configure checks when starting a coding worker:

```sh
WORKER_MODE=code WORKER_REPO=/absolute/path/to/trusted/repository \
  WORKER_CHECKS='[{"name":"typecheck","command":"npm","args":["run","typecheck"]},{"name":"tests","command":"npm","args":["test"],"timeoutMs":120000}]' \
  npm run worker
```

`WORKER_CHECKS` is an optional JSON array, read once at startup. It accepts at most
five uniquely named checks and 4096 UTF-8 bytes. Each check requires `name`,
`command` (an executable name or path), and an `args` array. `timeoutMs` defaults
to 60000 and accepts integers from 100 through 300000. Shell syntax is not
interpreted: pass arguments separately, not a string such as `npm test && ...`.
Invalid configuration stops startup before task registration or claims. Nonempty
checks require coding mode. Omitted checks or `[]` explicitly mean **not run**,
never passed. The worker does not infer commands from task text or model output.

After a successful Codex turn and Git-state check, commands run sequentially in
the task worktree. They execute as ordinary child processes with the worker's
host permissions and inherited environment (excluding Git repository overrides),
**outside the Codex sandbox**. Choose trusted commands and repository scripts;
they can access the network, read environment secrets, and modify files. Logs are
stored, so avoid commands that print credentials. The command list is fixed by
the operator, but scripts and tests in the worktree may have been edited by Codex.
Passing them is useful evidence, not independent proof of correctness.

Dependencies are not installed automatically. A fresh worktree does not inherit
`node_modules` from the primary checkout. If needed, prepare the task workspace
with `npm run workspace -- --task <task-id> --repo <repository>`, then install
trusted dependencies there before starting the coding worker. The workspace must
still have no tracked or nonignored changes and remain at its pinned base.
Missing dependencies produce an ordinary failed check; they are not silently
skipped or repaired by another model call.

Each check records its executable/arguments, timeout, status, exit code or signal,
duration in milliseconds, and a combined stdout/stderr prefix of at most 1.5 KiB.
`logTruncated` identifies shortened logs. More than 256 KiB of emitted output
terminates the check as `output_limit`; an ordinary truncated prefix can still
pass. Other outcomes are `passed`, `failed`, `timed_out`, `cancelled`, `error`
(cannot start the process), or `skipped`. The first unsuccessful check stops the
sequence and leaves later checks skipped. Cancellation/timeout kills the process
group on macOS/Linux; Windows cleanup targets the direct process only.

The execution's `validation` field contains `{status, checks}`. Overall status is
`passed`, `failed`, or `not_run`; old executions and read-only results without a
report have `validation: null`. A failed check makes the execution and task
`failed`, preserving edited files and logs. Provider failures before validation
record configured checks as skipped. Successful checks can accompany a failed
execution if the post-validation Git-state verification fails. Read the execution
status as well as the validation report.

The local run record enters `validating`, checkpoints after each finished check,
and saves the final result before HTTP reporting. A crash can leave an incomplete
local checkpoint and a running hub execution; there is no automatic restart or
replay. Lost report responses are reconciled against both the result text and
validation report. Neither Codex nor commands rerun during report retries.

`GET /executions/<id>` and `GET /tasks/<id>/executions` expose saved outcomes now;
The dashboard View results dialog presents these saved outcomes. SQLite schema version 4 preserves
existing agents, tasks, messages, and execution results while adding validation
storage. Tests cover passing/failing commands, cancellation, timeouts, output
bounds, missing executables, report retries, persistence, and v1/v2 migration.
A live smoke test on December 29, 2026 used real Codex to fix a calculator, then
ran configured Node assertions and verified matching persisted check outcomes
while the primary checkout remained unchanged.

## Task review and saved diffs (Task 14)

Select **View results** on any task to open its execution review. The dialog shows
execution status, provider, timestamps, final output or failure, and each
validation command’s outcome, duration, exit details, and expandable logs.
Missing validation reports are explicitly identified and never treated as passed.
Pending tasks without executions and running executions have their own states.

The coding worker now saves a **32 KiB maximum diff preview** from the pinned
base to the final worktree, including tracked edits/deletions and up to 100
nonignored new files. New text files are shown as additions without staging them.
Untracked binary and non-regular files (including symlinks) are represented by
omission notices; symlinks are not followed. External Git diff drivers and text
conversion are disabled. Oversized previews and omissions display an incomplete
preview warning. This is a review aid, not a guaranteed apply-ready patch; inspect
the worktree for full changes. A successfully captured empty preview is distinct
from a missing snapshot.

Snapshots are captured after validation on normal completion and, when possible,
after failure/cancellation to expose partial edits. They are saved in the local
run record and execution’s `changes` field (`branch`, `baseCommit`, `patch`,
`truncated`). Old/read-only executions use `changes: null`. Snapshots remain
available after server restart or worktree removal and do not update when files
later change. They can contain source code and nonignored new files; review what
you allow agents to work on. The server reads stored results only: it never opens
an arbitrary file path supplied through the API or dashboard.

The dialog refreshes alongside the workspace every five seconds while visible,
with a manual **Refresh results** action. Failed refreshes preserve prior data and
show a stale-data notice. Switching/closing tasks discards late responses. Escape
closes the dialog and returns focus to the task action. Output, logs, paths, and
diffs are rendered as plain text, including any embedded HTML or Markdown.
The layout supports mobile screens and scrollable code previews.

SQLite schema version 4 adds change snapshots while preserving earlier records
and validation reports. Restart the hub with the updated code before starting an
updated worker. Publishing remains a separate operator action through the Task 15 CLI below;
the dashboard and workers cannot publish or merge changes.

## Operator-approved GitHub handoff (Task 15)

The operator CLI connects reviewed coding results to a GitHub pull request.
It never runs automatically from a worker or an HTTP request. Use it on a
completed coding task with passing configured checks, while no agent or other
process is editing that task's worktree.

Create a review (replace the example values):

```bash
npm run handoff -- review --repo /path/to/repository --task TASK_UUID \
  --github OWNER/REPOSITORY --title "Fix calculator addition"
```

Use `--base BRANCH` on both commands if the workspace was created from a branch
other than `main`. Review requires an existing completed local coding-run record;
failed runs and runs without configured passing checks require a new validated
task before handoff. It reruns the operator's saved validation commands in the
worktree and refuses approval if checks fail or change tracked/nonignored files.
As with worker validation, these commands run with host permissions and inherit
the operator's environment. Trust the repository and check configuration.

The command prints the exact GitHub destination, title, base, branch, tree ID,
validation report, review JSON path, full patch path, and a unique approval ID.
Read the JSON and **full patch**, including new, deleted, binary and executable
files. Unlike the dashboard's bounded preview, this patch represents the entire
Git tree; reviews exceeding the 16 MiB command output cap fail instead of silently
truncating. Git-ignored files are excluded. Embedded repositories/submodules are
rejected for manual handling. The private temporary index leaves the real index
and primary checkout untouched. Git filters configured by a trusted repository
still run when creating snapshots.

After reviewing, explicitly publish that approval:

```bash
npm run handoff -- publish --repo /path/to/repository --task TASK_UUID \
  --approve APPROVAL_UUID
```

Publishing requires an operator `GH_TOKEN` (or `GITHUB_TOKEN`) for GitHub's REST
API, with repository contents access and pull-request write permission, and
working Git HTTPS push authentication for the selected repository. Configure
credentials privately in your terminal/credential manager, never in task text,
source files, or chat. The ChatGPT GitHub connection is separate from these local
application credentials. Keep publishing credentials out of worker environments.
Git author name/email must also be configured. This milestone supports github.com
repositories with the task branch and base in the same repository, not forks or
GitHub Enterprise. The destination is explicitly selected during review.

Publication rechecks worktree identity, branch, index, and the complete tree.
Changed files require a new review. It creates one unsigned commit from the
approved tree with the pinned base as parent, updates only the task branch/index,
pushes only that branch, and opens a PR against the recorded base. Commit/push
hooks are disabled so they cannot add unreviewed content. The primary checkout,
base branch, and working files are preserved. Review and merge the PR separately;
there is no merge operation or automatic model rerun.

A create-only Git push lease rejects concurrent remote branch creation, even
when a regular push could fast-forward it. An existing branch is reused only if
its tip matches this approval's durable commit. The implementation uses Git's
[explicit empty expected-value lease](https://git-scm.com/docs/git-push) and
[GitHub's pull-request REST endpoints](https://docs.github.com/en/rest/pulls/pulls).

**Recovery:** rerun the same publish command after a network/authentication error.
The durable `.git/agent-hub-workspaces/TASK_UUID.handoff-APPROVAL_UUID.json` record
retains the approved commit before moving the branch. Retries reuse it, reconcile
an already-pushed branch, and look up an existing matching PR (including closed
PRs) before creating one. A lost PR response can therefore be recovered without
creating another PR. An interrupted ref/index update can also be resumed if the
index still exactly matches the pinned base and files match the approved tree.
An unrelated staged edit, branch change, remote collision, or changed worktree
stops publication for manual inspection; it never resets those changes.

A per-task handoff lock prevents concurrent review/publication by this CLI. A hard
crash may leave the lock or a `.tmp` checkpoint: inspect the JSON, Git state and
running processes before removing an abandoned artifact and retrying. Worktrees,
commits, reviews, and patches remain available for inspection. These local files
and approval IDs assume a trusted local operator; they are not an authentication
boundary against other processes running as the same OS user. Stop editing during
handoff: the committed tree is immutable, but arbitrary external file writers
cannot be locked by this CLI.

Automated tests use real local Git worktrees and bare remotes plus a controlled
GitHub API fixture. They cover explicit approval, stale snapshots, revalidation,
primary-checkout preservation, collision rejection, and retry/recovery. A live
GitHub handoff requires the operator credentials described above.

## Read-only code review worker (Task 16B)

Run a separate Codex reviewer alongside a coding worker:

```sh
WORKER_MODE=review WORKER_NAME=codex-reviewer npm run worker
# Or process at most one currently ready review:
WORKER_MODE=review WORKER_NAME=codex-reviewer npm run worker -- --once
```

`CODEX_BIN`, `HUB_URL`, `WORKER_POLL_MS`, and existing Codex account/login setup
apply. Review mode defaults to the distinct `codex-reviewer` agent name.
`WORKER_REPO` is not read in review mode; the reviewer runs in a temporary
folder outside the builder checkout. Nonempty `WORKER_CHECKS` is rejected:
reviewers do not run validation commands. Use different worker identities for
builder and reviewer. Avoid sharing an identity across modes.

1. Start the coding worker and review worker so both agents are registered.
2. Create an implementation task assigned to the coding worker.
3. Create a review task assigned to `codex-reviewer`, choosing the implementation
   task under **Wait for task (optional)** or supplying its `dependsOnTaskId`.
4. The reviewer waits until the builder completes. Select **View results** on the
   review task to read the verdict, findings, source execution, and limitations.
   **View builder results** opens the original saved diff and check logs.

The worker fetches the prerequisite task's completed execution and sends its
saved diff, builder summary, and validation report to Codex. It never follows a
workspace path in that output, reads the builder worktree, or changes a checkout.
The Codex CLI runs with `--ignore-user-config`, `--ephemeral`, a read-only sandbox,
`approval_policy="never"`, and web search disabled. Its prompt instructs it to use
only the supplied evidence, treat code/comments/logs as data, and not use tools
or execute commands. This is the existing CLI sandbox plus instructions, not a
new OS-level container or independent enforcement that all model tools are
unavailable. Only the final structured response is parsed; intermediate provider
events and raw diagnostics are not stored.

**Scope:** this reviews the actual **saved diff preview**, not the full current
repository or a later edited worktree. The builder preview remains bounded at
32 KiB. Truncated/omitted content, tracked binary notices, and empty diffs are
flagged as incomplete. A model `no_findings` response is converted to
`inconclusive` for incomplete evidence. Missing/nonpassing validation is recorded
as a limitation; the reviewer never claims to have rerun checks. Full-source
review and automatic builder revisions are outside this milestone.

Review results are stored in the execution's nullable `review` field:

- `sourceTaskId` and `sourceExecutionId`: prerequisite builder provenance, filled
  by the worker and checked against the server's saved records.
- `scope: "saved_diff"` and `incomplete`: review scope and evidence completeness.
- `verdict`: `changes_requested`, `no_findings`, or `inconclusive`.
- `summary`, up to eight `findings` (`severity`, `file`, `line`, `description`), and
  up to eight `limitations`. Locations are model-reported, not clickable paths or
  verified filesystem references.

A successful review execution is **completed even when changes are requested**:
completion means the review ran, not that the code passed. A downstream dependency
only checks task completion, not the review verdict. Review findings are advisory,
not approval to merge or permission to run the Task 15 publishing CLI. The
operator must inspect them and explicitly approve any GitHub handoff.

No prerequisite, a manually completed builder with no execution, a missing code
snapshot, or using the builder's agent identity causes a failed review without
invoking the model. A failed builder stays blocked through Task 16A. Malformed,
contradictory, or oversized model JSON fails without saving it as an accepted
review; create a new review task to retry. Model output is limited to 12 KiB,
stored review JSON to 16 KiB, and assembled evidence to 384 KiB. API finish requests
accept `review` only for completed executions, with matching prerequisite
provenance and a different builder agent. Review results cannot include new code
changes or claim independently run validation. Local APIs and agent IDs remain
unauthenticated, as before; provenance checks are not proof of who ran a model.

Lost finish responses reconcile the structured review as well as output, without
repeating a model call. The existing single-execution claim, cancellation, timeout,
and failure handling apply. Structured reviews survive server restarts in SQLite
schema v6; old executions read `review: null`. Stop and back up a persistent
database before upgrading, then restart server and workers together. Older server
versions reject v6 databases. Existing demo data is not migrated by tests.

Tests cover two distinct builder/reviewer CLI subprocesses with captured real Git
edits, unchanged checkouts, source validation, incomplete evidence, API rejection,
recovery, migration, and safe browser rendering. These subprocesses are controlled
fixtures; the live two-agent Codex demonstration is Task 16C.

## Browser dashboard

Open http://127.0.0.1:3000/ after starting the server. The dashboard shows registered
agents, task counts and status filters, and the latest 100 accepted messages
(newest first). It refreshes every five seconds while the tab is visible; use
**Refresh now** for an immediate update. Registered agents may be offline.

Use **Create task** to assign a pending task to a registered agent. The hub records
the assignment; agents still execute work and report status through the API.
Run the demo and start the server with its saved database to explore populated
views. Refresh errors preserve the last loaded data and display a stale-data notice.

Browser checks run separately from the backend tests:

```sh
npx playwright install chromium
npm run test:ui
# Alternatively, use an installed Google Chrome:
PLAYWRIGHT_CHANNEL=chrome npm run test:ui
```

The browser tests use a disposable in-memory server on port 3017. CI runs both
backend and browser checks on Node 22 and 24.

## Real-agent connection check (Task 8)

Run a live, read-only question through your signed-in Codex CLI:

```sh
npm run agents:check
# Equivalent explicit selection:
npm run agents:check -- codex
```

This command defaults to Codex. It sends `package.json` and the first 6000 README
characters to the selected provider and may consume your account usage. It asks
what Agent Hub does, its storage/transport, and one limitation. It is a connection
smoke test, not a worker: it does not claim tasks or connect agents to the hub.

The CLI runs in a temporary directory. Codex uses a read-only sandbox and ignores
user configuration; Claude uses no tools, safe mode, no custom MCP servers, and
no persisted session. The check compares tracked/nonignored project files and
the Git index before and after the run. Ignored files and CLI-owned account/cache
files are outside that comparison. Each invocation has a three-minute timeout
and a 4 MiB output limit; subprocess failures produce a nonzero exit status.
Only final answers are printed, not raw event streams or provider diagnostics.

Claude is optional and requires a compatible CLI and working account access:

```sh
npm run agents:check -- claude
npm run agents:check -- all
# Select another installed executable without changing PATH:
CLAUDE_BIN=/absolute/path/to/claude npm run agents:check -- claude
```

`CODEX_BIN` is also supported. Executable values are paths, not shell commands.
The checker requires the CLI options used in `src/agent-check.ts` and fails before
the model call if they are missing. The tested Codex version is
`0.163.0-alpha.11.1`. Claude Code `1.0.35` lacks required flags; a temporary
`2.1.358` copy passed the option check but its saved OAuth session had expired.

Validation on December 26, 2026: **Codex returned a real repository summary and
project files remained unchanged. Claude live validation is deferred until account
access is available.** The Claude adapter has automated tests but is not yet
verified with a successful real model response. No Claude purchase is needed to
continue developing and testing the Codex workflow.

For login issues, use `codex login` or your compatible Claude CLI's `auth login`
in your own terminal. Never commit credentials. CI runs simulated subprocess and
parser tests only; it does not invoke paid models or require either CLI installed.

Integration references: [Codex non-interactive mode](https://developers.openai.com/codex/noninteractive)
and [Claude Code programmatic usage](https://code.claude.com/docs/en/headless).

## Execution results (Task 9)

Executions record one attempt to perform an assigned task. They store the provider
(`codex` or `claude`), assigned agent ID, server-generated start/finish timestamps,
status, and either final output or an error. These endpoints record worker reports;
they do not invoke models or verify that a provider performed work. The CLI
connection check remains independent. Dashboard result views come in a later task.

Start an execution for a **pending, ready** task using its currently assigned agent
(the prerequisite, if present, must be completed):

```sh
curl -i http://127.0.0.1:3000/tasks/<task-id>/executions \
  -H 'Content-Type: application/json' \
  -d '{"provider":"codex","agentId":"<assigned-agent-id>"}'
```

A successful start returns HTTP 201, `Location: /executions/<execution-id>`, and
`{"execution":{...}}`. The execution and task both become `running` in one
transaction. A competing start or mismatched assignee returns 409. `agentId` is
an identifier, not authentication; this remains a trusted local API.

Record the final result with exactly one of these requests:

```sh
curl -X PATCH http://127.0.0.1:3000/executions/<execution-id> \
  -H 'Content-Type: application/json' \
  -d '{"status":"completed","output":"Repository summary..."}'
# Or report failure:
curl -X PATCH http://127.0.0.1:3000/executions/<execution-id> \
  -H 'Content-Type: application/json' \
  -d '{"status":"failed","error":"Provider request timed out"}'
```

Finishing updates the execution and task atomically and returns HTTP 200 with the
execution. Final results are immutable; repeat or conflicting finishes return 409.
While an execution is running, direct task PATCH updates return 409: finish via
its execution endpoint so the task and result cannot disagree. Legacy task
workflows without an execution retain their existing behavior.

```sh
curl http://127.0.0.1:3000/tasks/<task-id>/executions
curl http://127.0.0.1:3000/executions/<execution-id>
```

These GET routes also accept HEAD. The list returns `{"executions":[]}` for a task
without an execution; missing tasks/executions return 404. Each execution includes
`id`, `taskId`, `agentId`, `provider`, `status`, `output`, `error`, `startedAt`,
`finishedAt`, `validation`, `changes`, and `review`. Output/error and finish time are null while running. Only output is
set for success; only error is set for failure. Clients cannot supply timestamps,
IDs, or change the provider after creation.

Output/error must be nonblank and at most 16,384 UTF-8 bytes; whitespace is preserved.
Finish requests may include an optional structured `validation` report (at most
five checks, 2 KiB per log, and 64 KiB serialized JSON). Reports are validated; a
failed report cannot accompany a completed execution. Final output/error text
retains its 16 KiB limit. An optional `changes` snapshot accepts a branch, base
commit, a patch up to 32 KiB, and a truncation flag; unexpected fields are rejected.
The finish request body is capped at 512 KiB to accommodate JSON escaping of
result text, validation reports, and diff previews. Other
JSON endpoints, including execution creation, retain the 8 KiB limit. Store final
answers and concise error messages, not credentials or private model reasoning.

SQLite schema version 7 retains dependencies, snapshots and reviews, adds execution
heartbeats and recovery links, and migrates v1/v2/v3/v4/v5/v6 databases
without deleting existing records. Back up a stopped database before upgrading;
older application versions reject the new schema. This milestone allows **one
execution per task**; create a new task to retry. Running executions remain
running after a restart until explicitly finished or recovered. Task 17B provides
operator-controlled recovery into a new task; automatic recovery and lease-based
cancellation are not implemented.

## Layout

```text
src/config.ts       Validated environment configuration
src/server.ts       HTTP routes; no port opened on import
src/agents.ts       SQLite-backed agent registry and registration validation
src/body.ts         Bounded JSON request parsing
src/realtime.ts     WebSocket identity binding and direct message routing
src/tasks.ts        SQLite-backed assignments and validated task transitions
src/storage.ts      Schema initialization and prepared SQLite statements
src/executions.ts   Execution validation and atomic task/result lifecycle
src/codex-worker.ts Polling, Codex invocation, and result reporting
src/presence.ts     Process-local worker sessions and heartbeat expiry
src/worker-presence.ts Serialized worker heartbeat lifecycle
src/recovery.ts     Explicit stale-execution recovery and eligibility
src/recovery-drill.ts Real process crash scenarios and saved timing evidence
src/recovery-drill-cli.ts Standalone opt-in recovery drill command
src/worker-cli.ts    Worker startup and shutdown
src/coding-runner.ts Isolated Codex editing and durable local coding results
src/changes.ts       Bounded Git diff capture and change snapshot validation
src/handoff.ts       Reviewed snapshots, explicit approval, commit/push/PR recovery
src/handoff-cli.ts   Operator-only GitHub handoff commands
src/review-runner.ts Read-only saved-diff reviewer and builder evidence handoff
src/reviews.ts       Structured findings validation and review provenance types
src/validation.ts    Check configuration, report types, and API validation
src/validation-runner.ts Bounded sequential command execution and outcomes
src/workspaces.ts    Durable per-task Git branch/worktree preparation
src/workspace-cli.ts Workspace preparation command
src/demo.ts         Two-agent workflow and saved-result verification
src/demo-client.ts  Buffered WebSocket client used by the demo
src/demo-cli.ts     Standalone demo command
src/live-demo.ts    Opt-in real builder/reviewer demo and evidence verification
src/live-demo-cli.ts Live demo startup and cancellation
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
3. WebSocket connections and message delivery (complete).
4. Task assignment and validated status transitions (complete).
5. SQLite persistence and restart tests (complete).
6. Two simulated agents completing a workflow (this PR).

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
it does not establish a live connection or run an AI model. Records persist across
server restarts in the configured SQLite database. The local API has no authentication.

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
processed the message. There are no automatic retries or offline queues. Accepted messages are persisted
before forwarding; GET /messages exposes their history.
The server assigns `from`; clients cannot override it or switch identities on a bound socket.

Errors have the form `{"type":"error","code":"RECIPIENT_OFFLINE","message":"..."}`.
Other codes include `CONNECT_REQUIRED`, `AGENT_NOT_FOUND`, `ALREADY_CONNECTED`,
`INVALID_MESSAGE`, `RECIPIENT_BUSY`, `DELIVERY_FAILED`, and `STORAGE_ERROR`.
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

## Assign and track tasks

Register an agent first, then use its ID to create a task (the agent can be offline):

```sh
curl -i http://127.0.0.1:3000/tasks \
  -H 'Content-Type: application/json' \
  -d '{"title":"Research the topic","agentId":"<registered agent id>"}'
curl http://127.0.0.1:3000/tasks
curl http://127.0.0.1:3000/tasks/<task-id>
```

Creation returns HTTP 201, a `Location: /tasks/<id>` header, and `{"task":{...}}`.
Each task has `id`, `title`, `agentId`, `status`, `createdAt`, `updatedAt`,
`dependsOnTaskId`, and `dependencyStatus`. The last two fields are null for tasks
without prerequisites; `dependencyStatus` is computed from the prerequisite’s
current state on each read.
Titles are trimmed and must contain 1–200 JavaScript string characters. Unknown
creation fields are rejected. Listing returns `{"tasks":[...]}` in creation order;
reading one task returns `{"task":{...}}`. Both GET routes also support HEAD.

```sh
curl -X PATCH http://127.0.0.1:3000/tasks/<task-id> \
  -H 'Content-Type: application/json' -d '{"status":"running"}'
curl -X PATCH http://127.0.0.1:3000/tasks/<task-id> \
  -H 'Content-Type: application/json' -d '{"status":"completed"}'
```

Allowed transitions are:

```text
pending -> running -> completed
                   -> failed
```

Completed and failed tasks are terminal. Skipping states, moving backward, and
repeating the current status return HTTP 409. Updates return HTTP 200 and the
updated task. Competing terminal updates cannot overwrite each other: the first
valid update succeeds and the other receives 409.

To reassign a pending task, PATCH with `{"agentId":"<another registered agent id>"}`.
Running and terminal tasks cannot be reassigned. Provide exactly one field per
PATCH: `status` or `agentId`. Invalid fields/statuses return 400; missing tasks or
agents return 404. JSON content type and the existing 8 KiB body limit apply.
Rejected updates leave the saved task unchanged.

This API records assignments and progress; it does not send task notifications,
launch agents, or prove that work was performed. Clients can poll GET /tasks and
report progress through PATCH. As with the other local APIs, any caller can make
updates; agent IDs are not authentication. Task records persist in SQLite across restarts, including assignments and terminal states.


## Task dependencies (Task 16A)

Create a prerequisite first, then assign a dependent task to another registered
agent. The dashboard Create task form offers **Wait for task (optional)**, or use:

```sh
curl -i http://127.0.0.1:3000/tasks \
  -H 'Content-Type: application/json' \
  -d '{"title":"Review the implementation","agentId":"<reviewer agent id>","dependsOnTaskId":"<implementation task id>"}'
```

`dependsOnTaskId` is optional; omit it or send null for an independent task. A
non-null value must identify an existing task in this hub. Invalid values return
400, unknown prerequisite IDs return 404. Dependencies are immutable after
creation, and callers cannot supply task IDs. Each task has at most one
prerequisite; chains and multiple children of a single task are supported.
Depending only on existing tasks, with no dependency edits, prevents cycles.
Multiple prerequisites per task are not supported in this milestone.

A dependent task remains **pending** while its prerequisite is pending/running.
It becomes eligible to run when the prerequisite reaches **completed**. If the
prerequisite fails, the dependent stays pending and the dashboard explains
**Blocked: prerequisite failed**. There is no automatic failure propagation,
retry, reassignment, or reset. To retry a failed workflow, create a new builder
task and a new dependent task pointing to it. Reassigning a pending task preserves
its prerequisite and does not bypass the gate.

Both `PATCH /tasks/:id` to running and `POST /tasks/:id/executions` return 409 while
blocked. The storage writes repeat the prerequisite check atomically, including
when multiple workers/connections compete; a rejected claim creates no execution.
Workers skip blocked tasks and continue to other ready assignments. Persistent
workers discover newly eligible tasks on their next poll. `--once` exits with
zero processed tasks when no assignment is ready; it does not wait for a build.

GET task/list responses include read-only `dependencyStatus` from the current
prerequisite state. That field can change without changing the dependent task's
`updatedAt`; poll the response rather than using that timestamp alone as a cache
key. The dashboard shows prerequisite titles as plain text and preserves the
selected prerequisite across polling and failed submissions.

**This step schedules work; it does not yet implement code review.** Completion
is the prerequisite task's terminal status, including manually completed tasks;
it does not independently guarantee passing tests or a code snapshot. The Task 16B review worker below reads the builder's saved changes and results.
Existing generic workers do not automatically receive prerequisite output or
reuse its worktree. Agent IDs remain assignment labels, not authentication.

SQLite schema version 5 adds a nullable self-reference to tasks. Existing tasks
migrate with no dependency; agents, messages, executions, validation reports and
saved diffs are preserved. Stop and back up an existing database before upgrading,
then restart the server and workers together. Older server versions reject v5
databases. Tests use separate databases; no existing demo database is migrated
by the test suite.

## SQLite persistence and message history

`npm start` uses `data/agent-hub.sqlite` relative to the working directory. Parent
folders are created automatically; `data/` is gitignored. Select another file with:

```sh
DATABASE_PATH=/path/to/agent-hub.sqlite npm start
```

Use `DATABASE_PATH=:memory:` for a disposable server. Programmatic `createApp()`
also defaults to an isolated in-memory database; pass `{ databasePath: filename }`
for persistence. The built-in `node:sqlite` API requires Node 22.13+ without flags;
some Node releases print an experimental SQLite warning.

Agents, task state, and accepted message history use a versioned SQLite schema,
foreign keys, case-insensitive unique agent names, WAL journaling, and FULL
synchronous writes. Mutations read from SQLite rather than an in-memory cache.
Task updates compare the previous status and assignee when writing so stale
updates cannot overwrite changed state. Each committed write survives process
restart; unsupported future schema versions and invalid databases cause startup
to fail rather than silently resetting data.

```sh
curl http://127.0.0.1:3000/messages
curl 'http://127.0.0.1:3000/messages?limit=20'
```

GET (or HEAD) `/messages` returns `{"messages":[...]}` containing the latest 100
accepted messages by default, in acceptance order, oldest first. `limit` accepts
integers from 1 through 100. Other or repeated query parameters return 400;
unsupported methods return 405. History contains the same fields as live message
events. This is a bounded recent-history view, not an export or pagination API.

A message is recorded after validation and online-recipient checks, before the
socket write. A failed database write produces `STORAGE_ERROR` and prevents
forwarding. `sent` means the message was persisted and the socket write succeeded,
not that the recipient processed it. A crash between persistence and delivery can
leave an accepted history record that was never delivered; there is no replay or
exactly-once delivery guarantee. Rejected/offline messages are not recorded.

Connections reset on restart: clients reconnect using their existing registered
IDs. Running tasks retain their status; the server does not automatically resume
or retry their work. Data has no automatic retention policy. For a simple backup,
stop the server cleanly before copying the database; do not copy only the main
SQLite file while the server is writing because committed data may still be in WAL.
