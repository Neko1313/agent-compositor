import { open, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface ProjectInstructionScope {
  cwd: string;
  root: string;
  startupDirectories: ReadonlySet<string>;
}

async function hasGitMarker(dir: string): Promise<boolean> {
  const marker = join(dir, ".git");
  try {
    const info = await stat(marker);
    if (info.isDirectory()) return true;
    if (!info.isFile()) return false;
    const handle = await open(marker, "r");
    try {
      const header = Buffer.alloc(8);
      await handle.read(header, 0, header.length, 0);
      return header.toString("utf8") === "gitdir: ";
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

/** Locate a checkout boundary without changing the workspace selected by the host. */
export async function findProjectInstructionScope(cwd: string): Promise<ProjectInstructionScope> {
  const canonical = await realpath(cwd);
  const parents: string[] = [];
  for (let dir = canonical; ; dir = dirname(dir)) {
    parents.push(dir);
    if (await hasGitMarker(dir)) {
      return {cwd: canonical, root: dir, startupDirectories: new Set([...parents.reverse(), join(canonical, ".agent-compositor")])};
    }
    if (dir === dirname(dir)) break;
  }
  return {cwd: canonical, root: canonical, startupDirectories: new Set([canonical, join(canonical, ".agent-compositor")])};
}
