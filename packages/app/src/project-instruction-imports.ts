import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { marked } from "marked";
import type { InstructionLoad } from "@agent-compositor/events";
import type { InstructionExcludes } from "./project-instruction-excludes.js";

const MAX_IMPORT_DEPTH = 5;
const MAX_IMPORT_FILES = 64;

export interface InstructionSource {
  path: string;
  body: string;
  text: string;
  memoryType?: InstructionLoad["memoryType"];
  globs?: string[];
}

interface ImportAccess {
  home?: string;
  exclude?: InstructionExcludes;
  signal?: AbortSignal;
  resolve?: (path: string) => Promise<string>;
  authorize?: (path: string) => Promise<void>;
  read: (path: string) => Promise<string>;
  onLoad: (source: InstructionSource, parentPath?: string) => void;
}

function references(body: string): string[] {
  if (!body.includes("@")) return [];
  const found = new Set<string>();
  marked.walkTokens(marked.lexer(body, { gfm: false }), token => {
    if (token.type !== "text" || ("tokens" in token && token.tokens?.length)) return;
    for (const match of token.text.matchAll(/(?:^|\s)@(?:"((?:\\.|[^"\\])*)"|'([^']*)'|((?:[^\s\\]|\\ )+))/g)) {
      let path = match[2] ?? match[3]?.split("#", 1)[0]?.replaceAll("\\ ", " ");
      if (match[1] !== undefined) {
        try { path = JSON.parse('"' + match[1] + '"'); }
        catch { continue; }
      }
      if (path && !/^[#@%^&*()]|[\u0000-\u001f]/.test(path)) found.add(path);
    }
  });
  return [...found];
}

function isInside(boundary: string, path: string): boolean {
  const inside = relative(boundary, path);
  return inside !== ".." && !inside.startsWith(".." + sep) && !isAbsolute(inside);
}

/** Collect a bounded, permission-checked import graph for one instruction scope. */
export async function expandInstructionImports(
  sources: readonly InstructionSource[],
  boundary: string,
  access: ImportAccess,
  byteLimit: number,
): Promise<string> {
  const visited = new Set<string>();
  const attempted = new Set<string>();
  const parts: string[] = [];
  let bytes = 0;

  async function visit(source: InstructionSource, depth: number, parentPath?: string): Promise<void> {
    access.signal?.throwIfAborted();
    if (!source.text || visited.has(source.path)) return;
    visited.add(source.path);
    bytes += Buffer.byteLength(source.text, "utf8") + (parts.length ? 2 : 0);
    if (bytes > byteLimit) throw Error(`Project instruction limit exceeded (${byteLimit} UTF-8 bytes)`);
    parts.push(source.text);
    access.onLoad(source, parentPath);
    if (depth >= MAX_IMPORT_DEPTH) return;

    for (const name of references(source.body)) {
      access.signal?.throwIfAborted();
      if (name.startsWith("~/") && !access.home) continue;
      const requested = name.startsWith("~/")
        ? resolve(access.home!, name.slice(2)) : resolve(dirname(source.path), name);
      if (!isInside(boundary, requested) || access.exclude?.(requested) || attempted.has(requested) || visited.has(requested)) continue;
      attempted.add(requested);
      if (attempted.size > MAX_IMPORT_FILES) throw Error(`Project instruction import limit exceeded (${MAX_IMPORT_FILES} paths)`);

      let path: string;
      try {
        path = await realpath(requested);
      } catch (error) {
        if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
        throw error;
      }
      if (!isInside(boundary, path) || access.exclude?.(path) || visited.has(path)) continue;
      if (access.resolve) path = await access.resolve(path);
      if (!isInside(boundary, path) || access.exclude?.(path) || visited.has(path)) continue;
      try {
        await access.authorize?.(path);
      } catch {
        access.signal?.throwIfAborted();
        continue;
      }
      access.signal?.throwIfAborted();
      if (!(await stat(path)).isFile()) continue;
      const body = await access.read(path);
      const label = JSON.stringify(relative(boundary, path).split(sep).join("/"));
      await visit({ path, body, memoryType: source.memoryType,
        text: body.trim() ? `# Imported instructions from ${label}\n${body}` : "" }, depth + 1, source.path);
    }
  }

  for (const source of sources) await visit(source, 0);
  return parts.join("\n\n");
}
