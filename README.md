# OMP Orchestrator

[简体中文](README.zh-CN.md)

The **Planner** reads your project and decides what to change. The **Executor** edits files and runs checks. Both models see the same OMP conversation, including the plan, tool results and review feedback.

For multi-step tasks, the Planner and Executor share one native OMP `todo` list. The Executor updates verified steps as work proceeds. The Planner reviews progress after handoff. Read-only helpers cannot change the list.

In Goal mode, the Planner verifies the full objective and calls `goal` with `op: "complete"`. The Planner can use `ask` for decisions. The Executor can use `wait` for background checks and returns evidence for review.

After resuming, the Planner uses current tools and results to assess permissions. It can query `goal` with `op: "get"` when status is unclear. With no active goal, it delivers normally without asking you to switch roles.

## Get started

OMP 19.7.0 is the tested baseline. Authenticate both models in OMP. Each provider may bill requests and receive project content.

Disable or uninstall an older plugin that registers `orchestrator/auto` before installing, including `omp-fusion-lite`.

```sh
omp plugin install github:flyfox141/omp-orchestrator
omp plugin list
omp
```

Run these commands one at a time in OMP. Choose two regular models in the setup menu.

```text
/orchestrator setup
/model orchestrator/auto
/orchestrator status
```

Try this in an empty working directory.

> Plan a small Python CLI that sums integers from stdin. Hand the plan to the Executor to implement it and test empty input and negative numbers. Return to the Planner to review the test results.

## How it works

By default the full plan goes only in `exit_plan_mode(plan)`. Expand the handoff in the transcript to read it. You can ask the Planner to show the plan and wait for approval before handoff. If you want a `PLAN.md` in the workspace, ask for it explicitly. The Executor writes the file from the agreed plan. The handoff itself creates no project files.

Each new request starts with the Planner. It can answer directly or call `exit_plan_mode` with a plan. The Executor calls `enter_plan_mode` to return a report or ask for a decision. After 30 completed Executor responses, control returns to the Planner for review. This counts model responses, not tool calls; tools called by the 30th response finish before control returns.

Follow-up and status requests reuse existing evidence and plans; the Planner does not hand off just to restate progress. Changed requirements carry the relevant approved plan plus the delta and checks. New goals are handled separately.

The Planner can use OMP's `scout`, `reviewer` and `security-reviewer` for read-only work. The plugin restricts these helpers to inspection and reporting, including blocking shell commands. The Executor cannot dispatch OMP subagents. These rules apply to OMP tools. The Executor can still run commands with your normal OMP permissions.

Role lookup follows `planner → lead → task` and `executor → sidekick → smol`. Use `/orchestrator planner` or `/orchestrator executor` to change one role. Role changes, including alias target updates, apply at the next request without resetting phase progress or the executor count.

Use `/orchestrator ui` for display options, `/orchestrator usage` for session costs and `/orchestrator language zh` for Chinese. Run `/orchestrator off` to return to the Planner model.

The footer colors match the Planner and Executor in `/orchestrator todo`. This read-only view colors completed tasks by the role that marked them done. Unassigned tasks stay neutral. Scroll with ↑/↓ or j/k and press q, Esc or Enter (raw or Kitty-encoded keys) to close the fullscreen view and return to the native list.

Automatic opening is off by default. `/orchestrator todo` still opens the view manually. Use `/orchestrator todo auto` to enable automatic opening after a run changes the list, settles with an empty editor and no queued messages, at least one task is completed, and the final assistant reply is not a direct question ending in ? or ？ (ignoring trailing formatting and whitespace). It stays closed for a planning-only list with zero completed tasks or while a question is waiting for your answer. `/orchestrator todo manual` disables automatic opening again. Your choice persists when you resume the session. This setting only controls the view. OMP handles unfinished-task reminders separately.

`/orchestrator cache`, `status` and `usage` show the last recorded cache hit for each selected model on the current branch. If both roles use the same model, the recorded phase separates them. Remaining time is estimated from the request timestamp and reported cache tier. Missing tiers stay unknown. These reports send no model requests. `status` and `usage` also show current-branch counts of successful `exit_plan_mode` and `enter_plan_mode` tool receipts and 30-response automatic reviews. `/orchestrator cache` output is unchanged.

When you switch to a regular model in the same session, the first request reminds it to continue directly without the handoff tools. Plans and tool results stay in the conversation.

Works independently or alongside [omp-fusion](https://github.com/flyfox141/omp-fusion).

## Development

[OMP compatibility](https://github.com/flyfox141/omp-orchestrator/actions/workflows/omp-compatibility.yml) runs on pushes to `main`, pull requests, daily and on demand. Before upgrading, check that both `pinned` and `latest` pass and confirm the SDK versions in the run summary. These jobs run type checks and tests with a simulated host. They use no model credentials and never upgrade your OMP installation. Verify live handoffs after an upgrade.

Node.js 24 · pnpm 11

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
```

[Apache-2.0](LICENSE) · [Attribution](NOTICE)
