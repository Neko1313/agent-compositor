import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ScriptedProvider } from '@agent-compositor/core';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../src/build.js';

const fixtureServer = String.raw`
const [allowedUri, deniedUri, outsideUri, usePullDiagnostics] = process.argv.slice(2);
const range = { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } };
const item = { uri: allowedUri, name: 'abc', kind: 12, range, selectionRange: range };
let input = Buffer.alloc(0);
let document;
let initialization;
let settings;
let configuration;
let pendingHover;
const plugin = process.env.LSP_FIXTURE_PLUGIN;
const logFile = process.env.LSP_FIXTURE_LOG;
const option = process.env.LSP_FIXTURE_OPTION;
function log(event, extra = {}) {
  if (logFile) require('node:fs').appendFileSync(logFile, JSON.stringify({ event, pid: process.pid, ...extra }) + '\n');
}
function send(message) {
  const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
  process.stdout.write('Content-Len');
  process.stdout.write('gth: ' + bytes.length + '\r\n\r\n');
  process.stdout.write(bytes.subarray(0, bytes.length - 2));
  process.stdout.write(bytes.subarray(bytes.length - 2));
}
function receive(message) {
  const { method, params, id } = message;
  if (id === 'fixture-config') {
    configuration = message.result;
    if (pendingHover) receive(pendingHover);
    return;
  }
  let result;
  switch (method) {
    case 'initialize':
      log('initialize');
      initialization = params;
      result = { capabilities: { positionEncoding: 'utf-16',
        ...(usePullDiagnostics ? { diagnosticProvider: { identifier: 'fixture-pull' } } : {}) } };
      break;
    case 'workspace/didChangeConfiguration':
      settings = params.settings;
      if (plugin) send({ method: 'workspace/configuration', id: 'fixture-config',
        params: { items: [{ section: 'fixture.mode' }] } });
      return;
    case 'textDocument/didOpen':
      document = params.textDocument;
      log('open', { version: document.version, text: document.text });
      if (process.env.LSP_FIXTURE_DIAGNOSTIC === 'quiet') return;
      if (process.env.LSP_FIXTURE_DIAGNOSTIC === 'stale') {
        require('node:fs').writeFileSync(require('node:url').fileURLToPath(document.uri), 'A newer file version.\n');
      }
      if (usePullDiagnostics) return;
      send({ method: 'textDocument/publishDiagnostics', params: {
        uri: document.uri, version: document.version, diagnostics: [{ range,
          message: option ? 'x'.repeat(994) + option : 'Проверка', severity: 2 }]
      } });
      return;
    case 'textDocument/didClose':
      log('close');
      document = undefined;
      return;
    case 'textDocument/diagnostic':
      if (params.identifier !== 'fixture-pull') {
        send({ id, error: { code: -32602, message: 'Missing identifier' } });
        return;
      }
      result = { kind: 'full', items: [{ range, message: 'Pulled diagnostic', severity: 1 }] };
      break;
    case 'textDocument/definition':
      if (params.position.character !== 2 || params.position.line !== 0 || document.text !== '💡abc\n') {
        send({ id, error: { code: -32602, message: 'Bad snapshot or position' } });
        return;
      }
      result = [allowedUri, deniedUri, outsideUri].map(targetUri => ({ targetUri, targetSelectionRange: range }));
      break;
    case 'textDocument/hover':
      if (logFile && params.position.character === 3) process.exit(7);
      if (plugin) {
        if (configuration === undefined) {
          pendingHover = message;
          return;
        }
        const value = JSON.stringify({
          plugin, project: process.env.CLAUDE_PROJECT_DIR, language: document.languageId,
          root: initialization.rootUri, options: initialization.initializationOptions, settings, configuration,
          option, label: process.argv[6],
        });
        result = { contents: { kind: 'plaintext', value }, range };
        break;
      }
      if (params.position.character === 0) {
        process.stdout.write('Content-Length: 5000000\r\n\r\n');
        return;
      }
      result = { contents: { kind: 'markdown', value: 'Тип: café' }, range };
      break;
    case 'textDocument/implementation':
      result = [{ targetUri: allowedUri, targetSelectionRange: range }];
      break;
    case 'textDocument/references':
      result = [{ uri: allowedUri, range }];
      break;
    case 'textDocument/documentSymbol':
      result = [{ name: 'parent', kind: 12, range, selectionRange: range,
        children: [{ name: 'child', kind: 12, range, selectionRange: range }] }];
      break;
    case 'workspace/symbol':
      result = [{ name: params.query, kind: 12, location: { uri: allowedUri, range } }];
      break;
    case 'textDocument/prepareCallHierarchy':
      result = [item];
      break;
    case 'callHierarchy/incomingCalls':
      result = [{ from: params.item, fromRanges: [range] }];
      break;
    case 'callHierarchy/outgoingCalls':
      result = [{ to: params.item, fromRanges: [range] }];
      break;
    case 'exit':
      process.exit(0);
    case 'shutdown':
      result = null;
      break;
    default:
      return;
  }
  send({ id, result });
}
process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk]);
  while (input.length) {
    const boundary = input.indexOf('\r\n\r\n');
    if (boundary < 0) return;
    const length = Number(input.subarray(0, boundary).toString().split(':')[1]);
    const end = boundary + 4 + length;
    if (input.length < end) return;
    const message = JSON.parse(input.subarray(boundary + 4, end));
    input = input.subarray(end);
    receive(message);
  }
});
`;

it('discovers trusted language servers and applies workspace and read policy to navigation', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'compositor-lsp-'));
  const cwd = join(temporary, 'project');
  const home = join(temporary, 'agent-home');
  const script = join(temporary, 'server.cjs');
  const denied = join(cwd, 'denied.testlang');
  const allowed = join(cwd, 'allowed.testlang');
  const outside = join(temporary, 'outside.testlang');
  const source = join(cwd, 'source.testlang');
  const pullSource = join(cwd, 'source.testpull');
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    await Promise.all([mkdir(join(cwd, '.agent-compositor'), { recursive: true }), mkdir(home)]);
    const server = {
      command: process.execPath, args: [script, ...[allowed, denied, outside].map(file => pathToFileURL(file).href)],
      extensions: ['.testlang'], languageId: 'fixture',
    };
    await Promise.all([
      writeFile(script, fixtureServer),
      writeFile(allowed, 'abc\n'),
      writeFile(denied, 'private\n'),
      writeFile(outside, 'external\n'),
      writeFile(source, '💡abc\n'),
      writeFile(pullSource, '💡abc\n'),
      writeFile(join(cwd, '.agent-compositor/language-servers.json'), 'This repository file must never be parsed.'),
      writeFile(join(home, 'language-servers.json'), JSON.stringify([
        server, { ...server, extensions: ['.testpull'], args: [...server.args, 'pull'] },
      ])),
      writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({
        enabledPlugins: [],
        permissions: { rules: [{ tool: 'read', path: denied, decision: 'deny' }] },
      })),
    ]);
    app = await buildApp({ cwd, env: { HOME: home, AGENT_HOME: home }, agentHub: false, provider: new ScriptedProvider([]) });
    const core = app.createCore(async () => false);
    const position = { path: 'source.testlang', line: 1, character: 3 };
    const range = { start: { line: 1, character: 3 }, end: { line: 1, character: 6 } };
    const definition = await core.invokeTool('lsp', { operation: 'goToDefinition', ...position });
    expect(definition).toMatchObject({ ok: true, output: { results: [{ path: 'allowed.testlang', range }], truncated: false } });
    expect(await core.invokeTool('lsp', { operation: 'hover', ...position }))
      .toMatchObject({ ok: true, output: { content: 'Тип: café', range } });
    expect(await core.invokeTool('lsp', { operation: 'diagnostics', path: position.path }))
      .toMatchObject({ ok: true, output: { results: [{ path: position.path, message: 'Проверка', severity: 2, range }] } });
    expect(await core.invokeTool('lsp', { operation: 'diagnostics', path: 'source.testpull' }))
      .toMatchObject({ ok: true, output: { results: [{ path: 'source.testpull', message: 'Pulled diagnostic', severity: 1, range }] } });
    for (const operation of ['goToImplementation', 'findReferences', 'prepareCallHierarchy',
      'incomingCalls', 'outgoingCalls'] as const) {
      expect(await core.invokeTool('lsp', { operation, ...position }))
        .toMatchObject({ ok: true, output: { results: [{ path: 'allowed.testlang', range }] } });
    }
    expect(await core.invokeTool('lsp', { operation: 'workspaceSymbol', path: position.path, query: 'abc' }))
      .toMatchObject({ ok: true, output: { results: [{ path: 'allowed.testlang', name: 'abc' }] } });
    expect(await core.invokeTool('lsp', { operation: 'documentSymbol', path: position.path }))
      .toMatchObject({ ok: true, output: { results: [{ name: 'parent' }, { name: 'child' }] } });
    expect(await core.invokeTool('lsp', { operation: 'hover', ...position, character: 1 }))
      .toMatchObject({ ok: false, error: expect.stringContaining('oversized message') });
    expect(await core.invokeTool('lsp', { operation: 'hover', ...position, character: 999 }))
      .toMatchObject({ ok: false, error: expect.stringContaining('outside the source file') });
    expect(await core.invokeTool('lsp', { operation: 'hover', ...position, path: 'denied.testlang' }))
      .toMatchObject({ ok: false, error: expect.stringContaining('not already permitted') });
  } finally {
    await app?.close();
    await rm(temporary, { recursive: true, force: true });
  }
});

it('imports Claude plugin LSP sources, negotiates settings, and refreshes existing sessions', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'compositor-plugin-lsp-'));
  const cwd = join(temporary, 'project');
  const home = join(temporary, 'agent-home');
  const plugin = join(cwd, 'plugins', 'languages');
  const manifest = join(plugin, '.claude-plugin', 'plugin.json');
  const projectFolder = join(cwd, 'src');
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    await Promise.all([home, projectFolder, join(plugin, '.claude-plugin')]
      .map(dir => mkdir(dir, { recursive: true })));
    const pluginRoot = '${CLAUDE_PLUGIN_ROOT}';
    const pluginServer = {
      command: basename(process.execPath),
      args: [pluginRoot + '/server.cjs'],
      transport: 'stdio',
      extensionToLanguage: { '.fixture': 'fixture-mode', '.secondary': 'other-mode' },
      workspaceFolder: 'src',
      env: { LSP_FIXTURE_PLUGIN: pluginRoot, PATH: dirname(process.execPath) },
      initializationOptions: { directory: '${CLAUDE_PROJECT_DIR}/src' },
      settings: { fixture: { mode: 'from-file' } },
    };
    const writeManifest = (lspServers?: unknown) => writeFile(manifest, JSON.stringify({
      name: 'languages', version: '1.0.0', lspServers,
    }));
    await Promise.all([
      writeManifest(['./other.json', { fixture: { ...pluginServer, settings: { fixture: { mode: 'from-manifest' } } } }]),
      writeFile(join(plugin, 'server.cjs'), fixtureServer),
      writeFile(join(plugin, '.lsp.json'), JSON.stringify({
        fixture: { ...pluginServer, settings: { fixture: { mode: 'from-default' } } },
        shared: { ...pluginServer, extensionToLanguage: { '.shared': 'shared-mode' } },
      })),
      writeFile(join(plugin, 'other.json'), JSON.stringify({
        fromFile: { ...pluginServer, extensionToLanguage: { '.extra': 'extra-mode' } },
      })),
      writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({ enabledPlugins: ['languages'] })),
      ...['fixture', 'secondary', 'extra', 'shared'].map(ext => writeFile(join(projectFolder, 'sample.' + ext), '💡abc\n')),
    ]);
    app = await buildApp({ cwd, env: { HOME: home, AGENT_HOME: home }, agentHub: false,
      provider: new ScriptedProvider([]), languageServers: [{
        command: process.execPath, args: [join(plugin, 'server.cjs')], extensions: ['.shared'], languageId: 'host-mode',
      }] });
    const core = app.createCore(async () => false);
    expect(app.pluginErrors).toEqual([]);
    const hover = async (extension: string) => core.invokeTool('lsp', {
      operation: 'hover', path: 'src/sample.' + extension, line: 1, character: 3,
    });
    for (const [ext, language, mode] of [
      ['fixture', 'fixture-mode', 'from-manifest'],
      ['secondary', 'other-mode', 'from-manifest'],
      ['extra', 'extra-mode', 'from-file'],
    ]) {
      const response = await hover(ext);
      expect(response).toMatchObject({ ok: true });
      const { content } = response.output as { content: string };
      expect(JSON.parse(content)).toEqual({
        plugin, project: cwd, language, root: pathToFileURL(projectFolder).href,
        options: { directory: projectFolder }, settings: { fixture: { mode } }, configuration: [mode],
      });
    }
    expect(await hover('shared')).toMatchObject({ ok: true, output: { content: 'Тип: café' } });

    await writeManifest();
    expect(await app.reloadPlugins(core)).toContain('Reloaded 1 plugins.');
    expect(await hover('fixture')).toMatchObject({ ok: true, output: { content: expect.stringContaining('from-default') } });
    expect(await hover('extra')).toMatchObject({ ok: false, error: expect.stringContaining('No language server') });
    await writeManifest('../outside.json');
    expect(await app.reloadPlugins(core)).toContain('Reloaded 0 plugins. Errors:');
    expect(await hover('fixture')).toMatchObject({ ok: false, error: expect.stringContaining('No language server') });
    expect(await hover('shared')).toMatchObject({ ok: true });
  } finally {
    await app?.close();
    await rm(temporary, { recursive: true, force: true });
  }
});

it('applies Claude userConfig privately to LSP launch and protocol settings', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-configured-lsp-'));
  const plugin = join(cwd, 'plugins', 'configured-lsp');
  const home = join(cwd, 'home');
  const manifest = join(plugin, '.claude-plugin', 'plugin.json');
  const configFile = join(home, 'claude-plugin-config.json');
  const token = 'fixture-secret-"[exact]+';
  const label = 'label with ${CLAUDE_PROJECT_DIR} inside';
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    await Promise.all([mkdir(home), mkdir(dirname(manifest), { recursive: true })]);
    const writeConfig = (value: string) => writeFile(configFile, JSON.stringify({
      'configured-lsp': { token: value, label, executable: process.execPath },
    }), { mode: 0o600 });
    await Promise.all([
      writeConfig(token),
      writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({ enabledPlugins: ['configured-lsp'] })),
      writeFile(join(cwd, 'test.fixture'), '💡abc\n'),
      writeFile(join(plugin, 'server.cjs'), fixtureServer),
      writeFile(manifest, JSON.stringify({
        name: 'configured-lsp', version: '1.0.0',
        userConfig: {
          token: { type: 'string', title: 'Token', description: 'Fixture secret', sensitive: true, required: true },
          label: { type: 'string', title: 'Label', description: 'Fixture label', required: true },
          executable: { type: 'file', title: 'Executable', description: 'Fixture executable', required: true },
          optional: { type: 'string', title: 'Optional', description: 'Unset data value' },
        },
        lspServers: { fixture: {
          command: '${user_config.executable}',
          args: ['${CLAUDE_PLUGIN_ROOT}/server.cjs', '', '', '', '', '${user_config.label}'],
          extensionToLanguage: { '.fixture': 'fixture-mode' },
          env: { LSP_FIXTURE_PLUGIN: '${CLAUDE_PLUGIN_ROOT}', LSP_FIXTURE_OPTION: '${user_config.token}' },
          initializationOptions: { path: '${CLAUDE_PROJECT_DIR}', secret: '${user_config.token}', absent: '${user_config.optional}' },
          settings: { fixture: { mode: 'prefix:${user_config.token}' } },
        } },
      })),
    ]);
    app = await buildApp({ cwd, env: { HOME: home, AGENT_HOME: home }, agentHub: false,
      provider: new ScriptedProvider([]) });
    expect(app.pluginErrors).toEqual([]);
    expect(JSON.stringify([...app.plugins[0].claudeLspServers!.values()])).not.toContain(token);
    const core = app.createCore(async () => false);
    const hover = () => core.invokeTool('lsp', { operation: 'hover', path: 'test.fixture', line: 1, character: 3 });
    const result = await hover();
    expect(result.ok).toBe(true);
    expect(JSON.parse((result.output as { content: string }).content)).toMatchObject({
      label, option: '[redacted]', options: { path: cwd, secret: '[redacted]', absent: '${user_config.optional}' },
      settings: { fixture: { mode: 'prefix:[redacted]' } }, configuration: ['prefix:[redacted]'],
    });
    const diagnostics = await core.invokeTool('lsp', { operation: 'diagnostics', path: 'test.fixture' });
    expect(diagnostics).toMatchObject({
      ok: true, output: { results: [expect.objectContaining({ message: 'x'.repeat(994) + '[redac' })] },
    });

    await writeConfig('replacement-lsp-token');
    expect(await app.reloadPlugins(core)).toContain('Reloaded 1 plugins.');
    const reloaded = await hover();
    expect(reloaded).toMatchObject({ ok: true, output: { content: expect.stringContaining('"option":"[redacted]"') } });
    expect(JSON.stringify(reloaded)).not.toContain('replacement-lsp-token');
  } finally {
    await app?.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('keeps a warm server per Core, refreshes snapshots and bounds crash recovery', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'compositor-lsp-lifetime-'));
  const cwd = join(temporary, 'project');
  const home = join(temporary, 'agent-home');
  const script = join(temporary, 'server.cjs');
  const log = join(temporary, 'server.jsonl');
  const source = join(cwd, 'test.fixture');
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    await Promise.all([mkdir(cwd), mkdir(home)]);
    await Promise.all([
      writeFile(script, fixtureServer),
      writeFile(source, '💡abc\n'),
      writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({ enabledPlugins: [] })),
    ]);
    app = await buildApp({
      cwd, env: { HOME: home, AGENT_HOME: home }, agentHub: false, provider: new ScriptedProvider([]),
      languageServers: [{ command: process.execPath, args: [script], extensions: ['.fixture'], languageId: 'fixture',
        env: { LSP_FIXTURE_LOG: log }, maxRestarts: 1 }],
    });
    const first = app.createCore(async () => false);
    const second = app.createCore(async () => false);
    const args = { operation: 'hover', path: 'test.fixture', line: 1, character: 3 };
    const events = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line =>
      JSON.parse(line) as { event: string; pid: number; text?: string; version?: number });
    const starts = async () => (await events()).filter(entry => entry.event === 'initialize').map(entry => entry.pid);
    expect(await first.invokeTool('lsp', args)).toMatchObject({ ok: true });
    const [firstPid] = await starts();
    await writeFile(source, '💡def\n');
    expect(await first.invokeTool('lsp', args)).toMatchObject({ ok: true });
    expect(await starts()).toEqual([firstPid]);
    expect((await events()).filter(entry => entry.event === 'open')).toEqual([
      { event: 'open', pid: firstPid, version: 1, text: '💡abc\n' },
      { event: 'open', pid: firstPid, version: 2, text: '💡def\n' },
    ]);

    expect(await second.invokeTool('lsp', args)).toMatchObject({ ok: true });
    const [, secondPid] = await starts();
    expect(secondPid).not.toBe(firstPid);
    await second.close();
    await vi.waitFor(() => expect(() => process.kill(secondPid, 0)).toThrow());
    expect(process.kill(firstPid, 0)).toBe(true);

    const crash = { ...args, character: 4 };
    expect(await first.invokeTool('lsp', crash)).toMatchObject({ ok: false, error: expect.stringContaining('server exited') });
    expect(await first.invokeTool('lsp', args)).toMatchObject({ ok: true });
    const [, , recoveredPid] = await starts();
    expect(recoveredPid).not.toBe(firstPid);
    expect(await first.invokeTool('lsp', crash)).toMatchObject({ ok: false });
    expect(await first.invokeTool('lsp', args)).toMatchObject({ ok: false, error: expect.stringContaining('crash recovery limit') });
    expect(await starts()).toEqual([firstPid, secondPid, recoveredPid]);

    expect(await app.reloadPlugins(first)).toContain('Reloaded 0 plugins.');
    expect(await first.invokeTool('lsp', args)).toMatchObject({ ok: true });
    const [, , , nextPid] = await starts();
    expect(nextPid).not.toBe(recoveredPid);
    await app.reloadPlugins(first);
    await vi.waitFor(() => expect(() => process.kill(nextPid, 0)).toThrow());
  } finally {
    await app?.close();
    await rm(temporary, { recursive: true, force: true });
  }
});

it('enriches successful file mutations with fresh diagnostics under the existing tool policies', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'compositor-lsp-edit-'));
  const cwd = join(temporary, 'project');
  const home = join(temporary, 'agent-home');
  const script = join(temporary, 'server.cjs');
  const edited = join(cwd, 'created.fixture');
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    await Promise.all([mkdir(cwd), mkdir(home)]);
    await Promise.all([
      writeFile(script, fixtureServer),
      writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({
        enabledPlugins: [],
        permissions: { rules: [
          { tool: 'write', path: join(cwd, '**'), decision: 'allow' },
          { tool: 'edit', path: join(cwd, '**'), decision: 'allow' },
          { tool: 'lsp', path: join(cwd, 'private.fixture'), decision: 'deny' },
          { tool: 'read', path: join(cwd, 'unreadable.fixture'), decision: 'deny' },
        ] },
      })),
    ]);
    const server = { command: process.execPath, args: [script], extensions: ['.fixture'], languageId: 'fixture' };
    app = await buildApp({ cwd, env: { HOME: home, AGENT_HOME: home }, agentHub: false, provider: new ScriptedProvider([]),
      languageServers: [
        server, { ...server, extensions: ['.manual'], diagnostics: false },
        { ...server, extensions: ['.stale'], env: { LSP_FIXTURE_DIAGNOSTIC: 'stale' } },
        { ...server, extensions: ['.quiet'], env: { LSP_FIXTURE_DIAGNOSTIC: 'quiet' } },
      ],
    });
    const core = app.createCore(async () => false);
    const write = (path: string) => core.invokeTool('write', { path, content: '💡abc\n' });
    const diagnostics = [{ message: 'Проверка', severity: 2 }];
    const first = await write('created.fixture');
    expect(first, first.error).toMatchObject({ ok: true, output: { path: edited, lspDiagnostics: diagnostics } });
    expect(await core.invokeTool('edit', { path: 'created.fixture', oldText: 'abc', newText: 'new text' }))
      .toMatchObject({ ok: true, output: { replacements: 1, lspDiagnostics: diagnostics } });
    expect(await readFile(edited, 'utf8')).toBe('💡new text\n');
    for (const path of ['private.fixture', 'unreadable.fixture', 'changed.stale', 'quiet.quiet', 'explicit.manual']) {
      const result = await write(path);
      expect(result).toMatchObject({ ok: true });
      expect(result.output).not.toHaveProperty('lspDiagnostics');
    }
    expect(await readFile(join(cwd, 'changed.stale'), 'utf8')).toBe('A newer file version.\n');
    expect(await core.invokeTool('lsp', { operation: 'diagnostics', path: 'explicit.manual' }))
      .toMatchObject({ ok: true, output: { results: diagnostics } });
  } finally {
    await app?.close();
    await rm(temporary, { recursive: true, force: true });
  }
});
