# Changelog

## 1.0.0

<!-- plugin-release:auto:start -->
- run configured application in OpenTUI windows ([d158c10](https://github.com/Neko1313/agent-compositor/commit/d158c10942245428e3e08667d76dd1c4c315a044))
- **BREAKING:** ship the next Compositor harness and Ink terminal ([dc824e2](https://github.com/Neko1313/agent-compositor/commit/dc824e2971fa58d306ba83aadde7471789858d4b))
  the OpenTUI renderer selection has been removed.
<!-- plugin-release:auto:end -->

## 0.1.0

<!-- plugin-release:auto:start -->
- warm indexes eagerly and keep large graph queries responsive ([275523f](https://github.com/Neko1313/agent-compositor/commit/275523fe7d3421fa4301f90d969e36b4c8fc1784))
- add configurable Git status and diff panel ([afdc3cc](https://github.com/Neko1313/agent-compositor/commit/afdc3cc9f3ead33169692e566195b5c306e1b929))
- run guarded UI tools alongside agent turns ([2d4bedd](https://github.com/Neko1313/agent-compositor/commit/2d4bedd3f571e60bfc7b04e4346338e82565accf))
- open declared plugin commands while agents work ([bf19d5f](https://github.com/Neko1313/agent-compositor/commit/bf19d5fbc77043cc580ed8e5b06da9e2939ad526))
<!-- plugin-release:auto:end -->

Initial read-only Git status and staged/working diff tool and panel. Includes
scoped output configuration, explicit error/truncation reporting and owned
subprocess cancellation. Installation remains inactive until explicitly enabled.

