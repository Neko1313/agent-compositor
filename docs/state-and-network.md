# Project storage and networking

## User data

By default, the application separates shared configuration from runtime state:

```text
~/.agent-compositor/
  agent-compositor.json        # global application settings
  mcp.json, proxy.json, ...    # global component settings
  plugins/                    # user extensions
  marketplaces.json          # user marketplace registrations
  credentials.json           # private credentials
  approvals/                 # saved project approvals
  plugin-state/<plugin>/      # plugin memory with scope=global
  projects/<directory>-<hash>/
    project.json              # canonical cwd and migration version
    sessions/                 # session JSONL and metadata
    agents.json, worktrees/   # independent agents
    todos.json                # tasks
    workflows/                # code and replay journals
    turn-checkpoints/         # code/conversation snapshots
    layout.json, model.json   # local preferences
    memory.md                 # private memory for this project
    plugin-state/<plugin>/    # JSON state with scope=project
    session-state/<id>/<plugin>/
    cache/<plugin>/           # rebuildable indexes
<project>/.agent-compositor/
  agent-compositor.json      # project settings
  mcp.json, proxy.json, ...   # shared project overrides
  plugins/, skills/          # project extensions/instructions
  marketplaces.json         # project marketplace registrations
```

The identifier includes the canonical path and its hash, so directories with the
same name do not share sessions. Git worktrees have separate cwd/state.
Independent agents inherit application profiles and component settings from their
parent; local settings take precedence while runtime task/memory state remains
separate. Moving a checkout to a different path creates a new project identity.
`AGENT_HOME` selects an alternative user root; `AGENT_STORAGE_MODE=project`
explicitly enables the previous portable mode. XDG global configuration is also
supported. Application configuration precedence is user root → XDG → project
walk; component settings use global → project → private local preferences.
JSON objects are merged; arrays are replaced.

On first startup, runtime files from the old `<cwd>/.agent-compositor` directory
are copied into the new store without deleting the originals. A marker prevents
reimporting stale state. Migration covers sessions, agents, Todos, layout/model,
checkpoints, workflows, and legacy extension metadata. COMPOSITOR.md is copied to
private memory.md. Old directories remain available for inspection or backup.

Skills support global and project directories. `# note` saves private project
memory and `#global note` saves global memory owned by the memory plugin. Both
commands preserve the existing shared COMPOSITOR.md file in the project.

## Project instructions

At startup, the standard loader looks for `AGENTS.md`, `CLAUDE.md`,
`GEMINI.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md` in the user root
and the project's `.agent-compositor` directory. In a Git checkout it also
loads instructions from the checkout root down to the selected working
directory, in that order. Outside a checkout the selected project directory
provides the project-level instructions.
A [path reference](workspaces-and-web.md#attach-a-path) can also load
instructions scoped to the selected paths. The model receives those rules as
system context on the first request. File previews remain part of the
prepared user message. An applicable rule already sent with the reference
also counts for an edit or write in the model's first response.

The loader also reads Markdown files recursively under `.claude/rules`.
Files without a `paths` filter load alongside the directory's other
instructions. A rule with YAML `paths` becomes active when a native file tool or
explicit reference matches a path relative to the directory owning
`.claude/rules`. This rule applies to TypeScript under `src` and excludes
generated files.

```markdown
---
paths:
  - "src/**/*.{ts,tsx}"
  - "!src/generated/**"
---
Keep application imports inside the feature package.
```

`paths` accepts a YAML list or comma-separated string. Matching follows
`.gitignore` patterns and supports brace alternatives. A directory reference
matches its own path. During discovery by a file tool or reference, a rule
denied by read policy is omitted, including its filter. The rule tree shares
the workspace boundary and is scanned at most once per directory per turn
or reference submission. Discovery limits each rule tree to 4,096 entries,
4 MiB of rule source and 256 expanded patterns per rule.

Instruction files and active rules can import UTF-8 text with
`@./guide.md`, `@"path with spaces.md"`, or an absolute path inside the same
workspace. Relative imports start from the directory of the declaring file.
Imports in Markdown code and comments are ignored. The loader follows up to
five levels and 64 distinct in-scope paths per instruction group. A file
reached more than once through the same import graph is included once.
Missing, out-of-scope and unauthorized imports are skipped. Startup imports
use configured read rules. Path references and file tools check imports
through the normal read authorization flow.

Use `claudeMdExcludes` in the compositor configuration to exclude selected
instruction sources from automatic loading. Entries can be absolute paths
or glob patterns matched against absolute paths, including dot directories.
Both the discovered and canonical paths are checked. For example, this
configuration excludes archived instructions and a local rule tree.

```json
{
  "claudeMdExcludes": [
    "**/archive/CLAUDE.md",
    "**/.claude/rules/local/**"
  ]
}
```

The exclusions apply at startup, during scoped discovery and through imports.
They also suppress the corresponding instruction-load events. Explicit file
previews and ordinary tool reads still use the workspace and permission rules.

For a native model `read`, `edit` or `write`, the app discovers instruction
files in the target directory and its ancestors within the granted workspace.
When that workspace is the launch directory of a checkout, discovery also
uses the checkout's ancestor rule directories. This instruction lookup still
uses read policy and grants no additional paths to ordinary tools.
The next model request receives those instructions after the startup
instructions, from the outer directory to the inner directory. Each directory
is added at most once per turn. A grant for a single file gives no access to
neighboring instructions. Each instruction file discovered by a file tool goes
through read permissions and plugin checks. If a required instruction file is
denied or unreadable, the tool reports an error. Subagents discover instructions
using their own workspace and turn.

A successful `read` makes new instructions available to the next model
request. An `edit` or `write` leaves the target unchanged if its applicable
instructions were absent from the request that generated the call. The model
can review the new instructions and issue a fresh call, which goes through
the usual permission checks. A `read` and mutation from the same model response
use the same instruction context.

The `agent.projectContext: false` setting disables startup and file-tool
discovery. Explicit path references use the separate `agent.fileReferences`
setting.

Each load must fit in **120,000 UTF-8 bytes**, including the generated file
headings and separators. All startup instructions share one limit. Scoped
instructions for all references in a submission share another. File-tool
instructions share a third limit across the turn. Instructions are included
in full. If a limit is exceeded or an applicable instruction file cannot be
read as valid UTF-8 text, the corresponding load reports an error. Fix the
indicated file or shorten the combined instructions and retry. Instructions
from references and file tools both count toward the model's context budget.
Their text stays out of the saved transcript.

## Reasoning effort

Explicit provider profile references resolve only profiles actually configured
on the router; inherited object properties are not provider profiles. An unknown
profile is rejected before a model request or a reasoning-setting change.

Open Settings → Models & providers (or `/model`) and choose **Reasoning** under
the desired profile. It is also available in **Edit connection**. Save for this
project or all projects; project settings override global defaults. The active
profile's effort appears above the list and applies to subsequent requests,
including after restart. Changing effort preserves a manually selected model ID.
**Provider default** clears the explicit value, including an inherited legacy
value; it does not mean that the model disables reasoning.

Profiles store the optional `reasoningEffort` in `providers.json`, separately
from credentials. The UI offers protocol choices, not a guarantee that a selected
model accepts every choice. Unsupported values can be rejected by the provider;
choose its supported level or Provider default. Existing custom gateway values
remain visible when editing.

An embedding provider can accept `CompletionRequest.reasoningEffort` as a
per-request override. The built-in transports use it ahead of the profile's
saved value. A JavaScript workflow supplies it with `agent(..., { effort })`,
so workers can use different levels on the same profile concurrently.

The transports send OpenAI-compatible `reasoning_effort`, Responses
`reasoning.effort`, Anthropic `output_config.effort`, or Gemini
`thinkingConfig.thinkingLevel` (uppercase enum). The available values and model
restrictions come from the provider: [OpenAI reasoning](https://developers.openai.com/api/docs/guides/reasoning),
[Anthropic effort](https://platform.claude.com/docs/en/build-with-claude/effort),
and [Gemini ThinkingLevel](https://googleapis.github.io/js-genai/release_docs/enums/types.ThinkingLevel.html).

## Plugin API

```ts
const config = await $.storage.config('my-plugin.json');
await $.storage.set('progress', { completed: 3 }, 'project');
const progress = await $.storage.get('progress', 'project');
await $.storage.set('preferences', { compact: true }, 'global');
await $.storage.set('cursor', { row: 4 }, 'session');
await $.storage.set('symbols', { items: [] }, 'cache');
```

JSON values are written atomically, bounded by the host write budget, and
namespaced by plugin. `get` returns undefined for missing keys. Operations pass
through `service.storage.config/read/write` and can be intercepted by hooks.
Writes during `ui.render` are forbidden. Traversal and symlink escapes are
rejected. `$.storage.paths` exposes home/state/project. `$.state` remains temporary
in-memory state; use storage to persist values across sessions.

Legacy `$.fs.read/write('.agent-compositor/...')` redirects runtime writes to
private state, with reads falling back to old/project/global files for
compatibility. Arbitrary Node fs calls are not rewritten automatically:
ToolContext provides `stateDir`, `settings(name)`, and `fetch` for native plugins
to use explicitly.

## Keeping Callix current

Callix saves its JSON graph and fingerprint in `cache/callix/index.json`.
The fingerprint is checked before reading the graph; a valid cache is reused after
restart. An active session debounces background refreshes after external source
edits, Git HEAD/index/refs changes in the working tree, and `project.changed`
events after write/edit. `.git`, state, node_modules, and build/dist directories
are excluded from source indexing. Systems without recursive watch still have
tool hooks and fingerprint checks on query. Indexing does not run as a continuous
polling loop.

```json
{ "background": true, "debounceMs": 750 }
```

These are callix.json settings. `background: false` leaves only refresh on query.
Processes, timers, and watchers are released on unload/close; background indexing
errors go to telemetry. During continuous edits, the index may lag until a
rebuild finishes; queries check the fingerprint rather than assuming an old graph
is current.

## Proxy routing

The replaceable default `network-proxy` plugin reads proxy.json and configures
the shared client through `service.network.configure`. Routing defaults to off.
Configuration is validated before model requests and network tools; an invalid
enabled proxy must not silently fall back to a direct connection.

```json
{
  "enabled": false,
  "url": "http://127.0.0.1:7890",
  "noProxy": ["localhost", "127.0.0.1", "::1"],
  "models": true,
  "tools": true
}
```

Set your endpoint, then use `/proxy on`; `/proxy status` and `/proxy off` display
and change the mode. Status hides the password in the URL. Local preferences are
stored in private state; the example endpoint is not enabled automatically.

Node uses Undici ProxyAgent/CONNECT; Bun uses its native fetch proxy support.
Native OpenAI/Anthropic/Gemini/OpenAI-compatible protocols and streaming are
preserved. Provider OAuth/refresh/quota and web tools use the same route.
Shell/MCP receive HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY for clients that support
those variables. Global process.env is unchanged. An explicit MCP server/command
env can override them. Arbitrary HTTP code in third-party plugins is not
intercepted automatically: use ToolContext.fetch or the client's own settings.
Socks and OpenAI-to-Anthropic protocol translation are outside this implementation.

Ollama remains available at `http://127.0.0.1:11434/v1`. This environment was tested
with `gemma4:31b-cloud` and `deepseek-v4.1-flash:1017-cloud`: the local Ollama
serves the API while inference runs in the cloud. OpenAI/Anthropic can be
configured later through the existing provider profiles and credentials using
the same transport.

## Native provider and proxy settings

Click **Settings** in the workspace bar, or run `/settings`, `/providers` or
`/models`. **Add provider** offers Ollama, OpenAI Responses, Anthropic, Gemini
and an OpenAI-compatible gateway. Enter a profile ID, base URL, model ID and
optional API key. **Test & discover models** calls the provider's model-list
endpoint without issuing a completion; choose a returned ID or enter one
manually when a gateway does not expose that endpoint. Existing profiles offer
edit, test, model selection and removal. Changing the ID in the editor creates
a copy. Removing a profile hides it for this project and retains its credentials.

Forms support mouse focus, Tab/Shift+Tab and arrow navigation, editable text,
masked passwords, toggles and selectable options. Ctrl+A replaces a whole field;
Ctrl+U clears it. Enter advances text fields or activates a selected button.
Escape cancels without saving. Connection testing does not save a draft.
`/login <profile>` opens a masked API-key form unless the profile already has a
configured OAuth device flow. The existing environment-variable login remains
available. Blank key/password fields retain existing credentials; use the
explicit removal switch to clear a stored value.

**Network proxy** opens the proxy form directly; `/proxy` and `/proxy configure`
do the same. Configure an HTTP(S) CONNECT endpoint, optional username/password,
separate model/tool switches and bypass hosts. SOCKS is not supported. Model
list requests use the same network client and proxy policy as completions.
`/proxy status`, `/proxy on` and `/proxy off` remain available.

Choose project or global scope when saving. Project connections and proxy
settings are stored in the private project state directory; global defaults use
`~/.agent-compositor/providers.json` and `proxy.json`. Project overrides take
precedence over global defaults. API keys use the private `credentials.json`
file. Authenticated proxy URLs are private settings, never shared repository
files. Writes are atomic with mode 0600. Model selection is restored from the
private `model.json`. Form drafts and API keys do not enter prompts, chat history or render hooks.
Form results bypass catalog events; proxy configuration is still consumed by
the existing storage/network service hooks. Displayed proxy status redacts URL
credentials. Visual bench inputs use fake credentials: its `input.jsonl` is a
raw keystroke diagnostic and must never be used with real secrets.

Trusted plugins can request the same native form with `$.ui.form(request)`.
The request contains a title, optional description, text/password/url/select/
toggle fields and actions. It returns `{action, values}` or `null` on cancel,
including when a selected form controller returns its `cancel` action.
Cancellation does not require completed fields and discards their values.
Password fields cannot declare a nonempty initial value. The host owns the
modal, masking, scrolling and draft lifecycle. Set an appropriate manifest
`hookTimeouts` budget (the built-in editors use 300000 ms) when awaiting input. Headless hosts reject forms
unless an application explicitly installs a form handler. Form results travel
through a private host callback rather than `service.*` events. Similarly,
`$.storage.configure(name, value, 'project' | 'global')` writes private component
settings through a trusted host callback. These two APIs are unavailable to
sandboxed/render-only plugins and cannot run inside `ui.render`.
