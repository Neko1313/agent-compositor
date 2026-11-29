# Changelog

## 2.0.0

<!-- plugin-release:auto:start -->
- recognize project checks and preserve refusal evidence ([facc8ea](https://github.com/Neko1313/agent-compositor/commit/facc8eada572cab7dbb29c1131ec4627a1f36be4))
- avoid repeated approval prompts for refused calls ([b58c249](https://github.com/Neko1313/agent-compositor/commit/b58c249d51a575b26b54539fcb8fe5bf951add47))
- preserve literal source in model-facing read results ([f1557fb](https://github.com/Neko1313/agent-compositor/commit/f1557fb297569b8290e75b50defea47e80f6a46d))
- isolate Todo state and normalize active status aliases ([3df8a39](https://github.com/Neko1313/agent-compositor/commit/3df8a391a0a353e8c5405dd3142b8bfe87ffad4a))
- preserve class tool contracts during composition ([0e03507](https://github.com/Neko1313/agent-compositor/commit/0e0350728f070983c23a33bd944913fce90743b9))
- **BREAKING:** preserve surrounding source on partial file overwrites ([d6e7857](https://github.com/Neko1313/agent-compositor/commit/d6e7857db32d09ea952a31464e4c18e65d0eaf05))
  whole-file write refuses a nonempty existing excerpt by default. For intentional extraction pass allowPartialOverwrite: true. Existing malformed UTF-8 files cannot be safely replaced by the text writer.
- tile plugin management beside active agents ([e65c6d9](https://github.com/Neko1313/agent-compositor/commit/e65c6d93a025b3158512eec17bd43441846e6a99))
- add native questions and private plugin forms ([c459a8e](https://github.com/Neko1313/agent-compositor/commit/c459a8e4499cf053c144407a2bf563aca1fa9dc1))
- expose tiling controls and window finder ([a711b0b](https://github.com/Neko1313/agent-compositor/commit/a711b0b3f02f209206cb768386f8d24709595ea0))
- run configured application in OpenTUI windows ([d158c10](https://github.com/Neko1313/agent-compositor/commit/d158c10942245428e3e08667d76dd1c4c315a044))
- lead with workspaces and cancel commands independently ([3945487](https://github.com/Neko1313/agent-compositor/commit/39454870763e22e4a9481fe84ba4e7f320db1d6d))
- isolate manual input windows from Main ([86bed24](https://github.com/Neko1313/agent-compositor/commit/86bed240286ebe7048c14be6b802a518a83dadf9))
- support private controllers in OpenTUI windows ([eb18d77](https://github.com/Neko1313/agent-compositor/commit/eb18d7764e9eac63f7a5471c3e68ec46dc857ad2))
- support private history and placement windows in OpenTUI ([7627203](https://github.com/Neko1313/agent-compositor/commit/7627203294ede96f4911c5d2d080c6fe43d02c0b))
- connect native OpenTUI through JSONL ([57cb73a](https://github.com/Neko1313/agent-compositor/commit/57cb73a4ba4134b5306db8ac8a3cb2905275e3f1))
- isolate delegated and managed human requests ([3281bda](https://github.com/Neko1313/agent-compositor/commit/3281bdab925316f1fb3ac5ceb778eb333116ae33))
- drain owned work before interrupted shutdown ([dc42720](https://github.com/Neko1313/agent-compositor/commit/dc427201653d6806e85629628e62154b1dc72e44))
- retain render slots until dispatch settles ([2ca0b69](https://github.com/Neko1313/agent-compositor/commit/2ca0b697fef04fa5cc871c3003c1ef0dd17b5974))
- preserve companion status and immediate controls in OpenTUI ([bf5e61b](https://github.com/Neko1313/agent-compositor/commit/bf5e61b2ac83b2af4186cd313673182fa113e131))
- submit explicit field actions with enter ([2927ae0](https://github.com/Neko1313/agent-compositor/commit/2927ae07731527aa8c1734e040e411612906ed07))
- honor cancellation across setup forms ([7ab9c48](https://github.com/Neko1313/agent-compositor/commit/7ab9c4859f93f42af7135a672c3833941a3e7d83))
- queue and steer while agent runs ([ac8f114](https://github.com/Neko1313/agent-compositor/commit/ac8f1149ed4fbf6bf3421926cf958d2304b2bc4b))
- interrupt queued work before exit ([f95b6fd](https://github.com/Neko1313/agent-compositor/commit/f95b6fdc9b3b2e0871f26ec1a8d79aba673d9b74))
- show session restoration before accepting input ([584ab71](https://github.com/Neko1313/agent-compositor/commit/584ab710a7ff5d2886cf6afd9806832603376b5e))
- negotiate native Main draft exchange ([25818af](https://github.com/Neko1313/agent-compositor/commit/25818af7a55317463e1ef36dad3969dccc80f39b))
- negotiate Main draft conflict review ([30ee435](https://github.com/Neko1313/agent-compositor/commit/30ee43595f01b1f2f3c8789b0273ab48d94eb1ac))
- **BREAKING:** ship the next Compositor harness and Ink terminal ([dc824e2](https://github.com/Neko1313/agent-compositor/commit/dc824e2971fa58d306ba83aadde7471789858d4b))
  the OpenTUI renderer selection has been removed.
<!-- plugin-release:auto:end -->

## 1.4.0

<!-- plugin-release:auto:start -->
- add immediate commands and main conversation recovery ([4bc76d6](https://github.com/Neko1313/agent-compositor/commit/4bc76d67b8b609d0d161ea74d7ca1a0769c7d815))
- add user-opened conversations and independent agent editors ([31616b7](https://github.com/Neko1313/agent-compositor/commit/31616b7ba177f2787b3adda370865f195c65e35d))
- add semantic tables and a live expandable agent overview ([3d2bfb7](https://github.com/Neko1313/agent-compositor/commit/3d2bfb7ca489ddd18cc65ad017f644bd1517e231))
- add semantic state tabs for agents and workflows ([4afc96e](https://github.com/Neko1313/agent-compositor/commit/4afc96e5bfdaeb37ba2f91d5aaa5e37e5db10997))
- recover from repeated finite query results ([a66fcc3](https://github.com/Neko1313/agent-compositor/commit/a66fcc38dc868ff1ef0879fdb0ff8a2992188978))
<!-- plugin-release:auto:end -->

## 1.3.2

<!-- plugin-release:auto:start -->
- settle closed panels and page editable views ([365db5b](https://github.com/Neko1313/agent-compositor/commit/365db5b48594d16f7af157d77d4478e66857869d))
<!-- plugin-release:auto:end -->

## 1.3.1

<!-- plugin-release:auto:start -->
- require published transitions on every native archive ([5ce76e5](https://github.com/Neko1313/agent-compositor/commit/5ce76e5c6963be27b873498a37c267bd52c17561))
<!-- plugin-release:auto:end -->

## 1.3.0

<!-- plugin-release:auto:start -->
- manage plugins independently of active agent turns ([3dbe2c1](https://github.com/Neko1313/agent-compositor/commit/3dbe2c1c72c859ddf0b903477044d56455403350))
- reap owned subprocesses on cancellation and unload ([627a9b4](https://github.com/Neko1313/agent-compositor/commit/627a9b4f2b4189f549261067cb09490a8a22e4a6))
- run guarded UI tools alongside agent turns ([2d4bedd](https://github.com/Neko1313/agent-compositor/commit/2d4bedd3f571e60bfc7b04e4346338e82565accf))
- open declared plugin commands while agents work ([bf19d5f](https://github.com/Neko1313/agent-compositor/commit/bf19d5fbc77043cc580ed8e5b06da9e2939ad526))
- honor output reserves and profile capacity ceilings ([6d3a267](https://github.com/Neko1313/agent-compositor/commit/6d3a267b10c5328c4fe6b96c82bdf61df5b640d1))
<!-- plugin-release:auto:end -->

## 1.2.0

<!-- plugin-release:auto:start -->
- warm indexes eagerly and keep large graph queries responsive ([275523f](https://github.com/Neko1313/agent-compositor/commit/275523fe7d3421fa4301f90d969e36b4c8fc1784))
- automate plugin versions and changelog preparation ([cba392a](https://github.com/Neko1313/agent-compositor/commit/cba392ae9a959a07b6f3248f1998e2a32052fa46))
- add background completion wakeups and reasoning effort controls ([45dcbc6](https://github.com/Neko1313/agent-compositor/commit/45dcbc6243cfb4ee5b8b76c179eae6816dafc927))
<!-- plugin-release:auto:end -->

## 1.1.1

Check entry syntax without executing code in Bun, improve complete-file authoring guidance and verify requested behavior.

Add requirement-specific deterministic, lifecycle and extracted-archive checks;
UI and model profiles also declare real terminal/reference evaluation cases.

## 1.1.0

Adopt Compositor plugin standard 1, declare host API compatibility and a repeatable
plugin-specific test plan. Versions and releases are independent of the host.
