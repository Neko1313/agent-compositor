import { realpath } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import picomatch from "picomatch";

export type InstructionExcludes = (path: string) => boolean;

function slash(path: string): string {
  return path.replaceAll("\\", "/");
}

// Accept patterns written through symlinked checkout paths as well as the
// canonical paths used by workspace access.
async function canonicalPattern(pattern: string): Promise<string> {
  let prefix = picomatch.scan(pattern, {nonegate: true}).base;
  if (!isAbsolute(prefix)) return pattern;
  while (true) {
    try {
      const canonical = slash(await realpath(prefix));
      return canonical === prefix ? pattern : canonical + pattern.slice(prefix.length);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return pattern;
      const parent = slash(dirname(prefix));
      if (parent === prefix) return pattern;
      prefix = parent;
    }
  }
}

/** A single matcher shared by startup, references, and native file tools. */
export async function compileInstructionExcludes(patterns?: readonly string[]): Promise<InstructionExcludes | undefined> {
  if (!patterns?.length) return undefined;
  const normalized = patterns.map(slash);
  const aliases = await Promise.all(normalized.map(canonicalPattern));
  const all = new Set([...normalized, ...aliases]);
  const match = picomatch([...all], {dot: true, nonegate: true});
  return path => {
    const absolute = slash(path);
    return all.has(absolute) || match(absolute);
  };
}
