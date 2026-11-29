import { readdir, lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import ignore from "ignore";
import { JSON_SCHEMA, load } from "js-yaml";
import type { InstructionSource } from "./project-instruction-imports.js";
import type { InstructionExcludes } from "./project-instruction-excludes.js";

const MAX_ENTRIES = 4096;
const MAX_PATTERNS = 256;
const MAX_PATTERN_LENGTH = 2048;
const MAX_RULE_BYTES = 4 * 1024 * 1024;

export interface ClaudeRule extends InstructionSource {
  id: string;
  matches?: (path: string, directory?: boolean) => boolean;
}

function parsePaths(value: unknown): string[] {
  if (value == null) return [];
  const values = Array.isArray(value) ? value : [value];
  const pending: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") throw Error("Rule paths must be a string or a list of strings");
    let start = 0, depth = 0;
    for (let index = 0; index < value.length; index++) {
      const char = value[index];
      if (char === "{") depth++;
      if (char === "}") depth--;
      if (char !== "," || depth !== 0) continue;
      pending.push(value.slice(start, index).trim());
      start = index + 1;
    }
    pending.push(value.slice(start).trim());
  }
  const patterns: string[] = [];
  pending.reverse();
  while (pending.length) {
    if (pending.length + patterns.length > MAX_PATTERNS) throw Error("Rule path pattern limit exceeded");
    const pattern = pending.pop()!;
    if (!pattern) continue;
    if (pattern.length > MAX_PATTERN_LENGTH) throw Error("Rule path pattern length limit exceeded");
    const group = /\{([^{}]*,[^{}]*)\}/.exec(pattern);
    if (!group) {
      // Include the directory itself for positive scopes. Keep a negative
      // subtree filter intact so it also excludes matching files beneath it.
      patterns.push(!pattern.startsWith("!") && pattern.endsWith("/**") && pattern.length > 3
        ? pattern.slice(0, -3) : pattern);
      continue;
    }
    for (const option of group[1].split(",").reverse()) {
      pending.push(pattern.slice(0, group.index) + option.trim() + pattern.slice(group.index + group[0].length));
    }
  }
  return patterns.every(pattern => pattern === "**") ? [] : patterns;
}

function parseRule(root: string, file: string, path: string, markdown: string): ClaudeRule {
  const start = /^\uFEFF?---[ \t]*\r?\n/.exec(markdown);
  let body = markdown;
  let patterns: string[] = [];
  if (start) {
    const rest = markdown.slice(start[0].length);
    const end = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
    if (!end) throw Error("Rule frontmatter has no closing delimiter");
    const metadata = load(rest.slice(0, end.index), { schema: JSON_SCHEMA });
    if (metadata !== undefined && metadata !== null && (typeof metadata !== "object" || Array.isArray(metadata)))
      throw Error("Rule frontmatter must be a mapping");
    patterns = parsePaths((metadata as { paths?: unknown } | undefined)?.paths);
    body = rest.slice(end.index + end[0].length);
  }
  const title = relative(root, file).split(sep).join("/");
  const text = body.trim() ? [`# ${title}`, patterns.length ? `Applies to project paths: ${JSON.stringify(patterns)}` : "", body]
    .filter(Boolean).join("\n") : "";
  const rule = { id: `rule:${path}`, path, body, text, ...(patterns.length ? {globs: patterns} : {}) };
  if (!patterns.length) return rule;
  const matcher = ignore().add(patterns);
  return {
    ...rule,
    matches(path, directory) {
      const against = relative(root, path).split(sep).join("/");
      return !!against && against !== ".." && !against.startsWith("../") && !isAbsolute(against)
        && matcher.ignores(against + (directory ? "/" : ""));
    },
  };
}

/** Recursively read Markdown from one rules directory in deterministic order. */
export async function loadClaudeRules(root: string, access: {
  resolve: (path: string) => Promise<string>;
  read: (file: string) => Promise<string | undefined>;
  signal?: AbortSignal;
  exclude?: InstructionExcludes;
}): Promise<ClaudeRule[]> {
  const directory = join(root, ".claude", "rules");
  const rules: ClaudeRule[] = [];
  let scanned = 0, bytes = 0;
  async function walk(dir: string): Promise<void> {
    access.signal?.throwIfAborted();
    if (access.exclude?.(dir) || (access.exclude && access.exclude(await realpath(dir)))) return;
    const canonical = await access.resolve(dir);
    if (access.exclude?.(canonical)) return;
    const entries = await readdir(canonical, { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    scanned += entries.length;
    if (scanned > MAX_ENTRIES) throw Error(`Rule directory entry limit exceeded (${MAX_ENTRIES})`);
    for (const entry of entries) {
      const file = join(dir, entry.name);
      if (access.exclude?.(file)) continue;
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile() && entry.name.endsWith(".md")) {
        access.signal?.throwIfAborted();
        try {
          if (access.exclude && access.exclude(await realpath(file))) continue;
          const path = await access.resolve(file);
          if (access.exclude?.(path)) continue;
          const text = await access.read(path);
          if (text !== undefined) {
            bytes += Buffer.byteLength(text, "utf8");
            if (bytes > MAX_RULE_BYTES) throw Error("Rule source limit exceeded (4 MiB)");
            rules.push(parseRule(root, file, path, text));
          }
        } catch (error) {
          access.signal?.throwIfAborted();
          throw Error(`Cannot load Claude rule ${file}: ${String(error)}`);
        }
      }
    }
  }
  try {
    if (access.exclude?.(directory)) return [];
    const info = await lstat(directory);
    if (!info.isDirectory() && !info.isSymbolicLink()) return [];
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw error;
  }
  await walk(directory);
  return rules;
}
