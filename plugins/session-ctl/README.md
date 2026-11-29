# session-ctl

/compact — force context compaction now; /clear — drop the conversation, keep the system prompt (Claude Code /compact and /clear analogs). Both ride $.agent. Drop this folder to remove.

## Use

Use `/compact [focus]` to summarize older history. The optional focus
describes which details to retain, for example `/compact Preserve decisions
and tests still failing`. The focus applies to that summary request.
Use `/clear` to start a fresh conversation with the same system prompt.

This plugin is available through the default `agent-compositor` marketplace.
Installation does not enable it. Install in the chosen scope first to pin its
version independently of the host, then enable explicitly with
`/extensions enable session-ctl --project` (or `--user`), then `/reload`.

## Develop

Run `npm run plugin:test -- session-ctl` from the repository root.
`plugin.test.json` declares the behavioral suites and optional visual/eval checks.
See [the plugin standard](../../docs/plugin-standard.md) for lifecycle, scope,
compatibility and independent release requirements. Changes are recorded in
[CHANGELOG.md](CHANGELOG.md).
