import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { workflowJavaScriptTemplateQuerySchema, type WorkflowJavaScriptTemplateCatalog, type WorkflowJavaScriptTemplateQuery } from '@agent-compositor/events';
import { prepareWorkflowJavaScriptSource } from '@agent-compositor/loader/workflow-source';
import { validateWorkflowStages, type WorkflowPlan } from './plan.js';

export type WorkflowTemplateScope = 'project' | 'user';
export type WorkflowTemplatePaths = { project: string; home: string };
export type WorkflowTemplateEntry = { name: string; scope: WorkflowTemplateScope };
export type WorkflowTemplateSource = { kind: 'javascript'; code: string } | { kind: 'stages'; plan: WorkflowPlan };

const maxTemplateBytes = 8 * 1024 * 1024;
const maxJavaScriptTemplateBytes = 64 * 1024;
const maxJavaScriptTemplateLength = 64_000;
type TemplateExtension = '.json' | '.js';
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const boundedInteger = (min: number, max: number) => z.number().int().min(min).max(max);
const template = z.object({
  version: z.literal(1),
  plan: z.object({
    title: z.string().max(120).optional(),
    concurrency: boundedInteger(1, 8).optional(),
    maxStages: boundedInteger(1, 500).optional(),
    maxTokensTotal: boundedInteger(100, 10000000).optional(),
    maxTokensPerStage: boundedInteger(100, 1000000).optional(),
    stageTimeoutMs: boundedInteger(1000, 3600000).optional(),
    completion: z.enum(['wake', 'notify', 'none']).optional(),
    stages: z.array(z.object({
      id,
      title: z.string().optional(),
      phase: z.string().min(1).max(64).optional(),
      prompt: z.string().min(1).max(16000),
      dependsOn: z.array(id).optional(),
      profile: z.string().optional(),
      expand: z.boolean().optional(),
      workerPrompt: z.string().optional(),
      when: z.object({ stage: id, includes: z.string() }).strict().optional(),
      conditions: z.array(z.object({ stage: id, includes: z.string(), negate: z.boolean().optional() }).strict()).max(32).optional(),
      workflow: z.object({ name: z.string().min(1).max(64), input: z.string().max(2000).optional() }).strict().optional(),
    }).strict()).min(1).max(500),
  }).strict(),
}).strict();

const code = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const deviceName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
export const isWorkflowTemplateName = (name: unknown): name is string =>
  typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(name) && !deviceName.test(name);

export function templateName(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 64).replace(/^-+|-+$/g, '');
  return slug && !deviceName.test(slug) ? slug : 'workflow';
}

function filename(name: string, extension: TemplateExtension = '.json'): string {
  if (!isWorkflowTemplateName(name))
    throw Error('Use 1–64 lowercase letters, digits or hyphens for the workflow name.');
  return name + extension;
}

function directory(paths: WorkflowTemplatePaths, scope: string) {
  if (scope === 'project') return { root: paths.project, parts: ['.agent-compositor', 'workflow-templates'] };
  if (scope === 'user') return { root: paths.home, parts: ['workflow-templates'] };
  throw Error('Choose the project or user workflow scope.');
}

async function openDirectory(path: string): Promise<FileHandle> {
  const info = await lstat(path);
  if (!info.isDirectory()) throw Error('Workflow template scope must be a real directory.');
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (opened.dev !== info.dev || opened.ino !== info.ino) throw Error('Workflow template scope changed.');
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function scopedDirectory<T>(paths: WorkflowTemplatePaths, scope: string, create: boolean, use: (path: string) => Promise<T>): Promise<T> {
  const { root, parts } = directory(paths, scope);
  const handles: FileHandle[] = [];
  // Linux descriptor-relative paths keep child operations on the directory that was checked.
  const anchored = (path: string, handle: FileHandle) => process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : path;
  try {
    const rootHandle = await openDirectory(root);
    handles.push(rootHandle);
    let path = anchored(root, rootHandle);
    for (const part of parts) {
      const child = join(path, part);
      if (create) {
        try { await mkdir(child, { mode: 0o700 }); }
        catch (error) { if (code(error) !== 'EEXIST') throw error; }
      }
      const handle = await openDirectory(child);
      handles.push(handle);
      path = anchored(child, handle);
    }
    return await use(path);
  } finally {
    await Promise.all(handles.map(handle => handle.close()));
  }
}

function checkedPlan(value: unknown): WorkflowPlan {
  const checked = template.safeParse(value);
  if (!checked.success) throw Error('Invalid workflow template.');
  validateWorkflowStages(checked.data.plan.stages, checked.data.plan.maxStages);
  return checked.data.plan;
}

async function publishTemplate(paths: WorkflowTemplatePaths, scope: string, base: string, name: string, text: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await scopedDirectory(paths, scope, true, async path => {
    const temporary = join(path, `.${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(text, { signal });
      signal?.throwIfAborted();
      // Publish only once, after the complete file is written. Existing files and symlinks are never replaced.
      await link(temporary, join(path, base));
    } catch (error) {
      if (code(error) === 'EEXIST') throw Error(`Workflow template already exists: ${name}.`, { cause: error });
      throw error;
    } finally {
      await handle.close();
      await unlink(temporary);
    }
  });
  const { root, parts } = directory(paths, scope);
  return join(root, ...parts, base);
}

export async function saveWorkflowTemplate(paths: WorkflowTemplatePaths, scope: string, name: string, plan: WorkflowPlan, signal?: AbortSignal): Promise<string> {
  const base = filename(name);
  const document = { version: 1, plan };
  const text = `${JSON.stringify({ version: 1, plan: checkedPlan(document) }, null, 2)}\n`;
  if (Buffer.byteLength(text) > maxTemplateBytes) throw Error('Workflow template exceeds 8 MiB.');
  return publishTemplate(paths, scope, base, name, text, signal);
}

function javaScriptTemplateProblem(source: unknown): string | undefined {
  if (typeof source !== 'string' || !source.trim() || source.length > maxJavaScriptTemplateLength) {
    return 'JavaScript workflow template must contain 1 to 64000 characters.';
  }
  if (/[\uD800-\uDFFF]/u.test(source)) return 'JavaScript workflow template must be valid Unicode.';
  if (Buffer.byteLength(source) > maxJavaScriptTemplateBytes) return 'JavaScript workflow template exceeds 64 KiB.';
}

export function canSaveWorkflowJavaScriptTemplate(source: unknown): source is string {
  return javaScriptTemplateProblem(source) === undefined;
}

function checkJavaScriptTemplate(source: string) {
  const problem = javaScriptTemplateProblem(source);
  if (problem !== undefined) throw Error(problem);
}

export async function saveWorkflowJavaScriptTemplate(paths: WorkflowTemplatePaths, scope: string, name: string, source: string, signal?: AbortSignal): Promise<string> {
  const base = filename(name, '.js');
  checkJavaScriptTemplate(source);
  return publishTemplate(paths, scope, base, name, source, signal);
}

export function saveWorkflowRunTemplate(paths: WorkflowTemplatePaths, scope: string, name: string, source: WorkflowTemplateSource,
  signal?: AbortSignal): Promise<string> {
  return source.kind === 'javascript'
    ? saveWorkflowJavaScriptTemplate(paths, scope, name, source.code, signal)
    : saveWorkflowTemplate(paths, scope, name, source.plan, signal);
}

async function listTemplates(paths: WorkflowTemplatePaths, extension: TemplateExtension, scope?: WorkflowTemplateScope): Promise<WorkflowTemplateEntry[]> {
  const list = async (scope: WorkflowTemplateScope) => {
    try {
      return await scopedDirectory(paths, scope, false, async path =>
        (await readdir(path, { withFileTypes: true }))
          .filter(entry => entry.isFile() && entry.name.endsWith(extension))
          .map(entry => entry.name.slice(0, -extension.length))
          .filter(isWorkflowTemplateName)
          .sort()
          .map(name => ({ name, scope })));
    } catch (error) {
      if (code(error) !== 'ENOENT') throw error;
      return [];
    }
  };
  if (scope !== undefined) return list(scope);
  const [project, user] = await Promise.all([list('project'), list('user')]);
  return [...project, ...user];
}

export function listWorkflowTemplates(paths: WorkflowTemplatePaths): Promise<WorkflowTemplateEntry[]> {
  return listTemplates(paths, '.json');
}

export function listWorkflowJavaScriptTemplates(paths: WorkflowTemplatePaths): Promise<WorkflowTemplateEntry[]> {
  return listTemplates(paths, '.js');
}

type JavaScriptTemplateSummary = WorkflowJavaScriptTemplateCatalog['templates'][number];
type JavaScriptTemplateSelector = Pick<JavaScriptTemplateSummary, 'name' | 'scope'>;
export interface PluginWorkflowSources {
  list(signal?: AbortSignal): Promise<readonly string[]>;
  read(name: string, signal?: AbortSignal): Promise<string | undefined>;
}

export function describeWorkflowJavaScriptTemplate(entry: JavaScriptTemplateSelector, source: string): JavaScriptTemplateSummary | undefined {
  try {
    const { metadata } = prepareWorkflowJavaScriptSource(source);
    return metadata ? {
      ...entry, title: metadata.title ?? metadata.name, description: metadata.description,
      ...(metadata.whenToUse ? { whenToUse: metadata.whenToUse } : {}),
    } : entry;
  } catch {
    // Malformed templates have no summary.
  }
}

export async function readWorkflowJavaScriptTemplateSummary(paths: WorkflowTemplatePaths, entry: WorkflowTemplateEntry,
  signal?: AbortSignal): Promise<JavaScriptTemplateSummary | undefined> {
  signal?.throwIfAborted();
  try {
    const source = await readWorkflowJavaScriptTemplate(paths, entry.scope, entry.name);
    if (source !== undefined) return describeWorkflowJavaScriptTemplate(entry, source);
  } catch {
    // Unreadable or malformed templates have no summary.
  } finally {
    signal?.throwIfAborted();
  }
}

/** Read one bounded catalog page. Launch resolves and validates the source again. */
export async function listWorkflowJavaScriptTemplateCatalog(paths: WorkflowTemplatePaths | undefined, query: WorkflowJavaScriptTemplateQuery = {},
  signal?: AbortSignal, plugins?: PluginWorkflowSources): Promise<WorkflowJavaScriptTemplateCatalog> {
  const { scope, offset = 0, limit = 20 } = workflowJavaScriptTemplateQuerySchema.parse(query);
  signal?.throwIfAborted();
  const entries: JavaScriptTemplateSelector[] = paths && scope !== 'plugin' ? await listTemplates(paths, '.js', scope) : [];
  if (plugins && (scope === undefined || scope === 'plugin')) {
    for (const name of await plugins.list(signal)) entries.push({ name, scope: 'plugin' });
  }
  signal?.throwIfAborted();
  const templates: JavaScriptTemplateSummary[] = [];
  for (const entry of entries.slice(offset, offset + limit)) {
    let summary: JavaScriptTemplateSummary | undefined;
    if (entry.scope === 'plugin' && plugins) {
      const source = await plugins.read(entry.name, signal);
      if (source !== undefined) summary = describeWorkflowJavaScriptTemplate(entry, source);
    } else if (entry.scope !== 'plugin' && paths) {
      summary = await readWorkflowJavaScriptTemplateSummary(paths, { name: entry.name, scope: entry.scope }, signal);
    }
    signal?.throwIfAborted();
    if (summary) templates.push(summary);
  }
  const nextOffset = offset + limit;
  return { templates, ...(nextOffset < entries.length ? { nextOffset } : {}) };
}

async function readTemplateFile(paths: WorkflowTemplatePaths, scope: string, name: string, extension: TemplateExtension) {
  const base = filename(name, extension);
  const javascript = extension === '.js';
  const maxBytes = javascript ? maxJavaScriptTemplateBytes : maxTemplateBytes;
  try {
    return await scopedDirectory(paths, scope, false, async path => {
      // On case-insensitive filesystems the specified spelling also has to exist.
      if (javascript && !(await readdir(path)).includes(base)) return;
      const file = join(path, base);
      const info = await lstat(file);
      if (!info.isFile()) throw Error('Workflow template must be a regular file.');
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) throw Error('Workflow template changed.');
        if (javascript && opened.nlink !== 1) throw Error('JavaScript workflow template must have exactly one hard link.');
        if (opened.size > maxBytes) {
          throw Error(javascript ? 'JavaScript workflow template exceeds 64 KiB.' : 'Workflow template exceeds 8 MiB.');
        }
        const data = Buffer.alloc(opened.size + 1);
        let length = 0;
        while (length < data.length) {
          const { bytesRead } = await handle.read(data, length, data.length - length, length);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length !== opened.size) throw Error('Workflow template changed while reading.');
        if (javascript) {
          const finished = await handle.stat();
          if (finished.mtimeMs !== opened.mtimeMs || finished.ctimeMs !== opened.ctimeMs || finished.nlink !== 1) {
            throw Error('Workflow template changed while reading.');
          }
        }
        return data.subarray(0, length);
      } finally {
        await handle.close();
      }
    });
  } catch (error) {
    if (code(error) !== 'ENOENT') throw error;
  }
}

export async function readWorkflowTemplate(paths: WorkflowTemplatePaths, scope: string, name: string): Promise<WorkflowPlan | undefined> {
  const data = await readTemplateFile(paths, scope, name, '.json');
  if (data) return checkedPlan(JSON.parse(data.toString('utf8')));
}

export async function readNamedWorkflowTemplate(paths: WorkflowTemplatePaths, name: string): Promise<WorkflowPlan | undefined> {
  return await readWorkflowTemplate(paths, 'project', name) ?? await readWorkflowTemplate(paths, 'user', name);
}

export async function readWorkflowJavaScriptTemplate(paths: WorkflowTemplatePaths, scope: string, name: string): Promise<string | undefined> {
  const data = await readTemplateFile(paths, scope, name, '.js');
  if (!data) return;
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    throw Error('JavaScript workflow template must be valid UTF-8.');
  }
  checkJavaScriptTemplate(source);
  return source;
}

export async function readNamedWorkflowJavaScriptTemplate(paths: WorkflowTemplatePaths, name: string): Promise<{
  code: string;
  scope: WorkflowTemplateScope;
} | undefined> {
  for (const scope of ['project', 'user'] as const) {
    const code = await readWorkflowJavaScriptTemplate(paths, scope, name);
    if (code !== undefined) return { code, scope };
  }
}

export function templateInvocationPlan(plan: WorkflowPlan, input?: string): WorkflowPlan {
  if (input !== undefined && input.length > 2000) throw Error('Workflow input must fit within 2,000 characters.');
  if (!input?.trim()) return plan;
  const context = `\n\nUser input for this invocation (JSON string):\n${JSON.stringify(input)}`;
  return {
    ...plan,
    stages: plan.stages.map(stage => {
      if (stage.workflow) {
        const nestedInput = stage.workflow.input ? `${stage.workflow.input}\n${input}` : input;
        if (nestedInput.length > 2000) throw Error(`Workflow input exceeds the limit for ${stage.workflow.name}.`);
        return { ...stage, workflow: { ...stage.workflow, input: nestedInput } };
      }
      const prompt = stage.prompt + context;
      if (prompt.length > 16000) throw Error(`Workflow input exceeds the prompt limit for stage ${stage.id}.`);
      return {
        ...stage,
        prompt,
        ...(stage.expand ? { workerPrompt: (stage.workerPrompt ?? '') + context } : {}),
      };
    }),
  };
}
