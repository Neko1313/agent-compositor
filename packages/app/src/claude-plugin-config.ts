import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

/** Read host-owned settings outside the layered settings visible to plugins. */
export async function readClaudePluginConfig(home: string): Promise<Readonly<Record<string, unknown>>> {
  const filename = join(home, 'claude-plugin-config.json');
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw Error(`Cannot open Claude plugin configuration at ${filename}.`);
  });
  if (!handle) return {};
  try {
    const info = await handle.stat();
    const limit = 64 * 1024;
    if (!info.isFile() || info.nlink !== 1 || info.size > limit ||
        (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
      throw Error(`Expected a private Claude plugin configuration of at most 64 KiB at ${filename}.`);
    }
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await handle.stat();
    if (length !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
      throw Error(`Claude plugin configuration changed during read at ${filename}.`);
    }
    try {
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected object');
      return value as Record<string, unknown>;
    } catch {
      throw Error(`Invalid Claude plugin configuration at ${filename}.`);
    }
  } finally {
    await handle.close();
  }
}
