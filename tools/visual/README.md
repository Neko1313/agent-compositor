# Visual terminal bench

This is the real Ink app inside a POSIX PTY, displayed by xterm.js in a
browser. It is not a reimplementation of the UI. Browser keyboard and mouse
reports travel back through the PTY. The scripted provider exercises todos, delegation, questions, approvals, review
and independent agents; no external model or real project credentials are used.

Requires Node >=22.19.0, Bun, Python 3, and a POSIX host (Linux/macOS).

```sh
npm install
npx playwright install chromium
npm run visual:check
```

The check starts a loopback-only server, opens headless Chromium, exercises
the UI, captures screenshots, and stops its server/processes. Browser
installation may require `npx playwright install --with-deps chromium` on
minimal Linux hosts. An existing compatible Chromium can be selected with
`PLAYWRIGHT_CHROMIUM_EXECUTABLE=/absolute/path/to/chrome`.

`VISUAL_MCP_PROGRESS=1 npm run visual:check` runs the MCP scenario in the
same bench with a local stdio server. It checks the running tool row at full
and compact terminal widths and clears progress on completion and Ctrl+C.

`node tools/visual/workflow-web-check.mjs` runs the real browser host in an
isolated project. It verifies workflow launch, stage status and results, pause,
resume, stop, retry and saved templates beside the chat approval and question
flows. It also opens the same project journal in the normal Ink CLI and a
restarted web host. A JavaScript workflow runs through AG-UI approval, receives
validated JSON from two workers, and replays those results after restart.
The browser also pauses a background JavaScript run while its second worker
is active. Ink opens the paused run, the restarted web host resumes it under
the same ID, and the browser and Ink display the final JSON. The named template
scenario changes the file while AG-UI approval is pending and checks that the
run uses the reviewed source. Ink independently approves a scoped template via
`/workflows run-js`. The revision scenario denies and then approves a linked
run in AG-UI, verifies two inherited worker results and one new worker, and
opens the linked run in Ink. The worker input scenario answers a questionnaire
and an approval from parallel background workers while another chat reply streams.
It checks that switching runs preserves the selected answer, and that pausing,
resuming, and stopping the same run invalidates stale requests. It also interrupts
the AG-UI workflow stream and verifies that reconnecting preserves the draft.
Chromium watches a real stream through its lease, renews it with a fresh run ID,
and receives workflow state without REST polling. The compatibility check hides
the `workflowState` capability and exercises the older read endpoints. The live
progress scenario gates two workers and verifies the declared phase order, the
empty phase, log updates, and worker drill-down both in AG-UI and in an owning
Ink session. The worker options scenario compares each worker's displayed
profile and reasoning effort with the settings and tools seen by its provider.
It reopens both workers in Ink using the persisted journal. The worker telemetry
scenario pauses at an approval and checks the live token count, call count, and
current tool. It verifies that the completed run keeps the final counts and
last tool result in both Web and Ink. The worker controls scenario confirms
and cancels Retry in both clients, rejects an outdated attempt, checks that the
browser receives a replacement questionnaire, and skips the other worker. The
attempt history case checks that Web requests activity only when opened, keeps
the first attempt selected while the replacement completes, and reopens both
attempts from the same journal in restarted Web and Ink clients. The
worktree scenario observes an isolated worker while approval is pending, checks
that the clean checkout was removed and evidence stayed in the retained Git
worktree, and reopens both outcomes in Ink. The worker types scenario checks the
reader and writer in AG-UI, compares each with the role and tool list seen by
the provider, and reopens both in Ink. The nested workflow scenario reviews
both JavaScript sources, edits the child template during approval, verifies
both pinned child calls, and opens their named phases in Ink. The Ink template
form also launches a saved workflow with an approved child source. Ink saves
the exact approved parent source from its run after the original file changes.
Restarted Web opens the saved copy and runs it with explicitly selected
arguments and dependencies. The long
approval check verifies that a large Unicode workflow snapshot stays outside
the AG-UI event stream, denial works during retrieval, a changed document is
rejected, and the source and effective arguments remain readable on mobile and
desktop. Approval runs the reviewed snapshot after the file changes. Desktop and
mobile screenshots, Ink ANSI transcripts, and the report are saved to
`dist/visual-workflow-web/` unless
`VISUAL_OUTPUT` is set.

`node tools/visual/configured-web-check.mjs` launches the actual
`compositor --serve` mode with a temporary project and a configured loopback
model. Chromium follows the printed connection URL, receives live chat output,
starts a saved JavaScript workflow through an AG-UI user action, approves the
parent and child sources, and opens its result. It edits the original file,
saves the approved source from the completed run, and starts that copy after a
restart with a fresh approval. A fresh tab needs the printed URL, reload
keeps its own authorization, and a sibling loopback port receives no credential.
CLI `--continue` restores chat history and workflow output. Reports are saved
under `dist/visual-configured-web/` unless `VISUAL_OUTPUT` is set. Set
`VISUAL_EXECUTABLE` to exercise an extracted native executable.

`node tools/visual/plan-review-check.mjs` asks the owner to review a long plan in
the configured browser and real Ink terminal using a local model fixture. Both
clients deny the first proposal and approve a revision. The browser verifies the
private document and makes both actions visible below the scrollable plan. The
terminal scrolls through the complete text and checks the one-time controls.
Reports and screenshots are saved under `dist/visual-plan-review/` unless
`VISUAL_OUTPUT` is set. `VISUAL_EXECUTABLE` selects an extracted native executable.

`node tools/visual/background-tasks-check.mjs` runs the configured browser and
real Ink terminal with two gated subagents per session. It verifies that Main
can answer a separate question, an owner can stop one task independently, and
the other task completes. The browser checks desktop and narrow task lists and
stops polling after the last task settles. Ink verifies `/tasks`, targeted stop,
and an automatic completion turn. Reports and screenshots default to
`dist/visual-background-tasks/`. Set `VISUAL_OUTPUT` for a separate run or
`VISUAL_EXECUTABLE` for an extracted native executable.

The emulator explicitly uses the stable Unicode 11 scalar-width provider before
receiving PTY output. This matches the width-two emoji/CJK and combining-mark
profile exercised by the PTY checks; xterm's default Unicode 6 profile treats
modern emoji as one cell and can leave stale glyphs after valid cursor updates.
The raw-ANSI regression checks both profiles against the same writes. This does
not establish support for every extended emoji or grapheme-cluster sequence.

`node tools/visual/queue-failure-check.mjs` runs the Ink app with an isolated
journal denial. It verifies that an unaccepted queued message remains available
for explicit review with Alt+D. Set `VISUAL_INPUT_WRITE_FAIL=1` to check the
first user turn instead.
This is a controlled storage failure, not a native crash test.

`node tools/visual/main-draft-check.mjs` enters a message in a fresh built-in
Ink composer, waits for the isolated draft file, and restarts the PTY. It checks
that the first unsent message returns to the composer, waits for an explicit
Enter to get one scripted reply, and verifies that a second restart leaves the
composer empty. The report and screenshots are saved under
`dist/visual-main-draft/` unless `VISUAL_OUTPUT` is set.

`node tools/visual/recovery-check.mjs` runs the actual Ink application with an
isolated scripted provider. It queues a user message during a held turn,
restarts the PTY session, checks the recovery warning and list, and explicitly
retries the message. Set `VISUAL_RECOVERY_CURRENT=1` to interrupt and review an
accepted queued message without restarting.
Set `VISUAL_STEER_RECOVERY=1` to exercise unapplied steering. The report and screenshots do not prove process-kill or
native-terminal behavior; older journal entries without IDs remain ambiguous.

The standard `visual:check` smoke uses its source ScriptedProvider and rejects
`VISUAL_EXECUTABLE`. For native Ink window verification use `visual:windows`,
which configures its isolated loopback approval/question fixtures.

`npm run visual:ink-background` runs the source Ink frontend in six isolated
PTY sessions. It checks automatic light/dark terminal reports and verifies that
explicit background preferences remain authoritative after a conflicting reply.
It also checks emphasis in automatic and forced 16-color light and dark modes.
The browser emulates the terminal reports; the report and screenshots do not
establish native support for OSC 11 in any particular terminal.

The standard scenario also checks the semantic agent overview: expand by mouse
and keyboard, click state tabs, switch with Left/Right, resize to stacked narrow fields and enter the
selected agent's conversation. Screenshots include the expanded and narrow views.

`npm run visual:windows` checks the shipping Ink window controls through the
actual PTY: finder search and cancellation, draft/cursor retention, nearest-split
orientation and resize, directional movement, workspace transfer, fullscreen,
closed-conversation recovery and layout restoration after restart. Separate
fixtures keep an approval and a question pending while local window input is
handled. The fixture inspects only its isolated saved layout and session journal;
it does not mutate AppUI or WindowManager to simulate user actions. F2 exercises
the real terminal shortcut; Alt+Tab can be intercepted by the browser or desktop
and is not used as evidence. All model replies are local scripted fixtures.
For the same checks against an extracted native archive, set
`VISUAL_EXECUTABLE=/absolute/path/to/compositor` and run the command again. The
report records the exact executable SHA-256 and verifies isolated storage paths;
native model requests use the loopback fixture with an empty API key. Source
plugin-directory overrides are rejected in this mode.

`VISUAL_OUTPUT=dist/workflow-proof node tools/visual/workflow-check.mjs` checks
dynamic workflow tables with actual bounded workers: run/stage drill-down,
pause/release/resume, closing during worker completion and explicit reopening,
expanded result, clickable state tabs, Left/Right switching, keyboard collapse, narrow fields,
parent completion and restoration. `VISUAL_PLUGIN_DIR` selects an exact candidate
package; the bench records and verifies its loaded identity. Workflow plugin
certification runs this scenario as well as the legacy Python-journal UI scenario.

For a compiled host, set `VISUAL_EXECUTABLE` to an executable in a complete,
extracted archive and run `node tools/visual/workflow-check.mjs`. The native bench
uses a bounded loopback provider and a separately compiled trigger fixture in the
temporary project. It verifies the runtime workflow identity against the bundled
directory/version and records executable/plugin hashes and the six protocol
requests. Native mode rejects `VISUAL_PLUGIN_DIR` overrides so the shipping
workflow package is exercised.

With the same `VISUAL_EXECUTABLE`, `node tools/visual/agent-table-check.mjs` checks
the compiled agent overview while a main stream is held: immediate management,
manual create approval, side reply, filters, keyboard expansion, narrow fields,
close/reopen draft and restart transcript. It expects exactly two loopback
requests. For conversation tabs, run
`VISUAL_CONVERSATION_TABS=1 VISUAL_EXECUTABLE=/path/to/extracted/compositor VISUAL_OUTPUT=dist/conversation-tabs-proof node tools/visual/agent-table-check.mjs`.
The restart check waits for the private draft files and verifies both independent
Reply fields and committed history after process replacement.
It creates two agents while the main stream is held and checks tab switching,
isolated transcripts, independent drafts, button submission, closed-pane reopening,
narrow layout, persisted selected-window identity and restart history without a
reopen command. File reads only verify saved state; all interactions use actual
terminal input. Nine checks require exactly three loopback requests and zero paid
requests. Independent Reply drafts survive restart after their debounced saves.

For saved agent history, select the same extracted host and run
`VISUAL_AGENT_HISTORY=1 VISUAL_EXECUTABLE=/path/to/extracted/compositor VISUAL_OUTPUT=dist/agent-history-proof node tools/visual/agent-table-check.mjs`.
It holds the main model while a second agent invokes the actual `read` tool,
opens Saved activity, filters with mouse and arrow keys, expands saved arguments
and output, checks narrow stacked fields, restarts and reopens the saved result.
Eight checks require exactly one held-main and two tool-cycle loopback requests,
with zero paid requests. The harness only seeds a temporary input file; the tool
call/result must be produced by the actual application and survive its journal.

Both overview and conversation scenarios use normal terminal input and isolated state, record
binary mode/hash and fail unexpected model requests. Stream comments keep held
fixture connections alive; a separate sixty-second deadline still bounds them.

Run `CI=1 npm run visual:check` to exercise the same real PTY with inherited CI
flags. The fixture preserves them: interactive output must appear before exit,
just as it does outside CI. Renderer regressions separately check that piped
output remains static.

The browser terminal sets `macOptionIsMeta: true`, so Option/Alt shortcuts emit
the same escape-prefixed terminal input on Linux and macOS. This setting belongs
to the browser bench; native macOS terminals need their own Option-as-Meta setting.
After cancelling a guarded UI operation, wait for its final panel state before
measuring coordinates for the next action. The tool journal can report a result
before the plugin finishes publishing that panel.

For manual inspection:

`VISUAL_OUTPUT=dist/setup-proof node tools/visual/setup-check.mjs` checks the real
first-run guide with no initial provider: automatic offer, persisted skip, private
short connection editor, chosen-plugin installation/enable/reload, live refresh
without stealing focus when Extensions disables a selected plugin, draft retention,
narrow layout, completion persistence and a first task through a saved local
endpoint. The guide must make zero completion requests; only the explicit first
task uses the bounded loopback response. Credentials in this fixture are synthetic.
Cancelling either recommendation form also preserves the extension state and
does not contact a model before the normal installation flow continues.
Set `VISUAL_EXECUTABLE` to the executable from an extracted release archive to
run the same flow against a compiled app. The bench records actual storage paths
for both modes; the report identifies source/binary mode and hashes the selected
binary. Keep the complete archive contents beside that executable.
Set `VISUAL_ONBOARDING_INVALID_MODEL=1` to start with an empty saved model
selection and check that setup opens without overwriting it.
The recommendations step selects the resource monitor, side conversation and
automatic approval review. It checks the dependency and opt-in hints, installs
and activates the selections, and verifies `/auto status`, `/auto on` and `/auto
off` without a model request before the first task.
Set `VISUAL_ONBOARDING_NO_HUB=1` to start the isolated project with agent-hub
disabled and verify that the recommendation exposes the unavailable capability.
`VISUAL_OUTPUT=dist/setup-restrictions node tools/visual/setup-restrictions-check.mjs`
uses an explicitly blocked project-checks plugin. It checks the visible unchecked
recommendation, selecting it, and the absence of installation or activation.
`VISUAL_OUTPUT=dist/setup-cancellation node tools/visual/setup-cancellation-check.mjs`
uses a held local archive response and selects two plugins through the real setup
window. Closing the panel cancels the request and setup can reopen without
installing the second plugin. Set `VISUAL_SETUP_CANCEL_KEY=1` to exercise Ctrl+C.
`VISUAL_OUTPUT=dist/setup-load-failure node tools/visual/setup-load-failure-check.mjs`
corrupts a selected plugin manifest in the isolated fixture, checks that the
guide reports the unresolved selection after reload, then restores the file and
checks recovery without model requests by inducing a controlled loader failure.
`VISUAL_OUTPUT=dist/workflow-recovery node tools/visual/workflow-recovery-check.mjs`
uses a scripted provider to fail a workflow stage, verifies the recovery guidance
and executes the selected-stage retry through the real Ink view. The retry fails
again by design; the persisted attempt count verifies it actually ran.
`VISUAL_OUTPUT=dist/workflow-owner node tools/visual/workflow-owner-check.mjs`
seeds an isolated running journal with a lock owned by the bench process. It
checks the owner warning, hidden controls and recovery after the synthetic lock
is removed; it does not run a real external workflow process.

`VISUAL_OUTPUT=dist/btw-proof node tools/visual/plugin-check.mjs btw` checks the
actual side-conversation flow: opening while the main model is held, inline
follow-ups, independent drafts, pane closure/reopening, side-only cancellation,
narrow input and committed history after restart. All requests use a local
protocol fixture. `VISUAL_PLUGIN_DIR` can select an extracted candidate package;
the fixture checks and records that exact loaded package identity.
The post-restart response uses a file gate: the scenario observes the side
agent running, releases the response, waits for it to become idle, then scrolls
to the new reply. The gate controls only the fixture provider and is reset for
each run.

```sh
npm run visual:serve
```

Open the printed `VISUAL_URL` (including its token) in a browser. One client
is active at a time. The app runs in a temporary project with Todos and slash
commands; restarting preserves that project's task data and placement rules.
Ctrl+C stops the server and removes the temporary project. The app's own
Ctrl+C closes only the PTY session; use Restart session to reopen it.

## Render performance

`npm run visual:performance -- --motion` runs the actual application in the
existing PTY/xterm.js bench with a deterministic 1200-fragment Markdown/Unicode
provider, a live Ghost animation, real keyboard input and pointer movement. It
measures idle input, input during streaming, a draft over long history, hover
round trips and eight seeded viewport sizes. `--motion` enables the diagnostic
Kitty emulator and omits inherited NO_COLOR in this isolated fixture. Without
it, the test exercises the text-only path. No model credentials are needed.

Capture a baseline before changing the renderer, then compare the candidate with
the same flags, fixture and environment:

```sh
VISUAL_OUTPUT=dist/perf-before npm run visual:performance -- --motion --baseline
VISUAL_OUTPUT=dist/perf-after npm run visual:performance -- --motion --compare dist/perf-before/report.json
```

Run performance measurements sequentially on an otherwise quiet machine. Avoid
running the package suite or other visual scenarios at the same time. Results
are observations of that workload/environment, not universal latency promises.
`--baseline` records existing latency without applying the candidate's 1000 ms
input/hover ceiling. Candidate runs also reject unexpected empty terminal paints
and steady-state scrollback clears. Parser counters track display, scrollback
and line erases without consuming the underlying ANSI commands.
`resizeEmptyPaints` separately counts an empty emulator paint immediately after
a viewport change when no new application output has arrived. Empty paints after
application output still fail the candidate check, including during resize.

`report.json` records output chunks/UTF-8 bytes, xterm render events, browser long
tasks, output queue/consume durations, input-to-paint and hover-highlight latency, pointer round trips
and observed native image changes. `visual.frames` still counts completed output
chunks; it is not FPS. Input timing starts when xterm sends real keyboard bytes
and ends at an xterm render event containing the expected composer text. Pointer
timing ends on the matching OSC 22 response.
Hover-highlight timing separately waits for the expected title-cell bold state
in an xterm render event, so an early cursor response cannot hide a delayed UI.
These timings include the browser,
WebSocket and PTY path; they do not measure physical monitor presentation.

`app-performance.json` records the fixture process's CPU time, memory and event
loop delay. After the timed phases the source bench closes the app through the
PTY and includes the profile in `report.json`. It is fixture instrumentation.
Reports and PNGs remain under the selected ignored output directory.
The resize comparison checks terminal cell content, width, colors and attributes
after the complete frame is visible and stable across three animation frames.
It canonicalizes unwritten blank cells as spaces; it does not ignore styling or
text differences. Eight reproducible cases are a regression probe, not exhaustive
property-based coverage. Native terminal/GPU compatibility still needs separate
verification.

For a VTE-like capability profile, run
`VISUAL_OUTPUT=dist/perf-vte npm run visual:performance -- --vte`. This uses the
same real PTY and browser xterm emulator, with Ghost enabled, unsupported native
images falling back to compact status, and OSC 22 disabled. Hover latency is
measured from the actual title highlight; native pointer round trips are absent.
It models a VTE build without SIXEL, not every GNOME Terminal configuration.

Performance runs also retain `terminal.events.jsonl`: ordered PTY output and
viewport changes. If system Python has PyGObject, GTK3, a modern VTE 2.91 binding
with `get_text_format` (tested on 0.84.1), and an available X11 display, replay
that trace through the actual VTE engine:

```sh
GDK_BACKEND=x11 /usr/bin/python3 tools/visual/vte-replay.py dist/perf-vte
```

The GTK offscreen widget saves `vte-screen.png`, text and `vte-report.json`,
checking final geometry, the conversation header and final result/draft. It
waits for real widget allocation before feeding a resized frame. This supplements
the browser check with native VTE parsing/rendering; it does not measure live
GNOME input latency, GPU presentation or SIXEL when the local build lacks it.
The replay is deliberately optional and fails clearly when prerequisites are
missing. No application state or simulated UI methods are used as evidence.

### Compare frame generation

Run the deterministic frame benchmark with development React:

```sh
NODE_ENV=development node --import tsx tools/evals/ink-frame-bench.ts
```

The benchmark feeds the real Ink app and an experimental cell-range writer the
same full protocol frames. It tests a streaming line, a scrolling list, a
scrolling surface beside a stationary surface, and repeated resizes between
120×36 and 48×18. The split scenario reuses immutable cell rows as they move,
as the app's viewport does. xterm checks the text, bold and
foreground on every frame. The JSON reports ANSI bytes and median and p95
update times, excluding the first frame, the frame-rate cap, emulation and
actual PTY I/O. The fixture covers single-width ASCII and two text styles.
The experimental writer runs only in this benchmark.

The Ink measurements include the workspace patch that retains parsed ANSI text
and composed rows across frames, skips unchanged rows in groups, and writes
short changed spans within equal-width ASCII rows. A composed row can be reused
after scrolling when its writes still match at the new position. Ink retains
the most recent horizontal slice of cached text and composes disjoint writes
from styled spans, with cell composition for overlapping or out-of-bounds
writes. Both paths emit style changes at run boundaries.
The application reuses styled text when an immutable row moves.
Compare runs with the same Node version and fixture, executed sequentially. The
benchmark verifies terminal contents and reports ANSI byte counts separately for
each writer.

## Evidence

Artifacts default to `dist/visual-proof/` (override with `VISUAL_OUTPUT`):

- PNGs: Ghost composer attachment, pause and manual approval;
  startup, drag/resize, tasks, saved placement, restored workspace, theme,
  compact/narrow terminals, slash palette, multiline input, subagent question,
  delegation, auto mode, review, checkpoints and independent-agent restoration.
- `report.json`: scenario assertions and errors. A failed check also captures
  `failure.png` when a page exists.
- `terminal.ansi`: raw application output.
- `input.jsonl`: actual PTY input and resize events, timestamped.

The scenario moves Todos by its title, resizes a separator, sends a prompt,
checks the tool's output, saves plugin placement, restarts the app, and opens
the saved workspace. Assertions read terminal cells, never AgentCore or
WindowManager state. Mouse actions use browser coordinates and xterm's mouse
reporting, not synthesized calls to compositor methods.

OSC 22 is deliberately translated into CSS cursors in this emulator, so
hover behavior can be asserted. This demonstrates the application's emitted
pointer requests, not support in an arbitrary native terminal. Browser
screenshots generally omit the OS pointer itself. Native terminal behavior,
external provider reliability and exact font rendering are separate checks.

`VISUAL_URL` can point `visual:check` at an already-running bench; in that
case the runner closes its browser but leaves the server running. Each
connection starts the app; use a fresh server for a clean initial fixture.

The browser and PTY retain the last viewport dimensions across restart. The
scenario also opens marketplace/proxy panes through real terminal input after
restoring an independent agent.

## Native graphics and compiled distributions

`node tools/visual/plugin-check.mjs git-review` exercises status, staged/working
diffs, scoped configuration, narrow terminals and restart. It also holds the
scripted agent active while refreshing real Git status, starts a controlled
long-running SDK subprocess through isolated fixture middleware, cancels it from
the panel and verifies that the PID is gone while the agent remains active.
The scenario also closes the panel before starting the held model, opens it
through `/git-review` while the model is active, and checks that the model stays
working. It then interrupts and continues the agent through terminal input.
Fixture processes and files belong only to the temporary bench project.

`npm run visual:background` exercises the background-jobs plugin in the real PTY.
It checks Ctrl+C during a busy turn, launches a real background shell, sends a
second user message while it runs, and leaves an unsent draft in the composer.
One completion reads the result and preserves that draft. The scripted provider
records open/closed request lifetimes to reject waiting streams or polling calls.
Evidence lives under `dist/visual-background/`; this does not certify external
provider reliability.

The default scenario checks portable text rendering and compact image status. Run
`VISUAL_GRAPHICS=kitty npm run visual:check` to let the browser bench answer the
real Kitty query and emulate emitted RGBA upload/placement/deletion commands.
The canvas overlay consumes PTY bytes only; it does not read AppUI or plugin
state. `visual.graphics.stats` records dimensions, uploads, placements and
protocol errors; `visual.graphics.active` reports live placements. This verifies
our protocol transport, not GPU rendering in a native Kitty-compatible client.

For inspecting an extracted release without loading the source fixture:

```sh
VISUAL_GRAPHICS=kitty VISUAL_EXECUTABLE=/absolute/path/to/compositor npm run visual:serve
```

The executable runs in the bench's temporary project and home, with no real
project settings. The compiled executable uses its configured provider rather
than the fixture's scripted provider; startup, mouse placement, pause and
workspace checks need no model requests. The full scripted scenario still uses
the source fixture. `VISUAL_EXECUTABLE` must point to the executable inside its
complete extracted distribution, beside its bundled `plugins/` directory.

`npm run visual:mascot` checks the Ghost image attachment through the real
PTY and the diagnostic Kitty emulator: source pixels, frame changes, pause,
pet, compact status, draft preservation, disable, and restart. The motion
scenario deliberately omits inherited NO_COLOR in its isolated child; production
still respects it. Combine with VISUAL_EXECUTABLE for a compiled distribution.
Evidence defaults to dist/visual-ghost-lifecycle/.

VISUAL_MASCOT_GIF selects a test GIF copied into the isolated temporary project.
An optional VISUAL_EXPECT_MIN_FPS sets an explicit observation threshold; the
report records observed image changes/s separately from the file timing. It is
not a hardware/terminal-wide performance promise. The 50 fps test asset must
contain enough distinct frames to make observed changes meaningful.

`node tools/visual/sixel-reference-check.mjs` optionally uses ImageMagick to
decode a 64×64 generated SIXEL checkerboard and checks all 4096 pixels (two RGB
levels of tolerance because SIXEL uses percentage colour definitions). This is
an independent encoder check, not native VTE screen verification. Tiny SIXEL
streams are avoided because the local ImageMagick decoder rejects files below
2048 bytes, including its own tiny outputs.

### Native settings scenario

Run `npm run visual:settings` to exercise the Settings toolbar, provider preset,
editable connection form, reasoning effort selection/persistence/reset, masked API key, authenticated proxy form, independent
model/tool switches, cancellation and restoration after restart. The real TUI
runs in the same isolated PTY fixture. It uses fake keys and local dummy
addresses, and does not contact an external model. Artifacts default to
`dist/visual-settings/`; set `VISUAL_OUTPUT` for another run. Inspect the PNGs and
`report.json`. `input.jsonl` intentionally captures raw input: never use real
credentials in this diagnostic bench. Provider discovery/authentication and
transport behavior are also covered by package tests and `npm run eval:proxy`.

### Dynamic workflow scenario

`npm run visual:workflows` starts an isolated real PTY with a test-only provider
and fixture plugin. Terminal commands launch the real workflow tool, discover
two workers and hold them at a fixture barrier. Mouse actions pause scheduling;
a terminal command releases the workers, then resume joins their results. The
closed view also stays hidden during an actual workflow inspection tool call. The
scenario inspects stage detail and automatic parent-agent completion, restarts the application, verifies persisted
completion and submits foreground input with the context indicator visible.
It does not use live credentials. Artifacts default to `dist/visual-workflows/`.
The fixture plugin is outside shipped plugin directories.

### Markdown and native pointer fallback

`npm run visual:presentation` exercises a real PTY with a Markdown response,
checks heading/emphasis/list/table/quote/code cells, resizes the viewport, and
captures title hover with OSC 22 explicitly disabled (the GNOME/VTE case).
`VISUAL_EXECUTABLE` selects the compiled distribution. This scenario supplies a
loopback, token-scoped model fixture; it uses no external credentials or model.
Default artifacts are `dist/visual-presentation/`; set `VISUAL_OUTPUT` separately
for source and binary checks. Inspect the PNGs as well as `report.json`.

The ordinary bench explicitly requests `AGENT_POINTER=on` because it implements
OSC 22 in JavaScript. Set `VISUAL_POINTER=off` for manual native-fallback checks;
the standard pointer scenario expects the emulator feature and uses `on`.
Browser cursor emulation is not native GNOME Terminal support. Actual VTE/GTK
font rendering is not tested by xterm.js; equal cell dimensions and the same
built application are necessary before comparing source and installed versions.

### Human questionnaire scenario

`npm run visual:questions` runs a three-question form through the actual agent
loop and PTY. It selects rich radio/checkbox choices with the mouse, enters a
custom multiple-choice answer, returns with Back, resizes to 60 columns, fills
free text, edits an earlier answer from review and explicitly submits. The
scripted provider reads the structured tool result and displays the returned
values. Captures default to `dist/visual-questions/`; inspect the PNGs and
`report.json`. `VISUAL_EXECUTABLE` selects the compiled distribution via the same
loopback, token-scoped model fixture. No external models or credentials are used.

### Chat history scenario

`npm run visual:history` seeds named, archived and multi-turn sessions in the
isolated project and opens the actual history pane. Real keyboard/mouse input
pages the list, searches a phrase found only in an earlier response, resizes to
60 columns, renames the selected chat, shows archives, resumes its transcript and
sends a follow-up through the provider. Bare `/resume` and Escape are also checked.
The provider echoes earlier conversation context; no live credentials are used.
Artifacts default to `dist/visual-history/`; inspect PNGs and `report.json`.

Set `VISUAL_EXECUTABLE` to the built distribution and `VISUAL_START_HISTORY=1`
to test the binary's bare `--resume` startup entry. The same loopback model fixture
and isolated home storage are used. Set a fresh `VISUAL_OUTPUT` for each run.

### UX interaction scenario

`npm run visual:ux` checks readable window projection at 100x30, 80x24 and 60x24,
keyboard access to a hidden pane, fullscreen while composing, and an offscreen
provider action. It then opens a long real exec approval and checks its beginning,
end, tool identity and all permission scopes while scrolling. The command is a
safe print-only fixture and is always denied. The final mono history check reads
actual xterm RGB cells, avoiding a false contrast pass from ANSI color names.
`VISUAL_EXECUTABLE` selects the compiled distribution with a token-scoped loopback
model fixture. Default output: `dist/visual-ux/`; inspect PNGs and `report.json`.

The maintained [TUI design guide](../../docs/tui-design.md) explains the shared
layout, navigation, literal-input, contrast and plugin-contract decisions.

### Replacement controller scenario

`npm run visual:controllers` loads an external test-only plugin with custom editor,
approval, question, private form, placement and history controllers plus its own
structural session repository. Real PTY function keys exercise behavior replacement;
restart/search/resume checks persistence and a 60-column viewport. Artifacts default
to `dist/visual-controllers/`. `VISUAL_EXECUTABLE` checks a compiled distribution
using the token-scoped loopback model. Inspect the PNGs and `report.json`; raw input
captures contain only fake credentials. The fixture backend is not production code.

### Internet and attached-project scenario

`npm run visual:workspaces` uses a separate temporary home and real PTY to check
`@~/proj` completion, directory submission, quoted external files, cross-project
read, `/workspace`, a loopback search/fetch chain, and scope restoration after
restart/resume at 60 columns. `VISUAL_EXECUTABLE` checks the compiled distribution.
Inspect `report.json` and PNGs in `dist/visual-web-workspaces/`. The loopback fixture
uses no live credentials or search account; live-provider probes are separate.

## Plugin authoring lifecycle

`npm run visual:author` exercises the real PTY's `/plugin` flow with an isolated
scripted model: skill/composition guidance, a six-component scaffold, editing
without removing other hooks, a real write approval, structure checking, user
`/reload`, the authored command with an SDK import, an actual panel, plugin skill
loading and a real local stdio MCP call. It repeats execution after process
restart. It waits for the observed Ready state before
reload. It also disables the owner, observes its panel/MCP contribution disappear,
and re-enables it to exercise restoration. `VISUAL_EXECUTABLE` selects the compiled distribution; it must contain the
plugin-author skill/resources. `VISUAL_OUTPUT` selects a fresh capture directory
(default `dist/visual-plugin-author/`). The scenario supplies no live provider
credentials. Inspect `report.json` and the PNGs; scripted success checks the
integration path, not arbitrary model-generated plugin quality.

### Advisor

Run `VISUAL_ADVISOR=1 npm run visual:check` to exercise the terminal command,
live consultation progress, the returned guidance and disabling the feature.
The provider is scripted and the project state is isolated.

## Default marketplace and scoped activation

`npm run visual:marketplace` starts the actual TUI with no active filesystem
plugins. It browses the offline default catalog, installs packages inactive,
enables Todos from its installation receipt, verifies restart persistence and
disables it. Real terminal input checks deferred plugin changes during a model
turn and verifies that the chat accepts another task after automatic application.
The scenario also installs and enables a package in user scope.
`VISUAL_EXECUTABLE` selects an
extracted compiled distribution. Its held model, question and continuation use
an abort-aware token-scoped loopback SSE endpoint, so compiled runs do not select
an external model. All projects/homes are isolated. Existing
positive scenarios now explicitly select their fixture plugins; discovery alone
never activates production code.

## Plugin certification scenarios

`node tools/visual/plugin-check.mjs git-review` exercises status and distinct
staged/working diffs against the real Git fixture. It also checks keyboard
actions, scoped configuration save/cancel and restoration after restart,
48×18 controls, panel close/reopen and an unsent draft. `VISUAL_PLUGIN_DIR`
selects the exact source or extracted archive candidate.

`node tools/visual/plugin-check.mjs <plugin>` runs the package-specific scenario
for auto-approve, checkpoint-history, cost, mascot, mcp, network-proxy, todos,
ui-theme or workflows. `VISUAL_OUTPUT` selects a fresh evidence directory.
`VISUAL_PLUGIN_DIR` selects the exact extracted archive candidate; the bench
asserts the loaded directory and writes `fixture-identity.json`. All activation,
configuration, model responses and project data remain isolated fixtures.

The certification wrapper is `tools/plugins/visual-scenario.ts`; it verifies
required observations and hashes PNG, ANSI, input and report evidence into the
scenario protocol. Interactive actions travel through terminal input. The proxy
password fixture is private and must never appear in visible cells, model context
or ordinary plugin events/logs. Screenshots verify masking; deterministic privacy
cases additionally inspect the receiver and excluded channels.

For a Git-reviewing candidate, `VISUAL_GIT_FIXTURE=1` seeds the isolated PTY
project with a real local Git repository, one commit, and distinct staged and
working changes in `review.txt`. It requires Git on PATH, ignores global/system
Git configuration, and uses no remote. With `VISUAL_CERT_PLUGIN`, this fixture
explicitly allows the fixed read-only `git_review` tool; it is a test grant, not
a production permission default. `VISUAL_PLUGIN_DIR` still selects and verifies
the exact candidate directory.

The marketplace scenario also holds a scripted model turn while real terminal
mouse/keyboard input opens Plugins, searches a catalog, installs and enables a
package and queues reload. It verifies application after interruption, then
keeps an agent question pending while catalog search and provider settings are
used. No live model or credentials are involved.
At 48×18 it also opens management with Alt+o / Alt+,, checks the compact pending
question, expands it with a mouse click before answering, and verifies that
later keyboard navigation preserves an unsent message draft.

### Project checks panel

`node tools/visual/plugin-check.mjs project-checks` runs the real Ink panel in an
isolated npm project. It discovers scripts, runs passing/failing checks, saves
output/timeout limits globally and verifies them after restart. A held scripted
model stays active while checks run; cancellation and panel Close must reap the
real npm child without completing the main turn. The scenario also checks draft
preservation during terminal resize and reopening the panel. Input goes through
xterm keyboard/mouse events. `VISUAL_PLUGIN_DIR` selects the exact source or
unpacked archive; `fixture-identity.json` records which copy was loaded.

The `network-proxy` plugin scenario also edits a joined emoji in username and
password fields, checks that Backspace removes the complete grapheme, saves the
form and verifies the isolated stored values without printing the secret. The
wire text and screenshots must keep the password masked. This tests the shared
built-in form editor; it does not change the user's proxy configuration.


### CI review panel

`node tools/visual/plugin-check.mjs ci-review` opens the real `/ci` panel in an
isolated PTY. The scenario configures an explicit repository and output limits,
selects runs/jobs/failed and full logs, cancels the settings form, saves a new
run limit while the main agent is busy, and checks
Cancel/Close cleanup of actual SDK-owned processes while the scripted main
agent remains held. It also verifies a preserved draft after resize and saved
settings after session restart. During a held CI subprocess, it requires the
visible busy status and verifies its removal after cancellation settles, while
previous results remain visible during pending work. `ci-fixture.mjs` installs a local executable
`gh` fixture only on that PTY child's PATH and records its argv; it never uses
user GitHub credentials or a live model. Refresh responses include a request
sequence marker: the scenario waits for the specific response to render before
starting cancellation checks, rather than accepting a previous result or a
subprocess-start record as completion. Reports retain screenshots, input and
terminal output. Screenshot capture waits for an xterm render event and browser
paint frames, and retains a companion text snapshot. Pending/cancelled captures
also assert their expected terminal state before and after the screenshot so a
previous painted frame cannot silently stand in for the requested state.
Cancellation waits for both the error and removal of the panel's busy state;
the conversation's earlier tool-error event alone does not acknowledge cleanup.
These checks do not establish live GitHub network reliability.


## Structured test reports

`node tools/visual/plugin-check.mjs test-reports` uses the real PTY with local
Vitest/Jest-shaped JSON, the actual report tool/panel and a controlled pre-tool
wait. It checks explicit reads, keyboard/pointer failure selection, a missing-file
error retaining labelled previous results, scoped configuration, narrow resize,
restart, the unsent draft and concurrent main-agent work. Cancel, titlebar `[x]`
and Alt+Q settle the controlled report operation without stopping that model.
At 60×24, PageDown must reach the final line of a long diagnostic; PageUp must
return to the unchanged path field. These are mandatory source and installed
archive observations for the report package. This wait is a
fixture dependency, not a measurement of disk latency. No live model or user
credentials are used. See the [package guide](../../plugins/test-reports/README.md).

A repeated successful read must enter the controlled dependency before the bench
releases it and waits for completion. The retained `Report loaded.` label alone
cannot acknowledge a new operation; configuring against that stale label can
race an active read. The concurrent-read capture also rejects `Cancel read`.

## Immediate controls and conversation recovery

`node tools/visual/plugin-check.mjs auto-approve` opens the optional audit history
explicitly, then closes it and runs `/auto on|off|status` while a controlled model
stream stays active. Those short commands must not reopen a pane. It closes the
main conversation with an unsent draft, restores it through Alt+Enter, then uses
`/chat` to restore/focus one existing conversation and return from workspace 2.
At 60×24 it pages through retained history to find the original held response.
The main model must continue independently, and a later prompt must still get
the second scripted response. The normal keyboard/mouse/restart checks follow.
This is actual source-app PTY evidence, not an external-model quality assessment
or proof of a compiled host archive. The fixture uses no saved profile or key.

## Independent resource monitor

`VISUAL_OUTPUT=dist/resources-proof node tools/visual/plugin-check.mjs resources`
loads the exact selected `resources` package through the real app. The main model
is held while the user opens the charts, waits for actual sample growth, pauses
across a measured observation window, switches tabs by mouse/keyboard, samples
manually, explicitly queues a selected memory sample while the main turn remains
held, clears history, scrolls narrow controls, closes/reopens and restarts.
It also checks actual system CPU and non-free memory charts and explicitly queues
a selected system observation. Pausing invalidates the current process CPU interval and,
on Linux, the current child CPU interval. Neither old interval can be shared;
chart history is preserved.
The fixture uses actual process counters, not seeded graph values.

For a complete extracted native host, use
`VISUAL_RESOURCES=1 VISUAL_EXECUTABLE=/path/to/extracted/compositor VISUAL_OUTPUT=dist/native-resources node tools/visual/agent-table-check.mjs`.
This uses the bundled plugin and one held-main loopback request; resource controls
do not produce additional model requests while the main turn is held. The queued
sample is interrupted and the isolated session restarted before it can run.
Both paths record fifteen checks,
including the visual certification requirements, and capture wide/narrow/restart
screenshots. Source-host artifact certification can select an exact installed
plugin with `VISUAL_PLUGIN_DIR`; native proof uses bundled code only.

## Ink conflicting input recovery

`VISUAL_OUTPUT=dist/visual-ink-input-recovery npm run visual:ink-input-recovery`
uses a real Ink PTY and a private temporary plugin to verify that a conflicting
producer value remains visible until Ctrl+R explicitly restores the retained
later input. Set `VISUAL_RECOVERY_MISSING=1` to exercise the temporarily absent
field and its waiting state before the plugin restores a field. This synthetic
flow makes no paid model requests.
