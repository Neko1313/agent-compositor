# Core customization

The kernel supplies execution mechanisms and public contracts. Domain behavior
belongs to selected implementations. A coding assistant, an operations assistant
and another professional tool can use the same kernel without inheriting one
another's tools or instructions. The tiling mechanism remains unchanged.

Core composition and execution seams are complemented by selected private UI
controllers and a complete session repository contract. See
[UI controllers and repositories](ui-controllers.md) for editor/dialog behavior,
history, storage, lifecycle and selection.

## Select capabilities

An embedder can pass `fixedConfig` to `buildApp` to supply the composition
directly. The app validates the supplied configuration and skips discovery
of layered `agent-compositor.json(c)` files. This applies to child agents
as well. Plugin settings, stored sessions and project files retain their
normal lookup paths.

The assembled application accepts these settings in `agent-compositor.json`:

```json
{
  "enabledPlugins": ["my-kernel-extension", "agent-harness"],
  "serviceProviders": {
    "service.agent.run": "my-kernel-extension"
  },
  "toolProviders": {
    "inspect": "my-kernel-extension"
  },
  "agent": {
    "builtinTools": [],
    "controlTools": [],
    "tools": ["inspect"],
    "projectContext": false,
    "fileReferences": false,
    "skills": false
  }
}
```

- `enabledPlugins`, when present, is an exact name allowlist. Disk modules are
  excluded before import; host contributions also respect the list. The existing
  `disabledPlugins` list takes precedence. Omitting the allowlist discovers available packages while keeping them off until
  an explicit user/project activation. Project choices override user defaults.
  Plugin installation, activation and model profiles remain separate concerns.
- `agent.builtinTools` selects standard file/shell/Todo tools. Omitting it keeps
  the existing defaults. `agent.controlTools` selects `task`, `ask_user`,
  `ask_questions` and `tool_help`; an empty array removes all automatic helpers.
- `agent.deferredTools` names schemas initially withheld from model requests. An
  exact-name `tool_help` lookup makes the selected schema available for the
  rest of the current turn. See
  [tool discovery](agent-features.md#prompt-caching-and-efficient-tool-use).
- `agent.tools` is the final model-facing allowlist, including extension tools.
  Calls through interactive `invokeTool` also obey it. An empty array means no
  tools; omission permits the composed set.
  An unknown tool name remains an error. When it exactly matches an action enum
  on an available tool, the error suggests that tool and its action argument.
  This is recovery guidance only: no alias is executed, permissions still apply,
  and excluded tools are not advertised as suggestions.
- `toolProviders` explicitly replaces a tool's whole definition, including its
  schema and handler, with the named loaded plugin's definition. Missing selected
  definitions raise an error. Ordinary `extraTools` still append without silently
  replacing earlier names.
- Project instructions, `@file` expansion and skill discovery can be turned off
  independently. This prevents unrelated repository content entering a selected
  domain's prompt.

The `agent-harness` contribution defaults to domain-independent instructions.
`agent.instructionsPreset: "coding"` selects coding instructions. For a guarded
edit, this preset directs the model to copy the returned `editRef` verbatim into
`target`, alongside `oldText` and `newText`. With an explicit anchor, the model
uses its path as `target` and copies its guards. See
[snapshot edit references](#snapshot-edit-references).
`agent.instructions` or private `behavior.json` instructions can
replace them; `agent.baseInstructions: false` disables this contribution's base
instructions. Disabling `agent-harness` removes its commands, task-plan tool and
behavior services. Other host contribution names include `model-selector`,
`provider-auth`, `session-manager`, `agent-hub`, `extension-manager` and `marketplace-manager`;
use their manifest names when selecting a composition.

Core embedders have equivalent `AgentCoreOptions.tools`, `controlTools`,
`toolNames`, `toolOverrides` and `plugins` controls. A concrete model adapter and
the disk `SessionStore` are optional. `SessionJournal` is a structural interface;
the selected streaming service may provide the model instead.
`core.isClosed` becomes true when teardown starts; `core.whenClosed` resolves
after teardown settles, even if `close()` rejects. Await `close()` itself to
observe teardown errors.

Interactive hosts can call `core.dispatchInput(text, intent)` with `intent` set
to `"submit"` (the default) or `"steer"`. It returns two promises: `admitted`
resolves to the exported `CoreInputAdmission` value `"submitted"`, `"queued"`,
`"steered"`, `"command"` or `false`; `completion` retains the corresponding
`submit`/`steer` completion behavior and errors. Existing methods remain available.
Admission resolves when Core owns the turn, queue entry, steer or immediate
command. New, queued and steering user prompts additionally wait for a recovery intent
journal write, but not for prompt hooks, local human input or model work. A
hook that handles and drops a submitted prompt still counts as admitted. Idle
steering reports `"submitted"`; immediate commands report `"command"`.

`false` means no ownership was accepted, such as a closed Core, a command rejected
before allocation, cancellation while waiting for lifecycle cleanup, or a journal
failure already known before a new turn starts. Hosts can recover an editor's
cleared draft in those cases. A later preparation, journal, hook or model failure
does not revoke admission and must not trigger automatic resubmission. Completion
rejections are internally observed so a host can read only `admitted`; awaiting
`completion` still exposes its original rejection. Normal turn failures continue
to use the existing failure events and `core.failure` behavior.

For a host that must correlate its own durable input state before submission,
`core.prepareInput(text, intent)` reserves a fresh ID and returns a single-use
`start()` function with the same admission and completion promises. Preparation
does not write a journal or start work. The ID is used in the recovery intent for
ordinary user input, queued input and steering. An interrupt or clear before
`start()` expires it. An immediate command has no recovery intent, and a rejected
admission does not prove that an interrupted journal write failed to finish. A
host must inspect the journal and treat ambiguous outcomes as requiring review;
the reserved ID alone is neither a durability receipt nor permission to retry.
This API does not itself persist editor drafts.

`service.permission.review` runs only after ordinary policy requires approval.
A valid `{deny:reason}` or `{value:{decision:"deny",reason}}` refuses the exact
call without a human dialog. Legacy `{value:{decision:"allow",risk:"low",reason}}`
can approve it; medium-risk approval additionally requires `policy:"task-context"`
and actual task context. Other values/failures remain manual. Nonblank reasons
are bounded to 1000 characters. Permission-rule denies run first and skip review;
automatic verdicts never create session/project approval entries. See the
[auto review protocol](agent-features.md#auto-review).

When host preparation rewrites or expands a submitted request, the user-role
message keeps optional host-only `userRequest` with the submitted text; `content`
remains the prepared model input. Permission review and delegated `parentTask`
use the complete submitted request, without a 2000-character prefix cut. Default
compaction supplies the same original text as its separate task reference.
Attachments and rewritten templates therefore do not become claimed user
authorization. A delegated request still cannot expand its parent's scope.
The core omits `userRequest` from model-stream request objects; bundled adapters
also omit it on the wire when used directly. Custom adapters used outside the
core should do the same. Context snapshots should retain this field. Legacy messages fall
back to their complete recorded content when no original request is available.

The journal reconstructs the field from existing submit/prepared records, and
new records add host-only turn correlation metadata. Steering that arrives while
submission/preparation is pending keeps its own user message instead of being
overwritten by the prepared body. A correlated submission that fails during
preparation stays in the audit journal. Replay excludes it from the model
history, so restarting the session cannot deliver the rejected request.

`AgentCoreOptions.userCommands` supplies the currently loaded immediate user
controls. `submit` and `steer` dispatch them outside the prompt queue;
`invokeCommand(text, callerSignal?)` explicitly attempts this path and returns
false if unregistered. The optional caller `AbortSignal` cancels that invocation,
including its foreground builtin tools and auxiliary model calls, independently
of Main and neighboring commands from the same owner. Completed effects are not
rolled back; explicitly detached background work retains its independent lifetime.
Owner cancellation, auxiliary usage accounting and teardown remain independent
of the active turn. See the [command contract](plugin-standard.md#immediate-user-commands).

When a tool needs human approval, the host's `AgentCoreOptions.onApproval`
callback receives a copy of its effective `input` after tool-call rewrites and
native path resolution. This lets a renderer show the content of a proposed
write or the exact shell command and supplied options. The permission
`descriptor` contains the fields used for rule matching. In particular,
its command tokens can lose quoting present in the original shell text.
Attachment requests can omit `input`. The callback can return a boolean
for a one-call decision. Its abort signal identifies requests that have expired.

A tool can define `approvalReview(args)` to build a short `summary` and a full
UTF-8 text `document` of up to 64 KiB from the normalized arguments. The callback is synchronous.
Core exposes the result as `request.review`, requires a one-time decision from
the human, and executes only the reviewed argument snapshot. An explicit policy
deny still blocks the tool. Ink shows the document in its scrollable approval
view. Configured AG-UI integrations send its digest and size in the approval
event, then serve the verified document through the authorized approval endpoint.
The web client returns the document receipt with its approval. Tool authors can
set `mainOnly: true` to keep a tool out of delegated subagent calls.

Host `onApproval(request, context?)` and `onAsk(request, context?)` callbacks also
receive an immutable `CoreHumanRequestContext` from the producing Core. Existing
one-argument callbacks remain valid. The context identifies the actual host and
Core instance, its root lifetime, safe agent/parent metadata and a host-generated
tool invocation. Repeated provider call IDs do not merge requests. The
invocation's `tool` is the original dispatched name; a rewritten approval's
`request.tool`, `input` and `descriptor` describe its effective action. Use the
private context to select the producer's controller registry and route its
request; never serialize its hosts, signals, instance tokens or captured service
scope into catalog events, public render data or model messages.

`AgentCoreOptions.onForm` and `core.setHumanFormHandler(handler)` supply the
private form channel inherited by delegated children. A handler receives
`(plugin, request, signal, context)` and returns a valid form result or `null`.
The setter's disposer restores only an earlier still-active binding; an explicit
undefined handler temporarily disables the channel. Actual Core closure revokes
its pending human requests, including retained background work. `agentId` is an
optional host display label, never an authority token.

An assembled app commits managed-agent UI channels with
`app.bindHumanRequests({approve, ask, form})`. Preparing a replacement Core does
not activate its channels. A managed callback reads the current committed
registration at invocation time. Disposing an older registration cannot clear a
newer one. After a registered UI detaches, managed requests fail closed until
another UI registers; a never-bound headless app retains its supplied callback
behavior. Main's own callbacks remain bound to their specific Core generation.

### Repeated approval refusals

Within a model turn, a completed approval refusal is remembered for an identical
effective tool name, argument values and preflight descriptor. Object key order
does not matter; different arguments (including cwd/options) or descriptors are
different proposals. If fresh rules/approvals and `tool.check` still require
review, the repeated proposal receives a denied result without another review or
human dialog. The result identifies reuse of the original refusal. This is not
semantic matching of differently written commands and does not grant authority.

Identical parallel proposals wait for the first review, then repeat preflight and
policy/guard checks. Only refusals are shared: an allow-once verdict does not
authorize a second execution. Waiting can be cancelled independently. A fresh
session/project grant or an explicit changed guard decision takes effect through
normal checks. Refusals are discarded when a turn ends or new user steering is
consumed; an old held model response retains its original context until that
boundary. Direct interactive calls and independent user operations are separate
explicit requests. Refusal memory is not persisted or inherited by child agents.
Question answers/model narration do not clear it or replace authorization.
Hosts/reviewer plugins call `service.permission.invalidate` with `{}` (catalog
0.30) after an explicit review-policy change. It clears only this negative memory,
returns `{value:true}` and grants no authority. An old in-flight refusal cannot
populate the replacement memory. Auto mode controls call this service when the
mode changes, including during an active turn; ordinary audit/status views do not.

Each refused proposal remains a separate failed tool result and counts toward
existing recovery limits. This suppresses duplicate approval work; it does not
make a model select an authorized alternative or finish an unverified task.

### Tool argument admission

`ToolSpec.validate?(args)` optionally returns a non-empty error string or
`undefined`. It is a pure synchronous argument check without a `ToolContext`:
perform no effects, model calls or filesystem access. The host supplies detached
arguments, so mutation cannot rewrite the descriptor or executed call. Exceptions,
asynchronous returns and malformed results become failed tool calls.
Omit the callback to skip this check; `null` and `false` are malformed declarations,
including when tools are supplied directly to the core instead of loaded from disk.
The disk loader's structural `PluginTool` contract includes the same optional
callback. Non-function values fail plugin loading before the tool is advertised;
valid callbacks are retained through reload and checked by the core at admission.

Execution validates the effective tool and arguments after `tool.call` rewrites,
before descriptor resolution, `tool.check`, permission review or approval. An
argument error is not a permission denial or an authorization grant; corrected
arguments still take the complete ordinary policy path. Hook-supplied results
retain their existing ownership instead of executing the target tool. Optional
`tool_help` previews run the same validator without running the proposed action.
Existing tools without validators keep their previous behavior. Execution-time
checks remain necessary, including file hashes and confinement; the built-in
editor also validates in its direct tool/service entry points.

For `edit`, identical `oldText`/`newText` is rejected early when a hash, range or
strict matching makes the operation exact. The error identifies `edit.newText`
and asks for a real replacement. Unguarded whitespace fallback remains available:
equal literals can legitimately normalize differently spaced source, and the
resolver still rejects replacements that leave the actual file unchanged.

Malformed `edit.range` objects and a missing hash for a guarded range also fail
before permission review or file access. Ranges require non-negative safe integer
`start`/`end` offsets with `end >= start`; they use UTF-16 code units with an
exclusive end, unlike `read.offset`/`limit`, which use lines. Copy the returned
anchor rather than calculating offsets from displayed line numbers. JSON-encoded
range strings are rejected rather than coerced. Corrected calls still require
ordinary authorization. After a fresh hash is checked, the resolver distinguishes
zero exact matches, multiple exact matches and an out-of-bounds range. Errors
report counts/bounds without quoting source or searching outside the selected
range. Rejections neither write nor create an undo entry; they do not widen the
range, drop guards or select a replacement automatically. A successful edit
invalidates the earlier snapshot hash, so later edits may require a fresh read.

### Whole-file writes

Native `write` expects complete file text. If the proposed content, with outer
whitespace trimmed, is a nonempty proper substring of the trimmed current file,
the tool reports that it would discard surrounding text. No mutation or undo
entry occurs. To intentionally retain only that excerpt, submit the complete
call with `allowPartialOverwrite: true`. That flag covers this single content
check. Ordinary permission rules still apply. New files, empty content and
complete replacements with other text use the usual write flow. The excerpt
check only recognizes verbatim text and cannot detect every accidental deletion.

The native writer obtains a UTF-8 text preimage for undo, then passes its
SHA-256 as `expectedHash` to `service.file.write` (catalog 0.32). A null hash
requests exclusive creation of a missing file. The default resolver checks
an existing file's bytes under the native mutation queue for that path.
A stale preimage or malformed UTF-8 stops the write. This queue serializes
native cooperating mutations and cannot lock out unrelated processes.
Custom file-service providers must implement the precondition to provide the
same behavior. Existing direct service calls can omit it.

Successful native edit and write receipts expose `fileAction: "edited"` or
`"wrote"` to the model, alongside the returned path and replacement or byte
count. Hooks continue to receive the original structured service outcome.
The coding preset directs the model to inspect the project's documented check
and run it with an available authorized tool once its changes are ready.

When an exact single replacement duplicates substantial adjacent text, the edit
still succeeds and returns an advisory plus `inspect` arguments for a bounded
`read` around the duplicate boundary. Reading remains a separate, permissioned
operation and returns a fresh snapshot; the advisory does not decide whether the
duplication was intentional or automatically alter the file.

### Snapshot edit references

Builtin `read` adds optional `editRef` to its structured result and model-facing
metadata when it has a complete strict edit anchor. Callix `read_symbol` supplies
the same field on hosts with the reference encoder. The native editor's model
declaration requires three fields. A model can copy the reference into `target`.

```json
{"target":"<copy the returned editRef verbatim>","oldText":"a - b","newText":"a + b"}
```

A path is also a valid `target`. For a read that provides only an explicit
anchor, use its path as `target` and include its hash, range and strict flag.
A versioned `edit-v1:` reference selects an absolute path, full-file SHA-256 and
exact UTF-16 slice with strict matching. Use `./edit-v1:...` to select a
relative filename that starts with the reserved prefix. Existing native callers
can still supply `path` or `editRef` in their previous forms. Select one calling
convention per request. The host resolves the selector before permission checks.
Both plugin phases receive a concrete target, including checkpoint and scope
guards. Native `read`/`write`/`edit` checks receive the canonical descriptor path,
so a symlink or workspace alias cannot disguise the target from `tool.check`
guards. Custom tools retain their own descriptor/input contracts. Inputs rewritten
by a plugin are projected again before policy. A path passed as `target`, or
as legacy `path`, must be a non-empty string. A caller using the legacy
combination of `path` and `editRef` must select the same file with both, even
if two files have identical contents. Explicit `expectedHash`/`range`/`strict` fields remain
supported without a reference; when supplied with one they must agree exactly.
Conflicting guards, malformed/unsupported references and certain no-op edits fail
admission and `tool_help` preview before permission review or the built-in file-edit service. An
invalid present reference never silently falls back to unguarded editing.

References are portable snapshot selectors, not authenticated capabilities or
authorization tokens. They have no session cache or expiration timer and survive
journal replay/resume; the file's current hash must still match. Workspace/path
resolution, ordinary permissions, service interception, exact matching and guarded
undo remain in force. `replaceAll` affects only the selected range. Edits do not
expand that range, substitute a current hash or use whitespace fallback. A stale
reference requires a fresh read. The resolved guards cross the existing
`service.file.edit` seam; that event's schema is unchanged.

When a native edit omits its selector, validation fails before any mutation.
If the submitted old text appears in a single distinct snapshot among this
turn's retained native reads, the error can suggest the corresponding
`target` as a JSON field. The model can verify the intended file and explicitly
retry with that field. A retry goes through the usual permission and snapshot
checks. Missing, ambiguous or invalid selectors never trigger an automatic edit.
If an exact replacement succeeded earlier in the current turn and a later edit
cannot find the identical old text for the identical replacement, the error
identifies the most recent matching success in the retained history. The agent
can inspect that file and run the project checks. The earlier result describes
a past edit and does not certify the current file contents.

Journal `tool.call.input` records the effective input seen by hooks. The host
records how it projected a native selector in reserved `compositorEditInput`
metadata. Replay restores the model's original argument shape and removes the
host marker while retaining provider metadata. Existing journals using the
version 1 reference projection remain readable. For custom or older editors,
follow the tool's advertised schema.

Native file execution is bound to the canonical path evaluated by policy, including
after an approval wait. Retargeting an argument symlink does not redirect the
approved call. If resolving the approved canonical path itself now selects another
path, the call fails and requires a fresh request under current policy. This also
applies to ordinary native reads/writes/edits without references. Snapshot hashes
and the existing workspace/file-service checks remain in force.

SDK extensions may import `encodeEditAnchor` and `EditAnchor` from
`@agent-compositor/tools`. The pure encoder accepts a complete strict anchor with
an absolute path, lowercase 64-character SHA-256 and non-negative safe integer
range with `end >= start`; it returns a string or `undefined` for unsupported
anchors/references longer than 16384 characters. It neither reads a file nor
grants permission. The built-in `read` tool derives its reference from the
service's anchor without changing the `service.file.read` result contract.
Callix keeps explicit anchors on older SDKs lacking the encoder, and removes both
the anchor and reference when result budgeting removes source content.

### Permission previews

`tool_help` accepts `name` plus optional `preview` containing proposed arguments:

```json
{"name":"exec","preview":{"command":"npm test"}}
```

The returned `permission` contains `decision` (`allow`, `ask` or `deny`), `via`,
`scope: "rules-and-session-approvals"` and `executionAuthorized: false`. It uses
the same descriptor preflight as execution, including canonical file paths and
built-in read-only shell classification. It does not execute the proposed tool,
invoke its `tool.call`/`tool.check` hooks, run automatic review, ask a human or
create approvals. Rule bodies/reasons are not returned. Unknown tools, malformed
preview requests, argument-validator failures and descriptor-preflight failures return errors. This preflight
does not replace the target tool's complete execution-time argument validation.

This is a snapshot, not authorization: actual execution repeats preflight and
policy checks, applies argument rewrites and plugin guards, and performs review
when needed. `ask` means further review, which can be automatic; a questionnaire
answer cannot substitute for execution approval. Revoked approvals or later
policy/guard changes still block a previously allowed proposal. Preview an
independently authorized alternative rather than retrying refused effects.
Turn-local refusal memory is not part of this static snapshot.

The helper respects the effective tool composition, including independent user
operations. Embedders using `createToolHelp` outside AgentCore must explicitly
provide its optional preview callback; without it the ordinary help schema and
behavior remain available. Repeated identical help/preview observations use the
existing [query recovery bounds](#repeated-query-recovery).

### Advisor route

An SDK host can enable the Advisor by passing
`advisor: () => ({profile: 'review', model: 'reviewer-model'})` to `AgentCore`.
Return `undefined` to withhold it. The configured model stream must route the
consultation using the request's `profile` and `model` fields. It receives a
text-only request with an empty tool list. The ordinary tool policy, usage
accounting and cancellation apply.

## Replace execution strategies

`service.shell.jobs` inspects core-owned background shell metadata, and
`shell.completed` reports terminal OS-process events without output/commands.
Shell IDs and buffers are scoped to each core. Background deadlines are enforced;
session end, `AgentCore.close()` and application close drain process groups, and
removing an attached workspace terminates its retained shells.
Conversation clear ends the old session work and reinitializes active plugins,
so startup services such as Callix warming resume for the new conversation.

Trusted active plugins can use `service.agent.enqueue` with their plugin name,
an idempotency key and bounded text to enqueue an agent follow-up. The call
returns before any model response. Follow-ups run after the current turn, share
normal permissions/budgets, coalesce nearby messages from the same owner and are
revoked on owner unload. A user interruption pauses automatic processing: accepted
plugin-owned follow-ups stay queued until an explicit prompt continues the session,
including when stopped before an idle wake timer fires. Ordinary queued prompts
and steering are discarded. Clear/close discard pending follow-ups; clearing a
conversation also resets wake scheduling so subsequent jobs can deliver again.
An explicit continuation waits for the interrupted turn's terminal hooks and
journal writes to settle before starting another turn. This also applies when
an event subscriber immediately submits a prompt on `turn.interrupted`; cleanup
from the previous turn cannot replace the new turn's state or tool context.
Another Stop or Clear discards a continuation that is still waiting; closing
rejects it without starting a model request.
Consumers must treat process output as data and fetch it through guarded tools;
the host does not elevate a background event to user authorization. The optional
[background-jobs plugin](../plugins/background-jobs/README.md) implements the
subscription/delivery policy. `registerDefaultResolvers` now returns a shell
cleanup function with `revalidate()`; custom hosts must call cleanup at teardown.
`HooksHost.close()` revokes all registered plugin lifetimes, including dynamic
SDK registrations; `AgentCore.close()` calls it after draining its work.

Trusted hooks can call `const background = $.background()` while the hook is
active to retain services for asynchronous work. This handle keeps the original
session identity and plugin lifetime, independent of the launching foreground
turn's signal. Subscribe to `background.signal` for cancellation, use services
through the retained handle, and release work in the plugin's disposer. Unload
revokes old handles even if another instance reuses the name. A background handle
cannot call `next()` to continue an expired hook; render-only and sandboxed hooks
cannot acquire it. This is an explicit lifetime choice, not a separate process or
a bypass of service interception and permission checks.

Retained `ui.ask`, `ui.questionnaire` and private `ui.form` keep that lifetime too.
They do not borrow Main's abort signal or a settled launching command's ledger.
An ordinary API constructed by a background service interceptor retains that
work's input origin; an ordinary handle captured from a foreground operation
keeps its original origin when later called inside another service. The host
captures the actual plugin instance and effective signal with the capability,
independently of plugin-writable event fields. Core-owned user-tool operations
retain their own accounting even when invoked through a background handle.
See the terminal frontend's [request ownership](02-ui.md#request-ownership).

### System prompt sections

`service.agent.instructions` supplies the base behavior for a model turn.
The core calls it with `toolNames`, the effective tool names for that turn after
service overrides and worker restrictions. The field is optional for callers
that invoke the service directly. It describes the model's available tools,
whose calls still go through runtime permission checks. The core then asks
`prompt.compose` for additional sections. A plugin can append one section while
keeping the order returned by subsequent hooks:

```typescript
export default {
  'prompt.compose': async (_event, $) => {
    const result = await $.next();
    return { sections: [
      ...(result?.sections ?? []),
      { id: 'example.output', text: 'Use repository-relative paths in reports.' },
    ] };
  },
};
```

The core uses up to 32 candidate sections and 24,000 additional characters.
It keeps the first valid section for each ID and appends full sections in order.
The resulting instructions count toward the context budget. They are rebuilt
for each turn, including subagent turns, and stay out of the session transcript.
Render-only plugins cannot contribute system instructions.

An embedding can return `pathInstructions` in `CorePreparedPrompt` from
`AgentCoreOptions.preparePrompt`. These sections count as system context
from the first model request and share IDs with sections returned later
by the file-tool loader. Their text stays out of the prepared user message
and the journal. The preparation callback receives the current workspace,
an authorization callback and a grant callback for user-authored references.
An interceptor can forward the prepared value to retain its sections.

An embedding can set `projectInstructionRoot` to a canonical checkout path
for host-loaded instruction sources above the working directory. The
preparation context's `authorizeInstructions` callback applies read policy to
those sources. Its ordinary attachment callback and tool workspace keep their
own boundaries.

An embedding can supply `AgentCoreOptions.preparePathInstructions` for
discovery after successful native model reads and before native model edits or
writes. It receives the canonical file path, the calling core's workspace, the
turn's previously seen section IDs and its cancellation signal. Use the
supplied `authorize` callback to check each instruction file before reading it.
Return stable IDs for every section applicable to the target. You can return
empty text for an already seen ID so the core can still check whether that
section was part of the request that generated the mutation. An empty text
can also mark a scope with no instructions as checked for the rest of the turn.
The core adds new sections after startup instructions on the next model
request and enforces a separate 120,000 UTF-8 byte turn limit. A model mutation
that needs a new section returns a tool error and leaves the target unchanged.
Custom turn strategies should retain the scoped system message in their
model requests and pass the original streamed tool-call IDs to execution.

Plugins can observe admitted sources through `instructions.loaded`.
The event carries the file path, memory type, and load reason, plus the
matching patterns, triggering path or import parent when applicable. It
contains source metadata only and stays in the host's plugin bus. Startup
sources are announced once per core instance and discovered sources once
per file per turn. Embedders can supply metadata with
`startupInstructionSources` and `PathInstructionSection.sources`.

### Truncated model responses

When a provider finishes with `length`, the default turn strategy discards every
tool call from that response, including calls whose arguments appear complete.
If a step remains, it permits one recovery per turn: it removes the partial
response from model context and gives host-origin feedback asking for a shorter
answer or a smaller focused tool call. This feedback preserves the original user
task and does not grant permissions. A `context.restored` journal snapshot records
the recovery boundary, so replay and resume do not resurrect discarded text or
attach it to later tool calls. Already streamed text may have been visible before
the context restore; it is not a completed answer.

The retry consumes an ordinary step and uses the same model, output ceiling and
remaining token budget. It does not enlarge limits or automatically compact an
input context solely because the provider reported `length`. A second truncated
response, or truncation at the last step, fails with the output/context-limit
error. Interruptions, journal failures, token exhaustion and ordinary provider
errors retain their existing stop behavior. Custom `service.agent.run` strategies
own their recovery policy.

### Context compaction

Providers can classify a terminal error with `ProviderEvent.errorCode` or
throw a `ProviderError` carrying the same code. The default turn strategy
retries `context_overflow` once after a compaction that changes the transcript.
When an adapter supplies a code, it takes precedence over the displayed error
message. Older adapters fall back to matching common context limit messages.
Transport size limits, rate limits, and authentication failures surface as
provider errors.

Within a running session, three consecutive refills in fewer than three
completed model exchanges after automatic compaction stop further automatic
compaction for the same model and context window. If the request still fits,
the loop can continue without speculative compaction. If the context is
exhausted, the turn stops with its saved progress. Explicit compaction and a
conversation clear reset this guard.

`TokenBudget.applyCapacity(capacity, overrides)` resolves provider limits against
the caller's configuration without replacing it. `outputReserve` exposes the
effective generation allowance; `configure` explicitly replaces settings. Both
construction and reconfiguration validate reserves. Defaults and clipping are
described in [context budgets](agent-features.md#autonomous-execution-and-context-budgets).
The `service.model.capabilities` input accepts an optional `profile`; omission
uses the selected profile. Capacity services must honor this field when serving
auxiliary models. Known output ceilings apply to every model request, including
summaries and review calls; denied resolution stops generation.

The default context compactor preserves the latest user request verbatim and
keeps recent complete tool groups within half the available transcript budget.
Plugin-owned automatic follow-ups remain visible to the model as host feedback;
they do not replace the task reference used for permission review, delegation
or compaction. The host records their provenance in the session journal and
preserves it on replay. Session request previews also retain the actual user
request. Ordinary user messages and initial delegated tasks remain requests,
regardless of whether their text resembles an automatic notification.
An oversized newest group may be summarized in full, including on the first
tool batch; compaction never re-executes its effects. Embedders using
`compactTranscript` can opt into this selection with `maxTailTokens` and
`preserveLastUser`; omitting them retains its original tail-selection behavior.
Failed, empty or non-shrinking summaries leave the original messages intact.
After successful default compaction, `AgentCore` retains a separate bounded
record of tool-reported observations alongside the model's summary. It includes
successful `read` paths, offsets, returned character counts and truncation;
successful `write`/`edit` paths; and reported `exec` exit codes or job starts.
Tool errors and incomplete output previews cannot become success records.
Nonzero process exit codes are retained with their actual values.
The record excludes source bodies, stdout, edit contents and model conclusions.
It retains at most 32 recent distinct observations, using at most 1024 estimated
tokens or one eighth of the available transcript budget, whichever is smaller.
Older entries are evicted with an omission marker; if none fits, no record is
added. Total post-compaction size, including this record, must still shrink.

This is historical evidence, not proof of current file contents, fresh checks,
authorization or completed work. Verification gates still inspect actual tool
execution; the record does not grant permissions or prevent legitimate rereads.
It is host-origin feedback, not a new user task, and survives replay through the
existing `context.compacted.messages` snapshot. Later compactions reconstruct it
from structured records rather than trusting the natural-language summary.
Clearing the conversation removes it. The standard UI omits it on load, context
restore and session switching while preserving it for the model. Embedders can
use the core's `isCompactionEvidence(message)` helper to recognize these internal
messages without hiding ordinary user text that quotes their contents.

`summarizeChunks` permits one correction round for a non-shrinking merge before
failing, with explicit length feedback and a shorter target. This adds at most
one merge round per compaction, through the same caller-supplied callback;
it neither truncates a candidate nor substitutes an empty successful summary.
Summarizer callbacks also receive optional `ctx.userRequest`, the latest
submitted request supplied separately from the prepared messages being folded
(or recorded user content for legacy messages). Existing
callbacks can ignore it. The default model summarizer includes that exact text
as a labeled reference in every segment and merge request, including when the
user message is pinned outside the folded history. It distinguishes the request
from examples, scaffolds and earlier assistant proposals instead of inferring
that the task or its authorization is missing from a partial segment. This is
context for summarization, not a new tool-execution instruction.
Every default summary request declares no tools and sets
`CompletionRequest.toolChoice: "none"`. Bundled adapters encode this as the
provider's explicit disabled-tool mode: `tool_choice: "none"` for Chat
Completions/Responses, `{type: "none"}` for Anthropic, and
`toolConfig.functionCallingConfig.mode: "NONE"` for Gemini. Omitting the new
optional field preserves the provider's normal behavior. Custom adapters should
honor it; compatibility endpoints may still violate the request, so the default
summarizer rejects any tool-call event even if the final reason is `stop` or
`length`. It drains the stream for usage accounting, executes no summary tool
calls and does not retry a tool-bearing response. Only output-limit truncation
without tool events uses the existing bounded increase in output allowance.
The reference and framing count toward the auxiliary context bound. If they
leave too little space for a bounded summary, no auxiliary call starts and the
original transcript is retained with a visible compaction failure. Attachments
remain on the retained user message; the auxiliary reference contains its text.

### Concurrent user tool operations

`$.agent.tool(name, args, {signal})` uses the ordinary effective tool registry,
rewrites, permissions, approval and execution hooks. During a model turn it runs
as a separately owned user operation, with its own cancellation, tool records
and token counters. At most four such operations may run; each has a five-minute
lifetime including approval waits. Idle calls retain the normal interactive
`invokeTool` behavior. Embedders can use `invokeUserTool` for the same routing.

Embedders can use `core.tryRunUserTool(name, args)` to reserve the Core for one
direct user action. An accepted handle provides `turnId`, `completion`, and a
`cancel()` method scoped to the operation. Work begins on the next microtask,
allowing the host to attach the caller's approval and question channel using
`turnId`. The tool uses the same policy and isolated audit records as other
user operations. This entry point leaves the transcript untouched and starts
no model turn. It returns `undefined` when an exclusive reservation is
unavailable, including during active work or a journal or plugin barrier.

User operations share session token accounting, but their results do not enter
the model conversation or reset its failure/completion state. Auxiliary model
calls still consume session budget; accounting does not reserve future tokens
across overlapping requests. `tool.operation` reports start/settlement, and
`operationId` correlates tool calls, checks, results and usage in the journal.
Replay retains those audit records without rebuilding them as model tool groups.
Journal failure stops both lanes before further effects are admitted.

Cancelling the model turn leaves independent user operations active. Cancelling
an operation, unloading its calling plugin or closing the core cancels its work;
owned SDK subprocesses are drained before completion. Concurrent tools cannot
clear, restore or compact the shared conversation or start a second turn there.
The TUI cancels a plugin's independent operations when its last attached pane
closes via `[x]`, Alt+Q or Close. Other plugins and the main model remain active.
If another pane from that plugin remains attached, the surface's close handler
owns finer cancellation instead of the host cancelling every plugin operation.
Reload waits for all active operations. Trusted replacement services must uphold
these boundaries themselves, including cancellation and resource cleanup.

Trusted plugins use the same service chain as the defaults:

| Service | Replacement responsibility |
|---|---|
| `service.agent.run` | The prepared turn's model/tool orchestration algorithm |
| `service.agent.batch` | Scheduling tool calls, including bounded parallel execution |
| `service.agent.tools` | Effective tool definitions before each turn or interactive invocation |
| `service.agent.instructions` / `service.agent.finish` | Base instructions and completion policy |
| `service.context.prepare` | User-content preparation and attachments |
| `service.context.manage` | Context pressure management before a default model step |
| `service.context.compact` | Conversation compaction |
| `service.session.append` | Journal-event persistence |
| `service.model.stream` / `service.model.capabilities` | Model transport and capacity |
| `service.auth.login` / `service.auth.status` | Login and authentication status |
| `service.agent.clear` / `service.agent.compact` | Session controls exposed through `$` |

Declare provided service names in the manifest's `provides` list to select a
specific implementation using `serviceProviders`. Missing selected providers
raise an error. A failed explicitly selected provider is not silently replaced
by the built-in backend. Ordinary middleware faults continue downstream, using
an already started continuation rather than executing its effects again.

`service.agent.run` receives `{ turnId, context }`. `AgentTurnContext` is exported
from `@agent-compositor/core`. It exposes:

- snapshots of messages, tool declarations and the prepared request;
- `append` and `replace` for conversation state;
- `stream` through accounted, budgeted model transport;
- `execute` for a batch through the normal tool permission path;
- `publish` through assistant-text hooks, returning the transformed text for
  the strategy's accumulated answer;
- `manageContext`, `compact`, cancellation and configured step limits.

The host still prepares the prompt and emits turn lifecycle events. A strategy
returns `{ value: { text, error?, metadata?, usage? } }`; the host records the
final answer and completion/failure. The optional
`AgentCoreOptions.resolveUserPromptTool` receives the submitted and rewritten
text for a direct user prompt. It can return `{tool, args, prompt}` to prepend
one guarded tool call to the turn with the supplied model-facing prompt. The
call's result enters conversation history and a tool failure ends the turn.
Provide `formatResult(output)` to finish the turn with a local response.
The configured app uses this path for `/skill` and `/loop`.

Middleware can observe a
default turn without implementing its algorithm:

```ts
export const hooks = {
  "service.agent.run": async (event, $) => {
    const result = await $.next();
    // Inspect or transform the downstream TurnOutcome here.
    return result;
  },
};
```

Contexts are invocation-scoped capabilities, not JSONL or renderer payloads.
They reject calls after their turn ends or a hook times out. The host binds
their signal to the current hook as well as the turn. A custom strategy owns
its algorithm and must use the supplied signal and limits. It does not inherit
the default loop's retry or completion-check sequence automatically. Tool and
model calls made through the supplied capabilities retain permission and token
accounting. Turn usage is collected by the host, so a replacement strategy does
not need to reimplement usage totals for those calls. Direct host operations by
trusted JavaScript are not sandboxed.

`service.agent.batch` receives the pending calls and an `AgentToolBatchContext`.
Its `execute(call)` retains per-call permissions, accepts only this batch's IDs
and executes each ID at most once. For parallel scheduling, await all desired
`context.execute` promises. Unscheduled calls receive explicit error results;
started calls settle before another model request. This preserves tool/result
groups in the transcript. Ordinary tool-call middleware transformations are
applied before permission evaluation and actual execution.

## Middleware, ordering and extension events

`next()` supports both existing pass-through returns and awaited downstream
results. Generator output continues streaming while an outer hook awaits its
continuation. A wrapper failure after `next()` never replays the lower action.
Within a tier, optional manifest `priority` sorts lower numbers first; equal
priorities preserve registration order.

Budgets race uncooperative asynchronous hooks instead of only setting an abort
flag. Waiting on `next()` pauses the own-time budget. Expired invocations cannot
make further effects through the `$` API. JavaScript running synchronously in
the host cannot be forcibly preempted, and already-started external effects are
not rolled back. Tool implementations must cooperate with their supplied
signal. These mechanisms are not process isolation.

`Runtime.emit(name, input, signal?)` and `HooksHost.emit(name, input, signal?)`
can receive caller cancellation separately from catalog data. It aborts the
dispatcher wait and fences late continuations; it does not invoke the normal
fault fallback or replay a downstream effect. Unregistering a plugin revokes its
active invocations, and closing a hooks host revokes its remaining emissions.
The two-argument behavior and ordinary budget policy remain available. Do not
serialize live signals into an extension payload.

Plugins can pass an operation signal to `$.emit(name, input, signal)`.
The operation uses both that signal and the plugin SDK's existing lifetime.
This also lets a trusted plugin cancel a specific `$.background()` operation
without unloading the plugin or cancelling another background operation.

A trusted workflow plugin can call `$.captureBackgroundHumanOwner?.()` before
detaching from an authorized tool call. When the host supplies an owner,
`owner.open({runId, generation, signal})` binds input to one attempt. Run the
worker scheduler through `attempt.run` and call `attempt.close()` during cleanup.
Core attaches the scope when that plugin instance spawns a worker through its
background SDK. The attempt, plugin and Core lifetimes all revoke the scope.
See [AG-UI worker input](architecture.md#ag-ui-and-the-browser-example) for a
host that routes these requests after the chat turn.

`service.agent.spawn` accepts a configured `profile`, request-local
`reasoningEffort`, and a list of `disallowedTools`. Core carries tool exclusions
into descendant agents and checks them independently of permission rules and
plugin tool lists. The reasoning setting flows to model requests in that
worker's context. An explicit effort on a descendant sets its own value.
When a caller supplies `outputSchema`, it needs to leave `StructuredOutput`
available to the worker.

An in-process caller of `service.agent.spawn` can supply `onProgress(snapshot)`.
A snapshot contains cumulative `tokens` and `toolCalls` for that worker and
can include `currentTool` and `lastTool: { name, ok }`. The names describe calls
handled by that worker. Token totals use the Core's normal model accounting.
The observer receives a final snapshot with no active tool at settlement.
Core ignores observer errors and does not wait for returned promises.

`onActivity(event)` is an optional in-process observer on `service.agent.spawn`
for the individual worker's model steps, tool states and human input states.
The events contain metadata such as a registered tool name and outcome. Core
delivers events in order and ends observation on cancellation or settlement.
Workflows uses this observer to build its per-attempt history.

Use `drainOnAbort: true` on `service.agent.spawn` when replacing an attempt.
Core binds cancellation to that call and waits for its worker and descendant
cleanup before returning the abort. Pass the attempt's signal both in the
payload and to the service call. A trusted host that replaces the spawn service
provides the same drain guarantee for that option.

Set `isolation: 'worktree'` on `service.agent.spawn` for a separate worker
checkout. An embedder provides `createSubagentWorktree({ cwd, agentId, signal })`
on `AgentCoreOptions`. Return an absolute working directory, its branch, and a
`close()` callback that returns `removed` or `retained`. Core drains the
worker before closing the lease and calls optional `onWorktree` observers with
the active and final checkout states. The CLI provides a Git-backed adapter.
When the worker starts in a subdirectory, the lease can also return the
checkout's absolute `root` for overlap checks.
Core adds system instructions with the effective worker directory, the
corresponding source directory, and guidance for working with relative paths
and reporting changes. A worker's explicit system prompt can coexist with
these instructions. Ordinary descendants receive the same worktree context.

An embedder can provide `prepareSubagentWorktreeContext({ cwd, signal })`
to build startup instructions and reference resolvers for the leased
checkout. Core calls it once for the new checkout and uses that context for
the worker and its ordinary descendants in the same checkout. If preparation
fails or is cancelled, Core still closes the lease. The configured CLI and
Web app load the instructions from the leased checkout.

`service.workspace.readSnapshot` captures bounded UTF-8 text from a regular
file in an attached workspace. The caller supplies `path` and `maxBytes` up to
256 KiB. Core requires the stock `read` tool and an existing allow decision for
the canonical path. Tool guards can still deny it. A file-backed review can use
the captured text directly without reopening the file during execution.

Tools can opt an input into `ToolSpec.requiresManualApproval(args)`. Core
honors permission denials and asks the user once for permitted inputs that opt
in. The automatic permission reviewer receives no such input and approval
doesn't persist a wider rule for future calls.

Core-owned terminal records preserve cooperative plugin observation after an
operation is cancelled. Their SDK authority remains the original cancelled
authority; observation does not grant new effects. A shared 1000 ms grace starts
when that authority is cancelled and covers its later terminal records. A hung
observer cannot extend it, and cancellation during an existing observer never
replays that hook. The authoritative outcome is still journaled and broadcast
when observation expires; journal failure continues to fail closed.

Only a resolver that owns a cancellation-aware resource may opt into
`setResolver(name, handler, {settleOnCancel: true})`. Its actual promise is joined
before the emission settles, including on cancellation. The standard SDK process
and built-in shell services use this for process closure. Generic resolvers keep
prompt cancellation; opting into settlement does not make an uncooperative
provider safe. Hooks-host shutdown also joins retained standard SDK processes.
An explicitly owned resolver can also use `preserveResultOnCancel: true` with
settlement joining to return an already-started structured cancellation or
committed lifecycle result. Standard shell/tool services and trusted application
resume/archive controls use this ownership; generic resolvers do not acquire it.
Effect authority is still revoked immediately, and retired invocations cannot
start `next()` or a fallback effect. Host-controlled cooperative retirement has
a separate 100 ms settlement bound for an already-running handled response;
it does not wait indefinitely for an ignored hook.

`AgentCore.close(signal?)` and `BuiltApp.close(signal?)` join one teardown promise.
A caller can cancel an already-waiting lifecycle dispatch, including a declared
long `session.end` hook; shell and SDK process closure still runs in the finalizer.
Normal foreground interruption does not cancel those cleanup hooks. Journal
failure separately revokes lifecycle effects, and remains available as
`core.failure` while teardown completes. These are owner-lifetime controls, not
OS isolation or a SIGKILL cleanup guarantee.

A native hooks module can export `events: EventDef[]` alongside `hooks`. Define
names under `plugin.<manifest-name>:<event>` using `defineEvent` and schemas.
Definitions are local to the runtime, validated before registration, and removed
on unload. Another runtime is unaffected. An extension cannot overwrite a host
event or claim another plugin's namespace. Hooks referring to another plugin's
events require that owner's definitions to be registered first.

Registration validates the whole contribution before exposing hooks, avoiding
orphan handlers from failed modules. Reload also validates the next composition
before replacing the active one. All changes to enablement/configuration still
use the existing reload/restart workflow; this is not a general live config
editor.

Rendering hooks cannot use mutation services, model calls or agent controls
through the public API. Render-only plugins cannot call non-UI mutation services
from other hooks either. Private forms retain their guarded host channel.
`await $.auth.status()` uses the replaceable service; synchronous field reads on
the returned handle retain the legacy host snapshot for source compatibility.

### Background subagent tasks

The `task` tool waits for its worker by default. `runInBackground: true` admits
an ordinary delegated subagent under the current Core and returns its ID, label
and state immediately. It uses the same named role selection, tools, permissions
and worker budget as a foreground call. This option is available in the
session owner. Delegated workers can still use the foreground tool where allowed.

`service.agent.task.start` is the interceptable admission service.
`service.agent.task.control` lists tasks, reads one result, or stops one task
and waits for cleanup. Integrations can subscribe to metadata-only `task.updated`
events or call `core.listBackgroundTasks()` for a synchronous snapshot.
`task_control` exposes the same operations to the model. Stop participates in
the normal model tool permission policy. User-facing controls can stop an
owned task independently of the current model turn.

Each Core supports up to four active tasks and keeps the latest 32 settled
tasks available. A result contains up to 4,000 characters of worker text.
Normal completion or failure queues one harness-authored follow-up. Interrupting
the main turn leaves its background workers active and pauses automatic replies
until the conversation continues. Stop cancels only the selected worker and
does not schedule a follow-up. Clear and close abort and drain all owned workers.

With a session journal, the Core records admission before starting the worker
and commits its result before publishing settlement. Resuming the same session
restores recent task IDs, statuses and results. A worker with no terminal record
appears as stopped. Replay does not run workers, reissue pending approvals, or
send fresh completion prompts. Clearing the session removes the restored task
list on subsequent resumes. Forked sessions do not inherit tasks. Embeddings
without a journal retain tasks in memory. One-shot CLI execution closes the
session when its main response finishes.

`task({ prompt, resumeFromTaskId })` sends follow-up instructions to a saved
worker context and returns a new background task ID. The source task remains
available under its original ID. The host equivalent is the interceptable
`service.agent.task.continue` service. A checkpoint must belong to the current
session and come from a completed or stopped ordinary worker. The child
inherits its original role and system override and uses the current tool and
permission policies. Previous tool calls are context for the model. They are
not executed by replay.

Worker checkpoints are private journal data containing up to 256 KiB of
conversation, including tool messages. They are never included in task status
or update events. The built-in loop saves the prepared input and the results
of each fully settled tool batch. It clears the checkpoint before admitting
the next batch. If a worker stops mid-batch, the task keeps its stopped status
and cannot be continued from older context whose knowledge of side effects may
be stale. A legacy, oversized, or failed task may also have no checkpoint.

### Named subagent roles

Declare project or user roles with `agent.subagents` in the regular
composition file. For example, in a project's
`.agent-compositor/agent-compositor.jsonc`:

```jsonc
{
  "agent": {
    "subagents": {
      "reviewer": {
        "description": "Inspect source and report review findings.",
        "instructions": "Read the requested files and cite evidence for each finding.",
        "allowedTools": ["read", "glob", "grep"],
        "maxSteps": 8
      }
    }
  }
}
```

Select a role with `task({prompt, agentType: 'reviewer'})` or with
`agent(prompt, {agentType: 'reviewer'})` in a JavaScript workflow. Set
`enabled: false` to disable the role in a layer. Optional fields include
`profile`, `reasoningEffort`, `disallowedTools`, and `maxTokens`. A role's tool
list intersects the tools available in the parent and runs under the host's
ordinary tool permissions. The role's instructions augment the Core's base
instructions for the worker.

Set `autoCompactWindow` to a token count from 256 to 1,000,000 in JSONC or
Markdown. It lowers the automatic compaction threshold for the worker, including
prompt sections and tool schemas in the token estimate. A nested worker uses
the tightest configured threshold from its worker ancestry. Existing compaction
cadence and host limits still apply. The model's context window and output
reserve are independent of this threshold. Hosts with compaction disabled keep
it disabled for the role.

Use `permissionMode: dontAsk` in Markdown or JSONC for a role that works with
existing permissions. Tools and file references that require new approval
are denied before automatic review or a human permission prompt. Existing
allow rules and valid session approvals still apply. Descendants inherit
`dontAsk`, including roles with `permissionMode: default`. The setting covers
permission approvals, so ordinary questions through `ask_user` still use the
host's question channel.

Set `isolation: "worktree"` on a role to require an isolated Git checkout when
it is selected through `task`, JavaScript Workflows, or `service.agent.spawn`.
This requires a Git-backed host. Start a fresh task if a saved background
worker's role has since changed to require isolation.

Set `background: true` to schedule `task` in the background when the role is
selected by the main agent in an interactive session. The tool returns the
session-owned task ID, including when the call passed `runInBackground: false`.
Role scheduling defaults are disabled for one-shot CLI prompts and nested
`task` calls. JavaScript `agent()` keeps the lifetime of its workflow. An
embedder can disable the role default with `taskBackgroundDefaults: false`.

Set `omitClaudeMd: true` to run the role and its delegated workers without
automatically loaded user and project instruction files. This covers startup
instructions and nested rules discovered on reads, edits, and `@` references.
Explicit file previews and file reads still use the ordinary permissions.
The host system prompt and role instructions remain in effect.
Embedders can supply omittable startup text as `projectInstructions` and keep
managed policy in `systemPrompt`. The worktree context callback and the
prompt preparation context receive `omitProjectInstructions` for these roles.

Declare `skills` on a role to preload up to 32 named skills before its first
model request. JSONC accepts an array. Markdown accepts an array or
comma-separated names. The configured host resolves project skills in the
worker's checkout, including `.claude/skills`, with nearer directories taking
precedence. Skills from user configuration and enabled plugins are also available.
Preloads use the worker's `service.skills.load` resolver and existing `skills`
permissions, without adding the skill tool to a role's allowed tool list. Missing
skills, skills requiring approval, and skills marked `disable-model-invocation`
are reported as unavailable in the worker context. Full bodies are injected as
text within a 48,000-byte budget, and each delegated role loads its own list.
`agent.skills: false` disables preloads in the configured host. Embedders can
set `roleSkillPreloads: false` on `AgentCoreOptions`.

Set `memory: user`, `memory: project` or `memory: local` on a JSONC or Markdown
role to give that role persistent notes. The configured CLI and Web host use:

| Scope | Directory for each role |
| --- | --- |
| `user` | `~/.claude/agent-memory/<role>` or `$AGENT_HOME/agent-memory/<role>` when set |
| `project` | `.claude/agent-memory/<role>` under the owning Git checkout root, or the launch directory outside Git |
| `local` | `$AGENT_HOME/projects/<project-id>/agent-memory-local/<role>` under private application storage |

For a plugin-qualified role, the storage directory uses `plugin-` followed
by the SHA-256 of its complete role ID so the same ID works across filesystems.

The default application home for local scope is `~/.agent-compositor`. Project
and local memory follow the application that launched a worktree worker. They
survive cleanup of its checkout. The host includes a bounded preview of
`MEMORY.md` and recent notes before the first model call when read policy allows
it. Workers can call `agent_memory` to read the current preview or append a note.
Each append writes a separate Markdown file under `notes/` and requires the
normal tool permission for mutations. If the role declares an `allowedTools`
list, include `agent_memory` to expose the tool. Review or edit the Markdown
files directly to curate older notes. Embedders can supply a role-bound store
with `prepareSubagentMemory` on `AgentCoreOptions`.

The configured CLI and Web host also discover Markdown roles at startup. Save
this example as `.claude/agents/reviewer.md`:

```markdown
---
name: reviewer
description: Inspect a change in a private checkout
tools: Read, Glob, Grep
model: inherit
effort: medium
maxTurns: 8
isolation: worktree
---
Inspect the requested files and cite evidence for each finding.
```

Search order is `~/.claude/agents`, then the project's `.claude/agents` directories
from the closest Git root through the launch directory. Each search includes
subdirectories. A nearer definition wins by `name`, and explicit JSONC roles
have the highest priority. Duplicate names within a single directory tree use
the first definition in sorted scan order and produce a warning. Restart the
app to pick up Markdown changes.

Enabled Claude plugins can also supply roles through their `agents/`
directory and the `agents` manifest field. A role in
`review-kit/agents/security/audit.md` can be selected with
`task` and `"agentType": "review-kit:security:audit"`. Use the same ID in
a workflow. Role IDs include the plugin name and any directories below the
declared agent directory. An explicit JSONC role with the same ID takes
precedence. Reload applies plugin role changes to idle sessions, and disabled
plugins stop contributing roles. [Plugin packaging](plugin-standard.md#claude-plugin-agents)

The Markdown body supplies role instructions. The loader maps Claude tool names
such as `Read` and `Bash` to `read` and `exec`. `tools` and `disallowedTools`
accept exact names as a list or comma-separated text. `tools: "*"` inherits the
parent tool set. `maxTurns` sets the Core step limit. Use `model: inherit`, a
configured profile name, or a model ID that matches one configured profile.
Unconfigured `haiku`, `sonnet`, `opus` and `fable` aliases inherit the session
model. Use `profile` in place of `model` to require a specific profile. Markdown
also accepts `background: true` for interactive `task` launches.
Use `omitClaudeMd: true` in Markdown for a self-contained role.

Invalid files, unsupported controls such as `hooks`, `mcpServers` and permission
modes other than `default` or `dontAsk`, and argument-level tool patterns
produce diagnostics and skip the affected roles. Symbolic links are skipped
in conventionally discovered directories. Hosts using `fixedConfig` provide
local roles explicitly. Activated plugin roles use the same composition path.
Embedders can call `loadClaudeAgentRoles` from
`@agent-compositor/app` to discover definitions for a Core they construct.

Embedders supply a `subagentTypes` record on `AgentCoreOptions`.
`service.agent.type` returns a role's revision, configured model defaults,
isolation and the effective background default for `task` in the current Core.
Host applications may pass that revision as `agentTypeRevision` when calling
`service.agent.spawn`. Workflows records it with each named-role effect.

## Verification

Runtime/core tests exercise real middleware return flow, generator streaming,
uncooperative hook timeout, priority, atomic registration, event namespace
ownership, replacement strategies, parallel scheduling, permission checks,
accounting, context expiry and delegation with exact inherited tools.

The application integration tests load executable extensions from isolated disk
directories, replace a tool schema/handler and turn strategy, exclude unwanted
modules before import, run without coding capabilities, reload, resume, and
replace the standard login service. They do not implement or contact any
professional-domain API.

The installed-binary release smoke also loads an external extension, its private
event schema and exact tool set, executes its replacement turn strategy and
resumes its session with no fallback-model request and no Node/Bun on PATH.

The event catalog has a committed signature baseline for catalog 0.17. It checks
that existing schemas and aliases survive this additive extension; schema
changes need an explicit compatibility review. This conservative check does not
prove semantic compatibility of arbitrary plugin code.

The journal seam replaces event writes independently. The selected
`service.session.append` implementation must acknowledge a successful write with
`{value:true}`. A denial, fault or missing acknowledgement stops the core and
blocks further execution in that instance. Repair storage and reopen/resume the
session to continue. A core without a configured journal remains usable in memory.
A new or queued user prompt is admitted only after its recovery intent is acknowledged;
when a persistent journal is configured, the intent supports explicit recovery.
The prompt cannot start until its later `prompt.queued` write is acknowledged.
Cancellation can remove a waiting prompt without waiting for that later write.
An accepted ordinary queued prompt cancelled by interruption is immediately
available for explicit review with `/recover`; an input interrupted before
admission stays in the editor instead of appearing in that in-memory list.
New user input, queue and steering intent records carry a host-assigned recovery
order. Replay uses it to retain their relative order even when a custom journal
acknowledges concurrent intent writes out of order. Older records without this
metadata keep their journal order ahead of ordered entries; they are not rewritten.
Custom journal implementations must preserve the complete event payload,
including this metadata, for that ordering to survive a restart.
A steering notification is recorded separately from its application at the next
model step. An accepted steer that did not reach that boundary is offered for
explicit review with `/recover`, including when the current turn finishes first.
Command admission is not a durability receipt, and an in-memory journal does
not survive process exit.
Before the journal chain runs, the core snapshots each payload using JSON
serialization. Backends receive detached JSON records, including when a live
service input contains an AbortSignal; they do not receive live signals or
callable host capabilities. Hooks and execution retain their original inputs.
Serialization errors fail closed through the same journal failure path.
Rejected unknown tools and calls omitted by a batch strategy have no normal
`tool.call` hook. Their `tool.result` journal record carries host-only
`replayToolCall` data so resume can reconstruct the model call and rejection
without invoking a tool or hook again. Older records without this field cannot
reconstruct those arguments. The field is journal metadata, not a new
`tool.result` hook input.
The default journal propagates creation and append failures; the default store
serializes concurrent appends within one store instance. This is not a cross-process
transaction or an exactly-once guarantee for external effects. Terminal success
is published to subscribers only after the journal acknowledges it; a storage
failure is still reported through the live failure channel.

The selected
`sessionProvider` replaces the assembled storage stack, including history and
resumption; `ui.controllers` replaces its UI controllers. Their contracts and
external-extension checks are documented in [ui-controllers.md](ui-controllers.md).

### Task state inputs and ownership

`task_plan` accepts `in_progress` as an alias for `running`, and `todo` accepts
`running` as an alias for `in_progress`. Each tool validates before normalizing
its owned output/storage representation; input arguments remain unchanged for
audit. Saved plans use `running`, Todo results use `in_progress`, and the frozen
`service.todo.update` schema remains canonical. Other unknown states are rejected,
and Todo does not gain the plan's `blocked` state. Both active plan spellings
remain unfinished in the completion policy.
Missing fields, duplicate IDs and unsupported plan states report the specific
`task_plan.tasks[index].field` rather than silently inventing values. Validation
failures do not overwrite the saved plan.

Default Todo memory is local to `registerDefaultResolvers`/AgentCore rather than
the JavaScript process. Separate cores and ephemeral task children therefore do
not share an implicit list. Custom service providers and the Todos plugin's
explicit persistence/restore behavior retain their existing scope and formats.

### Model-facing tool text

An executing model tool may publish live progress through
`ToolContext.reportProgress?.({ progress, total, message })`. The host
associates it with the active tool call and sends `tool.progress` to Core
subscribers. Progress is transient and does not affect the tool's eventual
result. Callbacks retained beyond completion or cancellation are ignored.

A successful `ToolResult` may include optional `modelText` alongside `data`.
Callers, UI observers and `tool.result.output` retain the structured data; the
model receives the explicit text. Empty/absent text uses the existing JSON
presentation, and failure results retain their actual error. Text is data, not
authorization or a replacement for verification evidence.

A successful tool result may also supply `images` with one PNG or JPEG for
model context. The host checks base64, file headers, a 512 KiB byte limit and
a 2048-pixel limit per side. It attaches accepted images to the corresponding
model tool message and journals them for replay. Hooks observing
`tool.result` and independent user-tool calls receive the structured result
without this model-only field. Adapters that cannot encode image tool results
send the text with a note.

Built-in `read` uses this view for ordinary UTF-8 source: one JSON metadata block
contains the returned page's exact edit anchor, line count and truncation status, followed
by source with literal line breaks. It does not decode literal backslash escapes
or alter the file. LF/CRLF, tabs and Unicode remain intact. Source with terminal
control characters keeps the existing JSON-escaped view; binary rejection is
unchanged. Custom read providers without a string `content` retain their prior
representation.
An empty result past the end of a file gives the model the valid offset range.
The native resolver omits the edit anchor for those offsets.
The optional `service.file.read` input `format` selects raw UTF-8 text
(`"text"`), a raster file (`"image"`), or a Jupyter view. Native path-only
reads also detect PNG and JPEG by signature. An image result includes an
`image` descriptor and internal `modelImages`. The core tool uses the
descriptor for observers and validates the image separately for model use.
`"notebook"` selects cell source.
`"notebook-outputs"` selects stored textual execution results. Providers supporting these formats
return `content`, `totalLines`, `truncated`, an optional `nextOffset`, and
`notebook: { totalCells, offset, returnedCells, snapshotHash }`. The snapshot
hash is the SHA-256 of the original file bytes. The core tool applies its
character pagination to this projection and omits text anchors. Without a
format, ordinary text content retains its existing shape.
The `"notebook-image"` format takes a cell offset and optional 1-based
`output` number. The service returns a single selected image's metadata and
`modelImages` for internal tool consumption.
`notebook_edit` uses the `edit` permission dimension with the notebook's
canonical path and runs through `service.file.edit` with the snapshot
precondition. Its internal `service.file.readText` request supplies
`maxBytes` for the preimage. An omitted limit retains the existing raw text
service behavior.
Native reads page dense content before applying the general presentation bound;
follow `nextCursor` before `nextOffset` as described in
[read pagination](agent-features.md). Custom service content is paged by the tool
as well; incompatible whole-window edit anchors are omitted from partial pages.

Built-in `exec` and `exec_output` use a separate readable view when the result
has string stdout and stderr. A `Command metadata (JSON)` header contains `result`
(all non-stream fields) and `presentation.sanitized`; separate labeled stdout and
stderr bodies follow with literal line breaks. Terminal sequences are removed
from the display and remaining unsafe controls are visibly escaped. LF/CRLF,
tabs, Unicode and literal backslash sequences remain intact. Metadata JSON escapes
control characters without changing their decoded values. The streams are
untrusted process output, not instructions or guarded edit source.
Each displayed stream retains up to 48 KiB, split between its beginning and end
when truncated. The omission marker and `stdoutOmittedBytes` or
`stderrOmittedBytes` presentation field count omitted bytes after sanitization.
This keeps a long stdout from hiding stderr diagnostics; full raw streams remain
in the structured result subject to the shell's own capture limits.

Structured data, exit codes, running/done flags, job IDs, durations and truncation
fields remain unchanged for callers and verification. A nonzero process exit is
still a failed check even when the tool call itself returned data. Launch receipts
without streams and nonstandard results retain their JSON view; actual tool errors
retain their error path. Current command observations for compaction come from
structured host results, including during replay, rather than parsing displayed
logs. Unknown status cannot become success from a printed or overridden exit-code
string. Older message snapshots with no structured command observation retain
their existing legacy JSON fallback.

The 128 KiB UTF-8 model-result bound applies to both forms, including unusually
large non-stream metadata. Oversized text becomes
a bounded JSON preview explicitly marked incomplete, without a top-level edit
anchor. The exact bounded view is journaled in optional `tool.result.modelText`
(catalog 0.31) and restored on replay, which applies the same byte bound to
external records. Older records retain their existing reconstruction. Consumers
needing structured results should use `output`, rather than parse model prose.

One completed tool batch has a shared 200,000-byte UTF-8 budget for its
successful results in model context. When the batch exceeds the budget, the
core replaces the largest presentations first with an incomplete preview or
omission marker. Each tool call retains its result slot. Use a smaller read or
query when a preview leaves out evidence needed for an edit.

The journal keeps the structured result and records any batch replacements
before the next model request. Resume applies those replacements to the same
batch and carries forward the bounded host observations used by compaction.
The tool observer still receives its original result and the ordinary tool
error path applies to denied and failed calls.

### Approaching the step limit

In the default loop, once tools have been used, the host sends a request-only
reminder when one or two model steps remain (for limits of at least three steps).
It asks the model to prioritize authorized work and verification and to report
unfinished work honestly. It does not run a command, grant permission, reserve
a verification step, or increase the limit. Provider request limits and token
budgets can stop a turn earlier. Custom run strategies own their own behavior.
The reminder is not saved in conversation history and cannot misstate the
budget of a later turn. The host also discards the exact obsolete reminder saved
by earlier versions when starting a new turn.

### Repeated query recovery

The default loop tracks tools explicitly declaring `loopGuard: "query"` on their
`ToolSpec`. Built-in `read` and Callix `glob`/`grep` opt in. This declaration is for
finite read-only observations; omit it for polling, streaming and effects. It
does not grant permissions or enter the model's tool schema. Legacy unannotated
tools and selected replacement run strategies retain their behavior.

A model step containing annotated query observations is repeated when every
effective tool/argument/result observation is already in the recent window. Object
argument key order is ignored; paths are not rewritten. The window retains at most
256 observation hashes and compares the text actually visible to the model. No
result is cached or substituted: each permitted call still executes normally.
Alongside successful queries, an `ENOENT` returned by the executed built-in
`read` tool and a native `read` argument-validation failure are tracked as
observations. This bounds cycles that alternate empty searches with reads of
the same missing file or identical invalid arguments. Validation failures still
occur before file access and approval. Denials, other errors,
intercepted results and extension read failures are not treated as missing-file
observations.
After three repeated steps, the model receives one recovery reminder for that
streak. Six repeated steps stop the turn with preserved progress and an error.
When a compatible `glob` query is actually available, the reminder may suggest
an explicit `{"pattern":"**/*"}` call for unknown paths. This is guidance only:
it executes no discovery and grants no permission.
The first novel observation does not count toward those six steps. A new result
or query resets the repeated-step count; a non-query or other failed step, new turn or user
steering resets the window too. Context replacement, including compaction, resets
it so a new context can reread prior evidence. Duplicate calls within one model batch count as
one step. Alternating previously observed queries can still form a repeated streak.

Configure the positive integer `agent.maxRepeatedQuerySteps`, or the equivalent
`AgentCoreOptions.maxRepeatedQuerySteps`, to change the default six-step ceiling.
Smaller ceilings may stop before the three-step reminder. Polling tools such as
`exec_output` remain unannotated. An extension selecting its own tool definitions
can omit the flag for a read used as a deliberate poll. This is bounded recovery
for repeated observations, not a semantic proof of task progress or correctness.

### Repeated failed-check reminder

For a narrow set of conventional foreground check commands executed through
the built-in `exec` tool, the default strategy also compares the command
arguments, nonzero exit code and captured stdout/stderr. If the turn remains
active after the same failed observation appears twice, it gives one reminder
to inspect the diagnostics.
Read-only query observations may occur between the checks; an untracked call,
different output or command, user steering, context replacement or a new turn
resets the streak. The reminder does not stop, retry or authorize commands, and
identical captured output does not prove that the workspace or external state
is unchanged. Denied, interrupted, timed-out, background, composed shell and
unrecognized commands are not treated as completed failed checks.

### Coding completion checks

With `agent.instructionsPreset: "coding"`, the default completion policy asks for
verification after successful built-in `write`/`edit` calls even when no task plan
was saved. General instructions retain their prior plan/explicit-verification
behavior. `agent.verifyCompletion: false` still disables these default checks;
an explicitly selected `service.agent.finish` provider can replace the policy.

If every attempted built-in write or edit failed in the turn, the completion
policy requests a correction or a report explaining the outcome with
`[no file changes]`. A permission refusal stays binding. If a separate tool
made a change, identify that tool and its evidence in the report. The marker
describes the failed write/edit attempts. It does not certify the report or
substitute for running a check.

A recognized check must follow the latest successful built-in edit. Foreground
`exec` and configured `project_check` runs require exit code zero. Common check
names include test, typecheck, check, checks (including `node checks.mjs`), lint,
build, verify, pytest, vitest and ci.
Starting a background shell is insufficient: a matching later `exec_output` must
report `done: true` and exit code zero, without successful cancellation. Read the
actual terminal result before reporting that a background check passed.

Recognized check attempts that were not refused by permission policy remain
verification obligations throughout the current turn, including attempts before
the latest edit. Each needs a current successful result after that edit. Editing
does not erase an earlier failed check or make an earlier pass fresh; passing a
different check does not clear it. Check identity uses the tool, exact trimmed command or configured
check name, and explicit working-directory argument. A successful rerun of the
same check resolves its failure. Background attempts remain unresolved while
running or cancelled; observations from an older attempt cannot replace a newer
result. A background attempt started before the latest edit remains stale even if
its output arrives afterwards. This does not infer equivalence between differently
written commands or prove that the recognized command tests the right behavior.

Permission refusal is not an executed failing check. The core preserves optional
`denied: true` on the tool records passed to `service.agent.finish` (catalog 0.29);
older records may omit it. A refusal-only check from before the latest edit does
not itself create an old execution obligation. It also cannot erase a prior
non-refused attempt of that check. When an unresolved verification call was refused,
the default completion feedback explicitly forbids rerunning
that call or bypassing the refusal. Independently authorized checks can supply
additional evidence, but do not turn the refused check into a pass. Explain the
remaining limitation with `[verification unavailable]` rather than claiming all
checks passed. Execution failures without refusal retain the usual repair and
authorized rerun guidance.

The existing bounded completion-feedback loop remains in force; repeated missing
verification leaves the turn failed with saved progress. A concrete reason with
`[verification unavailable]` or `[checks not applicable]` still reports a genuine
limitation. This policy is a reminder based on recorded tool evidence, not proof
that an arbitrary command or model assertion establishes project correctness.
Independent acceptance tests remain necessary.
