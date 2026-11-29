import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { storagePaths } from '@agent-compositor/config';
import type { SubagentMemory, SubagentMemoryScope } from '@agent-compositor/core';
import { subagentTypeNameSchema } from '@agent-compositor/events';
import { findProjectInstructionScope } from './project-instruction-scope.js';

const notePattern = /^\d{13}-[a-f0-9-]{36}\.md$/;
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

async function confinedDirectory(anchor: string, parts: readonly string[], create: boolean): Promise<string | undefined> {
  let directory = await realpath(anchor);
  for (const part of parts) {
    directory = join(directory, part);
    if (create) await mkdir(directory, {mode: 0o700}).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    const info = await lstat(directory).catch(error => { if (!absent(error)) throw error; });
    if (!info) return;
    if (!info.isDirectory() || await realpath(directory) !== directory) throw Error('Unsafe role memory directory');
  }
  return directory;
}

async function readMarkdown(file: string, limit: number, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    .catch(error => { if (!absent(error)) throw error; });
  if (!handle) return '';
  try {
    if (!(await handle.stat()).isFile() || await realpath(file) !== file) throw Error('Unsafe role memory file');
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      signal.throwIfAborted();
      const {bytesRead} = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const text = buffer.subarray(0, Math.min(length, limit)).toString('utf8').trim();
    return length > limit ? text + '\n[Memory file preview truncated.]' : text;
  } finally { await handle.close(); }
}

/** Resolve memory relative to the owning application, including for Git worktree workers. */
export function createRoleMemory(cwd: string, env: NodeJS.ProcessEnv) {
  let project: ReturnType<typeof findProjectInstructionScope> | undefined;
  return async ({agentType, scope, signal}: {agentType: string; scope: SubagentMemoryScope; signal: AbortSignal}): Promise<SubagentMemory> => {
    const role = subagentTypeNameSchema.parse(agentType);
    const name = role.includes(':') ? 'plugin-' + createHash('sha256').update(role).digest('hex') : role;
    const root = scope === 'user' ? undefined : (await (project ??= findProjectInstructionScope(cwd))).root;
    signal.throwIfAborted();
    const paths = storagePaths(root ?? cwd, env);
    const home = env.HOME ?? env.USERPROFILE ?? homedir();
    const anchor = scope === 'project' ? root! : scope === 'local' || env.AGENT_HOME ? paths.home : home;
    const parts = scope === 'project' ? ['.claude', 'agent-memory', name]
      : scope === 'local' ? ['projects', paths.id, 'agent-memory-local', name]
      : [...(env.AGENT_HOME ? [] : ['.claude']), 'agent-memory', name];
    return {
      async read(signal) {
        signal.throwIfAborted();
        const directory = await confinedDirectory(anchor, parts, false);
        if (!directory) return '';
        const base = await readMarkdown(join(directory, 'MEMORY.md'), 8000, signal);
        const notesDirectory = await confinedDirectory(anchor, [...parts, 'notes'], false);
        const latest = notesDirectory ? (await readdir(notesDirectory)).filter(name => notePattern.test(name)).sort().reverse().slice(0, 32) : [];
        const notes: string[] = [];
        let remaining = 24_000 - Buffer.byteLength(base, 'utf8');
        for (const file of latest) {
          const note = await readMarkdown(join(notesDirectory!, file), 4097, signal);
          if (!note) continue;
          remaining -= Buffer.byteLength(note, 'utf8') + 4;
          if (remaining < 0) break;
          notes.push(note);
        }
        return [base, ...notes.map(note => '- ' + note)].filter(Boolean).join('\n\n');
      },
      async append(note, signal) {
        signal.throwIfAborted();
        const directory = (await confinedDirectory(anchor, [...parts, 'notes'], true))!;
        const id = `${String(Date.now()).padStart(13, '0')}-${randomUUID()}`;
        const temporary = join(directory, `.${id}.tmp`);
        try {
          await writeFile(temporary, note + '\n', {mode: 0o600, flag: 'wx', signal});
          signal.throwIfAborted();
          if (await realpath(directory) !== directory) throw Error('Unsafe role memory directory');
          await rename(temporary, join(directory, `${id}.md`));
        } finally { await rm(temporary, {force: true}); }
      },
    };
  };
}
