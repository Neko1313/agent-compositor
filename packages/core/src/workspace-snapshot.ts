import { constants } from 'node:fs';
import { lstat, open, readlink, realpath } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';

class SnapshotError extends Error {}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return right.isFile() && right.nlink === 1n && left.ino !== 0n &&
    left.dev === right.dev && left.ino === right.ino;
}

/** Read only the verified descriptor for the canonical, policy-authorized path. */
export async function readWorkspaceSnapshot(path: string, maxBytes: number, signal: AbortSignal) {
  const changed = 'The workspace file changed during snapshot.';
  try {
    signal.throwIfAborted();
    const expected = await lstat(path, { bigint: true });
    if (!sameFile(expected, expected)) throw new SnapshotError('A workspace snapshot requires a regular file with one link.');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await file.stat({ bigint: true });
      if (!sameFile(expected, opened)) throw new SnapshotError(changed);
      const matchesPath = async () => {
        const descriptorPath = process.platform === 'linux'
          ? await readlink(`/proc/self/fd/${file.fd}`).catch(() => undefined)
          : undefined;
        if (descriptorPath !== undefined && descriptorPath !== path) return false;
        return await realpath(path) === path && sameFile(opened, await lstat(path, { bigint: true }));
      };
      if (!await matchesPath()) throw new SnapshotError(changed);
      if (opened.size > BigInt(maxBytes)) throw new SnapshotError('The workspace file exceeds the snapshot byte limit.');
      const buffer = Buffer.alloc(Number(opened.size) + 1);
      let length = 0;
      while (length < buffer.length) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (BigInt(length) !== opened.size || !sameFile(opened, after) || after.size !== opened.size ||
          after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs || !await matchesPath()) {
        throw new SnapshotError(changed);
      }
      signal.throwIfAborted();
      const raw = buffer.subarray(0, length);
      const content = raw.toString('utf8');
      if (raw.includes(0) || !Buffer.from(content).equals(raw)) {
        throw new SnapshotError('The workspace file is not valid UTF-8 text.');
      }
      return { value: content };
    } finally {
      await file.close();
    }
  } catch (error) {
    signal.throwIfAborted();
    return { deny: error instanceof SnapshotError ? error.message : 'Unable to read the workspace file snapshot.' };
  }
}
