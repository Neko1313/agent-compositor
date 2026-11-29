# network-proxy

In the TUI, `/proxy` uses an explicit UI route and remains available while the
agent works. It does not enter the model prompt queue. The line-based interface
retains its prompt-command handler.

Optional HTTP CONNECT proxy for model streams and network tools, with child-process proxy environment.
The tools route includes Streamable HTTP and legacy HTTP+SSE MCP connections.

## Use

This plugin is available through the default `agent-compositor` marketplace.
Installation does not enable it. Install in the chosen scope first to pin its
version independently of the host, then enable explicitly with
`/extensions enable network-proxy --project` (or `--user`), then `/reload`.
Cancel in the proxy settings form leaves the saved configuration unchanged.

## Develop

Run `npm run plugin:test -- network-proxy` from the repository root.
`plugin.test.json` declares the behavioral suites and optional visual/eval checks.
See [the plugin standard](../../docs/plugin-standard.md) for lifecycle, scope,
compatibility and independent release requirements. Changes are recorded in
[CHANGELOG.md](CHANGELOG.md).
