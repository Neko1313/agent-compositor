import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { workflowJavaScriptTemplateNameSchema } from '@agent-compositor/events';
import { contained } from './paths.js';
import { prepareWorkflowJavaScriptSource } from './workflow-source.js';

const MAX_BYTES = 64 * 1024;
const MAX_FILES = 64;
const scriptName = /^[a-z0-9][a-z0-9-]{0,63}\.js$/;

export interface PluginWorkflowResources {
  workflows: ReadonlyMap<string, string>;
  workflowAliases: ReadonlyMap<string, string>;
}

function declaredName(source: string): string | undefined {
  try {
    const name = prepareWorkflowJavaScriptSource(source).metadata?.name;
    if (name && workflowJavaScriptTemplateNameSchema.safeParse(`plugin:${name}`).success) return name;
  } catch {
    // Preserve the filename selector. The Workflow module validates the source before launch.
  }
}

async function readSource(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size === 0 || before.size > MAX_BYTES) {
      throw Error('Plugin workflows must be regular files of at most 64 KiB.');
    }
    const data = Buffer.alloc(before.size + 1);
    let used = 0;
    while (used < data.length) {
      const { bytesRead } = await file.read(data, used, data.length - used, used);
      if (bytesRead === 0) break;
      used += bytesRead;
    }
    const after = await file.stat();
    if (used !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || after.nlink !== 1) {
      throw Error('Plugin workflow changed during activation.');
    }
    const source = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, used));
    if (!source.trim() || source.length > 64_000) throw Error('Plugin workflow source must contain 1 to 64000 characters.');
    return source;
  } finally {
    await file.close();
  }
}

/** Load workflow source as resource data. The workflow plugin owns validation and execution. */
export async function readPluginWorkflows(root: string, declared?: string | readonly string[],
  includeDefault = false): Promise<PluginWorkflowResources> {
  const workflows = new Map<string, string>();
  const workflowAliases = new Map<string, string>();
  const sources = new Set<string>();
  const add = async (fileName: string, path: string) => {
    if (sources.has(path)) return;
    if (workflows.size >= MAX_FILES) throw Error('A plugin may ship at most 64 JavaScript workflows.');
    const alias = fileName.slice(0, -3);
    const source = await readSource(path);
    const name = declaredName(source) ?? alias;
    for (const selector of [alias, name]) {
      if (workflows.has(selector) || workflowAliases.has(selector)) throw Error(`Duplicate plugin workflow name: ${selector}.`);
    }
    workflows.set(name, source);
    if (alias !== name) workflowAliases.set(alias, name);
    sources.add(path);
  };
  const readDirectory = async (folder: string) => {
    const scripts = (await readdir(folder, { withFileTypes: true }))
      .filter(entry => entry.isFile() && scriptName.test(entry.name))
      .map(entry => entry.name).sort();
    for (const name of scripts) await add(name, await contained(root, join(folder, name)));
  };

  if (includeDefault) {
    const folder = await contained(root, 'workflows').catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
    if (folder) await readDirectory(folder);
  }
  const references = typeof declared === 'string' ? [declared] : declared ?? [];
  for (const reference of references) {
    const path = await contained(root, reference);
    const info = await lstat(path);
    if (info.isDirectory()) {
      await readDirectory(path);
      continue;
    }
    const name = basename(reference);
    if (!info.isFile() || !scriptName.test(name)) throw Error('Declare a workflow directory or a lowercase JavaScript template file.');
    await add(name, path);
  }
  return { workflows, workflowAliases };
}
