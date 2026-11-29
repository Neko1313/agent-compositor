/**
 * MCP (Model Context Protocol) client as a model-facing plugin tool.
 *
 * Transport: newline-delimited stdio, Streamable HTTP or legacy HTTP+SSE.
 * Lifecycle: connections are lazy (first use) and cached for the process.
 * Fail-operational: a dead server is an error VALUE, never a crash; each
 * server in a list call fails independently.
 *
 * Config (first hit wins):
 *   1. env AGENT_MCP_CONFIG — JSON string, Claude style:
 *        {"mcpServers": {"fs": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]}}}
 *   2. <cwd>/.agent-compositor/mcp.json — same shape on disk.
 *
 * Erasable-syntax TS only (Node 24 type stripping): no parameter
 * properties, no enums — plain fields and `#`-free privates aren't used
 * either; everything is module-scoped or closure-based.
 */
import {mcpServerMapSchema, type PluginMcpServer, type PrivateMcpServer} from '@agent-compositor/loader';
import {validateToolImages, type ToolImage, type ToolProgress, type ToolResult} from '@agent-compositor/tools';
import { spawn } from "node:child_process";
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from 'node:url';
import type { ChildProcess } from "node:child_process";
import { McpHttpTransport } from './http-transport.js';

export type McpServerConfig = PluginMcpServer;

export interface McpConfig {
  mcpServers: Record<string, McpServerConfig>;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  progress?: PendingProgress;
}
interface PendingProgress {
  report: (progress: ToolProgress) => void;
  lastSeen: number;
  lastSentAt: number;
  latest?: ToolProgress;
  timer?: ReturnType<typeof setTimeout>;
}
const progressIntervalMs = 200;

function flushProgress(state: PendingProgress) {
  clearTimeout(state.timer);
  state.timer = undefined;
  if (!state.latest) return;
  const update = state.latest;
  state.latest = undefined;
  state.lastSentAt = performance.now();
  try { state.report(update); }
  catch { /* Observation does not determine the RPC outcome. */ }
}

const discoveryMethods = {tools: 'tools/list', resources: 'resources/list', resourceTemplates: 'resources/templates/list', prompts: 'prompts/list'} as const;
type DiscoveryKind = keyof typeof discoveryMethods;
interface ConfiguredRoot { path: string; uri: string; name?: string }

function resolveRoots(configured: NonNullable<McpServerConfig['roots']>, cwd: string): ConfiguredRoot[] {
  const roots = new Map<string, ConfiguredRoot>();
  for (const root of configured) {
    const directory = path.resolve(cwd, root.path);
    const relative = path.relative(cwd, directory);
    if (!path.isAbsolute(root.path) && (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))) {
      throw Error('MCP roots outside the project require an absolute path');
    }
    const uri = pathToFileURL(directory).href;
    if (!roots.has(uri)) roots.set(uri, { path: directory, uri, name: root.name });
  }
  return [...roots.values()];
}
type CompletionRef = {type: 'ref/prompt'; name: string} | {type: 'ref/resource'; uri: string};
interface CompletionRequest {
  ref: CompletionRef;
  argument: {name: string; value: string};
  context?: {arguments: Record<string, string>};
}
interface Catalog {
  revision?: string;
  cursors: Map<string, {kind: DiscoveryKind; value: string}>;
}
const managedCursorPrefix = 'mcp-page-v1:';
const catalogChanged = (kind: DiscoveryKind) =>
  `MCP ${kind === 'resourceTemplates' ? 'resources' : kind} catalog changed or the cursor expired. List this server again without a cursor.`;
const revisionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isResourceIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\s\p{Cc}]/u.test(value);
}

function isResourceUri(value: unknown): value is string {
  return isResourceIdentifier(value) && /^[a-z][a-z0-9+.-]*:/i.test(value);
}

function completionRequest(args: Record<string, unknown>): CompletionRequest {
  const { prompt, uriTemplate, argument, arguments: resolved } = args;
  let ref: CompletionRef;
  if (uriTemplate === undefined && typeof prompt === 'string' && prompt.trim() && prompt.length <= 4096) {
    ref = { type: 'ref/prompt', name: prompt };
  } else if (prompt === undefined && isResourceIdentifier(uriTemplate)) {
    ref = { type: 'ref/resource', uri: uriTemplate };
  } else throw Error('mcp_call: complete requires exactly one prompt or uriTemplate');
  if (!isRecord(argument) || typeof argument.name !== 'string' || !argument.name.trim() || argument.name.length > 256 ||
      typeof argument.value !== 'string' || argument.value.length > 4096) {
    throw Error('mcp_call: complete requires argument with a nonempty name and a string value');
  }
  const request: CompletionRequest = { ref, argument: { name: argument.name, value: argument.value } };
  if (resolved !== undefined) {
    if (!isRecord(resolved) || Object.keys(resolved).length > 32 || Object.entries(resolved).some(([name, value]) =>
      !name.trim() || name.length > 256 || typeof value !== 'string' || value.length > 4096)) {
      throw Error('mcp_call: complete arguments must contain at most 32 resolved string values');
    }
    if (Object.keys(resolved).length) request.context = { arguments: resolved as Record<string, string> };
  }
  return request;
}

function projectCompletion(result: unknown) {
  const completion = isRecord(result) ? result.completion : undefined;
  if (!isRecord(completion)) throw Error('MCP completion/complete returned no completion object');
  const { values, total, hasMore } = completion;
  if (!Array.isArray(values) || values.length > 100 || values.some(value => typeof value !== 'string') ||
      values.reduce((size, value: string) => size + value.length, 0) > 65_536 ||
      (total !== undefined && (typeof total !== 'number' || !Number.isSafeInteger(total) || total < values.length)) ||
      (hasMore !== undefined && typeof hasMore !== 'boolean')) {
    throw Error('MCP completion/complete returned invalid or oversized suggestions');
  }
  return { values, ...(total === undefined ? {} : { total }), ...(hasMore === undefined ? {} : { hasMore }) };
}

function imageProjection(attachImage: boolean) {
  let images: ToolImage[] | undefined;
  return {
    get images() { return images; },
    select(candidate: unknown) {
      const selected = attachImage && !images ? validateToolImages([candidate]) : undefined;
      if (selected) images = selected;
      return selected ? 'model-attachment' : 'omitted';
    },
  };
}

function projectResourceContent(entry: unknown, label: string, raster: ReturnType<typeof imageProjection>) {
  if (!isRecord(entry) || !isResourceUri(entry.uri) || (entry.mimeType !== undefined && typeof entry.mimeType !== 'string') ||
      (Object.hasOwn(entry, 'text') === Object.hasOwn(entry, 'blob'))) {
    throw Error(`${label} requires a URI and exactly one text or blob field`);
  }
  const { uri, mimeType, text, blob } = entry;
  const metadata = { uri, ...(mimeType === undefined ? {} : { mimeType }) };
  if (typeof text === 'string') return { ...metadata, text };
  if (typeof blob !== 'string') throw Error(`${label} must contain string text or blob data`);
  return { ...metadata, blobStatus: raster.select({ mimeType, data: blob }) };
}

function projectResourceResult(result: unknown, server: string, attachImage: boolean) {
  if (!isRecord(result) || !Array.isArray(result.contents)) throw Error('MCP resources/read response must contain a contents array');
  const raster = imageProjection(attachImage);
  const contents = result.contents.map((entry: unknown, index: number) =>
    projectResourceContent(entry, `MCP resources/read contents[${index}]`, raster));
  return { data: { server, contents }, images: raster.images };
}

function projectImageBlock(block: Record<string, unknown>, raster: ReturnType<typeof imageProjection>) {
  const mimeType = typeof block.mimeType === 'string' && /^image\/[a-z0-9.+_-]{1,64}$/i.test(block.mimeType)
    ? block.mimeType : undefined;
  return { type: 'image', ...(mimeType ? { mimeType } : {}), status: raster.select(block) };
}

function projectPromptResult(result: unknown, server: string, prompt: string, attachImage: boolean) {
  if (!isRecord(result) || !Array.isArray(result.messages) ||
      (result.description !== undefined && typeof result.description !== 'string')) {
    throw Error('MCP prompts/get response requires a messages array and an optional string description');
  }
  const raster = imageProjection(attachImage);
  const messages = result.messages.map((message: unknown, index: number) => {
    const label = `MCP prompts/get messages[${index}]`;
    if (!isRecord(message) || !isRecord(message.content) || (message.role !== 'user' && message.role !== 'assistant')) {
      throw Error(`${label} requires a user or assistant role and a content object`);
    }
    const { role, content } = message;
    switch (content.type) {
      case 'text':
        if (typeof content.text !== 'string') throw Error(`${label} requires string text`);
        return { role, content: { type: 'text', text: content.text } };
      case 'image':
        return { role, content: projectImageBlock(content, raster) };
      case 'resource':
        return { role, content: { type: 'resource', resource: projectResourceContent(content.resource, label, raster) } };
      default:
        throw Error(`${label} contains an unsupported content type`);
    }
  });
  return { data: { server, prompt, ...(result.description === undefined ? {} : { description: result.description }), messages }, images: raster.images };
}

function projectToolResult(result: Record<string, unknown>, server: string, attachImage: boolean) {
  if (!Array.isArray(result.content)) return { data: result };
  let projected = false;
  const raster = imageProjection(attachImage);
  const content = result.content.map((block: unknown, index: number) => {
    if (!isRecord(block)) return block;
    switch (block.type) {
      case 'image':
        projected = true;
        return projectImageBlock(block, raster);
      case 'resource':
        projected = true;
        return { ...block, resource: projectResourceContent(block.resource, `MCP tools/call content[${index}].resource`, raster) };
      case 'resource_link':
        if (!isResourceUri(block.uri) || typeof block.name !== 'string' || !block.name.trim()) {
          throw Error(`MCP tools/call content[${index}] resource_link requires an absolute URI and a name`);
        }
        projected = true;
        return { ...block, server };
      default:
        return block;
    }
  });
  return { data: projected ? { ...result, content } : result, images: raster.images };
}

class McpClient {
  dead?: string;
  timeoutMs: number;
  proc?: ChildProcess;
  private http?: McpHttpTransport;
  buffer = "";
  nextId = 1;
  pending = new Map<number, Pending>();
  ready: Promise<void>;
  private tools: Catalog = { cursors: new Map() };
  private resources: Catalog = { cursors: new Map() };
  private prompts: Catalog = { cursors: new Map() };
  private supportsResources = false;
  private supportsPrompts = false;
  private supportsCompletions = false;
  private supportsCompletionContext = false;
  private readonly roots?: ConfiguredRoot[];
  private activeOperations = 0;
  private rootsReady = false;
  private visitingRoots?: Promise<{uri: string; name?: string}[]>;
  private readonly redact?: (text: string) => string;

  constructor(cfg: McpServerConfig, cwd: string, fetcher?: typeof fetch, redact?: (text: string) => string) {
    this.redact = redact;
    this.roots = cfg.roots && resolveRoots(cfg.roots, cwd);
    this.timeoutMs = Math.max(100, Math.min(cfg.timeoutMs ?? 30000, 120000));
    if ('url' in cfg) this.http = new McpHttpTransport(cfg.type, cfg.url, this.timeoutMs, reason => this.stop(reason, false), cfg.headers, fetcher);
    else this.launchStdio(cfg, cwd);
    this.ready = this.handshake();
    void this.ready.catch(() => { if (this.http && !this.dead) void this.stop('MCP HTTP initialization failed'); });
  }

  publicData(data: Record<string, unknown>): Record<string, unknown> {
    if (!this.redact) return data;
    const redact = this.redact;
    // Work over decoded JSON so removing a secret cannot make the payload invalid JSON.
    const visit = (value: unknown): unknown => {
      if (typeof value === 'string') return redact(value);
      if (typeof value === 'number' || typeof value === 'boolean') {
        const text = String(value);
        const redacted = redact(text);
        return text === redacted ? value : redacted;
      }
      if (Array.isArray(value)) return value.map(visit);
      if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [redact(key), visit(child)]));
      return value;
    };
    return visit(data) as Record<string, unknown>;
  }

  private launchStdio(cfg: Extract<McpServerConfig, {command: string}>, cwd: string): void {
    this.proc = spawn(cfg.command, cfg.args ?? [], {
      cwd: cfg.cwd ?? cwd,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(cfg.env ?? {}) },
    });
    this.proc.stdout?.setEncoding('utf8');
    this.proc.stdout?.on("data", (text: string) => this.onData(text));
    this.proc.stdout?.on('end', () => this.stop('MCP output pipe closed'));
    this.proc.stdout?.on('error', error => this.stop(`MCP output pipe error: ${error.message}`));
    this.proc.stderr?.resume();
    this.proc.on("error", (error) =>
      this.stop(`MCP process error: ${error.message}`)
    );
    this.proc.stdin?.on("error", () => this.stop("MCP input pipe closed"));
    this.proc.on("exit", (code) =>
      this.failAll(`mcp server "${cfg.command}" exited (code ${code ?? "?"})`)
    );
  }

  onData(chunk: string): void {
    if (this.dead) return;
    this.buffer += chunk;
    if (this.buffer.length > 2000000) {
      this.stop("MCP message exceeds limit");
      return;
    }
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // not JSON — ignore (server logs etc.)
      }
      this.receive(msg);
      if (this.dead) return;
    }
  }

  private receive(msg: unknown, requestId?: number): boolean {
    if (this.dead) return false;
    if (!isRecord(msg) || msg.jsonrpc !== '2.0') {
      this.stop('MCP invalid JSON-RPC message envelope');
      return false;
    }
    const hasResult = Object.hasOwn(msg, 'result'), hasError = Object.hasOwn(msg, 'error');
    const validId = typeof msg.id === 'string' || typeof msg.id === 'number' && Number.isInteger(msg.id);
    if (Object.hasOwn(msg, 'method')) {
      if (typeof msg.method !== 'string' || hasResult || hasError || (msg.params !== undefined && !isRecord(msg.params)) || (Object.hasOwn(msg, 'id') && !validId)) {
        this.stop('MCP invalid JSON-RPC request or notification');
        return false;
      }
      // Requests in the opposite direction have an independent ID namespace.
      // Never resolve a pending client call with a server request/notification.
      if (Object.hasOwn(msg, 'id')) {
        void this.reply(msg.id, msg.method).catch(error => { if (!this.dead) void this.stop(error.message); });
      } else if (msg.method === 'notifications/progress') {
        this.onProgress(msg.params);
      } else {
        const catalog = msg.method === 'notifications/tools/list_changed' ? this.tools
          : msg.method === 'notifications/resources/list_changed' ? this.resources
          : msg.method === 'notifications/prompts/list_changed' ? this.prompts : undefined;
        if (catalog?.revision) {
          catalog.revision = randomUUID();
          catalog.cursors.clear();
        }
      }
      return false;
    }
    if (!validId || hasResult === hasError || (hasError && (!isRecord(msg.error) || !Number.isInteger(msg.error.code) || typeof msg.error.message !== 'string'))) {
      this.stop('MCP invalid JSON-RPC response');
      return false;
    }
    if (this.http?.mode === 'http' && (requestId === undefined || msg.id !== requestId)) return false;
    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      if (p.progress) flushProgress(p.progress);
      if (hasError) {
        const message = (msg.error as {message: string}).message;
        p.reject(new Error(this.redact?.(message) ?? message));
      }
      else p.resolve(msg.result);
      return true;
    }
    return false;
  }

  private async reply(id: unknown, method: string): Promise<void> {
    const response = {jsonrpc: '2.0', id};
    if (method === 'ping') return this.write({...response, result: {}});
    if (method !== 'roots/list' || !this.roots) {
      return this.write({...response, error: {code: -32601, message: 'Method not found'}});
    }
    const unavailable = {code: -32000, message: 'MCP roots are available during an authorized operation'};
    if (!this.rootsReady || !this.activeOperations) return this.write({...response, error: unavailable});
    const checks = this.visitingRoots ??= Promise.all(this.roots.map(async ({path, uri, name}) => {
      const stat = await fs.stat(path).catch(() => undefined);
      return stat?.isDirectory() ? [{uri, ...(name === undefined ? {} : {name})}] : [];
    })).then(roots => roots.flat());
    const roots = await checks;
    if (this.visitingRoots === checks) this.visitingRoots = undefined;
    if (this.dead) return;
    return this.write({...response, ...(this.activeOperations ? {result: {roots}} : {error: unavailable})});
  }

  private async write(message: Record<string, unknown>, requestId?: number): Promise<void> {
    if (this.http) return this.http.post(message, requestId, (msg, owner) => this.receive(msg, owner));
    this.proc?.stdin?.write(JSON.stringify(message) + '\n');
  }

  private onProgress(params: unknown) {
    if (!isRecord(params) || typeof params.progressToken !== 'number') return;
    const state = this.pending.get(params.progressToken)?.progress;
    if (!state) return;
    const { progress, total, message } = params;
    if (typeof progress !== 'number' || !Number.isFinite(progress) || progress < 0 || progress <= state.lastSeen ||
        (total !== undefined && (typeof total !== 'number' || !Number.isFinite(total) || total < 0)) ||
        (message !== undefined && typeof message !== 'string')) return;
    state.lastSeen = progress;
    state.latest = { progress, ...(total === undefined ? {} : { total }),
      ...(message === undefined ? {} : { message: (this.redact?.(message) ?? message).slice(0, 240) }) };
    if (state.timer) return;
    const remaining = progressIntervalMs - (performance.now() - state.lastSentAt);
    if (remaining <= 0) flushProgress(state);
    else state.timer = setTimeout(() => flushProgress(state), remaining);
  }

  failAll(reason: string): void {
    reason = this.redact?.(reason) ?? reason;
    this.dead = reason;
    this.buffer = '';
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      clearTimeout(p.progress?.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
    this.tools.cursors.clear();
    this.resources.cursors.clear();
    this.prompts.cursors.clear();
  }

  send(method: string, params: Record<string, unknown>, report?: (progress: ToolProgress) => void): Promise<unknown> {
    if (this.dead) return Promise.reject(new Error(this.dead));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.stop(`MCP ${method} timed out`),
        this.timeoutMs
      );
      this.pending.set(id, { resolve, reject, timer,
        ...(report ? { progress: { report, lastSeen: -Infinity, lastSentAt: -Infinity } } : {}) });
      void this.write({ jsonrpc: '2.0', id, method, params: report ? { ...params, _meta: { progressToken: id } } : params }, id)
        .catch(error => { if (!this.dead) void this.stop(error.message, !error.message.includes('session expired')); });
    });
  }

  notify(method: string, params: unknown): Promise<void> {
    return this.write({ jsonrpc: '2.0', method, params });
  }

  async handshake(): Promise<void> {
    const result = await this.send("initialize", {
      protocolVersion: this.http?.mode === 'sse' ? '2024-11-05' : '2025-06-18',
      capabilities: this.roots ? {roots: {listChanged: false}} : {},
      clientInfo: { name: "agent-compositor", version: "0.1.0" },
    });
    if (isRecord(result) && isRecord(result.capabilities)) {
      const { tools, resources, prompts, completions } = result.capabilities;
      this.supportsCompletions = isRecord(completions);
      this.supportsCompletionContext = result.protocolVersion === '2025-06-18' || result.protocolVersion === '2025-11-25';
      if (isRecord(tools) && tools.listChanged === true) this.tools.revision = randomUUID();
      if (isRecord(resources)) {
        this.supportsResources = true;
        if (resources.listChanged === true) this.resources.revision = randomUUID();
      }
      if (isRecord(prompts)) {
        this.supportsPrompts = true;
        if (prompts.listChanged === true) this.prompts.revision = randomUUID();
      }
    }
    this.http?.configure(isRecord(result) ? result.protocolVersion : undefined);
    this.rootsReady = true;
    await this.notify('notifications/initialized', {});
    void this.http?.listen((message, owner) => this.receive(message, owner), reason => { void this.stop(reason, false); });
  }

  async run<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    if (signal?.aborted) {
      this.stop('MCP operation cancelled');
      signal.throwIfAborted();
    }
    const abort = () => this.stop('MCP operation cancelled');
    signal?.addEventListener('abort', abort, {once: true});
    this.activeOperations++;
    try { return await operation(); }
    finally {
      this.activeOperations--;
      signal?.removeEventListener('abort', abort);
    }
  }

  async listPage(kind: DiscoveryKind, cursor?: string): Promise<Record<string, unknown>> {
    await this.ready;
    if (kind === 'prompts' && !this.supportsPrompts) throw Error('MCP server did not advertise prompts.');
    if ((kind === 'resources' || kind === 'resourceTemplates') && !this.supportsResources) throw Error('MCP server did not advertise resources.');
    const method = discoveryMethods[kind];
    const catalog = kind === 'tools' ? this.tools : kind === 'prompts' ? this.prompts : this.resources;
    const revision = catalog.revision;
    let serverCursor = cursor;
    if (cursor !== undefined && (revision || this.redact || cursor.startsWith(managedCursorPrefix) &&
        revisionPattern.test(cursor.slice(managedCursorPrefix.length)))) {
      const page = catalog.cursors.get(cursor);
      if (page?.kind !== kind) throw Error(catalogChanged(kind));
      serverCursor = page.value;
    }
    const result = await this.send(method, serverCursor === undefined ? {} : {cursor: serverCursor});
    if (revision !== catalog.revision) throw Error(catalogChanged(kind));
    const entries = isRecord(result) ? result[kind] : undefined;
    if (!isRecord(result) || !Array.isArray(entries)) throw Error(`MCP ${method} response must contain a ${kind} array`);
    for (const [index, entry] of entries.entries()) {
      const label = `MCP ${method} ${kind}[${index}]`;
      if (!isRecord(entry) || typeof entry.name !== 'string' || !entry.name.length)
        throw Error(`${label}.name must be a nonempty string`);
      for (const field of ['title', 'description'])
        if (entry[field] !== undefined && typeof entry[field] !== 'string') throw Error(`${label}.${field} must be a string`);
      if (kind === 'tools') {
        for (const field of ['inputSchema', 'outputSchema'])
          if (entry[field] !== undefined && !isRecord(entry[field])) throw Error(`${label}.${field} must be an object`);
      } else if (kind === 'prompts') {
        if (entry.arguments !== undefined && (!Array.isArray(entry.arguments) || entry.arguments.some(argument =>
          !isRecord(argument) || typeof argument.name !== 'string' || !argument.name ||
          (argument.description !== undefined && typeof argument.description !== 'string') ||
          (argument.required !== undefined && typeof argument.required !== 'boolean')))) {
          throw Error(`${label}.arguments must contain valid prompt argument definitions`);
        }
      } else {
        if (entry.mimeType !== undefined && typeof entry.mimeType !== 'string') throw Error(`${label}.mimeType must be a string`);
        const field = kind === 'resources' ? 'uri' : 'uriTemplate';
        const valid = kind === 'resources' ? isResourceUri(entry[field]) : isResourceIdentifier(entry[field]);
        if (!valid) throw Error(`${label}.${field} must be a valid URI or URI template`);
      }
    }
    if (result.nextCursor !== undefined && typeof result.nextCursor !== 'string')
      throw Error(`MCP ${method} nextCursor must be a string`);
    // Preserve schemas and server metadata as data, never as permissions.
    // Fetch only the requested page rather than growing context without bounds.
    let nextCursor = result.nextCursor as string | undefined;
    if ((revision || this.redact) && nextCursor !== undefined) {
      if (nextCursor.length > 16384) throw Error(`MCP ${method} cursor exceeds the supported length.`);
      const token = managedCursorPrefix + randomUUID();
      if (catalog.cursors.size >= 64) catalog.cursors.delete(catalog.cursors.keys().next().value!);
      catalog.cursors.set(token, { kind, value: nextCursor });
      nextCursor = token;
    }
    return { [kind]: entries, ...(nextCursor === undefined ? {} : {nextCursor}),
      ...(this.supportsCompletions && (kind === 'prompts' || kind === 'resourceTemplates') ? {supportsCompletions: true} : {}),
      ...(revision ? {catalogRevision: revision} : {}) };
  }

  async callTool(name: string, args: unknown, revision?: string, report?: (progress: ToolProgress) => void): Promise<unknown> {
    await this.ready;
    if (revision !== undefined && revision !== this.tools.revision) throw Error(catalogChanged('tools'));
    return await this.send("tools/call", { name, arguments: args ?? {} }, report);
  }

  async readResource(uri: string, report?: (progress: ToolProgress) => void): Promise<unknown> {
    await this.ready;
    if (!this.supportsResources) throw Error('MCP server did not advertise resources.');
    return this.send('resources/read', { uri }, report);
  }

  async getPrompt(name: string, args: unknown, revision?: string, report?: (progress: ToolProgress) => void): Promise<unknown> {
    await this.ready;
    if (!this.supportsPrompts) throw Error('MCP server did not advertise prompts.');
    if (revision !== undefined && revision !== this.prompts.revision) throw Error(catalogChanged('prompts'));
    return this.send('prompts/get', { name, ...(args === undefined ? {} : { arguments: args }) }, report);
  }

  async complete(request: CompletionRequest, revision?: string) {
    await this.ready;
    if (!this.supportsCompletions) throw Error('MCP server did not advertise completions.');
    if (request.context && !this.supportsCompletionContext) throw Error('MCP server negotiated a version without completion context.');
    const kind = request.ref.type === 'ref/prompt' ? 'prompts' : 'resourceTemplates';
    const catalog = kind === 'prompts' ? this.prompts : this.resources;
    if (revision !== undefined && revision !== catalog.revision) throw Error(catalogChanged(kind));
    const result = await this.send('completion/complete', { ...request });
    if (revision !== undefined && revision !== catalog.revision) throw Error(catalogChanged(kind));
    return projectCompletion(result);
  }

  stop(reason = 'MCP connection closed', remote = true): void | Promise<void> {
    this.failAll(reason);
    if (this.http) return this.http.close(remote);
    try {
      if (process.platform !== "win32" && this.proc?.pid)
        process.kill(-this.proc.pid, "SIGKILL");
      else this.proc?.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/** process-lifetime connection cache */
const clients = new Map<string, McpClient>();
const httpScopes = new WeakMap<typeof fetch, number>();
let nextHttpScope = 1;

function httpScope(fetcher: typeof fetch): number {
  const known = httpScopes.get(fetcher);
  if (known !== undefined) return known;
  const scope = nextHttpScope++;
  httpScopes.set(fetcher, scope);
  return scope;
}
async function loadConfig(
  cwd: string,
  ctx?: { settings?: (name: string) => Promise<any> }
): Promise<{ config?: McpConfig; error?: string }> {
  let config: McpConfig | undefined;
  let error: string | undefined;
  const envJson = ctx?.settings ? undefined : process.env.AGENT_MCP_CONFIG;
  if (envJson && envJson.trim()) {
    try {
      config = JSON.parse(envJson) as McpConfig;
    } catch {
      error = "AGENT_MCP_CONFIG is not valid JSON";
    }
  } else {
    try {
      const raw = ctx?.settings
        ? JSON.stringify(await ctx.settings("mcp.json"))
        : await fs.readFile(
            path.join(cwd, ".agent-compositor", "mcp.json"),
            "utf8"
          );
      config = JSON.parse(raw) as McpConfig;
    } catch {
      error =
        "no MCP config (set AGENT_MCP_CONFIG or .agent-compositor/mcp.json)";
    }
  }
  if (
    !error &&
    (!config ||
      typeof config !== "object" ||
      !config.mcpServers ||
      typeof config.mcpServers !== "object")
  ) {
    error = 'no MCP config: missing "mcpServers" object';
  }
  if(!error){const checked=mcpServerMapSchema.safeParse(config?.mcpServers);if(!checked.success)error='invalid MCP server configuration';else config={mcpServers:checked.data};}
  return { config, error };
}

const privateServerIds = new WeakMap<PrivateMcpServer, number>();
let nextPrivateServerId = 0;

async function getClient(
  server: string,
  servers: Record<string, McpServerConfig | PrivateMcpServer>,
  {cwd, fetch: fetcher, env}: {cwd: string; fetch?: typeof fetch; env?: Record<string, string>},
): Promise<McpClient> {
  const entry = servers[server];
  if (!entry) throw new Error(`unknown mcp server: ${server}`);
  const privateSource = 'launch' in entry ? entry : undefined;
  let privateId = privateSource && privateServerIds.get(privateSource);
  if (privateSource && privateId === undefined) {
    privateId = nextPrivateServerId++;
    privateServerIds.set(privateSource, privateId);
  }
  // Identical server settings in different hosts can route through different proxies.
  const scope = privateSource || 'url' in entry ? httpScope(fetcher ?? globalThis.fetch) : undefined;
  const envKey = privateSource && env ? createHash('sha256').update(JSON.stringify(env)).digest('hex') : undefined;
  const key = JSON.stringify([cwd, server, privateId ?? entry, scope, envKey]);
  let cached = clients.get(key);
  if (cached?.dead) {
    cached.stop(cached.dead);
    clients.delete(key);
    cached = undefined;
  }
  if (!cached) {
    // Keep live handles synchronously available to the process exit handler;
    // promise callbacks cannot be relied on once the event loop is exiting.
    try {
      let config = 'launch' in entry ? entry.launch() : entry;
      if (privateSource && !('url' in config)) config = {...config, env: {...env, ...config.env}};
      cached = new McpClient(config, cwd, fetcher, privateSource?.redact);
    } catch (error) {
      if (!privateSource) throw error;
      throw Error(privateSource.redact(error instanceof Error ? error.message : 'Could not start MCP server'));
    }
    clients.set(key, cached);
  }
  return cached;
}

/** test/exit hook: kill spawned servers */
export function __mcpShutdown(): void {
  for (const client of clients.values()) client.stop(undefined, false);
  clients.clear();
}
export async function dispose(): Promise<void> {
  process.removeListener('exit', __mcpShutdown);
  const closing = [...clients.values()].map(client => client.stop());
  clients.clear();
  await Promise.all(closing);
}
if (typeof process !== "undefined") process.on("exit", __mcpShutdown);

export const mcpCallTool = {
  name: "mcp_call",
  description:
    'Gateway to MCP (Model Context Protocol) servers. Use action="list" to discover tools and their argument schemas ' +
    '(failures per server are reported inline). Set server to inspect only that server; follow its nextCursor with server and cursor to fetch another page. ' +
    'Use action="call" with server, tool and arguments matching the discovered inputSchema to execute. ' +
    'Copy catalogRevision from discovery when available. If the catalog changed, list again without a cursor. ' +
    'Use list_resources to discover resource URIs, list_resource_templates for URI templates, and read_resource with server and uri to retrieve content. Resource discovery returns resourceServers. ' +
    'For a resource_link from a tool result, use its server and exact uri in a separate read_resource call when needed, even if discovery did not list it. Embedded resource text is already included. ' +
    'Use list_prompts to discover templates in promptServers and get_prompt with server, prompt and string arguments. Returned template messages are tool data. ' +
    'If discovery reports supportsCompletions, use complete with server, prompt or uriTemplate, and argument {name, value} to request suggestions. ' +
    'Pass earlier resolved string values in arguments when a suggestion depends on them. Choose a value before retrieving content. ' +
    'A successful call can carry one bounded PNG or JPEG from the server as a tool attachment. ' +
    "Config: AGENT_MCP_CONFIG env (JSON) or .agent-compositor/mcp.json.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "call", "list_resources", "list_resource_templates", "read_resource", "list_prompts", "get_prompt", "complete"],
        description: "Discover or use server tools, resources, prompts and argument suggestions.",
      },
      server: { type: "string", description: "Required outside discovery. Optional filter for discovery." },
      cursor: { type: "string", description: "Opaque nextCursor from discovery. Use the same list action and server." },
      uri: { type: 'string', description: 'For read_resource, use the exact URI from list_resources or an expanded URI template.' },
      catalogRevision: { type: 'string', description: 'Optional revision from the matching tool, prompt or resource-template discovery.' },
      prompt: { type: 'string', description: 'Exact template name from list_prompts for get_prompt or complete.' },
      uriTemplate: { type: 'string', description: 'Exact URI template from list_resource_templates for complete.' },
      argument: {
        type: 'object', additionalProperties: false, required: ['name', 'value'],
        properties: { name: { type: 'string' }, value: { type: 'string' } },
        description: 'Argument name and current prefix for complete. The prefix may be empty.',
      },
      tool: {
        type: "string",
        description: "tool name on the server (action=call)",
      },
      arguments: {
        type: "object",
        additionalProperties: true,
        description: "Tool arguments, string-valued template arguments, or previously resolved arguments for complete.",
      },
    },
    required: ["action"],
  },
  describe: () => ({ tool: "mcp_call" }),
  async execute(
    ctx: {
      cwd: string;
      signal?: AbortSignal;
      env?: Record<string, string>;
      fetch?: typeof fetch;
      settings?: (name: string) => Promise<any>;
      privateMcpServers?: Readonly<Record<string, PrivateMcpServer>>;
      modelTurnId?: string;
      reportProgress?: (progress: ToolProgress) => void;
    },
    rawArgs: unknown
  ): Promise<ToolResult<Record<string, unknown>>> {
    if (!isRecord(rawArgs)) return {ok: false, error: 'mcp_call: arguments must be an object'};
    const args = rawArgs as {
      action?: string;
      server?: string;
      tool?: string;
      arguments?: unknown;
      cursor?: string;
      catalogRevision?: string;
      uri?: string;
      prompt?: string;
    };
    const action = args.action === undefined ? "list" : args.action;
    const kind = action === 'list' ? 'tools' : action === 'list_resources' ? 'resources'
      : action === 'list_resource_templates' ? 'resourceTemplates' : action === 'list_prompts' ? 'prompts' : undefined;
    const fetchPrompt = action === 'get_prompt';
    try {
      ctx.signal?.throwIfAborted();
      const completion = action === 'complete' ? completionRequest(rawArgs) : undefined;
      if (!kind && action !== 'call' && action !== 'read_resource' && !fetchPrompt && !completion) throw Error('mcp_call: unknown action');
      if (args.server !== undefined && (typeof args.server !== 'string' || !args.server.length)) throw Error('mcp_call: server must be a nonempty string');
      if (completion && !args.server) throw Error('mcp_call: complete requires a server');
      if (!completion && (rawArgs.argument !== undefined || rawArgs.uriTemplate !== undefined)) {
        throw Error('mcp_call: argument and uriTemplate require action=complete');
      }
      if (args.cursor !== undefined && (!kind || !args.server || typeof args.cursor !== 'string')) throw Error('mcp_call: cursor requires a discovery action, a server and a string cursor');
      if (action === 'read_resource') {
        if (!args.server || !isResourceUri(args.uri)) throw Error('mcp_call: read_resource requires server and an absolute resource URI');
      } else if (args.uri !== undefined) throw Error('mcp_call: uri requires action=read_resource');
      if (args.catalogRevision !== undefined && ((action !== 'call' && !fetchPrompt && !completion) || typeof args.catalogRevision !== 'string' || !revisionPattern.test(args.catalogRevision))) {
        throw Error('mcp_call: catalogRevision requires action=call, get_prompt or complete and its matching discovery revision');
      }
      if (fetchPrompt) {
        if (!args.server || typeof args.prompt !== 'string' || !args.prompt.trim()) throw Error('mcp_call: get_prompt requires server and prompt');
        if (args.arguments !== undefined && (!isRecord(args.arguments) || Object.values(args.arguments).some(value => typeof value !== 'string'))) {
          throw Error('mcp_call: get_prompt arguments must be an object with string values');
        }
      } else if (args.prompt !== undefined && !completion) {
        throw Error('mcp_call: prompt requires action=get_prompt or complete');
      }
      if (action === 'call') {
        if (!args.server || typeof args.tool !== 'string' || !args.tool.length) throw Error('mcp_call: server and tool are required for action=call');
        if (args.arguments !== undefined && !isRecord(args.arguments)) throw Error('mcp_call: arguments must be an object when supplied');
      }
      const loaded = await loadConfig(ctx.cwd, ctx);
      ctx.signal?.throwIfAborted();
      if (loaded.error || !loaded.config)
        return { ok: false, error: `mcp: ${loaded.error ?? "no config"}` };
      const publicServers = Object.fromEntries(
        Object.entries(loaded.config.mcpServers).map(([name, cfg]) => [
          name,
          'url' in cfg ? cfg : { ...cfg, env: { ...ctx.env, ...cfg.env } },
        ])
      );
      // A user-configured server replaces a same-name plugin server as a whole.
      const servers = { ...ctx.privateMcpServers, ...publicServers };
      if (args.server !== undefined && !Object.hasOwn(servers, args.server)) throw Error(`unknown mcp server: ${args.server}`);

      if (kind) {
        const listed: Record<string, unknown>[] = [];
        for (const name of args.server === undefined ? Object.keys(servers) : [args.server]) {
          ctx.signal?.throwIfAborted();
          try {
            const client = await getClient(name, servers, ctx);
            listed.push({
              name,
              ...client.publicData(await client.run(ctx.signal, () =>
                client.listPage(kind, args.cursor)
              )),
            });
          } catch (err) {
            ctx.signal?.throwIfAborted();
            listed.push({
              name,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        const field = kind === 'tools' ? 'servers' : kind === 'prompts' ? 'promptServers' : 'resourceServers';
        return { ok: true, data: { [field]: listed } };
      }

      if (action === 'read_resource') {
        const client = await getClient(args.server!, servers, ctx);
        const result = await client.run(ctx.signal, () => client.readResource(args.uri!, ctx.reportProgress));
        const { data, images } = projectResourceResult(result, args.server!, Boolean(ctx.modelTurnId));
        return { ok: true, data: client.publicData(data), ...(images ? { images } : {}) };
      }

      if (fetchPrompt) {
        const client = await getClient(args.server!, servers, ctx);
        const result = await client.run(ctx.signal, () => client.getPrompt(args.prompt!, args.arguments, args.catalogRevision, ctx.reportProgress));
        const { data, images } = projectPromptResult(result, args.server!, args.prompt!, Boolean(ctx.modelTurnId));
        return { ok: true, data: client.publicData(data), ...(images ? { images } : {}) };
      }

      if (completion) {
        const server = args.server!;
        const client = await getClient(server, servers, ctx);
        const result = await client.run(ctx.signal, () => client.complete(completion, args.catalogRevision));
        return { ok: true, data: client.publicData({ server, ref: completion.ref, argument: completion.argument.name, completion: result }) };
      }

      if (action === "call") {
        if (!args.server || !args.tool)
          return {
            ok: false,
            error: "mcp_call: server and tool are required for action=call",
          };
        const client = await getClient(args.server, servers, ctx);
        const result = await client.run(ctx.signal, () =>
          client.callTool(args.tool!, args.arguments, args.catalogRevision, ctx.reportProgress)
        );
        if (!isRecord(result) || (result.isError !== undefined && typeof result.isError !== 'boolean'))
          return {ok: false, error: 'MCP tools/call returned an invalid result object or isError flag'};
        const { data, images } = projectToolResult(result, args.server, result.isError !== true && Boolean(ctx.modelTurnId));
        if (result.isError === true)
          return {ok: false, error: `MCP tool ${args.server}/${args.tool} failed: ${JSON.stringify(client.publicData(data))}`};
        return { ok: true, data: client.publicData(data), ...(images ? { images } : {}) };
      }
      return {
        ok: false,
        error: `mcp_call: unknown action "${action}"`,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

export default [mcpCallTool];
