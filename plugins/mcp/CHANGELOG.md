# Changelog

## 2.0.0

<!-- plugin-release:auto:start -->
- prepare plugin versions ([7797de5](https://github.com/Neko1313/agent-compositor/commit/7797de510de7fa2ca44f52235c10beb38fc6ad68))
- recognize project checks and preserve refusal evidence ([facc8ea](https://github.com/Neko1313/agent-compositor/commit/facc8eada572cab7dbb29c1131ec4627a1f36be4))
- preview permission rules without executing calls ([8432088](https://github.com/Neko1313/agent-compositor/commit/8432088529f24e3d0a31fdbe02ab717b730d3cfa))
- avoid repeated approval prompts for refused calls ([b58c249](https://github.com/Neko1313/agent-compositor/commit/b58c249d51a575b26b54539fcb8fe5bf951add47))
- preserve literal source in model-facing read results ([f1557fb](https://github.com/Neko1313/agent-compositor/commit/f1557fb297569b8290e75b50defea47e80f6a46d))
- isolate Todo state and normalize active status aliases ([3df8a39](https://github.com/Neko1313/agent-compositor/commit/3df8a391a0a353e8c5405dd3142b8bfe87ffad4a))
- bound default reads and recover nonshrinking summary merges ([4be145d](https://github.com/Neko1313/agent-compositor/commit/4be145d84ead92e10cb247aaf16315a6b483bb63))
- validate arguments before permission review ([0ebd093](https://github.com/Neko1313/agent-compositor/commit/0ebd093022e6ab14e0972ddf4ac8aa1ae781ef8d))
- preserve class tool contracts during composition ([0e03507](https://github.com/Neko1313/agent-compositor/commit/0e0350728f070983c23a33bd944913fce90743b9))
- present readable command streams with raw status receipts ([5c32ae8](https://github.com/Neko1313/agent-compositor/commit/5c32ae8b4e6928d7db58c957486ac9ff396d42b8))
- explain and reject invalid guarded edit ranges ([0feafc3](https://github.com/Neko1313/agent-compositor/commit/0feafc376bf77ea45516f67359c119e14580d21e))
- add portable snapshot references for guarded edits ([8328d46](https://github.com/Neko1313/agent-compositor/commit/8328d464424b3828f8f8d515f3e296921fad247f))
- bind reference targets before hooks and authorization ([7ac62fb](https://github.com/Neko1313/agent-compositor/commit/7ac62fbcd1d4a0ecb8fe856776b0fcb4b0adeb3d))
- identify invalid todo fields without changing state ([97a848a](https://github.com/Neko1313/agent-compositor/commit/97a848ae932d4d53527dff27df72872bf7bea3b6))
- stop cached servers synchronously and honor cancellation ([43bef7d](https://github.com/Neko1313/agent-compositor/commit/43bef7ddddf523451994b28d417df9ea89f331b3))
- preserve schemas and page discovery with truthful tool errors ([1dc26fc](https://github.com/Neko1313/agent-compositor/commit/1dc26fccc883a5c821ae42bb44b259c0ae6c3f1b))
- validate rpc frames and preserve streamed utf8 ([70ce384](https://github.com/Neko1313/agent-compositor/commit/70ce3849727fb21a91df2536c6ff5c9424e67cad))
- **BREAKING:** bound dense reads with continuation cursors ([6d2901c](https://github.com/Neko1313/agent-compositor/commit/6d2901cdb681802e1251a176689c24ddb00fb1c4))
  read returns at most 16000 UTF-8 content bytes per page. Consumers must follow nextCursor before nextOffset to finish dense line windows and large explicit ranges.
- **BREAKING:** connect dense search matches to guarded reads ([7b63ba5](https://github.com/Neko1313/agent-compositor/commit/7b63ba5b1a8d29c618ed3ed324e834e34e356e22))
  native text search uses a fixed raw UTF-8 source view, skips non-UTF-8 files and ignores inherited ripgrep configuration. Long snippets are match-centered and bounded to 2000 UTF-8 bytes; readArgs supplies the guarded read handoff.
- **BREAKING:** require a portable model edit target ([c458dc7](https://github.com/Neko1313/agent-compositor/commit/c458dc73e294befd33d5c71b9eabf64e27369cdf))
  the native editor model declaration now requires target, oldText and newText. Supply a path or an edit-v1 reference in target. Existing native path and editRef inputs remain accepted.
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
- retain stderr in bounded command output ([4a047bd](https://github.com/Neko1313/agent-compositor/commit/4a047bd18c9ecfda939adeca63c91276d4953ad3))
- report adjacent duplicated edits ([b6ee298](https://github.com/Neko1313/agent-compositor/commit/b6ee298043dda9a8fcb81dca381e389d4e470cfe))
- honor cancellation across setup forms ([7ab9c48](https://github.com/Neko1313/agent-compositor/commit/7ab9c4859f93f42af7135a672c3833941a3e7d83))
- queue and steer while agent runs ([ac8f114](https://github.com/Neko1313/agent-compositor/commit/ac8f1149ed4fbf6bf3421926cf958d2304b2bc4b))
- interrupt queued work before exit ([f95b6fd](https://github.com/Neko1313/agent-compositor/commit/f95b6fdc9b3b2e0871f26ec1a8d79aba673d9b74))
- discover projects under ignored parents ([614113a](https://github.com/Neko1313/agent-compositor/commit/614113a9d7937a11b3d40e6084cbbd9db4ff57f0))
- preserve enclosing Git exclusions ([4eb96e3](https://github.com/Neko1313/agent-compositor/commit/4eb96e3d8a5a20347be059fb065d8643f9b093e3))
- fail closed when Git inventory fails ([89ec1a4](https://github.com/Neko1313/agent-compositor/commit/89ec1a4f0f33c87a9081cc8d7d1486b35b9415ee))
- show session restoration before accepting input ([584ab71](https://github.com/Neko1313/agent-compositor/commit/584ab710a7ff5d2886cf6afd9806832603376b5e))
- suggest inspection after duplicate edits ([c2fd409](https://github.com/Neko1313/agent-compositor/commit/c2fd409582910375e7fae8e20f6fb67c063d0405))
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
- prepare plugin versions ([b7c7cfc](https://github.com/Neko1313/agent-compositor/commit/b7c7cfcf665d40a1f842875616e56fe5ea772da7))
- manage plugins independently of active agent turns ([3dbe2c1](https://github.com/Neko1313/agent-compositor/commit/3dbe2c1c72c859ddf0b903477044d56455403350))
- run guarded UI tools alongside agent turns ([2d4bedd](https://github.com/Neko1313/agent-compositor/commit/2d4bedd3f571e60bfc7b04e4346338e82565accf))
- open declared plugin commands while agents work ([bf19d5f](https://github.com/Neko1313/agent-compositor/commit/bf19d5fbc77043cc580ed8e5b06da9e2939ad526))
- keep interactive approvals alive through human input ([f57620a](https://github.com/Neko1313/agent-compositor/commit/f57620a7ee0ab07e9b7a2b296a976026af67427d))
- honor output reserves and profile capacity ceilings ([6d3a267](https://github.com/Neko1313/agent-compositor/commit/6d3a267b10c5328c4fe6b96c82bdf61df5b640d1))
<!-- plugin-release:auto:end -->

## 1.2.0

<!-- plugin-release:auto:start -->
- warm indexes eagerly and keep large graph queries responsive ([275523f](https://github.com/Neko1313/agent-compositor/commit/275523fe7d3421fa4301f90d969e36b4c8fc1784))
- add background completion wakeups and reasoning effort controls ([45dcbc6](https://github.com/Neko1313/agent-compositor/commit/45dcbc6243cfb4ee5b8b76c179eae6816dafc927))
<!-- plugin-release:auto:end -->

## 1.1.1

Validate complete server configuration before launch and retain operation errors in the panel.

Add requirement-specific deterministic, lifecycle and extracted-archive checks;
UI and model profiles also declare real terminal/reference evaluation cases.

## 1.1.0

Adopt Compositor plugin standard 1, declare host API compatibility and a repeatable
plugin-specific test plan. Versions and releases are independent of the host.
