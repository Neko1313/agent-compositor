# Architecture map

Compositor separates execution, extension contracts and rendering. Start with
the [package map](reference/packages.md) to locate implementations, then use
this page to follow the active product path.

## Application assembly

`packages/app/src/main.ts` selects terminal, plain, headless or local web mode.
`buildApp` in `packages/app/src/build.ts` resolves configuration and storage,
composes model profiles and policy, loads explicitly enabled extensions and
creates the active `AgentCore`.

```text
Configuration + scoped selections + provider profiles
                         |
                      buildApp
                         |
          AgentCore + services + extensions
                 /                  \
      Headless / AG-UI host          AppUI
                                       |
                              Versioned JSONL protocol
                                       |
                             Ink renderer
```

`packages/core` contains the active multi-turn engine. `packages/agent` is a
historical reference loop and pane demo. `packages/plugins` is a compatibility
facade over the shared `packages/loader` implementation.

## An agent turn

A submitted prompt flows through `prompt.submit`, input preparation, effective
tool selection and instruction composition. `service.agent.run` selects the
turn strategy. The default strategy streams the model, executes tool batches
through policy, manages context pressure and checks whether the task can finish.

Tools use `tool.call`, `tool.check` and service contracts. Model transport, tool
scheduling, context preparation, compaction and journal writes have replacement
services. [Core customization](core-customization.md) documents selection and
the capabilities a replacement strategy receives.

### HTTP turn adapter

`createAgentTurnHandler({resolveCore})` from `@agent-compositor/core` adapts
a host-owned conversation to standard `Request` and `Response` objects. The
host authenticates the caller and selects the conversation in `resolveCore`.
The handler accepts a JSON POST with a nonempty `text` field (up to 64 KiB of
request body) and streams NDJSON records with a common `turnId`. The records
carry assistant text and the owned turn's status.

`AgentCore.tryRunTurn` reserves an idle conversation without queueing the
input or invoking an immediate command. A busy or unavailable conversation
returns HTTP 409. Aborting the request or cancelling its response stream stops
only its owned turn. Provider credentials, tools and permission policy stay in
the host.

To enable tool approvals and questions, create a
`createAgentWebInteractions({previewApproval})` broker, spread its `callbacks`
into the Core options, and pass the broker as `interactions` to the handler.
The host's preview function selects what effective call details the client can
review. Returning no preview declines the approval. The broker routes tool
requests from the browser-owned turn and its foreground subagents, as well as
attachment reads requested during the turn's prompt preparation.

The stream delivers `interaction.request` with a `requestId` and the approval
or question payload, and `interaction.closed` when the prompt is settled.
Send a JSON POST to the same endpoint with `type: "interaction.response"`,
the `turnId`, the `requestId`, and an `answer`. Use a boolean for a one-time
approval decision, `{answers: [{id, selected, text?}]}` for questions, or
`null` to dismiss the request. The handler authorizes each POST through the
same resolver. Acceptance returns 204, invalid answers return 400, and
unavailable requests return 409. Interaction responses allow up to 320 KiB
for multibyte questionnaire answers. Unanswered requests close with the turn.

### Configured AG-UI host

`compositor --serve --cwd /path/to/project` opens the normal application
through AG-UI. The server owns one Core and calls the same `buildApp` entry
point as the other interfaces. `--continue` and `--resume ID` select an
existing project conversation. The client restores visible user and assistant
messages and then uses the official same-origin `HttpAgent` for new turns.
Release binaries embed the browser assets.

The terminal prints the loopback URL with an access fragment. The browser
verifies it with the same origin and keeps it in the tab's session storage.
The host checks the request host and origin and requires the bearer token for
conversation and workflow requests. One web process owns one browser principal.

When the configured Workflows plugin is active, `service.workflow.web` binds
its own HTTP handlers and AG-UI state stream to that principal. The host
supplies the Core and authorization callbacks. The plugin retains its run
registry and template storage. The browser can inspect runs and their worker
requests, while the ordinary workflow tool path authorizes launches and
worker actions. Embedders can start this host from
`startConfiguredAgUiHost` in `@agent-compositor/app`.

For **Start template**, the configured host accepts a named JavaScript template
as a user action. The AG-UI request uses `messages: []` and
`forwardedProps.compositor.action` with `type: "workflow.startTemplate"`,
`name`, `scope`, and optional `args`, `dependencies`, or `resumeFromRunId`.
The host selects `workflow_run`. Core reserves an isolated user tool operation
with the ordinary permission policy. The same native approval and receipt
flow applies, and the successful `RUN_FINISHED.result.action` carries the
run ID. The browser selects that run in Workflows. The configured host returns
HTTP 422 with a specific error code for actions restricted by the
[named-only JavaScript setting](../plugins/workflows/README.md#javascript-workflows).

An embedder can enable this transport with `resolveUserAction` on
`createAgentAgUiHandler` in authenticated native resume mode. The resolver
chooses the tool, arguments, and optional result projection. The Core's user
operation owns the approval, cancellation, and tool accounting.

### AG-UI and the browser example

`createAgentAgUiHandler({resolveCore, interactions})` uses the same admission and
ownership rules for [AG-UI 1.0 HTTP and SSE](https://docs.ag-ui.com/spec/1.0/basic/transports/http-sse).
The resolver authorizes the caller and selects the host-owned thread from the
request's `threadId`. The handler uses the latest text user message and the
Core's own conversation history. The host controls context, state and the
available tools. The server reports run lifecycle and assistant text as
standard AG-UI events.

Set `interruptMode: 'resume'` for standard
[AG-UI interrupts and resume](https://docs.ag-ui.com/spec/1.0/basic/patterns/interrupt-resume).
An approval or question ends the SSE run with one interrupt. To answer it,
POST a new run ID on the same thread with a `resume` entry carrying the
interrupt ID and the decision. The handler validates the answer and continues
the original Core turn in a fresh SSE segment. It holds interrupted Core
turns in the current process for up to five minutes by default. Adjust the
wait through `interruptTimeoutMs`. Hosts using the in-stream interaction
response endpoint can use the default `custom` mode with Compositor
`CUSTOM` events.

To review long tool arguments in native resume mode, configure
`approvalDocumentPath` and `resolveApprovalOwner` on the AG-UI handler. The
owner callback derives a stable identity from the authenticated request. The
same identity must own the turn, fetch its document and resume it. Keep the
document route behind the same origin and authorization rules as the run
endpoint. The broker's `previewApproval` callback can return
`{preview, document}` with a short caption and a UTF-8 text snapshot. Each
document can be up to 1 MiB, with a total of 4 MiB of documents per turn.

The interrupt includes `metadata.compositor.document` with the byte length
and SHA-256. POST `{threadId, runId, interruptId}` to the configured document
path using the paused run's ID. The response has the snapshot and an
`X-Compositor-Approval-Receipt` header. Verify the length and digest before
displaying the complete snapshot. Resume with `{approved: true, receipt}` as
the answer. The receipt belongs to the paused run, and a supplied `parentRunId`
must match that run. A negative or cancelled answer requires no document fetch.
The pending snapshot expires with the interrupt. Short string previews continue
to use boolean answers.

The native owner resolver can also authorize input from workflow workers
after the starting chat turn finishes. The workflow plugin captures the owner
before it enters its background context. Core binds a private capability to
each active attempt and its worker lifetime. Normal worker permissions and
the host's approval preview selector continue to apply.

The Workflows panel lists pending worker requests and submits responses through
authorized controls. A new Main chat turn can run while worker requests are pending.
When a host authorizes an HTTP resume, wrap its control call in
`core.withBackgroundHumanOwner(interactions.backgroundOwner(core, principal), control)`
to bind the new attempt to the authenticated owner. Pending questions,
approvals and receipts live in memory for the active attempt.

Run `npm ci` and `bun examples/web-host.ts` from the repository root, then
open `http://127.0.0.1:4717/`. The example uses `HttpAgent` from `@ag-ui/client`
to stream chat over `POST /ag-ui` and continue approvals or questions across
run segments. The server builds and serves the browser SDK on the same origin.
[AG-UI TypeScript client](https://docs.ag-ui.com/sdk/js/client/http-agent).

Open **Workflows** in the header to inspect a run. The panel has its own
read-only AG-UI run at `POST /ag-ui/workflows`.
It receives `STATE_SNAPSHOT` events for the run list, the selected run, and its
authorized worker requests. Each connection starts with a fresh snapshot and
reopens after its 30-second segment ends. The panel stays connected across chat
turns. The host invalidates the snapshot when the workflow engine changes or
when `interactions.subscribeBackgroundInteractions(core, principal, runId, listener)`
reports a change for the selected run. Buttons for pause, resume, stop, retry,
template actions, and answers use the authorized workflows HTTP routes.
The Ink application shares the same plugin service and journal format.

The configured host also exposes ordinary session-owned background tasks.
`GET /ag-ui/tasks` returns `{tasks}` with task IDs, labels and states.
`GET /ag-ui/tasks/:id` returns `{task}` for one task, including its output,
error or token usage when recorded. Discovery advertises this endpoint through
`features.backgroundTaskDetails`. The list contains summaries only.
An available checkpoint is advertised as `resumable: true` on a task summary.
Hosts with `features.backgroundTaskContinue` accept an authenticated native
AG-UI user action in `forwardedProps.compositor.action` with `{type:"task.continue", id, prompt}`
and an optional `description`. The action runs the ordinary `task` tool in
the AG-UI approval channel and projects the new task's summary in the result.
`POST /ag-ui/tasks/:id/stop` takes an empty body and returns `{task}` after
cleanup. These endpoints use the current loopback bearer and origin. The
browser polls while any task is active. Worker output is available to the
session through `task_control`, and the model uses ordinary tool permissions
for any action it takes after a task completes. On `--continue` or `--resume`,
both frontends list the saved task history from that session's journal.

Background tasks started by the authenticated AG-UI turn can ask questions and
request permission. The Tasks list includes a pending request count. The web
client loads the selected task's requests from `GET /ag-ui/tasks/:id/interactions`.
It responds through `POST /ag-ui/tasks/:id/interactions/:requestId/answer` with
`{answer}`. The companion `/document` POST serves the review snapshot with its
receipt. The task owns these requests until it settles or is stopped. They use
the same answer validation and document checks as workflow requests.

Ink binds a local request channel to the active session. It retains a worker's
request until `/tasks review <id>` opens the existing question, approval or
form dialog. Approval details include the proposed arguments or the tool's
review document. Stopping the task or leaving the session invalidates its
pending requests.

Send `Run a JavaScript workflow` to try a foreground JavaScript script with
AG-UI approval. The workflow plugin runs permission-gated workers that submit
validated JSON results. The browser and CLI share the same runtime. A rerun can
replay completed worker results after the web host restarts with persistent
project state. [JavaScript workflows](../plugins/workflows/README.md#javascript-workflows).

Use **Try background JavaScript** to approve a script that returns
a run ID while it works. The Workflows panel shows discovered workers, lets you
pause or stop the run and displays its JSON result and logs. Start a new host
with the same project state and resume a paused run to replay recorded results
under the same ID. Browser controls operate on that saved run. New JavaScript
source enters through the AG-UI chat tool approval.

Choose **Save as template** on a JavaScript run to store its approved script in
project or user scope. The template appears in the saved list and can be
launched with new input after source review.

Select **javascript-review · project · JavaScript** under saved templates and
choose **Open in chat** to compose a named workflow request. The chat accepts
JSON arguments, displays the resolved script for approval, and tracks the run
in Workflows.
Select **javascript-long-review** to try a longer source. The browser fetches
the complete snapshot when the approval is pending and shows it in a
scrollable review area before enabling approval.

To try a revision, run **javascript-revision-base**, select the completed run
and choose **javascript-revision** under saved templates. Check **Reuse results
from the selected run** and open the request in chat. After approval the
Workflows panel shows the source ID, new run ID and inherited worker count.

Choose **javascript-worker-input** under saved templates for a worker question
and an approval after the chat finishes. Select the new run to answer them in
Workflows.
Choose **javascript-live-progress** to see phases and log entries while the
first worker waits on a question. Answer it to see the next phase appear, then
review the second worker's approval to finish the run.

Choose **javascript-worker-options** to compare two workers in the same run.
Their details show their configured profiles and effort levels. The result
records the local provider's observed settings and the availability of the
note tool for each worker.

Choose **javascript-worker-telemetry** to open a worker waiting on a note
approval. Select the worker to see the current tool and usage. After approval,
its details display the final usage and last tool result.

Choose **javascript-worker-actions** to retry **Collect scope** while
**Record note** is also waiting for approval. Retry creates a fresh question
for the new attempt. Skip **Record note** to settle that branch as `null`,
then answer the replacement question. Open **Attempt history** on
**Collect scope** to compare its first and second attempts. The panel fetches
the selected worker's activity through the authorized workflow routes.

Choose **javascript-worker-worktree** to start two workers in separate Git
checkouts from the demo's fixture repository. Approve the evidence write and
inspect both workers. The baseline checkout is removed and the evidence
checkout and branch are retained for review.

Choose **javascript-worker-types** to run two configured roles in parallel.
The result shows the model profile, reasoning effort, and tools observed by
each worker. Their roles and settings also appear in worker details.

Choose **javascript-parent-review** and select **javascript-child-review** as
its JavaScript dependency. With `{"items":["tests","docs"]}` as input, the
parent calls the child twice and collects two reports. The approval includes
both scripts. Each child invocation appears as a group in Workflows.

To deploy the bundled example, copy `examples/web/` beside the bundled host and
build `examples/web/ag-ui-client.js` with `bun build --target=browser --minify`.
Save that output as `web/ag-ui-client.bundle.js` beside the bundled host to
serve the SDK from the deployment artifact.

The example uses a temporary workspace by default. Set
`COMPOSITOR_WEB_STATE=/absolute/path/to/demo-state` to retain the workflow
journals and templates across restarts. The directory contains separate
`project` and `home` directories. Set `COMPOSITOR_WEB_PORT=0` for an
available port. The conversation and demo notes live in memory.
[Bun loopback example](../examples/web-host.ts).

The [workflows HTTP adapter](../plugins/workflows/README.md#http-integration)
lets a host authorize workflow operations independently of its chat routes and
bind those operations to the selected project.

## Events and extensions

The Zod event catalog defines inputs, response forms, aliases and versions.
The runtime dispatches onion handler chains ordered by tier and priority. Hooks
can pass through, await a downstream result, transform an event, answer it or
deny an operation. Runtime budgets and lifecycle signals bound cooperative
asynchronous work. User management actions in the TUI travel through `ui.press`
and `ui.change`, independently of the model prompt queue and tool turn. The
built-in managers use replaceable `service.extension.control` and
`service.marketplace.control` chains for explicit user operations, keeping model
history and foreground cancellation intact. Plugin file changes requested while
busy are staged until explicit application at idle; plugin reload remains a
composition boundary.

Immediate manifest commands use the separate `command.invoke` path in both the
TUI and headless core. Only the loaded owner handles an explicit user command;
it can notify, call guarded tools or open a view. Command operations have their
own lifetime, cancellation and auxiliary usage accounting. Their start/settlement
events do not rewrite the running model's task or insert a queued prompt. See
the [command contract](plugin-standard.md#immediate-user-commands).

The `$` API exposes host services through these contracts. Private controller
requests carry editor and dialog state only to the selected implementation.
They are not broadcast as ordinary event payloads.

The loader validates metadata before importing active code. Filesystem packages
remain inactive until explicit user or project selection. A composite package
owns all of its hooks, tools, skills, UI and MCP declarations through reload,
disable and removal. See [the plugin standard](plugin-standard.md).

## UI and tiling

The tiling manager owns the window tree, resolved geometry, workspace membership,
focus routing and drag/resize. Decorations and contents can be replaced within
those rectangles. Editor, approval, question, form, placement and history
controllers have selected implementations with input, rendering, state and
teardown contracts.

The host projects the saved tree into readable child rectangles. A split retains
both children when each can receive at least 24 columns and 6 rows. Insufficient
space collapses the displayed split towards the focused branch while preserving
the saved tree and proportions. Pointer hit testing follows the projected
rectangles. Main conversation copies share one session and editor, with
individual transcript scroll positions.

Core human callbacks carry a private, immutable producer context generated by the
actual Core: instance and root lifetime, originating host, inert agent/parent
labels and host-generated tool invocation identity. Provider call IDs are
descriptive only. Captured delegated UI authority is separate from this lineage;
explicit background/detached work cannot borrow a later ambient UI operation.
The context never enters catalog payloads, controller factory data or public
render props. Direct immediate-command spawning resolves the normal effective
tool composition before constructing the child; already-resolved empty tool
compositions remain empty.

Ink routes questions and approvals to the input dock, using the controller
registry of the Core that produced the request. `BuiltApp.bindHumanRequests`
commits the active UI channels for managed agents. Managed shutdown closes the
producing Core before waiting for a turn blocked on input. Private forms and
selected controllers retain their own state and disposal paths.

Portable plugin views may include a catalog 0.27 semantic table: labeled columns,
stable rows, ordinary actions and expandable details. Producers own expansion and
filter state and republish when data changes. AppUI chooses aligned or stacked
rows for the viewport; the core retains a labeled text fallback. The contract
does not depend on Ink or grant a plugin permission to execute frontend code.
Catalog 0.28 adds semantic tabs with producer-owned selection and ordinary action
IDs. AppUI resolves wrapped tab geometry, cell hit ranges and keyboard navigation;
plugins do not need to manufacture padded strings or terminal coordinates.

`AppUI` sends protocol frames to `renderer-ink`; input returns through that same
protocol. The renderer draws and translates input. It does not own agent state
or execute extension modules. [UI controller contracts](ui-controllers.md) and
[appearance hooks](ui-theming.md) describe the two extension mechanisms.

Appearance and public render hooks run in AppUI. The host validates the
contribution or view and renders the resulting cells. The renderer receives
neither the plugin's implementation nor its private controller data. See
[appearance and view plugins](ui-theming.md) for defaults, publication precedence
and invalidation.

Streaming text updates are composed on a 16 ms timer instead of rebuilding the
Markdown transcript for every provider delta. Stable Markdown blocks reuse
their styled rows as an assistant response grows. The formatter reparses the
whole response after text rewrites or when reference definitions could change
earlier links. The catalog's `assistant.text`
precursor is still available to plugins; the UI consumes the subsequent rewritten
text notification. Stream-only redraws update the visible conversation panes
using the last layout. Input and lifecycle changes draw the frame immediately
and flush pending text, including turn completion. The console composes only the transcript blocks
needed for the conversation viewport. Ink memoizes surface rows against their
grid revisions and enables incremental terminal output. The in-process host
delivers queued messages in order and Ink notifies React once after applying a
batch. The wire format remains usable with individual messages.
The pinned Ink build reuses parsed ANSI text across frames in a bounded cache
per render root. Layout, clipping, and cursor placement are computed from the
current frame. The patch is applied by the workspace's npm install lifecycle
and included in the compiled CLI.
The incremental writer skips runs of unchanged rows with one cursor movement.
Within equal-width ASCII rows with supported SGR styles, it compares cells and
uses changed spans when they are shorter to transmit. Wide graphemes, unknown
controls, and lines reaching the right margin use Ink's original line update.
AppUI reuses painted cells for stable rows at the same pane width and theme.
If a text-only surface has the same cell rows, AppUI skips its render message
while keeping current mouse hit targets. Fresh connections and viewport
changes repaint the affected surfaces.
The renderer compares layout and cell fields directly. A native raster reserves
its cell rectangle during comparison, and the state copies only changed rows.
Native composer images reserve their cell rectangle without also decoding a
portable text-art copy or serializing the RGBA payload into an unused input-view
cache key. The portable image path remains available to its other consumers.
The interactive alternate screen disables terminal autowrap to keep glyph-width
differences from scrolling the entire layout. Autowrap is restored for external
editors and terminal cleanup. Unicode shaping remains terminal-dependent.
Resize clearing is included in synchronized output before Ink clears its previous
frame, avoiding a blank intermediate paint on terminals supporting DEC 2026.
See the [performance bench](../tools/visual/README.md#render-performance) for
observed input/hover latency, output volume and terminal-state comparisons.

## Persistence and independent work

The default store journals conversations in project-scoped private storage.
Configured journal failures stop further execution and are surfaced live; a
terminal success requires a write acknowledgement. Replay closes unfinished
tool exchanges with explicit unknown-outcome results without repeating effects.
The session repository contract replaces history, journaling, search and resume
together. Settings and window metadata have separate storage services.

Headless process signals close the application before its final result. Core and
application close calls join the same teardown, including managed agents,
foreground shells and retained SDK processes. Caller cancellation can end a
long lifecycle hook; a journal failure separately revokes further effects.
Terminal outcome observation has a bounded grace with revoked caller authority,
while its original journal/UI record remains host-owned. See
[cancellation and cleanup contracts](core-customization.md#middleware-ordering-and-extension-events).

Task children and independent agents have separate execution contexts.
Independent agents can also use Git worktrees. Their Saved activity views read
explicit snapshots from each child app's session repository router, so custom
backends and worktree scopes match execution. Filtering, paging and expandable
records stay in the host UI; inspecting journal data does not mutate model context
or invoke a provider. Closing a view invalidates pending reads. Workflow stages coordinate
bounded workers through a persistent dependency graph. Multiple views of one
conversation do not create additional agents.

Background shells are owned by their originating core. The host reports process
completion and provides a bounded follow-up queue; the optional
[background-jobs plugin](../plugins/background-jobs/README.md) chooses wake or
notification delivery. Waiting does not keep a model stream open. Commands and
output retain normal shell permissions, and closing the core drains its workers.

## Boundaries to preserve

- Standard host-mediated tool calls retain policy, workspace checks and accounting.
- Explicitly selected missing implementations report errors rather than silently changing providers.
- Reload disposes owned callbacks, processes and controllers and restores supported state.
- Trusted JavaScript runs in-process. Runtime guards and Monty Python execution are not OS isolation for arbitrary shell or native plugin code.
- Generated references describe the current sources; historical design proposals remain labeled as history.

Journal writes use detached JSON snapshots before dispatching
`service.session.append`. Live execution payloads remain available to hooks,
while local and custom repositories receive the same serializable record shape.
Serialization failures stop effect admission just like storage failures.
