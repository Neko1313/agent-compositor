# plan-mode

Use `/plan` to enter or leave planning in the current conversation. The main
agent can also call `enter_plan_mode` before a change that needs an agreed
approach. During planning it can inspect the workspace and ask questions.
Writes, commands that may change the workspace and dispatching agents or
workflows from the planning turn are blocked. An already running background
workflow keeps its workers and can be inspected during planning.

When the approach is ready, the agent sends a complete Markdown plan of up to
64 KiB with `exit_plan_mode`. Ink and the configured AG-UI web host show the plan in
the approval dialog. Approval ends planning and the agent can implement the
reviewed approach under the ordinary tool permissions. Denial, cancellation,
or a headless session leaves planning active. The agent can revise the proposal
and request a new review. Plan approval applies once to the current proposal.

The plugin keeps planning mode in the current Core session. A new process starts
with planning off. Use `/plan` to enter it again after resuming a session.

## Use

This plugin is available through the default `agent-compositor` marketplace.
Installation does not enable it. Install in the chosen scope first to pin its
version independently of the host, then enable explicitly with
`/extensions enable plan-mode --project` (or `--user`), then `/reload`.

## Develop

Run `npm run plugin:test -- plan-mode` from the repository root.
`plugin.test.json` declares the behavioral suites and optional visual/eval checks.
See [the plugin standard](../../docs/plugin-standard.md) for lifecycle, scope,
compatibility and independent release requirements. Changes are recorded in
[CHANGELOG.md](CHANGELOG.md).
