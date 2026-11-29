import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { contained } from './paths.js';
import type { ClaudeOptions } from './claude-options.js';

const text = z.string().max(4096).refine(value => !value.includes('\0'));
const duration = z.number().int().min(1).max(120_000);
const extension = z.string().regex(/^\.[\w+-]{1,30}$/u);
const language = z.string().regex(/^[\w+-]{1,50}$/u);
const definitions = z.record(z.string().min(1).max(128), z.strictObject({
  command: text.refine(value => value.trim().length > 0),
  args: z.array(text).max(32).optional(),
  extensionToLanguage: z.record(extension, language).refine(map => {
    const keys = Object.keys(map).map(key => key.toLowerCase());
    return keys.length > 0 && keys.length <= 32 && new Set(keys).size === keys.length;
  }),
  transport: z.literal('stdio').optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u), text)
    .refine(env => Object.keys(env).length <= 32).optional(),
  initializationOptions: z.json().optional(),
  settings: z.json().optional(),
  workspaceFolder: text.refine(value => Boolean(value.trim())).optional(),
  startupTimeout: duration.optional(),
  requestTimeout: duration.optional(),
  shutdownTimeout: duration.optional(),
  restartOnCrash: z.boolean().optional(),
  maxRestarts: z.number().int().min(0).max(20).optional(),
  diagnostics: z.boolean().optional(),
})).refine(map => Object.keys(map).length <= 24);

type Declaration = z.infer<typeof definitions>[string];
type Settings = Omit<Declaration, 'transport'>;
export interface ClaudeLspServer {
  extensionToLanguage: Settings['extensionToLanguage'];
  diagnostics?: boolean;
  launch(project: string): Settings;
  redact(text: string): string;
}
type Json = z.infer<ReturnType<typeof z.json>>;
const configPath = z.string().min(1).max(256).regex(/^(?:\.\/)?[\w.-]+(?:\/[\w.-]+)*$/u)
  .refine(value => value.replace(/^\.\//, '').split('/').every(part => part !== '.' && part !== '..'));
const source = z.union([configPath, definitions]);
const sources = z.union([source.transform(value => [value]), z.array(source).min(1).max(24)]);

function expand(value: Json, root: string, options: ClaudeOptions, keepUnset: boolean, project?: string): Json {
  if (typeof value === 'string') {
    return value.replace(/\$\{(?:CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT|CLAUDE_PROJECT_DIR|user_config\.([^}]+))\}/gu,
      (reference, key: string | undefined) => {
        if (key !== undefined) return options.serverValue(key, reference, keepUnset);
        if (reference === '${CLAUDE_PROJECT_DIR}') return project ?? reference;
        return root;
      });
  }
  if (Array.isArray(value)) return value.map(entry => expand(entry, root, options, keepUnset, project));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, expand(entry, root, options, keepUnset, project)]));
  }
  return value;
}

async function readConfig(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const limit = 64 * 1024;
    const before = await file.stat();
    if (!before.isFile() || before.size > limit || before.nlink !== 1) throw Error('Expected a regular LSP configuration of at most 64 KiB.');
    const bytes = Buffer.alloc(before.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    const after = await file.stat();
    if (used !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || after.nlink !== 1) {
      throw Error('LSP configuration changed while loading.');
    }
    return definitions.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used))));
  } finally {
    await file.close();
  }
}

export async function readClaudePluginLsp(root: string, declared: unknown, options: ClaudeOptions, active: boolean): Promise<ReadonlyMap<string, ClaudeLspServer>> {
  const base = await realpath(root);
  const configs = new Map<string, Declaration>();
  async function load(path: string, optional = false) {
    try {
      const file = await contained(base, path);
      for (const [name, config] of Object.entries(await readConfig(file))) configs.set(name, config);
    } catch (error) {
      if (!optional || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  await load('.lsp.json', true);
  for (const item of declared === undefined ? [] : sources.parse(declared)) {
    if (typeof item === 'string') await load(item);
    else for (const [name, config] of Object.entries(item)) configs.set(name, config);
  }
  if (configs.size > 24) throw Error('A Claude plugin may provide up to 24 language servers.');
  const result = new Map<string, ClaudeLspServer>();
  for (const [name, { transport: _transport, ...declaration }] of configs) {
    const materialize = (project?: string) => {
      const { extensionToLanguage, diagnostics, initializationOptions, settings, ...process } = declaration;
      const expanded = expand(process as Json, base, options, !active, project) as Omit<Settings, 'extensionToLanguage'>;
      return {
        ...expanded, extensionToLanguage, diagnostics,
        initializationOptions: initializationOptions === undefined ? undefined : expand(initializationOptions, base, options, true, project),
        settings: settings === undefined ? undefined : expand(settings, base, options, true, project),
        env: { ...expanded.env, CLAUDE_PLUGIN_ROOT: base, CLAUDE_PROJECT_DIR: project ?? '${CLAUDE_PROJECT_DIR}' },
      };
    };
    try {
      let { command } = materialize();
      // Installing a package checks its declarations before the host has supplied options.
      if (active || !declaration.command.includes('${user_config.')) {
        const packaged = declaration.command.includes('${CLAUDE_PLUGIN_ROOT}') || declaration.command.includes('${PLUGIN_ROOT}')
          || (!isAbsolute(command) && /[\\/]/.test(command));
        if (packaged) {
          command = await contained(base, command);
          if (!(await stat(command)).isFile()) throw Error('A packaged LSP command must be a regular file.');
        }
        if (!isAbsolute(command) && !/^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$/u.test(command)) {
          throw Error('LSP commands must be an executable name or path.');
        }
      }
      result.set(name, {
        extensionToLanguage: declaration.extensionToLanguage,
        diagnostics: declaration.diagnostics,
        launch: project => ({ ...materialize(project), command }),
        redact: options.redact,
      });
    } catch (error) {
      throw Error(options.redact(error instanceof Error ? error.message : 'Invalid Claude LSP configuration.'));
    }
  }
  return result;
}
