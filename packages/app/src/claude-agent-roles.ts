import { readdir, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { JSON_SCHEMA, load } from 'js-yaml';
import { subagentDefinitionSchema, subagentTypeNameSchema, type SubagentDefinition } from '@agent-compositor/events';
import { readClaudeAgentMarkdown } from '@agent-compositor/loader';
import type { DiskPlugin, LoadResult } from '@agent-compositor/plugins';
import { findProjectInstructionScope } from './project-instruction-scope.js';

const maxEntries = 1024;
const maxRoles = 64;
const fields = new Set(['name', 'description', 'tools', 'disallowedTools', 'model', 'profile', 'effort',
  'maxTurns', 'autoCompactWindow', 'isolation', 'color', 'permissionMode', 'background', 'omitClaudeMd', 'skills', 'memory']);
const toolAliases = new Map(Object.entries({
  Read: 'read', Edit: 'edit', Write: 'write', Bash: 'exec', Glob: 'glob', Grep: 'grep',
  Agent: 'task', Task: 'task', AskUserQuestion: 'ask_user', Skill: 'skills', WebFetch: 'web_fetch', WebSearch: 'web_search',
  NotebookEdit: 'notebook_edit', LSP: 'lsp', TodoWrite: 'todo',
}));
const claudeAliases = new Set(['haiku', 'sonnet', 'opus', 'fable']);

function parseTools(value: unknown, disallowed = false): string[] | undefined {
  if (value === undefined) return;
  const parts = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(parts) || parts.some(part => typeof part !== 'string')) throw Error('expected a tool name or list of names');
  const names = parts.flatMap(part => (part as string).split(/[\s,]+/u)).filter(Boolean);
  if (!disallowed && names.length === 1 && names[0] === '*') return;
  if (names.some(name => !/^[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,127}$/.test(name))) {
    throw Error('tool lists require exact names');
  }
  return [...new Set(names.map(name => toolAliases.get(name) ?? name))];
}

function parseSkills(value: unknown): unknown {
  const list = typeof value === 'string' ? value.split(/[\s,]+/u).filter(Boolean) : value;
  return Array.isArray(list) ? [...new Set(list)] : list;
}

function resolveProfile(metadata: Record<string, unknown>, profiles: Readonly<Record<string, {model: string}>>): string | undefined {
  const model = metadata.model;
  const profile = metadata.profile;
  if (profile !== undefined) {
    if (model !== undefined || typeof profile !== 'string' || !Object.hasOwn(profiles, profile)) {
      throw Error('profile must name a configured provider profile and be used by itself');
    }
    return profile;
  }
  if (model === undefined) return;
  if (typeof model !== 'string' || !model.trim()) throw Error('model must be a nonempty string');
  const selection = model.trim();
  if (selection.toLowerCase() === 'inherit') return;
  if (Object.hasOwn(profiles, selection)) return selection;
  const matching = Object.keys(profiles).filter(name => profiles[name].model === selection);
  if (matching.length === 1) return matching[0];
  if (!matching.length && claudeAliases.has(selection.toLowerCase())) return;
  throw Error('model must match a single configured provider profile');
}

function parseRole(text: string, profiles: Readonly<Record<string, {model: string}>>,
  fallback?: {name: string; description: string; transformBody?: (body: string) => string}):
  { name: string; definition: SubagentDefinition } | undefined {
  const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(text);
  if (!opening && !fallback) return;
  let body = text;
  let data: unknown = {};
  if (opening) {
    const rest = text.slice(opening[0].length);
    const closing = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
    if (!closing) throw Error('missing closing frontmatter delimiter');
    try { data = load(rest.slice(0, closing.index), {schema: JSON_SCHEMA}) ?? {}; }
    catch { throw Error('invalid YAML frontmatter'); }
    body = rest.slice(closing.index + closing[0].length);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('frontmatter must be a mapping');
  if (!Object.hasOwn(data, 'name') && !fallback) return;
  const metadata = data as Record<string, unknown>;
  const name = subagentTypeNameSchema.safeParse(metadata.name ?? fallback?.name);
  if (!name.success || name.data.includes(':')) throw Error('invalid subagent name');
  const unsupported = Object.keys(metadata).find(field => !fields.has(field) &&
    !(fallback && (field === 'when_to_use' || field === 'when-to-use')));
  if (unsupported !== undefined) throw Error(`unsupported subagent frontmatter field ${JSON.stringify(unsupported.slice(0, 80))}`);
  const description = metadata.description ?? (fallback && (metadata.when_to_use ?? metadata['when-to-use'] ?? fallback.description));
  if (typeof description !== 'string' || !description.trim()) throw Error('description is required');
  const definition = subagentDefinitionSchema.safeParse({
    description: description.trim().replace(/\s+/gu, ' '),
    instructions: fallback?.transformBody?.(body) ?? body,
    allowedTools: parseTools(metadata.tools), disallowedTools: parseTools(metadata.disallowedTools, true),
    profile: resolveProfile(metadata, profiles), reasoningEffort: metadata.effort,
    maxSteps: metadata.maxTurns, isolation: metadata.isolation, background: metadata.background, omitClaudeMd: metadata.omitClaudeMd,
    skills: parseSkills(metadata.skills), memory: metadata.memory, autoCompactWindow: metadata.autoCompactWindow,
    permissionMode: metadata.permissionMode,
  });
  if (!definition.success) throw Error(`invalid subagent fields: ${definition.error.issues.map(issue => issue.path.join('.')).join(', ')}`);
  return { name: name.data, definition: definition.data };
}

export function composePluginAgentRoles(
  base: Readonly<Record<string, SubagentDefinition>> | undefined,
  plugins: readonly DiskPlugin[],
  profiles: Readonly<Record<string, { model: string }>>,
  errors: LoadResult['errors'],
): Readonly<Record<string, SubagentDefinition>> {
  const roles = new Map(Object.entries(base ?? {}));
  for (const plugin of plugins) {
    const seen = new Set<string>();
    for (const file of plugin.claudeAgentSources ?? []) {
      try {
        const role = parseRole(file.source, profiles, {
          name: basename(file.path, '.md'), description: `Agent from ${plugin.manifest.name} plugin`,
          transformBody: plugin.expandClaudePrompt,
        });
        if (!role) continue;
        const id = [plugin.manifest.name, ...file.namespace, role.name].join(':');
        if (!subagentTypeNameSchema.safeParse(id).success) throw Error('invalid qualified subagent name');
        if (seen.has(id)) throw Error(`duplicate name ${id}`);
        seen.add(id);
        if (roles.has(id)) continue;
        if (roles.size >= maxRoles) {
          errors.push({dir: plugin.dir, error: 'Additional Claude plugin roles skipped at the 64-role limit.'});
          break;
        }
        roles.set(id, role.definition);
      } catch (error) {
        errors.push({ dir: plugin.dir, error: `Claude agent ${JSON.stringify(file.path)}: ${(error as Error).message}` });
      }
    }
  }
  for (const definition of roles.values()) {
    Object.freeze(definition.allowedTools);
    Object.freeze(definition.disallowedTools);
    Object.freeze(definition.skills);
    Object.freeze(definition);
  }
  return Object.freeze(Object.fromEntries(roles));
}

/** Discover local Markdown roles without changing the worker workspace or permissions. */
export async function loadClaudeAgentRoles(options: {
  cwd: string;
  home?: string;
  configured?: Readonly<Record<string, SubagentDefinition>>;
  profiles: Readonly<Record<string, {model: string}>>;
  warnings: string[];
  signal?: AbortSignal;
}): Promise<Record<string, SubagentDefinition>> {
  const { configured = {}, profiles, warnings, signal } = options;
  signal?.throwIfAborted();
  const scope = await findProjectInstructionScope(options.cwd);
  const home = options.home ? await realpath(options.home).catch(() => undefined) : undefined;
  const directories = new Set([home, ...scope.startupDirectories]);
  directories.delete(undefined);
  directories.delete(join(scope.cwd, '.agent-compositor'));
  const roles = new Map<string, SubagentDefinition>();
  const warn = (file: string, reason: string) => warnings.push(`Claude agent ${JSON.stringify(file)}: ${reason}`);
  for (const directory of directories) {
    if (!directory) continue;
    const base = join(directory, '.claude', 'agents');
    const names = new Set<string>();
    let scanned = 0;
    async function walk(dir: string): Promise<void> {
      signal?.throwIfAborted();
      if (await realpath(dir) !== dir) { warn(dir, 'symbolic-link directories are skipped'); return; }
      const entries = await readdir(dir, {withFileTypes: true});
      scanned += entries.length;
      if (scanned > maxEntries) throw Error('directory entry limit exceeded');
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const entry of entries) {
        signal?.throwIfAborted();
        const path = join(dir, entry.name);
        if (entry.isDirectory()) { await walk(path); continue; }
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        try {
          const role = parseRole(await readClaudeAgentMarkdown(path), profiles);
          if (!role || Object.hasOwn(configured, role.name)) continue;
          if (names.has(role.name)) { warn(path, `duplicate name ${role.name} in this directory tree`); continue; }
          names.add(role.name);
          roles.delete(role.name);
          roles.set(role.name, role.definition);
        } catch (error) {
          warn(path, error instanceof Error && !('code' in error) ? error.message : 'cannot read Markdown file');
        }
      }
    }
    try { await walk(base); }
    catch (error) {
      signal?.throwIfAborted();
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') warn(base, code ? 'cannot scan directory' : (error as Error).message);
    }
  }
  signal?.throwIfAborted();
  const available = Math.max(0, maxRoles - Object.keys(configured).length);
  if (roles.size > available) warnings.push('Claude agents: additional Markdown roles skipped at the 64-role limit');
  return {...Object.fromEntries([...roles].reverse().slice(0, available)), ...configured};
}
