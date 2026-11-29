import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { contained } from './paths.js';
import type { ClaudeOptions } from './claude-options.js';

const timeoutMs = z.number().int().positive().max(120000).optional();
const roots = z.array(z.object({
  path: z.string().max(4096).refine(value => Boolean(value.trim()) && !/\p{Cc}/u.test(value)),
  name: z.string().trim().min(1).max(240).refine(value => !/\p{Cc}/u.test(value)).optional(),
}).strict()).max(32).optional();
const stdioServer = z.object({
  type: z.literal('stdio').optional(),
  command: z.string().trim().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().min(1).optional(),
  timeoutMs,
  roots,
}).strict();
const reservedHeaders = new Set([
  'accept', 'content-type', 'content-length', 'host', 'connection', 'transfer-encoding',
  'mcp-session-id', 'mcp-protocol-version', 'proxy-authorization', 'last-event-id',
]);
const httpServer = z.object({
  type: z.enum(['http', 'sse']),
  url: z.string().max(8192).refine(value => {
    try {
      const url = new URL(value);
      return !url.username && !url.password && !url.hash &&
        (url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
    } catch { return false; }
  }, 'Expected an HTTPS or loopback HTTP MCP endpoint without embedded credentials'),
  headers: z.record(
    z.string().regex(/^[!#$%&'*+.^_`|~\w-]+$/).refine(name => !reservedHeaders.has(name.toLowerCase())),
    z.string().max(8192).regex(/^[\x20-\x7e]*$/),
  ).optional(),
  timeoutMs,
  roots,
}).strict();

export const mcpServerSchema = z.union([stdioServer, httpServer]);
export const mcpServerMapSchema = z.record(z.string().min(1), mcpServerSchema);
const wrappedMapSchema = z.object({mcpServers:mcpServerMapSchema}).strict();
const sourceSchema = z.union([z.string().min(1), mcpServerMapSchema, wrappedMapSchema]);
export const pluginMcpSourcesSchema = z.union([sourceSchema, z.array(sourceSchema)]);
export type PluginMcpSources = z.infer<typeof pluginMcpSourcesSchema>;
export type PluginMcpServer = z.infer<typeof mcpServerSchema>;
export interface PrivateMcpServer {
  launch(): PluginMcpServer;
  redact(text: string): string;
}

const templateMap = z.record(z.string().min(1),
  z.union([stdioServer, httpServer.extend({url: z.string().min(1).max(8192)})]));
const wrappedTemplates = z.object({mcpServers: templateMap}).strict();
const templateSource = z.union([z.string().min(1), templateMap, wrappedTemplates]);
const templateSources = z.union([templateSource, z.array(templateSource)]);

function expand(value: string, root: string) {
  return value.replaceAll('${PLUGIN_ROOT}', () => root).replaceAll('${CLAUDE_PLUGIN_ROOT}', () => root);
}

async function readDeclarations(root: string, sources: unknown, allowTemplates: boolean) {
  const base = await realpath(root);
  const local = new Map<string, PluginMcpServer>();
  const map = allowTemplates ? templateMap : mcpServerMapSchema;
  const wrapped = allowTemplates ? wrappedTemplates : wrappedMapSchema;
  async function absorb(value: unknown) {
    const direct = map.safeParse(value);
    const record = value as {mcpServers?: unknown} | null;
    const servers = direct.success ? direct.data : record && Object.hasOwn(record, 'mcpServers')
      ? wrapped.parse(value).mcpServers : map.parse(value);
    for (const [key, config] of Object.entries(servers)) {
      if (config.roots !== undefined) throw Error('Configure MCP roots in user or project settings, not in a plugin declaration');
      local.set(key, config);
    }
  }
  async function file(path:string, optional=false) {
    try { await absorb(JSON.parse(await readFile(await contained(base,path),'utf8'))); }
    catch (error) { if (!optional || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  await file('.mcp.json', true);
  if (sources !== undefined) {
    const parsed = (allowTemplates ? templateSources : pluginMcpSourcesSchema).parse(sources);
    for (const source of Array.isArray(parsed) ? parsed : [parsed]) {
      if (typeof source === 'string') await file(source);
      else await absorb(source);
    }
  }
  return {base, local};
}

function expandStdio(config: z.infer<typeof stdioServer>, base: string, replace: (value: string) => string): PluginMcpServer {
  return {
    ...config, command: replace(config.command),
    ...(config.args ? {args: config.args.map(replace)} : {}),
    ...(config.env ? {env: Object.fromEntries(Object.entries(config.env).map(([key, value]) => [key, replace(value)]))} : {}),
    ...(config.cwd ? {cwd: resolve(base, replace(config.cwd))} : {}),
  };
}

/** Read declarations only. No module imports, process launch or config writes. */
export async function readPluginMcp(root: string, name: string, sources?: PluginMcpSources): Promise<Record<string, PluginMcpServer>> {
  const {base, local} = await readDeclarations(root, sources, false);
  return Object.fromEntries([...local].map(([key, server]) => [
    `${name}-${key}`, 'url' in server ? server : expandStdio(server, base, value => expand(value, base)),
  ]));
}

export async function readClaudeMcp(root: string, name: string, sources: unknown, options: ClaudeOptions, active: boolean) {
  const {base, local} = await readDeclarations(root, sources, true);
  const ordinary = new Map<string, PluginMcpServer>();
  const privateServers = new Map<string, PrivateMcpServer>();
  for (const [key, config] of local) {
    let configured = false;
    const replace = (value: string) => value.replace(/\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|user_config\.([^}]+))\}/gu,
      (reference, option: string | undefined) => {
        if (option === undefined) return base;
        configured = true;
        return options.serverValue(option, reference, !active);
      });
    const expanded = 'url' in config ? {
      ...config, url: replace(config.url),
      ...(config.headers ? {headers: Object.fromEntries(Object.entries(config.headers).map(([key, value]) => [key, replace(value)]))} : {}),
    } : expandStdio(config, base, replace);
    const alias = `${name}-${key}`;
    if (configured && !active) continue;
    const checked = mcpServerSchema.safeParse(expanded);
    if (!checked.success || ('command' in expanded && [expanded.command, expanded.cwd, ...expanded.args ?? [],
      ...Object.values(expanded.env ?? {})].some(value => value?.includes('\0')))) {
      throw Error(`Invalid resolved MCP configuration for "${alias}".`);
    }
    if (configured) privateServers.set(alias, {launch: () => structuredClone(checked.data), redact: options.redact});
    else ordinary.set(alias, checked.data);
  }
  return {mcpServers: Object.fromEntries(ordinary), privateMcpServers: Object.fromEntries(privateServers)};
}
