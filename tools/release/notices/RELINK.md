# Rebuild the executable with a replacement Bun runtime

The release archive includes the bundled application in `relink/app.js` and its
browser assets in `relink/web/`. The source for the application is the
[Compositor release tag](https://github.com/Neko1313/agent-compositor/tags)
identified by the archive's `VERSION` file.

The official archives embed [Bun 1.4.4](https://github.com/oven-sh/bun/tree/38afee6c84fcf48c0edb2466aa4b27d287a59c30),
which pins [this WebKit source](https://github.com/oven-sh/WebKit/tree/d6375c72affe0f70222cdcb45012b10f0bf3a9d5).
See `licenses/bun/LICENSE.md` and `licenses/bun/COPYING.JavaScriptCore` in the archive for the upstream notices and
instructions for building Bun with a modified JavaScriptCore. The same notice
is available [upstream](https://github.com/oven-sh/bun/blob/38afee6c84fcf48c0edb2466aa4b27d287a59c30/LICENSE.md).

From the extracted `compositor/` directory, use Bun 1.4.4 as the bundler and
provide a locally built Bun executable for the current platform:

```sh
bun build --compile --compile-executable-path=/path/to/rebuilt/bun \
  --asset=./relink/web ./relink/app.js --outfile ./compositor-relinked
./compositor-relinked --version
```

Keep the rebuilt executable beside `plugins/` and `node_modules/` from the
archive so it can load the packaged extensions.
