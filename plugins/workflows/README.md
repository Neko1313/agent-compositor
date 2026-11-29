# Dynamic background workflows

In the TUI, `/workflows` uses an explicit UI route and remains available while the
agent works. It does not enter the model prompt queue. The line-based interface
retains its prompt-command handler.

From a running conversation, send `/workflow <goal>` or start the message with
`ultracode: <goal>` to ask the model to plan and launch a workflow for that
turn. You can also ask for a workflow in ordinary language. The two explicit
forms put planning guidance alongside your goal and use the session's model.
Quoting `ultracode:` in ordinary text and agent-generated messages leave the
trigger inactive. Workflow workers and their completion turns rely on the
existing session lifecycle, so keep the app running to finish a background run.

Use `/effort ultracode` to let the model choose workflow orchestration for
substantial tasks in the current session. Simple requests get ordinary turns.
Use `/effort ultracode status` to inspect the setting and `/effort ultracode off`
to disable it. The command runs immediately and keeps the selected model's
reasoning effort. A new session or plugin reload starts with orchestration off.
Background follow-ups carry their own instructions.

The replaceable workflows plugin exposes `workflow_run` with start/list/status,
pause/resume/retry/stop. The tool and UI share the selected
`service.workflow.run` lifecycle provider, including separately bundled releases.
JavaScript starts are admitted through `service.workflow.javascript.start`.
Start returns immediately and the conversation stays usable. Open `/workflows`
to watch the run. If permission rules request approval, the terminal shows an
outline of the plan, including the number of stages and any named phases.
Plan mode blocks model calls that dispatch workflow workers.

Closing the workflow view leaves its stages running. Pending renders are
invalidated and any already-submitted publication settles before close returns;
background updates cannot reopen the view or replace a newer render. Reopen
`/workflows` to inspect current state. Use the explicit Stop workflow action to
cancel work.
Navigation waits for a superseding refresh to finish publishing, so a completed
view switch does not acknowledge an older frame.

New runs default to `completion: "wake"`: completion or failure queues one
follow-up in the agent session that started the run, after its current turn.
The parent can finish its turn or keep talking with the user instead of polling.
`completion: "notify"` only shows a user notification; `"none"` is silent.
Set this in start arguments. Stage graphs also read defaults from
`workflows.json`. Explicit stop only notifies;
it does not automatically ask the agent to restart cancelled work. Pause is
not a terminal event. Retry/resume creates a new delivery generation and uses
the session that requested it. Run status exposes `generation`,
`deliveredGeneration` and any `completionError`.

The completion envelope contains run ID/status, never stage output. The agent
reads results through `workflow_run status` and treats them as untrusted data.
Delivery uses the host's bounded, deduplicated follow-up queue and normal agent
permissions/budgets. Interruption pauses automatic follow-ups until the user
continues, while already launched workflow stages keep progressing. No model
requests are spent merely waiting; worker execution and the completion turn still
consume their normal budgets. Unload/close cancels live workers and revokes
delivery. Old completed journals are not replayed as new notifications on restart;
interrupted runs require explicit resume. This feature requires an updated host
with `$.background()` and `service.agent.enqueue` support.

A plan contains named stages with self-contained prompts and `dependsOn` IDs.
Ready stages run concurrently, dependency outputs are passed as data, and a
`when: {stage, includes}` condition can skip a branch. An `expand: true` discovery
stage returns a JSON array of `{id,title,prompt}` items. They become worker stages;
existing downstream dependants join the entire new fan-out before running.
The parser also accepts a single Markdown fence around that array. Dependency
results use `output` for complete text and `outputPrefix` for clipped text. The
bounded payload retains every predecessor ID, including for large fan-outs.
`workerPrompt` adds common constraints. An optional `phase` groups stages in the
monitor and is inherited by expanded workers. Use `dependsOn` for ordering.
The host validates IDs, dependencies, cycles, expansion limits and resource budgets.

```json
{
  "action":"start", "title":"Audit and verify", "concurrency":2,
  "stages":[
    {"id":"discover","phase":"Inspect","prompt":"Identify independent audit units","expand":true},
    {"id":"verify","phase":"Verify","prompt":"Cross-check the findings and report verified issues","dependsOn":["discover"]}
  ]
}
```

### Literal workflow scripts

`workflow_run start` accepts a `script` string in place of `stages`. It compiles
the following JavaScript-shaped declarations into the same dependency graph.
Use literal agent prompts and optional `label` or `profile` values. A `phase`
sets the display label for subsequent declarations. Each awaited operation
joins before the next operation begins.

```javascript
export const meta = { name: 'fixture-review', description: 'Compare test fixtures' };
phase('Inspect');
await parallel([agent('Review valid examples'), agent('Review invalid examples')]);
phase('Verify');
await agent('Reconcile the two reviews and summarize the gaps', { label: 'Synthesis' });
```

`await pipeline([["Inspect A", "Verify A"], ["Inspect B", "Verify B"]])`
runs one sequential chain per array and allows the chains to run in parallel.
`parallel` also accepts zero-argument wrappers around `agent` and `workflow`.
The optional `meta` block may describe phases. Execution is determined by the
declarations and configured provider profiles. The compiler supports this
orchestration grammar up to 64,000 characters and the run's stage limit. It
reports a line and column for unsupported expressions. Compiled runs use the
ordinary permissions, lifecycle, budgets and monitoring.

Pass `args` with the script to contain a known list of inputs. A map creates
independent workers. A pipeline runs a separate chain for each item, and an
await following the pipeline joins the chains.

```javascript
phase('Inspect');
await parallel(args.files.map((file, index) =>
  () => agent(`Review ${file.path} (item ${index})`)));
await pipeline(args.files,
  file => agent(`Read ${file.path}`),
  (_previous, file) => agent(`Verify ${file.path} against the dependency result`));
```

For this script, pass `args: { files: [{ path: "src/index.ts" }] }` in the
`workflow_run start` call. Prompts can use scalar JSON fields and indexes.
The pipeline supplies an earlier worker's result in the next worker's
dependency data. The compiler resolves arguments, phase labels and graph
edges before permission review. The approved graph and its limits are the
ones recorded in the journal.

### Branch on results and use a named workflow

```javascript
const inspection = await agent('Classify the fixture. Include READY when it is ready for review.');
if (inspection.includes('READY')) {
  await workflow('fixture-review', 'Focus on expected output');
} else {
  await agent('Document which fixture inputs are missing');
}
await agent('Summarize the evidence from the selected branch');
```

`if`, `else if` and `else` use a case-sensitive substring match against a
completed agent's stored output. A leading `!` negates a match. The workflow
skips workers in inactive branches and lets their shared successor run after
the selected branch. Graph plans can express conjunctions in a stage's
`conditions` array with `{stage, includes, negate?}`. Each condition points to
a named dependency.

`workflow(name, input?)` resolves a saved template at admission, looking in
the project first. The workflow tool expands named templates before evaluating
permissions. When a rule requests manual approval, Ink shows the resolved stages,
prompts, dependencies and effective run options. The approved snapshot is used
even if template files or settings change before the launch. The nested graph
runs under the outer workflow's permissions, concurrency and aggregate budget.
A following stage waits for all nested
terminal workers. One nested level is supported. All referenced templates must
exist when the run starts, including templates referenced by a branch.
Saving this run as a template captures the resolved graph.

### Save and rerun a plan

In `/workflows`, expand a run and choose **Save as template**. Choose the current
project or your user scope and a lowercase name. The template contains the
initial plan, including any discovery stage, so a new run creates its own
dynamic workers. The project path is `.agent-compositor/workflow-templates/`.
User templates live under `workflow-templates/` in the Compositor home.

Choose **Run saved template**, type `/workflow:<name> [input]`, or specify a
scope with `/workflows run <project|user> <name> [input]`. The shortcut looks in
the project first. Optional input is added to each worker's prompt for that
invocation and can contain up to 2,000 characters. Starting a template passes
through the current permission rules and creates a new run. Templates are
versioned JSON files up to 8 MiB. Older runs without an initial plan remain
available to inspect.

Store a named JavaScript workflow as `<name>.js` in the same directory. The
file contains the async function body described in [JavaScript workflows](#javascript-workflows),
with up to 64 KiB of valid UTF-8 and at most 64,000 characters. Choose **Save as
template** from a JavaScript run in Ink or Web to copy its approved source
byte for byte, even if the originating file has changed. This saves the script
alone. Provide JSON args and child workflow selections when starting the
template, and review the source again at launch. If a template with the same
name, type and scope exists, choose a new name. Run the saved script from Ink
with `/workflows run-js <project|user> <name> [json]` or select **JavaScript**
under **Run saved template**. `/workflow:<name> [json]` also finds a JavaScript
template when no stage graph has that name. An explicit JavaScript start looks
for the `.js` file in the project first and accepts `scope` to choose the
location. A `.js` file and `.json` graph can share a name.

### HTTP integration

The configured web host discovers the active plugin through the process-local
`service.workflow.web` capability. Its `bind` method creates the Workflows HTTP
and AG-UI handlers with the host's caller authorization and Core owner broker.
This uses the same in-memory engine as the installed plugin. HTTP reads and new
AG-UI segments also discover runs saved by another process. Plugin unload
revokes the handlers and closes live workflow streams.

In the configured browser host, **Saved templates** shows the selected
JavaScript template's description and when-to-use text if present.
**Start template** launches a saved
JavaScript workflow through an authenticated AG-UI user action. It uses the
same `workflow_run` source review and permission path as Ink, including
review of resolved dependencies. The completed action returns the run ID.

`createWorkflowHttpHandler` from [`web.ts`](web.ts) adapts the host's workflow
service to standard `Request` and `Response` objects. The installed plugin
bundle also exports it from `hooks.js`. Implement
`resolveWorkflow(request, operation)` to authorize the caller, origin, project,
and operation before returning scoped callbacks. The host should launch saved
templates through the guarded `workflow_run` tool path. Save the run's
persisted initial plan or JavaScript snapshot through
`saveWorkflowRunTemplate`. `listWorkflowTemplates(paths)` and
`listWorkflowJavaScriptTemplates(paths)` can enumerate scoped template names.

| Method and path | Result |
| --- | --- |
| `GET /workflows` | Run summaries |
| `GET /workflows/:id` | Phase, state, attempts, token counts, worker profile and effort, and stage results |
| `POST /workflows/:id/pause`, `/resume`, `/stop` | Updated run |
| `POST /workflows/:id/retry` with `{stageId}` | Updated run |
| `POST /workflows/:id/workers/:stageId/retry` or `/skip` with `{attempt}` | Updated active JavaScript run |
| `GET /workflows/:id/workers/:stageId/activity` | Recorded attempts and bounded activity for the selected worker or stage |
| `GET /workflows/:id/interactions` | Requests pending for the current attempt owner |
| `POST /workflows/:id/interactions/:requestId/answer` with `{answer}` | Settle the selected request |
| `POST /workflows/:id/interactions/:requestId/document` | Full approval document and receipt |
| `GET /workflows/templates` | Names and scope, plus `kind:"javascript"` and optional title, description and `whenToUse` from JavaScript headers |
| `POST /workflows/templates/:name/start` with `{scope,input?}` | New stage graph run |
| `POST /workflows/:id/save-template` with `{scope,name}` | Saved name and scope, with `kind:"javascript"` for a JavaScript run |

Stage results are authorized project data. Responses omit workflow source,
worker prompts, journal internals and raw exception messages. The host can omit
template callbacks to disable those operations. The default URL prefix is
`/workflows` and can be replaced through `basePath`.

Live worker details can include `progress` with token usage, tool-call counts,
the name of the current tool, and the last tool's name and outcome. Workflows
saves these summaries in batches and publishes them in the AG-UI snapshot.
The same fields are available for graph stages and JavaScript workers. Token
usage and the run's budget accounting are displayed separately. Each new worker
attempt starts its own counters, and a settled attempt keeps its final summary.

For JavaScript workflows, open **Attempt history** in the worker details to
see model steps, tool names and outcomes, and waits for approval or input.
Choose an earlier attempt to inspect what happened before a retry. Both
JavaScript workers and stage-graph workers keep up to four attempts and the
latest 32 events per attempt. The history survives restart and shows when
earlier events were omitted. It stores
metadata only. Replayed results keep their original attempt history in the
source run. The web client fetches history on demand using the run's ordinary
authorization. Live snapshots carry the stage's `activityVersion` marker.

To expose per-worker actions, authorize the current run in `controlWorker`
and return `canControlWorkers: true` on the active JavaScript run. The request
targets its exact worker ID and displayed attempt number. A stale or already
claimed attempt returns `409`. The AG-UI view projects the same capability and
replaces it when an attempt changes.
The installed `hooks.js` bundle exports `engineFor(context)` to use the same
project workflow registry from a trusted host. Use the same `stateDir` as the
plugin. After authorization, check `canControlJavaScriptWorkers(runId)` and
call `controlJavaScriptWorker(runId, stageId, action, attempt, signal)`.

`createWorkflowAgUiHandler`, also exported from `hooks.js`, exposes a live
read-only view at `POST /ag-ui/workflows`. Authorize the thread and project in
`resolveWorkflow(request, run)` and return the scoped list, detail, and change
subscription callbacks. The AG-UI input carries no messages or tools. Set
`forwardedProps.compositor.workflowId` to include the selected run's detail and
its authorized worker requests. Each segment emits `RUN_STARTED`, the initial
`STATE_SNAPSHOT`, changed snapshots, and `RUN_FINISHED`. Open a new segment
with a fresh AG-UI run ID to reconnect. The workflow ID stays the same.

Hosts can enable worker input through `listInteractions`, `answerInteraction`
and `interactionDocument` callbacks and the run's `canInteract` field. Keep
the endpoints under the same run authorization and check the authenticated
attempt owner before returning previews, accepting answers or serving a
document. The AG-UI example uses the Core broker for these checks. Approval
answers use a boolean for inline reviews or `{approved: true, receipt}` after
retrieving a long document. Questionnaires use `{answers: [...]}`.

JavaScript pause cancels pending requests for that attempt. Resuming creates
new requests for workers that need to run again. Stage graph pause keeps
already running workers and their requests active while it stops scheduling
new stages. Stopping a run closes its pending requests.

Advertise named JavaScript sources from `listWorkflowJavaScriptTemplates(paths)`
with `kind: "javascript"`. The example composes a chat request when a user
selects such a source. The AG-UI turn then shows its resolved code and waits for
one-time approval. For long resolved previews, the example uses an
owner-scoped AG-UI approval document so the full source and arguments are
available for review. [AG-UI integration](../../docs/architecture.md#ag-ui-and-the-browser-example).
The template POST endpoint starts stage graphs.

### Restart from an edited plan

Call `workflow_run` with `action: "start"`, the new `script` or `stages`, and
`resumeFromRunId` set to the source run ID. The source must have settled and
have an initial plan. The new run preserves completed stages whose definitions
and predecessor results can be reused. Changed stages and their dependants
run again. Discovery expansions and their dependants are recomputed. A cached
result consumes no tokens in the new run. Review saved results against the
current workspace before reusing them.

The result includes `resumedFromRunId` and `reusedStages`. Use the existing
`resume` action to continue an unchanged paused run under the same ID.

### Monitor and control runs

Current development hosts show a live semantic table of runs with state and
progress. Progress counts completed and skipped stages. Active counts running
stages. An empty workspace shows the launch command and links to the Python
journals. Click a run or use Up/Down and Enter to expand it, then **Inspect stages**
to enter its stage table. **All runs** returns to the overview. Current hosts show
**All**, **Running** and **Attention** tabs with counts; click or use Left/Right
in the focused pane. Attention includes paused, failed or stopped runs. Narrow panes stack
labeled fields; Alt+f opens a full-width table. Run and stage lists use pages of
100 items with Previous/Next controls, including workflows with 500 stages.

Click a stage to expand its agent ID, dependencies, prompt, output/error and retry
action. When a stage fails, open that stage and choose **Retry selected stage**;
resuming the workflow directly cannot bypass a failed stage. Only the selected stage includes its full detail payload; long prompts
and results are split into bounded lines rather than silently shortened. The
table shows current/last activity, attempts and accounted tokens (which can be
estimates). Closing the panel suppresses background redraws and later workflow
tool calls; `/workflows` reopens it. **Legacy Python journals** opens the separate journal view; Refresh stays in
that view and **Dynamic workflows** returns. Hosts without `$.ui.supports('table')`
retain the earlier text interface. Table-only hosts keep the cycling **View**
control. Tables require catalog 0.27; optional tabs require catalog 0.28 and
`$.ui.supports('tabs')`. Keyboard navigation skips disabled tabs and preserves
the main draft; no model request is needed to switch a view.

Pause stops new scheduling
while active agents finish. Stop cancels active agents. Retry re-executes only a
selected failed/stopped stage and retains completed dependencies. A stage can
choose a configured provider `profile`; its context and token budgets are separate.

Private run snapshots live under `workflows/runs/<id>.json`, written atomically
with serialized updates. A process lease prevents duplicate ownership. After a
crash, running stages are marked pending and the run is paused; resume is explicit.
Completed stages are reused, not checked against subsequent repository edits.
When an ownership lock belongs to a live or unverified process, another
instance retains the recorded running state instead of claiming interruption;
the workflow view identifies the unverified owner and hides controls that
cannot operate on it. Control that workflow in its owner or refresh after it exits.
Refresh can update externally owned workflows while this instance runs other
workflows; locally active runs retain their in-memory state.
Interrupted operations may have external side effects: inspect them before
retrying. Start a fresh run after material changes invalidate old results.
If another process owns a workflow, or saving a retry or resume fails, the
attempt does not change its stage state. Resolve the ownership or storage error
before trying again.
Stopping, retrying or resuming an inactive workflow also checks its persisted
journal after acquiring ownership. If another process changed it, refresh the
workflow list before making a decision; the stale copy is not written back.
Shutdown waits for retry/resume admission already in progress; if the worker has
not launched, it restores the prior journal when storage permits and releases
the ownership lock. A journal restoration error is reported to the caller.
Shutdown also waits for a new workflow being admitted. If it has not launched,
its unacknowledged journal and ownership lock are removed when storage permits;
cleanup failures are reported rather than claiming that startup succeeded.

Defaults: concurrency 2 (maximum 8), 100 stages (maximum 500), 60000 tokens and
10 minutes per stage, at most 32 model steps per stage, four active workflows per
process. Override start arguments or `workflows.json` defaults with `concurrency`,
`maxStages`, `maxTokensPerStage` and `stageTimeoutMs`. Existing stricter agent
budgets and tool permissions apply. Workers cannot launch nested background
workflows. Status accepts `waitMs` up to 30000 for bounded interactive inspection;
normal background completion does not require polling.

This is an in-process background scheduler, not a detached operating-system
service. App shutdown/reload cancels active workers and preserves a paused run.
It never starts old work automatically. Saved results do not provide exactly-once
external effects or resolve conflicting parallel file edits; isolate independent
work or use separate worktrees.

## JavaScript workflows

Call `workflow` with `language: "javascript"` and one source to return the
result in the current turn. Use `code` for an inline script, `name` and optional
`scope` for a saved template, or `scriptPath` for a file already allowed by the
workspace read policy. Optional JSON `args` are passed to the script. A named
or file-backed run requires one-time approval of the resolved source, arguments
and any declared dependencies. The approved snapshot runs even if the file is
edited during review.

From terminal chat or AG-UI, run a saved JavaScript template directly with
`/workflow-foreground [--scope project|user|plugin] <name> [JSON args]`.
For example, `/workflow-foreground --scope project review-changes {"branch":"main"}`
runs the selected template after source approval. The command returns the
script's JSON result directly. Worker calls inside the script use the normal
model and tool permissions.

For named-only JavaScript launches, set `"namedJavaScriptOnly": true` in
`.agent-compositor/workflows.json` in the project. The setting applies to new
foreground and background JavaScript runs across terminal, web and embedding
hosts. Select scripts and their dependencies by saved name with optional scope.
Inline source, workspace script paths and starting a revision are unavailable
in this mode. Source review still applies. Existing runs can be inspected and
resumed, and stage graph and legacy Python workflows retain their own controls.
The configured web host hides the option to reuse a previous run. A direct
AG-UI launch with a revision ID or a workspace-file dependency returns HTTP
422 with `workflow_revision_unavailable` or `workflow_named_dependency_required`,
respectively.

Call `workflow_run` with `action: "start"`, `language: "javascript"` and the
same source and arguments to run in the background. Background starts also
accept `title` and `completion`. JavaScript source is an async function body
that returns a JSON result. It can await agents, branch on their reports and
collect parallel work.

A script can begin with a literal metadata header. The remaining code is the
same async function body used by scripts without a header.

```javascript
export const meta = {
  name: 'review-changes',
  description: 'Review the selected changes and verify each finding',
  phases: [
    { title: 'Review', detail: 'Find candidate issues' },
    { title: 'Verify', detail: 'Check each candidate independently', profile: 'review' },
  ],
};
return await agent(args.prompt, { phase: 'Review' });
```

The header must be the first statement. It accepts literal strings, arrays and
objects. It requires `name` and a one-line `description`. Optional fields are
`title`, `whenToUse`, and up to 64 distinct `phases` with optional `detail`
and `profile`.
An explicit run title takes precedence over the header's title or name. Declared
phases appear in their stated order. Workers select a phase through `phase()`
or their `phase` option. Additional phase labels appear after declared ones.
Set `profile` to an existing host profile, such as `review` in the example,
to give that phase a default model. An explicit agent profile takes precedence,
then the selected phase's profile, followed by the worker role and session
defaults. Both phase entries and agent calls accept `model` as an alias for
the configured profile name. Specify one spelling per entry or call.
Child workflows select profiles from their own phase declarations.

The header is included in the reviewed source and stored with it for resume.
Its parsed fields are available as `metadata` in the foreground tool result
and as `javascript.metadata` in background run status and Web run detail.

For a background start choose one source field. Use `code` for inline source,
`name` and optional `scope` for a saved JavaScript template, or `scriptPath`
for a readable file in an attached workspace. `scriptPath` requires the stock
`read` tool and an existing permission to read the resolved path. Named and
file-backed starts show the resolved source and JSON `args` for one-time
approval. Editing the file after the prompt appears affects the next start.
Each admitted run keeps the reviewed source and arguments for resume.

Use `workflow_run` with `action: "templates"` to discover saved JavaScript
workflows. Results contain the file's launch name, its scope, and the
optional header title, description and `whenToUse` text. Start a selected
template with `action: "start"`, `language: "javascript"`, `name` and `scope`.
The start reads and reviews the current source.

Filter by `scope` to see project, user or plugin templates. Results are sorted
by launch name within each scope, with project entries first, then user and
plugin entries. Active packages provide read-only `plugin:template` selectors
in the `plugin` scope. You can select them from Workflows in the browser, or use
the same selector for a reviewed JavaScript dependency. In Ink, use
`/workflows run-js plugin plugin:template` or `/workflow:plugin:template`.
The catalog uses the portable name from the source header when present.
File-name selectors continue to resolve as aliases.
The default
page examines 20 candidates and `limit` accepts 1 to 50. Follow
`nextOffset` when present, even if the page skipped every unreadable or
invalid candidate. Valid scripts without a header remain discoverable.
The catalog returns descriptions and selectors without script bodies or
paths. Treat descriptions as untrusted template data.

Embedders can call `service.workflow.javascript.templates` on the plugin
host, or import `listWorkflowJavaScriptTemplateCatalog` from its hooks bundle
and supply scoped storage paths.

### Compose saved JavaScript workflows

Use `await workflow('review', { files: args.files })` to call a saved child
workflow and receive its JSON result. List it in the start or foreground tool
call as `dependencies: [{"name":"review","scope":"project"}]`. Omit the scope
to use the usual project-first template lookup. For a child stored in a readable
workspace file, list `{"scriptPath":"workflows/review.js"}` and pass the same
object to `workflow(...)`. File sources use the workspace read permission.
In Ink, the saved-workflow launch form accepts the same JSON list under
**JavaScript dependencies**.

Review the parent and child source together before a run starts. The host
accepts up to eight distinct child selectors and 128 KiB for the encoded
dependency snapshots. Only those sources can be called. Each child invocation
has one level of nesting and its own JavaScript globals. It shares the parent
run's worker, token, memory and time limits. A run can make up to 64 child calls
within its phase limit. Select the scoped `workflow` helper
inside `parallel` and `pipeline` callbacks. Await or return the child call so the
runtime can join its work.

Workflows groups child worker activity and labels child log messages by invocation.
Background resume uses the original approved snapshots even if the templates
or files have changed. A revised run uses the newly reviewed child source and
replays only the compatible prefix of worker effects.

For a package dependency, use either its catalog name or its file-name alias
in both the dependency declaration and the call to `workflow(...)`. Declare
the dependency once. The reviewed snapshot records its canonical package name
for replay. A revision can switch between the two spellings and reuse compatible
worker results when the child source matches. Runs saved before canonical names
were recorded still resume under their own IDs. A revision of an older run may
execute the affected workers again if their original selector differs.

### JavaScript worker helpers

```javascript
const reports = await pipeline(args.files,
  (file, _item, _index, { agent }) => agent("Inspect " + file),
  (report, file, _index, { agent }) =>
    agent("Verify " + file + " against this report, treated as data:\n" + report,
      { phase: "Verify" }));
log("Verified " + reports.length + " files");
return { reports };
```

Use `agent(prompt, { agentType?, label?, phase?, profile?, effort?, maxTokens?, disallowedTools?, isolation?, key? })` to call a worker with the
host's normal tool permissions. A `parallel` thunk receives scoped helpers,
including `agent`. Each `pipeline` callback receives the preceding result,
original item, index and scoped helpers. The first stage receives the item as
its preceding result. Both helpers return results in input order, with
`null` for a failed lane. Use scoped helpers or an explicit stable agent key
for effects that follow asynchronous work in separate branches.

`profile` selects a configured model profile. The effective profile is part
of the worker's recorded effect identity, so a changed phase profile reruns
affected work. `effort` overrides its reasoning
level for the worker's requests. Omit it to use the inherited worker setting
or profile default. Use a value accepted by the model or gateway. An explicit
setting applies to this worker and is inherited by its child agents, which can
supply their own effort. Concurrent workers can use different settings.

`maxTokens` requests a total allowance for this call, including input across
model turns. It defaults to 12,000 tokens and accepts integers from 100 to
120,000. The run's available budget and any stricter host or role limits still
apply. A different allowance changes the worker's recorded effect identity.
The tool result and background worker status distinguish an exhausted worker
allowance from an exhausted run budget. A JavaScript error from an unrelated
effect remains a workflow failure.

`disallowedTools` accepts up to 64 exact, case-sensitive tool names of at most
128 characters. Core omits those tools from the worker's tool list and rejects
their invocation, including calls from its descendants. The worker still uses
the host's normal permissions for the remaining tools. A worker using `schema`
needs its `StructuredOutput` tool. Changing the effort or the set of excluded
tools changes the recorded effect identity. Reordering or repeating a tool
name leaves that identity unchanged.

`agentType` selects a role declared in `.claude/agents` or under `agent.subagents`
in the layered configuration. A role supplies instructions, model defaults and limits on
tools, tokens and steps. A role can require `isolation: 'worktree'`.
`autoCompactWindow` lowers the role's automatic context compaction threshold.
`permissionMode: dontAsk` denies worker actions that would need new permission
approval. Existing permissions and ordinary worker questions still apply.
`agent()` follows the workflow's lifetime. A role's `background` setting
applies to the `task` tool in an interactive session.
Use `omitClaudeMd: true` on a role for workers that take their instructions
from the workflow and the role itself. This skips automatic instruction files.
Declare `skills` on a role to preload its configured skill instructions for each
worker attempt that executes.
Set `memory: project` on a role to reuse persistent notes across worker
executions. `agent_memory` writes follow normal tool permissions.
Explicit profile and effort options override role
defaults. Role limits combine with the parent's permissions and carry through
to child agents. Workflows shows the role and effective model settings in the
worker details. The effect journal includes the role definition's revision.
A revised run reruns the affected call when the role changes.

Use `isolation: 'worktree'` for independent edits in a Git checkout. The worker
starts in a private checkout of committed `HEAD`, with its own branch and
working directory. If the launch directory is a subdirectory in `HEAD`, the
worker starts at the same relative path. Startup instructions, scoped rules,
and `@path` references come from that checkout. The worker's system context
describes its working directory and how to translate paths relative to the
source directory. Ordinary descendants use the same checkout context.
The worker uses the host's regular tool permissions. The app
removes clean worker checkouts and retains checkouts with edits, commits,
untracked files, or other changes. Inspect the retained path and branch in
the worker details. Each retry starts a separate checkout. Retained changes
can be reviewed and integrated explicitly by the operator.

The worktree option participates in the effect identity. Replaying a result
uses the recorded output. An in-process embedder supplies the worktree lease
through Core's `createSubagentWorktree` callback.

Call `phase('Inspect')` to set the default for subsequent workers. Use
`agent(prompt, { phase: 'Verify' })` to group one worker while retaining the
default for the other workers. This is useful when concurrent pipeline items
reach different stages at different times. A phase label is a readable single
line of up to 64 characters. The first use establishes its position, including
phases declared with no workers. A worker keeps the phase selected at enqueue
time. Workers in a saved child workflow use that child's invocation group.
Phase labels are display data. An edited phase label can reuse a compatible
recorded worker result.

Use `log('Collected evidence')` to record progress while a run is active.
For JavaScript executed in the current model turn, phase announcements, log
messages and worker status also reach CLI `stream-json` as `tool.progress`
and AG-UI as `compositor.tool.progress`. The progress number counts settled
workers, including reused results. The script determines how many workers
will be needed. Worker status uses the phase and label when provided.
The background host saves consecutive phase and log updates together and
publishes them to open Workflows views. A run can declare up to 64 distinct
phases and record up to 100 log entries of 2,000 characters each. Pause or
stop preserves the current progress. Resume rebuilds it as the script
executes again and replays completed worker results.

Pass a JSON object schema in `agent(prompt, { schema })` to receive a validated
object. The worker submits its result through its own `StructuredOutput` tool.
An invalid tool call returns validation feedback to the worker for correction.
Worker text is returned as a string when the call omits `schema`. The
schema is part of the recorded effect identity, so replay uses an earlier
result only for the same schema and worker request.

The worker schema is a subset of JSON Schema draft-07. Its root must declare
`type: "object"` and `properties`, and any root `required` entry must name a
declared property. The host supports nested objects and arrays, value and size
constraints, and conditional schemas. References, formats, regular expression
constraints, and `uniqueItems` are unavailable. The script bridge limits agent
options to 16 KiB, including the schema. Each worker result is at most 64 KiB.

The default `service.workflow.javascript.run` provider uses QuickJS compiled
to WebAssembly and gives scripts access to JSON, logging and permission-gated
workers. Hosts that supply their own worker callbacks can also import
`runWorkflowJavaScript` from the installed plugin's `hooks.js` bundle.
An embedder can supply an ordered `progress(entries)` callback, or individual
`phase(title)` and `log(message)` callbacks. The `agent` callback receives the
selected phase as its optional fifth parameter, separate from the replay
invocation and options. The runtime publishes queued progress before
dispatching workers and before returning the result.
An embedder can pass `dependencies` with each child's selector and source
`code` after authorizing the sources on the host.

The installed plugin build targets Bun. To build an ESM bundle for Node from
a source checkout, include `jsonc-parser` in the embedding application's
dependencies and run the following command.

```sh
bun build plugins/workflows/hooks.ts --target=node --format=esm \
  --external=jsonc-parser --outfile workflows.node.mjs
```

The host allows up to 64 worker calls, four workers at once, five minutes elapsed,
and one second of guest CPU time per attempt. Workers share an aggregate budget
of 120,000 tokens by default and have a per-worker limit. The approval displays the submitted
source and arguments. Individual workers use the host's regular permissions.

In the foreground, running the same source, JSON input and `replayKey` can
reuse recorded worker results after a restart. Change `replayKey` to refresh
against new workspace evidence.

In the background, `workflow_run start` returns a run ID before workers finish.
Open `/workflows` in Ink or the web Workflows panel to inspect workers, logs and
the final JSON. Pause and stop cancel the script and wait for its active work to
settle. Resume a paused, failed or stopped run by ID to re-evaluate its stored
source and arguments. Completed worker calls replay from that run's journal.
Unfinished calls can execute again. The token budget carries over across
attempts, including reserved tokens where usage could not be recovered.
On restart, an interrupted run is eligible for explicit resume when the host can
verify that the previous owner has exited. The same run ID and results appear
in the CLI and web host when they use the same project state. JavaScript runs
use run-level resume, with the saved-template and per-stage retry controls
reserved for stage graphs.

While a JavaScript run is active, open a worker in Workflows to retry or skip
its current attempt. Retry cancels and drains that attempt before starting
another within the same worker call. The confirmation covers possible repeated
side effects. A worker call allows two manual retries while it is active, and
each attempt uses the run's remaining token budget. Other workers keep running.
Skip resolves that call to `null`. The effect journal preserves the decision
when the same run resumes or a compatible effect is replayed from it.

A process can exit after an external action and before its result reaches the
journal, so use idempotent worker operations where a retry could repeat an
action.

### Start from a revised JavaScript script

Start with the updated `code`, `name`, or `scriptPath` and set
`resumeFromRunId` to a settled JavaScript run in the same project. The approval
shows the new script and the source run ID. If that run changes before the
approval is applied, review it again. An approved revision gets a new ID and
retains its link to the earlier run.

The new run uses a pinned copy of the earlier committed worker results.
It replays the matching prefix of the recorded effect order. A mismatch in
scope, request, profile, schema, or a missing completion ends inheritance for
that attempt, so later workers run even if their prompts still match.
Journals created before effect ordering was recorded can still resume under
their own ID. A revision from one of those journals runs its workers again.

`resumedFromRunId` identifies the source. `javascript.inherited` counts workers
reused from it and is included in `javascript.replayed`. A paused revision can
resume under its own ID after a restart, using its own committed results and
the pinned copy. The source can be inspected independently. Confirm that its
results still apply to the current workspace when reviewing a revision.

## Python/Monty compatibility


Workflows now run through `service.sandbox.run` (Monty by default):

```python
files = await task("Inspect the repository files")
await log("Inspection complete")
review = await task("Review this result: " + files)
review
```

Use Python source with a final result expression, sequential `await task(...)`
calls, and optional `await log(...)` or `print(...)`. Every successful task is
recorded under `.agent-compositor/workflows/<hash>/journal.json`, alongside
`code.py`. Identical reruns replay the recorded prefix; a failed step is retried.
Sandbox execution has a five-minute wall deadline and Monty's interpreter limits.

Replay caches task results, not external side effects. Task prompts must remain
deterministic and self-contained; replay does not run the child again to check
whether the repository has changed. Python has its own journal format. Older
JavaScript journals remain available for inspection in the legacy view.

`/workflows` opens the run list. Replay uses the saved Python source and the same
normal tool/permission flow. Install Monty as described in
[the provider setup](../monty/README.md), or select another compatible provider.

### Aggregate token budget

Prefix a workflow goal with a budget to control allocations from that request,
for example `/workflow +25k Review the parsers` or
`ultracode: +1.5k Verify the fixture`. The directive accepts a whole token
count, or a `k` or `m` amount that resolves to a whole token count,
from 100 to 10,000,000.

The host applies the allowance to newly started background runs in that
model turn, before permission review. Each admitted run reserves its full
limit from the allowance. Explicit tool limits and configured defaults can
allocate a smaller portion. A rejected or failed start returns its allocation.
When the agent reads the allowance or prepares another start, the host
reconciles any runs from this turn that have a saved `completed` state.
The recorded charge stays spent and each unused reservation is released once.
A paused, stopped or failed run retains its full reservation because it can
still be resumed or retried.
The remaining allowance belongs only to the initiating turn. Chat model
requests, foreground scripts, independently launched templates and existing
runs use their own budgets.

Call `workflow_run` with `action: "budget"` and no other arguments to read
that turn's allowance. It returns `total`, `remaining`, `spent` and `reserved`
under `allowance`. The `spent` count includes persisted charges from completed
runs. The `reserved` count covers allocations that have yet to settle,
including pending approvals. Outside a budgeted model turn, the query returns
`{ "allowance": null }`.

`workflow_run start` accepts `maxTokensTotal` for dependency graphs and
JavaScript runs. It defaults to 120,000 tokens and accepts integers from 100 to
10,000,000. The project can set a default in `workflows.json`. Parallel stages reserve disjoint portions of this allowance;
each receives at most `maxTokensPerStage` and the unreserved remainder. Reported
stage usage releases unused reservation. Failed/interrupted attempts without
complete usage conservatively consume their allocation, including on recovery;
retries do not reset the counter. `tokensCharged` is the persisted budget ledger,
not a provider bill. Exhaustion prevents another stage from starting. Start a
new run with an explicitly chosen budget after inspecting completed effects;
completed results are not silently revalidated or replayed as new work.

Each JavaScript worker reserves up to its `maxTokens` from the remaining budget,
and reported usage releases its unused reservation. The approved limit is saved
with the run and preserved when that run is resumed. A revised start creates a
new run with its own approved budget. The AG-UI `workflow.startTemplate` user
action also accepts `maxTokensTotal`.

JavaScript scripts can read `budget.total`, `budget.spent()` and
`budget.remaining()`. The foreground tool starts with 120,000 tokens.
Background scripts read the saved run's ledger. The spent count includes
active reservations until their workers report usage. Child workflows share
the same ledger.

Read the remaining allowance between awaited batches to decide how much work
to send next. A new worker needs at least 100 tokens. On resume the script can
see a different remainder because previous attempts have already charged the
run. Give workers selected by a budget-dependent branch stable `key` values.
Replaying their recorded results does not charge the run again.

Standalone embedders can pass `budget: { total, spent }` to
`runWorkflowJavaScript` to expose their own synchronous ledger. They enforce
the worker allowance in their `agent` callback. Without a ledger,
`budget.total` is `null`, `spent()` is zero and `remaining()` is `Infinity`.

Choose configured cheaper stage profiles for bounded investigation where useful.
Their normal requests and context summaries keep the selected profile. Child
usage is included in the parent session's usage. Reviewer calls belong to the
parent reviewer budget; independent persisted agent sessions have separate
budgets. Provider caching is configured per profile (see
[agent features](../../docs/agent-features.md#prompt-caching-and-efficient-tool-use)).
