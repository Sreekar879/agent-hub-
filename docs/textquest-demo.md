# TextQuest: a real builder/reviewer workflow

This demo uses Agent Hub to coordinate two Codex invocations on a bounded frontend
bug in [TextQuest](https://github.com/Sreekar879/TextQuest). It exercises isolated
coding, host-run checks, persisted evidence, and a separate saved-diff review.

## Reproduce the setup

Use Node 22.13+ (the recorded run used Node 24.22.0), a compatible logged-in Codex
CLI, and a local TextQuest checkout. Live runs consume your configured account's
usage. From Agent Hub:

```sh
npm ci
npm run workflow -- prepare --repo ../TextQuest --base main \
  --title "Handle failed or malformed inventory API responses in InventoryBox without crashing; add focused regression tests and fix the existing InventoryBox tests." \
  --checks examples/textquest-checks.json
```

The recorded source base was `f5f156b1873d83c45c8865d189c2f7f996f553e8`.
A newer TextQuest checkout may already contain changes and produce different
results. Preparation prints a worktree path and a workflow manifest. Install the
frontend dependencies in that worktree, then run its baseline checks:

```sh
npm --prefix "<workspace>/ReactFrontend/ChooseYourOwnAdventure" ci --ignore-scripts
npm --prefix "<workspace>/ReactFrontend/ChooseYourOwnAdventure" test -- --run src/test/InventoryBox.test.jsx
npm --prefix "<workspace>/ReactFrontend/ChooseYourOwnAdventure" run build
```

The recorded baseline had **2 failed and 3 passing inventory tests, plus 5
unhandled errors**. The production build exited successfully but warned about
existing CSS merge-conflict markers. Those warnings are a separate issue.

## Run the agents and inspect the evidence

```sh
npm run workflow -- run --file data/workflow-<suffix>/workflow.json
```

Set `CODEX_BIN` if the compatible executable is not on PATH. The builder receives
the task in its own worktree. Agent Hub runs the configured tests and build on the
host after the model returns. Only passing validation allows the reviewer to run.
The reviewer receives the saved diff, builder summary, and validation evidence;
it does not independently execute tests or inspect the whole repository.

The command prints a temporary dashboard address. After it exits, reopen the same
saved database to inspect task execution results, checks, diffs, and findings:

```sh
PORT=3002 DATABASE_PATH=data/workflow-<suffix>/hub.sqlite npm start
```

If the verdict is `changes_requested`, prepare one explicit revision:

```sh
npm run workflow -- revise --file data/workflow-<suffix>/workflow.json
# Install dependencies in the new printed worktree, then run the new manifest.
```

A revision preserves the previous attempt and reruns checks before another review.
A `no_findings` verdict is advisory, not permission to merge. The workflow never
commits or pushes TextQuest changes. Inspect the final worktree yourself before
accepting them. It intentionally refuses to replay a started workflow.

## Recorded outcome — December 31, 2026

| Stage | Inventory tests | Frontend build | Review |
| --- | --- | --- | --- |
| Original baseline | 3 passed, 2 failed; 5 unhandled errors | Passed with CSS warnings | — |
| First builder | 8 passed | Passed with the same warnings | `changes_requested` |
| Revised builder | 8 passed | Passed with the same warnings | `no_findings` |

The first reviewer identified that failure-path tests only waited for `fetch` to
be called, not for response handling to finish. The revision used controlled
promises resolved or rejected inside awaited React `act`, so assertions run after
that asynchronous work. The second reviewer found no concrete issues in the
supplied cumulative diff, while retaining its scope limitations.

As a regression control, the final tests were run against the **original component**
in a disposable copy: 2 tests failed and 6 unhandled errors were reported (exit 1).
The same tests pass against the revised component. This gives evidence that the
new suite detects the original behavior rather than merely passing in both cases.

There were four live Codex invocations: builder, reviewer, revision builder, and
second reviewer. The [recorded evidence](evidence/textquest-run.json) contains
execution IDs, timestamps, check outcomes, review findings, and revision provenance.
Raw databases and full logs stay local in the printed workflow folders. The final
[TextQuest patch](evidence/textquest-inventory.patch) contains the component and test
changes; its applicability was checked against the recorded source commit.

The TextQuest primary checkout remains clean. Neither attempt was committed or
pushed to TextQuest. To inspect the patch in a separate checkout at the recorded
source commit, use `git apply --check <patch-path>` first, then `git apply <patch-path>`
and run the documented checks. Do not apply it blindly to a newer checkout.

## Scope

This is a frontend inventory task, not an end-to-end game or backend verification.
Two Codex invocations play separate builder and reviewer roles; this run does not
exercise Claude or demonstrate that different providers improve results. No claim
of productivity improvement is made from this single example.
