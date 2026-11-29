# Event catalog

> Generated from `packages/events/src/catalog/`. Do not edit by hand — run `npm run gen`.
> Catalog version: **0.34.0**. "Don't break plugins": frozen shapes change only via new event versions.

| Event | Since | V | Fires when | Response forms | Aliases |
|---|---|---|---|---|---|
| `service.agent.batch` | 0.18.0 | 1 | Schedule a batch of tool calls. Each context.execute call retains permission checks and executes at most once. | `value`, `deny` | — |
| `service.agent.clear` | 0.18.0 | 1 | Clear the active conversation through an interceptable service. | `value`, `deny` | — |
| `service.agent.compact` | 0.18.0 | 1 | Request compaction through the shared context service. | `value`, `deny` | — |
| `service.agent.run` | 0.18.0 | 1 | Execute a prepared turn through a replaceable strategy. Return a TurnOutcome in {value}. | `value`, `deny` | — |
| `service.agent.tools` | 0.18.0 | 1 | Resolve the effective tool definitions before a turn. Only returned tools can be called. | `value`, `deny` | — |
| `service.auth.status` | 0.18.0 | 1 | Read the selected authentication implementation's status. | `value`, `deny` | — |
| `service.context.compact` | 0.18.0 | 1 | Replace conversation compaction using the public turn context. | `value`, `deny` | — |
| `service.context.manage` | 0.18.0 | 1 | Run a replaceable context-pressure strategy before a model step. | `value`, `deny` | — |
| `service.context.prepare` | 0.18.0 | 1 | Prepare user input and optional attachments without assuming repository references. | `value`, `deny` | — |
| `service.session.append` | 0.18.0 | 1 | Persist a session event through a replaceable journal implementation. | `value`, `deny` | — |
| `workspace.changed` | 0.19.0 | 1 | User-selected filesystem scope for this session. File entries grant only that file; directory entries grant descendants. Replayed on resume. | — | — |
| `service.shell.jobs` | 0.20.0 | 1 | Inspect this session’s host-owned background shells without reading command output. An optional id selects one job. | `value`, `deny` | — |
| `shell.completed` | 0.20.0 | 1 | A host background shell closed. Metadata only: no command, environment or process output. Emitted once per process after output streams close. | `next` | — |
| `service.agent.enqueue` | 0.20.0 | 1 | Queue a deduplicated plugin-owned agent follow-up without waiting for a model response. Runs after the current turn, pauses after interrupt, and is revoked when the plugin unloads. | `value`, `deny` | — |
| `service.background.jobs` | 0.20.0 | 1 | Optional background-jobs plugin subscription management. Starting, reading output and cancelling shells remain guarded exec/exec_output/exec_kill operations. | `value`, `deny` | — |
| `service.agent.scheduledPrompt` | 0.34.0 | 1 | Enqueue or cancel a single pending scheduled prompt for an active trusted plugin. Interactive turns take priority. | `value`, `deny` | — |
| `service.scheduled.tasks` | 0.34.0 | 1 | Create, list or delete session-scoped scheduled agent prompts through the background-jobs plugin. | `value`, `deny` | — |
| `service.monitor.control` | 0.34.0 | 1 | List, inspect or stop monitors owned by the current session. Results contain process metadata. | `value`, `deny` | — |
| `session.start` | 0.1.0 | 1 | Once per loaded plugin before the first prompt, and again after that plugin reloads. Carries the session composition (the udev moment: the module sees the device). | `next` | `classic.SessionStart` |
| `session.notification` | 0.34.0 | 1 | An advisory host notification. Observers do not decide or delay the operation being reported. | — | — |
| `session.draft.available` | 0.35.0 | 1 | A clear hook supplied an editable draft for the current session. | — | — |
| `session.reload` | 0.1.0 | 1 | Plugin set changed. In-memory plugin state is recreated; reload is a state-recovery point. | `next` | — |
| `session.end` | 0.1.0 | 1 | Session ends, or /clear, /resume, /branch runs. | `next` | `classic.SessionEnd` |
| `session.compact` | 0.1.0 | 1 | The conversation is about to be compacted. | `next`, `skip` | — |
| `command.invoke` | 0.25.0 | 1 | An explicitly registered immediate user command. Only its owning plugin handles it; no model prompt or view is implied. | — | — |
| `command.operation` | 0.25.0 | 1 | An independently owned user command starts or settles, outside the model turn. | — | — |
| `prompt.submit` | 0.1.0 | 1 | A prompt is submitted. Core turns include their user or agent source. Rewrite text/context via next(), or drop it. | `next`, `text`, `drop`, `block` | — |
| `prompt.expansion.prepare` | 0.34.0 | 1 | Review a selected slash command or MCP prompt before expanding it. Continue with bounded model context or drop the submission. | `next`, `drop`, `block` | — |
| `prompt.blocked` | 0.34.0 | 1 | A prompt was rejected before starting a turn. The host surfaces a bounded plain-text reason. | — | — |
| `prompt.compose` | 0.1.0 | 1 | The system prompt is being assembled. Respond with ordered sections. | `sections` | — |
| `skill.prompt` | 0.1.0 | 1 | A skill's text is expanded for the model. | `next`, `text` | — |
| `tool.call` | 0.1.0 | 1 | A tool is about to run. Return { result } to answer it, { deny } to refuse, or pass the (rewritten) event to next(). | `next`, `deny`, `result` | `classic.PreToolUse` |
| `tool.prepare` | 0.34.0 | 1 | Prepare arguments for a tool dispatch before interception, validation and permission checks. | `next`, `deny` | — |
| `tool.operation` | 0.22.0 | 1 | A separately owned user tool operation starts or settles; it is not a model turn. | — | — |
| `tool.check` | 0.1.0 | 1 | Pre-execution decision, after tool.call and rules. Resolves to the allow/ask/deny decision. | `next`, `decision` | — |
| `tool.describe` | 0.1.0 | 1 | Once per tool, when its description is first sent to the model. | `next`, `description` | — |
| `turn.start` | 0.1.0 | 1 | A turn begins. | `next` | `turn.started` |
| `turn.step` | 0.1.0 | 1 | One request is about to go to the model. Async-generator hook: may yield intermediate values. | `next` | `turn.step.started` |
| `turn.complete` | 0.1.0 | 1 | A turn ended. May show a line under the answer. | `next`, `text` | `classic.Stop`, `turn.completed` |
| `agent.offer` | 0.1.0 | 1 | A subagent type is offered to the model. | `next`, `withhold` | — |
| `agent.spawn` | 0.1.0 | 1 | A subagent or teammate is about to start (or resume). May pick its model or deny. | `next`, `deny` | — |
| `prompt.steer` | 0.5.0 | 1 | A steering message is injected into the running turn (codex Tab semantics). | `next` | — |
| `prompt.queued` | 0.5.0 | 1 | A prompt arrived while the agent was busy; it will start when the turn ends. | `next` | — |
| `assistant.text` | 0.5.0 | 1 | One streamed assistant text delta. Renderers usually subscribe() instead; the chain event exists for plugins that log or rewrite. | `next`, `text` | — |
| `tool.result` | 0.5.0 | 1 | A tool call resolved (ok or error). Errors are values — the turn continues. | `next` | — |
| `tool.batch.result` | 0.35.0 | 1 | Observe a completed model tool batch before the next model request, with calls in model order. | `next` | — |
| `turn.stop.prepare` | 0.35.0 | 1 | Observe a proposed final answer and optionally request a bounded continuation. | `next` | — |
| `tool.progress` | 0.34.0 | 1 | Transient progress of an active model tool call, delivered to Core subscribers. | — | — |
| `turn.failed` | 0.5.0 | 1 | A turn ended in an error (model failure, stream error). Fail-operational: the session stays alive. | `next` | — |
| `service.plan.task` | 0.35.0 | 1 | Create, retrieve, list, or update a task in the current session plan. | `deny`, `value` | — |
| `plan.task.create.prepare` | 0.35.0 | 1 | Review a proposed plan task before creation. | `next`, `deny` | — |
| `plan.task.complete.prepare` | 0.35.0 | 1 | Review a plan task before marking it complete. | `next`, `deny` | — |
| `plan.tasks.updated` | 0.35.0 | 1 | A session plan changed after its journal commit. Read the current summary from the owning Core. | — | — |
| `turn.failure.observe` | 0.35.0 | 1 | Observe a reported turn failure independently of client delivery and subsequent turns. Graceful session close drains pending observers. | — | — |
| `turn.interrupted` | 0.5.0 | 1 | The user interrupted the turn. In-flight model stream and tools were aborted best-effort. | `next` | — |
| `turn.usage` | 0.5.0 | 1 | Token usage of a turn, cumulative across its model steps. Fires before turn.complete/failed so cost plugins can tally. | `next` | — |
| `subagent.start` | 0.5.0 | 1 | A subagent started on a prompt. Hooks can add bounded context for that worker. | `next` | — |
| `subagent.stop.prepare` | 0.35.0 | 1 | Review a proposed delegated result from the parent session before the worker finishes. | `next` | — |
| `subagent.complete` | 0.5.0 | 1 | A subagent finished: ok with its final text, or failed with an error value (fail-operational). | `next` | — |
| `context.compacted` | 0.5.0 | 1 | The transcript was compacted: the middle was folded into a summary, system prompt and recent tail kept verbatim. | `next` | — |
| `context.compacting` | 0.9.0 | 1 | Before context compaction, allowing observers to save state. | — | — |
| `context.compaction.prepare` | 0.34.0 | 1 | Before default compaction, supply bounded summary focus notes or decline the fold. | `next`, `deny` | — |
| `context.pressure` | 0.11.0 | 1 | Current request context budget, model limit source and estimated occupancy. | — | — |
| `service.model.capabilities` | 0.11.0 | 1 | Resolve effective context/output limits for the selected model. Replaceable by provider plugins. | `value`, `deny` | — |
| `model.switch.prepare` | 0.34.0 | 1 | Review an explicit change of the active model or provider profile before committing it. | `next`, `deny` | — |
| `model.switch.complete` | 0.34.0 | 1 | A model route has changed. Attach bounded context to the next foreground request for this route. | `next` | — |
| `service.agent.instructions` | 0.11.0 | 1 | Resolve replaceable base agent behavior and tool guidance before a turn. | `value` | — |
| `instructions.loaded` | 0.34.0 | 1 | Observe project instruction sources admitted to the model context. | — | — |
| `service.agent.finish` | 0.11.0 | 1 | Evaluate a proposed final answer; return complete or a concrete continuation instruction. | `value` | — |
| `service.ui.configure` | 0.7.0 | 1 | Replace this plugin's appearance contribution. Partial sections inherit defaults; null removes the contribution. User window placements remain authoritative. | `value` | — |
| `service.storage.read` | 0.9.0 | 1 | Read JSON in the calling plugin namespace; missing values return undefined. | `value` | — |
| `service.storage.write` | 0.9.0 | 1 | Atomically persist bounded JSON in the calling plugin namespace and selected scope. | `value` | — |
| `service.storage.config` | 0.9.0 | 1 | Read merged global/project/local plugin configuration. | `value` | — |
| `project.changed` | 0.9.0 | 1 | Files or Git state changed; consumers can invalidate and refresh project indexes. | — | — |
| `service.network.configure` | 0.9.0 | 1 | Configure this application network client; preserves protocol and streams, never changes global process environment. | `value` | — |
| `ui.visibility` | 0.8.0 | 1 | Plugin surface attachment and visible viewport changed; lets producers suspend hidden animations. | — | — |
| `ui.reaction` | 0.8.0 | 1 | Semantic activity signal for optional visual companions. Consumers must not change the operation being observed. | — | — |
| `service.ui.remove` | 0.8.0 | 1 | Remove this plugin surface from all workspaces. | `value` | — |
| `agent.activity` | 0.8.0 | 1 | Metadata-only activity of a background agent, for optional UI observers; excludes prompts and tool arguments. | — | — |
| `service.ui.inputTarget` | 0.8.0 | 1 | Label the current input destination. Routing remains owned by the plugin. | `value` | — |
| `service.ui.view` | 0.8.0 | 1 | Publish a semantic plugin view. Action rows receive ui.press on click; placement remains user controlled. | `value` | — |
| `service.agent.tool` | 0.8.0 | 1 | Run a user-invoked plugin tool through the normal permission and tool hook chain, without a model request. | `value` | — |
| `service.ui.surface` | 0.6.0 | 1 | Publish or update a plugin window with optional split/sidebar/inspector/status-bar placement hints; user rules control workspace, size and focus. | `value` | — |
| `ui.render` | 0.1.0 | 1 | A render site is about to be drawn. Return an element tree. Writing plugin state during render is forbidden. | `tree` | — |
| `ui.press` | 0.1.0 | 1 | A plugin UI action, including a declared UI command, was invoked. | `next` | — |
| `ui.change` | 0.16.0 | 1 | An editable semantic plugin view field changed; never submits a model prompt. | `next` | — |
| `ui.focus` | 0.1.0 | 1 | Focus is about to move to another pane/control. | `next` | — |
| `ui.invalidate` | 0.1.0 | 1 | Damage tracking: the plugin marks changed regions of its pane. | — | — |
| `service.fs.read` | 0.2.0 | 1 | $.fs.read(path): read a workspace-confined file (max 1 MB). | `deny`, `value` | — |
| `service.fs.write` | 0.2.0 | 1 | $.fs.write(path, content): write a workspace-confined file (max 10 MB). | `deny`, `value` | — |
| `service.exec.run` | 0.3.0 | 1 | $.exec.run(cmd, args?, opts?): run a workspace-confined subprocess (default 30 s timeout). | `deny`, `value` | — |
| `service.model.complete` | 0.2.0 | 1 | $.model.complete(request): call the configured model provider. | `deny`, `value` | — |
| `service.auth.login` | 0.2.0 | 1 | $.auth.login(provider?): run the auth flow of the configured auth capability. | `deny`, `value` | — |
| `service.ui.ask` | 0.5.0 | 1 | $.ui.ask / the ask_user tool: ask the human a question (optionally with choices). Headless sessions deny (fail closed). | `deny`, `answer` | — |
| `service.ui.questionnaire` | 0.15.0 | 1 | Collect an atomic questionnaire with single/multiple choices and custom text; cancel or headless operation never manufactures answers. | `deny`, `value` | — |
| `service.ui.notify` | 0.2.0 | 1 | $.ui.notify(message, level?): post a transient status message. | `deny`, `value` | — |
| `service.telemetry.log` | 0.2.0 | 1 | $.telemetry.log(event, data?): structured log line. | `deny`, `value` | — |
| `service.skills.load` | 0.5.0 | 1 | Load a skill by name from the configured registry. | `deny`, `value` | — |
| `service.project.query` | 0.8.0 | 1 | Replaceable project navigation provider: files, text, symbols, definitions and graph relations. Symbolic results include resolution metadata. | `deny`, `value` | — |
| `service.sandbox.run` | 0.8.0 | 1 | Replaceable isolated code execution. Host-supplied functions are process-local callbacks receiving (args, AbortSignal); never inferred from generated code. | `deny`, `value` | — |
| `service.workflow.javascript.run` | 0.19.0 | 1 | Execute an isolated JavaScript workflow with JSON arguments and process-local agent and progress callbacks. The host supplies and authorizes every effect. | `deny`, `value` | — |
| `service.workflow.javascript.start` | 0.27.0 | 1 | Admit an approved JavaScript workflow or reviewed revision to the persistent background run registry and return the run ID. service.workflow.run manages its lifecycle. | `deny`, `value` | — |
| `service.workflow.javascript.templates` | 0.34.0 | 1 | Discover saved JavaScript workflows by scoped name and bounded descriptive metadata. | `deny`, `value` | — |
| `service.workflow.pluginTemplates` | 0.34.0 | 1 | Read the names or data-only workflow source snapshots of active plugin packages for the workflow module. | `deny`, `value` | — |
| `service.workflow.turnAllowance` | 0.34.0 | 1 | Read the current model turn’s allowance for new background workflows. | `deny`, `value` | — |
| `service.workspace.readSnapshot` | 0.31.0 | 1 | Read a bounded UTF-8 snapshot of a workspace file already allowed by read policy. Returns the snapshot privately to the calling extension. | `deny`, `value` | — |
| `service.permission.review` | 0.8.0 | 1 | Optional risk review only after permissions require approval. A reviewer may allow this exact call or return to manual approval; explicit denies cannot be overridden. | `deny`, `value` | — |
| `service.permission.invalidate` | 0.30.0 | 1 | Discard turn-local refusal memory after an explicit review-policy change. Does not grant permission or cancel active approvals. | `value` | — |
| `service.context.control` | 0.8.0 | 1 | Snapshot or restore conversation context. Restore is restricted to interactive controls outside model execution. | `deny`, `value` | — |
| `model.usage` | 0.8.0 | 1 | Per-request usage including auxiliary calls. Provider counts are preferred; estimated=true explicitly marks a fallback used for budgeting. | — | — |
| `service.usage.quota` | 0.8.0 | 1 | Read optional provider-reported account quota; unavailable is explicit, not estimated. | `deny`, `value` | — |
| `context.restored` | 0.8.0 | 1 | Conversation restored from a checkpoint; resets replay and renderer transcript. | — | — |
| `service.checkpoint.control` | 0.8.0 | 1 | List, inspect and restore turn checkpoints through a replaceable provider. | `deny`, `value` | — |
| `service.agent.control` | 0.8.0 | 1 | Manage independent persisted agents and optional Git worktrees; messages run asynchronously with separate budgets. | `deny`, `value` | — |
| `service.model.stream` | 0.8.0 | 1 | Shared streaming provider gateway for agent turns, compaction and plugin model calls. Return an AsyncIterable of provider events. | `deny`, `value` | — |
| `context.prepared` | 0.8.0 | 1 | Final user content after project context and explicit file references have been expanded. | — | — |
| `assistant.metadata` | 0.8.0 | 1 | Provider reasoning continuation metadata for faithful session replay. | — | — |
| `service.session.control` | 0.8.0 | 1 | List, search, name, fork, archive or resume local sessions. Resume requires an interactive host. | `deny`, `value` | — |
| `service.extension.control` | 0.21.0 | 1 | Manage plugin installation and activation from user UI independently of model turns. Busy file mutations wait for explicit application at idle. | `deny`, `value` | — |
| `service.marketplace.control` | 0.21.0 | 1 | List, register, refresh or remove plugin marketplaces from user UI independently of model turns. | `deny`, `value` | — |
| `service.session.store` | 0.8.0 | 1 | Local session storage operations used by interactive session hosts. | `deny`, `value` | — |
| `service.shell.exec` | 0.5.0 | 1 | Core exec tool: run a shell command (session cwd, timeout, env). With background: true it returns immediately with a shell id and keeps running. | `deny`, `value` | — |
| `service.shell.execOutput` | 0.5.0 | 1 | Read a backgrounded shell's buffered output (BashOutput analog). | `deny`, `value` | — |
| `service.shell.execKill` | 0.5.0 | 1 | Terminate a backgrounded shell by id (KillShell analog). | `deny`, `value` | — |
| `service.agent.type` | 0.33.0 | 1 | Read the current revision, model defaults, isolation and effective task background default for an enabled subagent type. Instructions and tool policy are private to Core. | `deny`, `value` | — |
| `service.agent.spawn` | 0.5.0 | 1 | Spawn a subagent with current permissions and plugins, optional named type and revision, request-local reasoning effort and inherited tool restrictions. Host-supported worktree isolation keeps a separate working directory and reports its lease through the optional in-process onWorktree callback. The in-process onProgress callback observes usage and tool metadata, and onActivity observes model steps, tool states and human input states. The optional onTokenBudgetExhausted callback observes a terminal Core token budget failure. Use drainOnAbort for owned attempts that must finish cleanup before cancellation returns. With outputSchema, the result includes validated structuredOutput. Core-resolved. | `deny`, `value` | — |
| `service.agent.task.start` | 0.33.0 | 1 | Admit a session-owned background task and return its handle without waiting for the worker. | `deny`, `value` | — |
| `service.agent.task.control` | 0.33.0 | 1 | List background tasks owned by this session, retrieve one result, or stop one task and drain its work. | `deny`, `value` | — |
| `service.agent.task.continue` | 0.34.0 | 1 | Admit a new background task from an available checkpoint in this session. | `deny`, `value` | — |
| `task.updated` | 0.33.0 | 1 | Session-local background task metadata changed. Retrieve any worker output through the separately scoped status operation. | — | — |
| `service.agent.open` | 0.26.0 | 1 | Explicit user control: create a persisted shared-workspace side conversation, or reopen an existing agent by id, and focus its own message editor. The main turn is unaffected. | `deny`, `value` | — |
| `service.workflow.run` | 0.11.0 | 1 | Replaceable persistent workflow lifecycle. A start can reuse compatible stages from an earlier run. Host permissions remain in each worker. | `deny`, `value` | — |
| `service.workflow.web` | 0.34.0 | 1 | Bind process-local HTTP and AG-UI routes to the active workflow plugin and a host-owned access policy. | `deny`, `value` | — |
| `service.todo.update` | 0.5.0 | 1 | Core todo tool: replace (or read) this Core/dispatcher's task list. | `deny`, `value` | — |
| `service.file.read` | 0.5.0 | 1 | Core read tool: paginated file read with truncation note. | `deny`, `value` | — |
| `service.file.readText` | 0.5.0 | 1 | Internal: raw full-text read (undo pre-image). null when missing. | `deny`, `value` | — |
| `service.file.write` | 0.5.0 | 1 | Create or overwrite a file. Optional expectedHash checks the current bytes before writing. Null requires an absent destination. | `deny`, `value` | — |
| `service.file.edit` | 0.5.0 | 1 | Core edit tool: exact (or whitespace-normalized) text replacement. | `deny`, `value` | — |

## Domains

- **service**: `service.agent.batch`, `service.agent.clear`, `service.agent.compact`, `service.agent.run`, `service.agent.tools`, `service.auth.status`, `service.context.compact`, `service.context.manage`, `service.context.prepare`, `service.session.append`, `service.shell.jobs`, `service.agent.enqueue`, `service.background.jobs`, `service.agent.scheduledPrompt`, `service.scheduled.tasks`, `service.monitor.control`, `service.plan.task`, `service.model.capabilities`, `service.agent.instructions`, `service.agent.finish`, `service.ui.configure`, `service.storage.read`, `service.storage.write`, `service.storage.config`, `service.network.configure`, `service.ui.remove`, `service.ui.inputTarget`, `service.ui.view`, `service.agent.tool`, `service.ui.surface`, `service.fs.read`, `service.fs.write`, `service.exec.run`, `service.model.complete`, `service.auth.login`, `service.ui.ask`, `service.ui.questionnaire`, `service.ui.notify`, `service.telemetry.log`, `service.skills.load`, `service.project.query`, `service.sandbox.run`, `service.workflow.javascript.run`, `service.workflow.javascript.start`, `service.workflow.javascript.templates`, `service.workflow.pluginTemplates`, `service.workflow.turnAllowance`, `service.workspace.readSnapshot`, `service.permission.review`, `service.permission.invalidate`, `service.context.control`, `service.usage.quota`, `service.checkpoint.control`, `service.agent.control`, `service.model.stream`, `service.session.control`, `service.extension.control`, `service.marketplace.control`, `service.session.store`, `service.shell.exec`, `service.shell.execOutput`, `service.shell.execKill`, `service.agent.type`, `service.agent.spawn`, `service.agent.task.start`, `service.agent.task.control`, `service.agent.task.continue`, `service.agent.open`, `service.workflow.run`, `service.workflow.web`, `service.todo.update`, `service.file.read`, `service.file.readText`, `service.file.write`, `service.file.edit`
- **workspace**: `workspace.changed`
- **shell**: `shell.completed`
- **session**: `session.start`, `session.notification`, `session.draft.available`, `session.reload`, `session.end`, `session.compact`
- **command**: `command.invoke`, `command.operation`
- **prompt**: `prompt.submit`, `prompt.expansion.prepare`, `prompt.blocked`, `prompt.compose`, `prompt.steer`, `prompt.queued`
- **skill**: `skill.prompt`
- **tool**: `tool.call`, `tool.prepare`, `tool.operation`, `tool.check`, `tool.describe`, `tool.result`, `tool.batch.result`, `tool.progress`
- **turn**: `turn.start`, `turn.step`, `turn.complete`, `turn.stop.prepare`, `turn.failed`, `turn.failure.observe`, `turn.interrupted`, `turn.usage`
- **agent**: `agent.offer`, `agent.spawn`, `agent.activity`
- **assistant**: `assistant.text`, `assistant.metadata`
- **plan**: `plan.task.create.prepare`, `plan.task.complete.prepare`, `plan.tasks.updated`
- **subagent**: `subagent.start`, `subagent.stop.prepare`, `subagent.complete`
- **context**: `context.compacted`, `context.compacting`, `context.compaction.prepare`, `context.pressure`, `context.restored`, `context.prepared`
- **model**: `model.switch.prepare`, `model.switch.complete`, `model.usage`
- **instructions**: `instructions.loaded`
- **project**: `project.changed`
- **ui**: `ui.visibility`, `ui.reaction`, `ui.render`, `ui.press`, `ui.change`, `ui.focus`, `ui.invalidate`
- **task**: `task.updated`
