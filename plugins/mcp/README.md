# mcp

In the TUI, `/mcp` uses an explicit UI route and remains available while the
agent works. It does not enter the model prompt queue. The line-based interface
retains its prompt-command handler.

Refreshing tools uses the normal approval flow. Focus the input dock with Alt+i
to answer; panel keystrokes do not grant permission. The interactive hook allows
up to five minutes, including the human approval wait.

The `mcp_call` gateway connects to stdio, Streamable HTTP and legacy HTTP+SSE
MCP servers.
Configure servers in `AGENT_MCP_CONFIG` as JSON or in
`<cwd>/.agent-compositor/mcp.json`.

```json
{"mcpServers":{"remote":{"type":"http","url":"https://example.com/mcp"}}}
```

To supply servers for one launch, pass `--mcp-config` with an inline JSON
object or a file. Relative file names resolve from the project selected by
`--cwd`. Repeat the flag to combine sources. Later sources replace an
entire server entry with the same name. Add `--strict-mcp-config` to use only
the supplied map and exclude settings, package declarations and
`AGENT_MCP_CONFIG`. With no sources, strict mode gives an empty server map.
The flags apply to interactive sessions, headless prompts and `--serve`.
They take effect for the current process and use the normal MCP tool permissions.

```sh
compositor --serve --mcp-config ./mcp-test.json --strict-mcp-config
```

HTTP endpoints accept optional `headers` for static credentials and
`timeoutMs` for request deadlines. Use HTTPS for remote servers. Plain HTTP
is accepted for localhost, `127.0.0.1` and `[::1]`. Headers stay on the configured
endpoint and redirects fail. The gateway supports JSON and SSE responses to
POSTs, negotiated session and version headers, and a live GET event stream
when a sessionful server offers one. On interruption it attempts to cancel
in-flight requests and terminate the session. After a stream disconnects,
the client uses `Last-Event-ID` to resume that stream when it has a complete
event with a nonempty cursor. It makes up to three GET attempts per stream
and keeps the original tool deadline and request ID. Resume IDs support up
to 1,024 visible ASCII characters. The original tool POST is sent once.
An expired session fails the current operation. The next explicit operation
opens a fresh session. Network requests use the host's tool fetch, including
the tools proxy setting and bypass list when configured. Standalone callers
that omit host fetch use the runtime's fetch.

For MCP servers using the older HTTP+SSE protocol, set `type` to `sse`
and `url` to the SSE endpoint. The server's `endpoint` event supplies the
POST address, which must share the configured endpoint's scheme, host and
port. Static headers are sent to those same-origin endpoints. This transport
negotiates `2024-11-05`. Closing the SSE stream closes the client connection.
If the stream drops, the current operation fails and the next explicit
operation reconnects. Streamable HTTP and legacy SSE are selected explicitly.

### Workspace roots

Set a server's `roots` in the host's MCP configuration to share selected
directory locations with that server. For example, add
`"roots":[{"path":"./src","name":"Source"}]` to its server entry. The
setting is available for all three transports. Relative paths resolve from
the project, regardless of the server's working directory. Use an absolute
path for a directory outside the project.

During an authorized operation, the server can request `roots/list`. It
receives deduplicated file URIs for configured directories that are currently
available. Roots are opt-in per server. Plugin package declarations cannot
set them. The gateway shares directory locations and leaves filesystem access
under the server's own permissions. The configured root list is fixed per
connection. Later calls use the current configuration.

Connections start on first use and are cached by project, server name and
configuration. Normal process exit and plugin disposal stop cached stdio
processes synchronously, including servers with background work that would
survive stdin closing. Plugin disposal attempts to terminate HTTP sessions
before it returns. An already cancelled operation reads no configuration
and starts no server. Cancellation during initialization or a tool operation
stops the connection; a subsequent operation can reconnect. Cancelling discovery
stops the operation instead of reporting a successful partial server list or
starting further servers. Ordinary per-server discovery failures still appear
inline without hiding other servers.

`mcp_call` discovery returns complete tool definitions, including the server's
`inputSchema`, optional `outputSchema`, title, annotations and metadata. These
are server-provided data; annotations do not grant permissions. Use the actual
input schema when constructing `arguments` for a call. Older servers that omit
schemas remain readable; the gateway does not invent missing schemas.

Discovery fetches one page per selected server. Without `server`, it lists the
first page from each configured server and reports per-server errors inline.
Supply `server` to inspect only one server. If its entry includes `nextCursor`,
request the next page explicitly:

```json
{"action":"list","server":"catalog","cursor":"<nextCursor from that server>"}
```

The cursor is opaque, belongs to that server, and is not accepted on calls or
without a selected server. Pages are not automatically accumulated into an
unbounded model response. Malformed discovery data is an inline server error.
Invalid gateway arguments fail before configuration is read or a server starts.

Servers that advertise `tools.listChanged` get a `catalogRevision` on their
discovery entries. A `notifications/tools/list_changed` notification
invalidates that connection's cursors. If it arrives during discovery, the
client discards that response. In either case, request a fresh first page
without a cursor. The 64 most recently issued cursors remain usable while the
revision is current. Reconnecting also invalidates these cursors. Servers
without the capability continue to use their own cursor values.

You can also copy `catalogRevision` into a later `action: "call"` for the
same server. If that revision is stale, the client rejects the call before
sending it. Refresh the first page and inspect the current tool definition
before retrying. A notification does not trigger discovery or execute tools
on its own. Calls that omit the revision continue to use the server's current
catalog.

### Resources

Use `action: "list_resources"` to discover resource URIs or
`action: "list_resource_templates"` to discover URI templates. Both return
`resourceServers` with one page per selected server. Continue with the same
action, server and `nextCursor`. Servers must advertise the resource capability.
Their optional resource catalog revision and cursor invalidation are separate
from the tool catalog. Notifications never fetch resources by themselves.

```json
{"action":"read_resource","server":"catalog","uri":"report://daily/summary"}
```

Use a URI from discovery or an expanded URI template. The client passes it
to the selected server's `resources/read` method. The URI is an identifier
within that server, including when it uses the `file:` or `https:` scheme.
The gateway applies its normal permission policy and performs no direct file
or HTTP read. Results contain `server` and `contents` with each item's URI
and text or binary descriptor. On a model turn, the first supported PNG or
JPEG is eligible for the same bounded image attachment as a tool call.

### Prompt templates

Use `action: "list_prompts"` to discover the templates on servers advertising
the prompts capability. The response contains `promptServers` with one page
per selected server, including the server's argument names and required
flags. Continue with the same action, server and `nextCursor`. A server's
prompt-catalog change invalidates its prompt cursors independently of tools
and resources.

```json
{"action":"get_prompt","server":"catalog","prompt":"review","arguments":{"topic":"daily report"}}
```

Pass the exact prompt name and string-valued arguments. If discovery returned
`catalogRevision`, include it to reject retrieval against an outdated catalog.
The gateway returns the template's description and messages as tool data,
including text and embedded resources. It preserves the template's role labels
inside that data. Retrieval does not submit a new chat message or start a
turn. A supported image is eligible for the same bounded model attachment
as an MCP tool result. Choose when to use the template under the normal MCP
permissions.

To start a turn with a selected template, submit the following command in
the terminal or the AG-UI chat:

```text
/mcp-prompt catalog review {"topic":"daily report"}
```

Use the exact server and template names. Omit the JSON object for a template
that takes no arguments. The host retrieves the template through the normal
`mcp_call` permission flow before the first request to the model. The original
command remains the user's request. Template text, roles and attachments
reach the model as a tool result. A denied or failed retrieval ends the turn
before a model request. The JSON suffix supplies template arguments only.

### Argument suggestions

Prompt and URI template discovery report `supportsCompletions: true` when the
server advertises completion. Ask for suggestions for one argument with
`action: "complete"` and the exact `prompt` or `uriTemplate` from discovery.
Send an empty `value` to request suggestions without a prefix. For example:

```json
{"action":"complete","server":"catalog","uriTemplate":"report://{org}/{year}","argument":{"name":"year","value":"20"},"arguments":{"org":"engineering"}}
```

The gateway returns up to 100 suggested values in server order, with the
server's optional `total` and `hasMore` fields. Choose a value explicitly
before calling `get_prompt` or expanding a resource URI for `read_resource`.
If supplied, the discovery `catalogRevision` must still match when the
response arrives. A completion travels through the regular MCP tool
permission flow. It runs only when requested.

The client proposes MCP `2025-06-18` during initialization. Servers
that negotiate an older version can still supply simple completions if they
advertise support. Previously resolved arguments in `arguments` require a
protocol version that supports completion context.

### Tool results and progress

Tool results preserve text and structured results. A `resource_link`
includes the originating `server` and exact `uri`. Read it with a separate
`read_resource` call under normal permissions, even when `list_resources`
does not include it. The gateway never follows a link automatically.
Embedded `resource` blocks carry their text directly. Embedded binary
resources carry the URI, media type when provided, and `blobStatus`.

During a model turn, the first valid PNG or JPEG across standalone images
and embedded resource images can be sent to adapters supporting image tool
results. The existing limits are 512 KiB and 2048 pixels per side. The
ordinary result uses `status` for standalone image descriptors and
`blobStatus` for embedded blobs. The selected image shows `model-attachment`.
All other image and blob descriptors show `omitted`, including on independent
tool calls. Supported adapters preserve the attachment on session replay.
Text-only adapters send the descriptions and structured results.

A server result with `isError: true` becomes a failed tool result. Its text and
structured diagnostics are serialized in the error, with standalone image
and embedded blob descriptors in place of their binary payloads.
Malformed call result objects or non-boolean `isError` flags fail as well.
This distinguishes a successful JSON-RPC exchange from successful tool execution.

During a model turn the gateway requests optional progress for tool calls,
resource reads and prompt retrieval. Progress is associated with the active
request token. The gateway coalesces bursts, ignores late or decreasing
updates, and keeps the existing RPC deadline. The headless `stream-json`
format reports `tool.progress`, and AG-UI emits the custom event
`compositor.tool.progress`. Each event identifies the turn and tool call
and includes the current progress, optional total and a bounded status message.
The Ink terminal shows the latest update on its running tool row and clears
it when the tool settles. The configured web chat shows the latest update
alongside the live reply.
The update clears when the assistant continues, asks for input or ends the
turn. Progress stays outside the model transcript and session journal.

The stdio transport preserves UTF-8 characters across byte-chunk boundaries.
Malformed JSON-RPC envelopes fail the connection with a tool error instead of
crashing the agent or accepting an incomplete reply. Responses require version
`2.0`, a valid ID and exactly one result/error; error objects require an integer
code and string message. Valid notifications and unmatched responses do not
settle pending calls. Server-initiated requests use their own ID namespace:
`ping` receives an empty result, and `roots/list` can return explicitly
configured roots. Unsupported methods receive `-32601`.
Closing stdout fails pending work and stops
the connection immediately. The existing 2,000,000-character input-buffer limit
remains in force. Non-JSON log lines remain ignored for compatibility; servers
should send logs to stderr.

## Use

This plugin is available through the default `agent-compositor` marketplace.
Installation does not enable it. Install in the chosen scope first to pin its
version independently of the host, then enable explicitly with
`/extensions enable mcp --project` (or `--user`), then `/reload`.

## Develop

Run `npm run plugin:test -- mcp` from the repository root.
`plugin.test.json` declares the behavioral suites and optional visual/eval checks.
See [the plugin standard](../../docs/plugin-standard.md) for lifecycle, scope,
compatibility and independent release requirements. Changes are recorded in
[CHANGELOG.md](CHANGELOG.md).
