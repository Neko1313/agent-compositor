import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { LspPool } from './lsp-pool.js';
import { languageServerProcess, LspConnection } from './lsp-transport.js';
import type { ToolContext, ToolSpec } from './types.js';
import { readHash } from './read-cursor.js';

const snapshotLimit = 256 * 1024;
const resultLimit = 40;
const operations = {
  goToDefinition: 'textDocument/definition',
  findReferences: 'textDocument/references',
  hover: 'textDocument/hover',
  documentSymbol: 'textDocument/documentSymbol',
  workspaceSymbol: 'workspace/symbol',
  goToImplementation: 'textDocument/implementation',
  prepareCallHierarchy: 'textDocument/prepareCallHierarchy',
  incomingCalls: 'callHierarchy/incomingCalls',
  outgoingCalls: 'callHierarchy/outgoingCalls',
  diagnostics: 'textDocument/diagnostic',
} as const;
const positionRequired = new Set(['goToDefinition', 'findReferences', 'hover', 'goToImplementation',
  'prepareCallHierarchy', 'incomingCalls', 'outgoingCalls']);
const positive = z.number().int().min(1).max(2147483647);
const input = z.strictObject({
  operation: z.enum(Object.keys(operations) as (keyof typeof operations)[]),
  path: z.string().min(1).max(4096).regex(/^[^\p{Cc}\p{Cf}]+$/u),
  line: positive.optional(),
  character: positive.optional(),
  query: z.string().min(1).max(256).optional(),
}).superRefine((args, ctx) => {
  if (positionRequired.has(args.operation) && (args.line === undefined || args.character === undefined)) {
    ctx.addIssue({ code: 'custom', message: 'Provide both 1-based line and character.' });
  }
  if (args.operation === 'workspaceSymbol' && !args.query?.trim()) {
    ctx.addIssue({ code: 'custom', message: 'Provide a nonempty workspace symbol query.' });
  }
});

const optionText = z.string().max(4096).refine(value => !value.includes('\0'));
const duration = z.number().int().min(1).max(120_000);
const extension = z.string().regex(/^\.[\w+-]{1,30}$/u);
const language = z.string().regex(/^[\w+-]{1,50}$/u);
const serverOptions = z.strictObject({
  args: z.array(optionText).max(32).default([]),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u), optionText).optional(),
  initializationOptions: z.json().optional(),
  settings: z.json().optional(),
  workspaceFolder: optionText.optional(),
  startupTimeout: duration.optional(),
  requestTimeout: duration.optional(),
  shutdownTimeout: duration.optional(),
  restartOnCrash: z.boolean().optional(),
  diagnostics: z.boolean().optional(),
  maxRestarts: z.number().int().min(0).max(20).optional(),
});
const serversSchema = z.array(serverOptions.extend({
  command: optionText.refine(isAbsolute, 'Use an absolute executable path.'),
  extensions: z.array(extension).min(1).max(32),
  languageId: language,
})).max(24);
const pluginServerSchema = serverOptions.extend({
  command: optionText.refine(value => isAbsolute(value) || /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$/u.test(value)),
  extensionToLanguage: z.record(extension, language),
});
export type LanguageServerConfig = z.input<typeof serversSchema>[number];
export type PluginLanguageServerConfig = z.input<typeof pluginServerSchema>;
type PluginLanguageServerSource = Pick<PluginLanguageServerConfig, 'extensionToLanguage' | 'diagnostics'> & {
  launch(project: string): PluginLanguageServerConfig;
  redact(text: string): string;
};
type LanguageServer = z.output<typeof serverOptions> & { command: string; languageId: string };
const unchangedText = (text: string) => text;

const positionSchema = z.object({ line: z.number().int().min(0).max(2147483646), character: z.number().int().min(0).max(2147483646) })
  .transform(({ line, character }) => ({ line: line + 1, character: character + 1 }));
const rangeSchema = z.object({ start: positionSchema, end: positionSchema });
const resultSchema = z.object({
  uri: z.string().optional(),
  targetUri: z.string().optional(),
  range: rangeSchema.optional(),
  targetSelectionRange: rangeSchema.optional(),
  selectionRange: rangeSchema.optional(),
  location: z.object({ uri: z.string(), range: rangeSchema.optional() }).optional(),
  kind: z.number().optional(),
  name: z.string().optional(),
  severity: z.number().optional(),
  source: z.string().optional(),
  code: z.union([z.string(), z.number()]).optional(),
  message: z.string().optional(),
});

function contains(root: string, file: string): boolean {
  const part = relative(root, file);
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

type JsonValue = z.infer<ReturnType<typeof z.json>>;
function expandProject(value: JsonValue, root: string): JsonValue {
  if (typeof value === 'string') return value.replaceAll('${CLAUDE_PROJECT_DIR}', () => root);
  if (Array.isArray(value)) return value.map(item => expandProject(item, root));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandProject(item, root)]));
  }
  return value;
}

function textList(value: unknown, redact: (text: string) => string): string {
  return (Array.isArray(value) ? value : [value]).slice(0, 12).map(entry =>
    typeof entry === 'string' ? redact(entry).slice(0, 4000) : typeof object(entry).value === 'string'
      ? redact(object(entry).value as string).slice(0, 4000) : '').filter(Boolean).join('\n\n').slice(0, 8000);
}

async function snapshot(ctx: ToolContext, path: string): Promise<string> {
  const result = await ctx.request<unknown>('service.workspace.readSnapshot', { path, maxBytes: snapshotLimit });
  if (typeof result !== 'string') throw Error('The workspace file could not be read.');
  return result;
}

async function projectResults(ctx: ToolContext, raw: unknown, root: string, target: string,
  operation: keyof typeof operations, redact: (text: string) => string) {
  const items = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
  const queue = items.slice(0, resultLimit);
  const results = [];
  let truncated = items.length > resultLimit;
  const allowed = new Map<string, string | undefined>([[pathToFileURL(target).href, target]]);
  for (let index = 0; index < queue.length; index++) {
    ctx.signal.throwIfAborted();
    const item = object(queue[index]);
    const value = operation === 'incomingCalls' ? item.from : operation === 'outgoingCalls' ? item.to : item;
    const parsed = resultSchema.safeParse(value);
    if (!parsed.success) continue;
    const result = parsed.data;
    const children = item.children;
    if (operation === 'documentSymbol' && Array.isArray(children)) {
      const remaining = resultLimit - queue.length;
      queue.push(...children.slice(0, remaining));
      truncated ||= children.length > remaining;
    }
    const uri = operation === 'diagnostics' ? pathToFileURL(target).href : result.targetUri ?? result.location?.uri ??
      result.uri ?? (operation === 'documentSymbol' ? pathToFileURL(target).href : undefined);
    if (!uri) continue;
    if (!allowed.has(uri)) {
      try {
        const path = fileURLToPath(uri);
        const canonical = await ctx.resolvePath!(path);
        if (!contains(root, canonical)) continue;
        await snapshot(ctx, canonical);
        allowed.set(uri, canonical);
      } catch {
        ctx.signal.throwIfAborted();
        allowed.set(uri, undefined);
      }
    }
    const path = allowed.get(uri);
    if (!path) continue;
    const range = result.targetSelectionRange ?? result.location?.range ?? result.selectionRange ?? result.range;
    const ranges = z.array(rangeSchema).safeParse(Array.isArray(item.fromRanges) ? item.fromRanges.slice(0, 12) : undefined);
    const code = result.code === undefined ? undefined : redact(String(result.code)).slice(0, 100);
    results.push({
      path: redact(relative(root, path)), range,
      name: result.name === undefined ? undefined : redact(result.name).slice(0, 200), kind: result.kind,
      severity: result.severity, source: result.source === undefined ? undefined : redact(result.source).slice(0, 100),
      code: typeof result.code === 'number' && code === String(result.code) ? result.code : code,
      message: result.message === undefined ? undefined : redact(result.message).slice(0, 1000),
      ...(ranges.success ? { fromRanges: ranges.data } : {}),
    });
  }
  return { results, truncated };
}

async function initializeServer(connection: LspConnection, server: LanguageServer,
  workspaceFolder: { uri: string; name: string }): Promise<Record<string, unknown>> {
  const initialization = object(await connection.request('initialize', {
    processId: process.pid,
    clientInfo: { name: 'agent-compositor' },
    rootUri: workspaceFolder.uri,
    workspaceFolders: [workspaceFolder],
    initializationOptions: server.initializationOptions,
    capabilities: {
      general: { positionEncodings: ['utf-16'] },
      workspace: { workspaceFolders: true, configuration: true },
      textDocument: {
        definition: { linkSupport: true }, implementation: { linkSupport: true },
        documentSymbol: { hierarchicalDocumentSymbolSupport: true },
        hover: { contentFormat: ['markdown', 'plaintext'] },
        diagnostic: {},
      },
    },
  }));
  const capabilities = object(initialization.capabilities);
  if (!initialization.capabilities || (capabilities.positionEncoding && capabilities.positionEncoding !== 'utf-16')) {
    throw Error('The language server did not negotiate UTF-16 positions.');
  }
  connection.notify('initialized', {});
  if (server.settings !== undefined) connection.notify('workspace/didChangeConfiguration', { settings: server.settings });
  return capabilities;
}

type ChangeQuery = (ctx: ToolContext, path: string, expectedHash: string) => Promise<unknown[] | undefined>;
const changeQueries = new WeakMap<ToolSpec['execute'], (path: string) => ChangeQuery | undefined>();

export function fileChangeDiagnostics(tool: ToolSpec, path: string) {
  return changeQueries.get(tool.execute)?.(path);
}

/** Opt-in tool. The host supplies trusted executables; the model supplies only navigation parameters. */
export function createLspTool(configs: readonly LanguageServerConfig[],
  pluginConfigs: readonly (PluginLanguageServerConfig | PluginLanguageServerSource)[] = []): ToolSpec<z.input<typeof input>> | undefined {
  const configured = new Map<string, {
    id: number; diagnostics?: boolean; launch(root: string): LanguageServer; redact(text: string): string;
  }>();
  let nextServerId = 0;
  for (const server of serversSchema.parse(configs)) {
    const id = nextServerId++;
    for (const extension of server.extensions) {
      const key = extension.toLowerCase();
      if (configured.has(key)) throw Error(`More than one language server configured for ${key}.`);
      configured.set(key, { id, diagnostics: server.diagnostics, launch: () => server, redact: unchangedText });
    }
  }
  for (const entry of pluginConfigs) {
    const id = nextServerId++;
    const source = 'launch' in entry ? entry : undefined;
    const { extensionToLanguage, ...config } = source ?? pluginServerSchema.parse(entry);
    for (const [extension, languageId] of Object.entries(extensionToLanguage)) {
      const key = extension.toLowerCase();
      if (configured.has(key)) continue;
      configured.set(key, {
        id, diagnostics: config.diagnostics, redact: source?.redact ?? unchangedText,
        launch(root) {
          if (source) {
            const resolved = pluginServerSchema.safeParse(source.launch(root));
            if (!resolved.success) throw Error('Invalid resolved plugin language server configuration.');
            const { extensionToLanguage: _extensions, ...settings } = resolved.data;
            return { ...settings, languageId };
          }
          const parsed = config as Omit<z.output<typeof pluginServerSchema>, 'extensionToLanguage'>;
          return { ...expandProject(parsed as JsonValue, root) as LanguageServer, command: parsed.command, languageId };
        },
      });
    }
  }
  if (!configured.size) return;
  const pool = new LspPool();
  async function execute(ctx: ToolContext, raw: z.input<typeof input>, changeHash?: string) {
    let connection: LspConnection | undefined;
    let lease: Awaited<ReturnType<LspPool['acquire']>> | undefined;
    let unbindCancellation: (() => void) | undefined;
    let opened: { uri: string } | undefined;
    let persistent = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let redact = unchangedText;
    try {
      const { operation, path, line, character, query } = input.parse(raw);
      if (!ctx.resolvePath || !ctx.workspaceRoots) throw Error('LSP requires a workspace-aware tool host.');
      const target = await ctx.resolvePath(path);
      const root = ctx.workspaceRoots().filter(entry => entry.kind === 'directory' && contains(entry.path, target))
        .sort((a, b) => b.path.length - a.path.length)[0]?.path;
      if (!root) throw Error('LSP requires a directory workspace for this file.');
      const selected = configured.get(extname(target).toLowerCase());
      if (!selected) throw Error('No language server is configured for this file extension.');
      if (changeHash && selected.diagnostics === false) throw Error('Automatic diagnostics are disabled.');
      redact = selected.redact;
      const server = selected.launch(root);
      const serverRoot = server.workspaceFolder === undefined ? root
        : await ctx.resolvePath(resolve(root, server.workspaceFolder), { directory: true });
      if (!contains(root, serverRoot) || !contains(serverRoot, target)) {
        throw Error('The language server workspace folder must contain the file within the selected workspace.');
      }
      const timer = new AbortController();
      const scope = ctx.workspaceLifetime;
      const signal = AbortSignal.any([timer.signal, ctx.signal, ...(scope ? [scope] : [])]);
      // Some servers do not version publishDiagnostics notifications. A fresh
      // connection guarantees that an explicit query only sees this snapshot.
      persistent = !!scope && operation !== 'diagnostics';
      lease = await pool.acquire(persistent ? scope : undefined, JSON.stringify([selected.id, root, serverRoot]), signal);
      const { slot } = lease;
      const setDeadline = (ms: number) => {
        clearTimeout(deadline);
        deadline = setTimeout(() => timer.abort(new DOMException('The language server timed out.', 'TimeoutError')), ms).unref();
      };
      const text = await snapshot(ctx, target);
      signal.throwIfAborted();
      if (changeHash && readHash(text) !== changeHash) throw Error('The edited snapshot has changed.');
      const position = line !== undefined && character !== undefined ? { line: line - 1, character: character - 1 } : undefined;
      if (positionRequired.has(operation) && position) {
        const row = text.split(/\r\n|\n|\r/u)[position.line];
        if (row === undefined || position.character > row.length) throw Error('The position is outside the source file.');
      }

      const uri = pathToFileURL(target).href;
      const workspaceFolder = { uri: pathToFileURL(serverRoot).href, name: basename(serverRoot) || serverRoot };
      const cancel = () => connection?.cancel(signal);
      signal.addEventListener('abort', cancel, { once: true });
      unbindCancellation = () => signal.removeEventListener('abort', cancel);
      if (slot.connection && !slot.connection.isUsable) {
        if (slot.connection.hasCrashed) slot.crashes++;
        slot.connection.close();
        slot.connection = undefined;
        slot.capabilities = undefined;
      }
      const maxRestarts = server.restartOnCrash === false ? 0 : server.maxRestarts ?? 3;
      if (slot.crashes > maxRestarts) throw Error('The language server reached its crash recovery limit.');
      connection = slot.connection;
      if (!connection) {
        ctx.reportProgress?.({ progress: 0, total: 2, message: 'Starting language server' });
        setDeadline(server.startupTimeout ?? 20_000);
        const executable = await languageServerProcess(server.command, server.env);
        signal.throwIfAborted();
        connection = slot.connection = new LspConnection(executable.command, server.args, {
          cwd: serverRoot, env: executable.env, settings: server.settings, shutdownTimeout: server.shutdownTimeout,
        }, workspaceFolder);
        slot.version = 0;
        slot.capabilities = await initializeServer(connection, server, workspaceFolder);
      }
      const capabilities = slot.capabilities!;
      setDeadline(server.requestTimeout ?? 20_000);
      const version = ++slot.version;
      let diagnostics: unknown[] | undefined;
      if (operation === 'diagnostics') {
        connection.onNotification = (method, params) => {
          const notice = object(params);
          if (method === 'textDocument/publishDiagnostics' && notice.uri === uri &&
              (notice.version === undefined || notice.version === version) && Array.isArray(notice.diagnostics)) {
            diagnostics = notice.diagnostics;
          }
        };
      }
      const textDocument = { uri };
      connection.notify('textDocument/didOpen', { textDocument: { uri, text, version, languageId: server.languageId } });
      opened = textDocument;
      ctx.reportProgress?.({ progress: 1, total: 2, message: 'Querying language server' });

      const location = { textDocument, position };
      let result: unknown;
      if (operation === 'diagnostics') {
        if (capabilities.diagnosticProvider) {
          const provider = object(capabilities.diagnosticProvider);
          const report = object(await connection.request(operations.diagnostics, {
            textDocument, ...(typeof provider.identifier === 'string' ? { identifier: provider.identifier } : {}),
          }));
          if (!Array.isArray(report.items)) throw Error('The language server did not return a full diagnostic report.');
          result = report.items;
        } else {
          for (let count = 0; diagnostics === undefined && count < 30; count++) await delay(100, undefined, { signal });
          if (diagnostics === undefined) throw Error('The language server did not publish diagnostics for this file.');
          result = diagnostics;
        }
      } else if (operation === 'incomingCalls' || operation === 'outgoingCalls') {
        const prepared = await connection.request(operations.prepareCallHierarchy, location);
        const items = Array.isArray(prepared) ? prepared : [];
        if (items.length > 1) throw Error('Multiple call hierarchy items matched. Use a more specific source position.');
        result = items.length ? await connection.request(operations[operation], { item: items[0] }) : [];
      } else {
        if (operation === 'workspaceSymbol' && capabilities.documentSymbolProvider) {
          // Give a freshly started server a chance to parse the open document
          // before its workspace-wide index is first queried.
          await connection.request(operations.documentSymbol, { textDocument }).catch(() => undefined);
        }
        const params = operation === 'workspaceSymbol' ? { query } : operation === 'documentSymbol' ? { textDocument } :
          operation === 'findReferences' ? { ...location, context: { includeDeclaration: true } } : location;
        result = await connection.request(operations[operation], params);
      }

      const data = operation === 'hover'
        ? { content: textList(object(result).contents, redact), range: rangeSchema.safeParse(object(result).range).data }
        : await projectResults(ctx, result, root, target, operation, redact);
      if (changeHash && readHash(await snapshot(ctx, target)) !== changeHash) throw Error('The edited snapshot has changed.');
      signal.throwIfAborted();
      ctx.reportProgress?.({ progress: 2, total: 2, message: 'Language server query complete' });
      return { ok: true as const, data: { operation, workspace: root, ...data } };
    } catch (error) {
      return { ok: false as const, error: `lsp: ${redact(error instanceof Error ? error.message : 'Request failed.')}` };
    } finally {
      clearTimeout(deadline);
      if (connection) {
        connection.onNotification = undefined;
        if (opened && connection.isUsable) {
          try { connection.notify('textDocument/didClose', { textDocument: opened }); }
          catch { connection.close(); }
        }
        if (!lease?.slot.capabilities) connection.close();
        else if (!persistent && !changeHash && connection.isUsable) await connection.shutdown();
      }
      unbindCancellation?.();
      lease?.release();
    }
  }
  const tool: ToolSpec<z.input<typeof input>> = {
    name: 'lsp',
    loopGuard: 'query',
    description: 'Use a configured language server for definitions, references, types, symbols, call hierarchy or diagnostics. Use 1-based UTF-16 positions. Use read to inspect the referenced source.',
    usage: {
      when: 'Resolve semantic code questions in languages with a configured server.',
      avoid: 'Use read or code_query when the language has no configured server.',
      examples: [{ purpose: 'Find a definition at the identifier position', args: {
        operation: 'goToDefinition', path: 'src/index.ts', line: 12, character: 5,
      } }],
    },
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: Object.keys(operations) },
        path: { type: 'string', description: 'Existing readable source file in an attached directory workspace.' },
        line: { type: 'integer', minimum: 1, description: '1-based line for position-based operations.' },
        character: { type: 'integer', minimum: 1, description: '1-based UTF-16 column for position-based operations.' },
        query: { type: 'string', description: 'Nonempty name to search for with workspaceSymbol.' },
      },
      required: ['operation', 'path'],
      additionalProperties: false,
    },
    describe: args => ({ tool: 'lsp', readOnly: true, path: args.path }),
    validate: args => {
      const parsed = input.safeParse(args);
      if (!parsed.success) return parsed.error.issues[0].message;
    },
    execute,
  };
  const collect: ChangeQuery = async (ctx, path, expectedHash) => {
    const result = await execute(ctx, { operation: 'diagnostics', path }, expectedHash);
    if (ctx.signal.aborted || !result.ok || !('results' in result.data)) return;
    const rows = result.data.results.filter(row => row.message && (row.severity === undefined || row.severity <= 2));
    if (!rows.length) return;
    return rows.slice(0, 8).map(row => ({
      range: row.range, severity: row.severity, source: row.source, code: row.code,
      message: row.message?.slice(0, 420),
    }));
  };
  changeQueries.set(tool.execute, path => {
    const server = configured.get(extname(path).toLowerCase());
    if (server && server.diagnostics !== false) return collect;
  });
  return tool;
}
