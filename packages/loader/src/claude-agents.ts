import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';

const maxFileBytes = 32 * 1024;
const maxFiles = 64;
const maxEntries = 1024;
const reference = z.string().min(1).max(256)
  .regex(/^(?:\.\/)?[a-z0-9_-][a-z0-9_.-]*(?:\/[a-z0-9_-][a-z0-9_.-]*)*$/i);
const references = z.union([reference.transform(path => [path]), z.array(reference).min(1).max(maxFiles)]);
const namespacePart = /^[a-z0-9_-][a-z0-9_.-]*$/;

export interface ClaudeAgentSource {
  path: string;
  namespace: readonly string[];
  source: string;
}

export async function readClaudeAgentMarkdown(path: string, plugin = false): Promise<string> {
  if (await realpath(path) !== path) throw Error('symbolic-link files are skipped');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxFileBytes || (plugin && info.nlink !== 1)) {
      throw Error('expected a regular Markdown file of at most 32 KiB');
    }
    const buffer = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const after = await file.stat();
    if (size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs ||
        (plugin && after.nlink !== 1) ||
        await realpath(path) !== path) throw Error('Markdown file changed while loading');
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
  } finally {
    await file.close();
  }
}

/** Snapshot Markdown from the activated plugin, preserving the selector's directory namespace. */
export async function readPluginClaudeAgents(root: string, declared: unknown): Promise<ClaudeAgentSource[]> {
  const paths = declared === undefined ? [] : references.parse(declared);
  const base = await realpath(root);
  const sources = new Map<string, ClaudeAgentSource>();
  const directories = new Set<string>();
  let scanned = 0;
  async function add(path: string, namespace: string[]) {
    if (sources.has(path)) return;
    if (sources.size >= maxFiles) throw Error('A Claude plugin may ship at most 64 agent files.');
    const source = await readClaudeAgentMarkdown(path, true);
    sources.set(path, { path, namespace, source });
  }
  async function walk(dir: string, namespace: string[]) {
    if (directories.has(dir)) return;
    if (await realpath(dir) !== dir) throw Error('Claude agent paths cannot use symbolic links.');
    directories.add(dir);
    const entries = await readdir(dir, { withFileTypes: true });
    scanned += entries.length;
    if (scanned > maxEntries) throw Error('Claude agent directory entry limit exceeded.');
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && namespacePart.test(entry.name)) await walk(path, [...namespace, entry.name]);
      else if (entry.isFile() && entry.name.endsWith('.md')) await add(path, namespace);
    }
  }

  const conventional = join(base, 'agents');
  const info = await lstat(conventional).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (info?.isDirectory()) await walk(conventional, []);

  for (const item of paths) {
    const path = join(base, item);
    const info = await lstat(path);
    if (info.isDirectory()) await walk(path, []);
    else if (info.isFile() && basename(path).endsWith('.md')) await add(path, []);
    else throw Error('Declare an agent directory or a regular Markdown file.');
  }
  return [...sources.values()];
}
