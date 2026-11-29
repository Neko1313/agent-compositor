# Changelog

## 1.0.0

<!-- plugin-release:auto:start -->
- run configured application in OpenTUI windows ([d158c10](https://github.com/Neko1313/agent-compositor/commit/d158c10942245428e3e08667d76dd1c4c315a044))
- **BREAKING:** ship the next Compositor harness and Ink terminal ([dc824e2](https://github.com/Neko1313/agent-compositor/commit/dc824e2971fa58d306ba83aadde7471789858d4b))
  the OpenTUI renderer selection has been removed.
<!-- plugin-release:auto:end -->

## 0.1.1

<!-- plugin-release:auto:start -->
- show pending operation state in the panel ([d998964](https://github.com/Neko1313/agent-compositor/commit/d998964bccd86eede16e94134d75eabc2a2bd935))
<!-- plugin-release:auto:end -->

## 0.1.0

<!-- plugin-release:auto:start -->
- add concurrent GitHub Actions runs and logs ([457b7e7](https://github.com/Neko1313/agent-compositor/commit/457b7e7f30a3a4c126d4af19b5b71306ca55c109))
<!-- plugin-release:auto:end -->

- Read-only GitHub Actions run lists, run summaries, and failed/full logs through fixed `gh` arguments and an explicitly configured repository.
- Validated scoped repository and limit settings, bounded/control-cleaned output, and explicit error reporting.
- Concurrent `/ci` panel with selection, configuration, cancellation, and close controls.
- Added integration, lifecycle, behavior and real-terminal test cases; publication requires certification of the exact source and archives. Controlled fixtures do not claim live GitHub reliability.

