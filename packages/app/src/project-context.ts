import { readFile, readdir, realpath, stat, lstat } from "node:fs/promises";
import { join, dirname, extname } from "node:path";
import { confinedPath, projectFiles, WorkspaceAccess, type WorkspaceEntry } from "@agent-compositor/tools";
import type { PathInstructionSection } from "@agent-compositor/core";
import type { InstructionLoad } from "@agent-compositor/events";
import { loadClaudeRules, type ClaudeRule } from "./project-rules.js";
import { expandInstructionImports, type InstructionSource } from "./project-instruction-imports.js";
import type { InstructionExcludes } from "./project-instruction-excludes.js";
import { findProjectInstructionScope, type ProjectInstructionScope } from "./project-instruction-scope.js";

const MAX_CONTEXT = 120_000;
const PREVIEW_BYTES = 16_000;
class ProjectInstructionsError extends Error {}
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
function completeInstructions(parts: string[]): string {
  const text = parts.filter(Boolean).join("\n\n");
  if (bytes(text) > MAX_CONTEXT)
    throw new ProjectInstructionsError(`Project instruction limit exceeded (${MAX_CONTEXT} UTF-8 bytes)`);
  return text;
}
type InstructionAccess = {
  resolve?: (path: string) => Promise<string>;
  authorize?: (path: string) => Promise<void>;
  authorizeImport?: (path: string) => Promise<void>;
  signal?: AbortSignal;
  home?: string;
  triggerPath?: string;
  startup?: "User" | "Project";
  exclude?: InstructionExcludes;
};
type InstructionText = { text: string; sources: InstructionLoad[] };
const instructionNames = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".claude/CLAUDE.md", "CLAUDE.local.md"];
const MAX_REFERENCES = 64;
const IMAGE_BYTES = 10 * 1024 * 1024;
const TOTAL_IMAGE_BYTES = 32 * 1024 * 1024;

async function readInstructionText(path: string, signal?: AbortSignal): Promise<string> {
  const info = await stat(path);
  if (!info.isFile()) throw new ProjectInstructionsError(`Project instruction path must be a regular file: ${path}`);
  if (info.size > MAX_CONTEXT) throw new ProjectInstructionsError(`Project instruction limit exceeded: ${path}`);
  const data = await readFile(path, { signal });
  if (data.length > MAX_CONTEXT) throw new ProjectInstructionsError(`Project instruction limit exceeded: ${path}`);
  const text = data.toString("utf8");
  if (text.includes("\0") || !Buffer.from(text, "utf8").equals(data))
    throw new ProjectInstructionsError(`Project instructions require valid UTF-8 text: ${path}`);
  return text;
}

async function instructionsWithImports(sources: readonly InstructionSource[], boundary: string, access: InstructionAccess): Promise<InstructionText> {
  const loads: InstructionLoad[] = [];
  try {
    const text = await expandInstructionImports(sources, boundary, {
      ...access, authorize: access.authorizeImport ?? access.authorize,
      read: path => readInstructionText(path, access.signal),
      onLoad(source, parentPath) {
        loads.push({
          path: source.path,
          memoryType: access.startup === "User" ? "User" : source.memoryType ?? "Project",
          reason: parentPath ? "include" : access.startup ? "session_start" :
            source.globs ? "path_glob_match" : "nested_traversal",
          ...(source.globs ? {globs: source.globs} : {}),
          ...(access.triggerPath ? {triggerPath: access.triggerPath} : {}),
          ...(parentPath ? {parentPath} : {}),
        });
      },
    }, MAX_CONTEXT);
    return {text, sources: loads};
  } catch (error) {
    access.signal?.throwIfAborted();
    if (error instanceof ProjectInstructionsError) throw error;
    throw new ProjectInstructionsError(`Cannot expand project instructions: ${String(error)}`);
  }
}

async function instructions(dir: string, boundary: string, access: InstructionAccess, importAccess = access): Promise<InstructionText> {
  const sources: InstructionSource[] = [];
  for (const name of instructionNames) {
    access.signal?.throwIfAborted();
    const file = join(dir, name);
    if (access.exclude?.(file)) continue;
    try {
      await lstat(file);
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      throw new ProjectInstructionsError(`Cannot inspect project instructions ${file}: ${String(error)}`);
    }
    try {
      if (access.exclude && access.exclude(await realpath(file))) continue;
      const path = access.resolve ? await access.resolve(file) : await realpath(file);
      if (access.exclude?.(path)) continue;
      await access.authorize?.(path);
      const body = await readInstructionText(path, access.signal);
      if (body.trim()) sources.push({ path, body, text: `# ${name}\n${body}`,
        ...(name === "CLAUDE.local.md" ? {memoryType: "Local"} : {}) });
    } catch (error) {
      access.signal?.throwIfAborted();
      if (error instanceof ProjectInstructionsError) throw error;
      throw new ProjectInstructionsError(`Cannot load project instructions ${file}: ${String(error)}`);
    }
  }
  return instructionsWithImports(sources, boundary, importAccess);
}

async function rulesForDirectory(dir: string, boundary: string, access: InstructionAccess): Promise<ClaudeRule[]> {
  try {
    return await loadClaudeRules(dir, {
      signal: access.signal,
      exclude: access.exclude,
      resolve: async file => {
        const path = await confinedPath(boundary, file);
        return access.resolve ? access.resolve(path) : realpath(path);
      },
      async read(file) {
        try {
          await access.authorize?.(file);
        } catch (error) {
          access.signal?.throwIfAborted();
          // Without permission even the rule's path filter is unavailable.
          return undefined;
        }
        return readInstructionText(file, access.signal);
      },
    });
  } catch (error) {
    access.signal?.throwIfAborted();
    throw new ProjectInstructionsError(`Cannot load rules under ${dir}: ${String(error)}`);
  }
}

function directoriesFor(path: string, boundary: string, directory = false): string[] {
  const directories: string[] = [];
  for (let dir = directory ? path : dirname(path); ; dir = dirname(dir)) {
    directories.push(dir);
    if (dir === boundary || dir === dirname(dir)) break;
  }
  return directories.reverse();
}

type RuleCache = Map<string, Promise<ClaudeRule[]>>;
function cachedRules(cache: RuleCache, dir: string, boundary: string, access: InstructionAccess) {
  const key = JSON.stringify([boundary, dir]);
  let pending = cache.get(key);
  if (!pending) {
    pending = rulesForDirectory(dir, boundary, access).catch(error => {
      cache.delete(key);
      throw error;
    });
    cache.set(key, pending);
  }
  return pending;
}

export async function projectInstructions(root: string, globalRoot?: string,
  options: Pick<InstructionAccess, "home" | "authorizeImport" | "exclude" | "signal"> & {
    scope?: ProjectInstructionScope; onLoads?: (sources: readonly InstructionLoad[]) => void
  } = {},
): Promise<string> {
  const locate = (dir: string) => realpath(dir).catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const sources: InstructionLoad[] = [];
  const load = async (canonical: string | undefined, startup: "User" | "Project", workspace?: string) => {
    if (!canonical) return "";
    const boundary = workspace ?? canonical;
    const access = { resolve: async (file: string) => realpath(await confinedPath(canonical, file)), exclude: options.exclude, signal: options.signal };
    const importAccess = { ...options, startup };
    const direct = await instructions(canonical, boundary, access, importAccess);
    const rules = await rulesForDirectory(canonical, canonical, access);
    const unconditional = await instructionsWithImports(rules.filter(rule => !rule.matches), boundary, importAccess);
    sources.push(...direct.sources, ...unconditional.sources);
    return completeInstructions([direct.text, unconditional.text]);
  };
  const primary = await locate(root);
  const scope = options.scope ?? (primary ? await findProjectInstructionScope(primary) : undefined);
  const parts = [globalRoot ? await load(await locate(globalRoot), "User") : ""];
  if (scope) for (const dir of scope.startupDirectories) parts.push(await load(await locate(dir), "Project", scope.root));
  const text = completeInstructions(parts);
  options.onLoads?.(sources);
  return text;
}

const nativeRuleCaches = new WeakMap<ReadonlySet<string>, RuleCache>();

function currentInstructionScope(scope: ProjectInstructionScope | undefined, workspace: WorkspaceAccess | undefined) {
  return scope?.cwd === workspace?.root ? scope : undefined;
}

function scopedInstructionText(dir: string, body: string): string {
  return body ? `Project instructions for ${JSON.stringify(dir)}\n${body}` : "";
}

/** Resolve directory-local instructions in the calling agent's workspace. */
export async function prepareProjectPathInstructions(
  projectScope: ProjectInstructionScope,
  input: { path: string; workspace: WorkspaceAccess; seen: ReadonlySet<string>; signal: AbortSignal;
    authorize: (path: string) => Promise<void>; exclude?: InstructionExcludes },
): Promise<PathInstructionSection[]> {
  const granted = input.workspace.rootFor(input.path);
  if (!granted) return [];
  const scope = currentInstructionScope(projectScope, input.workspace);
  const boundary = scope && granted === scope.cwd ? scope.root : granted;
  const access = { resolve: boundary === granted ? (file: string) => input.workspace.resolve(file)
      : async (file: string) => realpath(await confinedPath(boundary, file)),
    authorize: input.authorize, signal: input.signal,
    home: input.workspace.home, triggerPath: input.path, exclude: input.exclude };
  const cache = nativeRuleCaches.get(input.seen) ?? new Map();
  nativeRuleCaches.set(input.seen, cache);
  const sections = [];
  for (const dir of directoriesFor(input.path, boundary)) {
    const loadedAtStartup = scope?.startupDirectories.has(dir);
    if (!loadedAtStartup) {
      const loaded = input.seen.has(dir) ? undefined : await instructions(dir, boundary, access);
      sections.push({ id: dir, text: scopedInstructionText(dir, loaded?.text ?? ""), sources: loaded?.sources });
    }
    for (const rule of await cachedRules(cache, dir, boundary, access)) {
      if (!(rule.matches ? rule.matches(input.path) : !loadedAtStartup)) continue;
      const loaded = input.seen.has(rule.id) ? undefined : await instructionsWithImports([rule], boundary, access);
      sections.push({ id: rule.id, text: scopedInstructionText(dir, loaded?.text ?? ""), sources: loaded?.sources });
    }
  }
  completeInstructions(sections.map(section => section.text));
  return sections;
}

/** Select a prefix without splitting a Unicode code point or its UTF-8 encoding. */
function prefix(text: string, budget: number): string {
  let end = 0, used = 0;
  for (const point of text) {
    const size = bytes(point);
    if (used + size > budget) break;
    used += size; end += point.length;
  }
  return text.slice(0, end);
}
type Preview = { kind: "file"; path: string; content: string }
  | { kind: "directory"; header: string; files: string[]; truncated: boolean }
  | { kind: "notice"; text: string };
function renderPreview(record: Preview, budget: number): string | undefined {
  if (record.kind === "notice") return bytes(record.text) <= budget ? record.text : undefined;
  if (record.kind === "file") {
    const head = `<file path=${JSON.stringify(record.path)}>\n`, tail = "\n</file>";
    if (bytes(head) + bytes(record.content) + bytes(tail) <= budget) return head + record.content + tail;
    const marker = `\n[Preview truncated. Native read arguments: ${JSON.stringify({ path: record.path })}]`;
    const available = budget - bytes(head + marker + tail);
    return available < 0 ? undefined : head + prefix(record.content, available) + marker + tail;
  }
  const listing = [record.header, ...record.files];
  if (record.truncated) listing.push("[Listing truncated at 200 files]");
  const complete = listing.join("\n");
  if (bytes(complete) <= budget) return complete;
  const marker = "[Listing preview truncated]";
  let available = budget - bytes(record.header + "\n" + marker);
  if (available < 0) return;
  const lines = [record.header];
  for (const file of record.files) {
    const size = bytes(file) + 1;
    if (size > available) break;
    lines.push(file);
    available -= size;
  }
  return [...lines, marker].join("\n");
}

export async function expandReferences(
  root: string,
  text: string,
  options: {
    workspace?: WorkspaceAccess; attach?: (path: string) => Promise<WorkspaceEntry>;
    authorize?: (path: string) => Promise<void>; signal?: AbortSignal;
    authorizeInstructions?: (path: string) => Promise<void>;
    /** Return discovered instructions as host context instead of inline previews. */
    separateInstructions?: { scope?: ProjectInstructionScope };
    omitProjectInstructions?: boolean;
    excludeInstructions?: InstructionExcludes;
    /** Text preview budget, excluding the submitted prompt and complete instructions. */
    maxBytes?: number;
  } = {}
): Promise<{ text: string; images: { mimeType: string; data: string }[]; pathInstructions?: PathInstructionSection[] }> {
  options.signal?.throwIfAborted();
  const budget = options.maxBytes ?? PREVIEW_BYTES;
  if (!Number.isSafeInteger(budget) || budget < 256 || budget > MAX_CONTEXT)
    throw new Error(`Reference preview maxBytes must be an integer between 256 and ${MAX_CONTEXT}`);
  const images: { mimeType: string; data: string }[] = [];
  if (text.length >= MAX_CONTEXT) return { text, images };
  const records: Preview[] = [], loaded = new Set<string>(), rules: PathInstructionSection[] = [];
  const ruleCache: RuleCache = new Map();
  const resolvePath = (name: string) => options.workspace
    ? options.workspace.resolve(name)
    : confinedPath(root, name).then(path => realpath(path));
  let totalImageBytes = 0, referenceCount = 0, deferred = false;
  async function addInstructions(path: string, directory: boolean) {
    const granted = options.workspace ? options.workspace.rootFor(path) : await realpath(root);
    if (!granted) return; // A single external file grant does not include its parent.
    const scope = currentInstructionScope(options.separateInstructions?.scope, options.workspace);
    const boundary = scope && granted === scope.cwd ? scope.root : granted;
    const access = { resolve: boundary === granted ? resolvePath : async (file: string) => realpath(await confinedPath(boundary, file)),
      authorize: options.authorizeInstructions ?? options.authorize, signal: options.signal,
      home: options.workspace?.home, triggerPath: path, exclude: options.excludeInstructions };
    for (const dir of directoriesFor(path, boundary, directory)) {
      const loadedAtStartup = scope?.startupDirectories.has(dir);
      const append = (id: string, {text, sources}: InstructionText) => {
        loaded.add(id);
        if (text) rules.push({ id, text: options.separateInstructions ? scopedInstructionText(dir, text) : text, sources });
      };
      if (!loadedAtStartup && !loaded.has(dir)) {
        const value = await instructions(dir, boundary, access);
        append(dir, value);
      }
      for (const rule of await cachedRules(ruleCache, dir, boundary, access)) {
        if (loaded.has(rule.id) || !(rule.matches ? rule.matches(path, directory) : !loadedAtStartup)) continue;
        append(rule.id, await instructionsWithImports([rule], boundary, access));
      }
      completeInstructions(rules.map(rule => rule.text));
    }
  }
  for (const match of text.matchAll(/(?:^|\s)@(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s"']+))/g)) {
    if (referenceCount >= MAX_REFERENCES) { deferred = true; break; }
    referenceCount++;
    let name = match[2] ?? match[3];
    if (match[1] !== undefined) {
      try { name = JSON.parse('"' + match[1] + '"'); }
      catch { records.push({ kind: "notice", text: "Invalid quoted reference" }); continue; }
    }
    if (!name) continue;
    try {
      options.signal?.throwIfAborted();
      await options.attach?.(name);
      options.signal?.throwIfAborted();
      const path = await resolvePath(name);
      const info = await stat(path);
      await options.authorize?.(path);
      options.signal?.throwIfAborted();
      if (!options.omitProjectInstructions) await addInstructions(path, info.isDirectory());
      if (info.isDirectory()) {
        const all = await projectFiles(path, 201);
        records.push({ kind: "directory", header: `Directory @${name} (absolute path ${JSON.stringify(path)}):`, files: all.slice(0, 200), truncated: all.length > 200 });
        continue;
      }
      const mime = ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" } as Record<string, string>)[extname(path).toLowerCase()];
      if (mime) {
        if (!info.isFile() || info.size > IMAGE_BYTES) throw new Error("Image exceeds 10MB or is not a file");
        if (totalImageBytes + info.size > TOTAL_IMAGE_BYTES) throw new Error("Attached images exceed 32 MiB combined");
        const data = await readFile(path, { signal: options.signal });
        if (data.length > IMAGE_BYTES) throw new Error("Image exceeds 10MB");
        if (totalImageBytes + data.length > TOTAL_IMAGE_BYTES) throw new Error("Attached images exceed 32 MiB combined");
        totalImageBytes += data.length;
        images.push({ mimeType: mime, data: data.toString("base64") });
        records.push({ kind: "notice", text: `Attached image @${name}` });
        continue;
      }
      if (info.size > MAX_CONTEXT || !info.isFile()) throw new Error(`File exceeds ${MAX_CONTEXT} bytes`);
      const data = await readFile(path, { signal: options.signal }), content = data.toString("utf8");
      if (data.length > MAX_CONTEXT) throw new Error(`File exceeds ${MAX_CONTEXT} bytes`);
      if (content.includes("\0") || !Buffer.from(content, "utf8").equals(data)) throw new Error("Binary file: expected valid UTF-8 text");
      records.push({ kind: "file", path, content });
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof ProjectInstructionsError) throw error;
      records.push({ kind: "notice", text: `Reference @${name}: ${String(error)}` });
    }
  }
  options.signal?.throwIfAborted();
  const footer = "\n[Some reference previews omitted by the byte budget. Read explicit paths with tools.]";
  const limitNotice = deferred ? "\n[Only the first 64 references were processed. Submit the remaining paths separately.]" : "";
  function render(available: number) {
    const parts: string[] = [];
    let omitted = false;
    for (const [index, record] of records.entries()) {
      const share = Math.floor(available / (records.length - index)) - 1;
      const preview = renderPreview(record, share);
      if (preview === undefined) { omitted = true; continue; }
      parts.push("\n" + preview);
      available -= 1 + bytes(preview);
    }
    return { text: parts.join(""), omitted };
  }
  const available = budget - bytes(limitNotice);
  const firstPass = render(available);
  const previews = firstPass.omitted ? render(available - bytes(footer)).text + footer : firstPass.text;
  if (options.separateInstructions) return { text: text + previews + limitNotice, images, pathInstructions: rules };
  const instructionText = completeInstructions(rules.map(rule => rule.text));
  return { text: text + (instructionText ? "\n" + instructionText : "") + previews + limitNotice, images };
}

/** A partial user-authored reference in the editor, including quoted paths. */
export function activeReference(text:string,cursor=text.length):{prefix:string;start:number;end:number}|undefined {
  const match=/(?:^|\s)@(?:"((?:\\.|[^"\\])*)"?|'([^']*)'?|([^\s"']*))$/.exec(text.slice(0,cursor));
  if(!match)return;
  let prefix=match[1]??match[2]??match[3]??'';
  if(match[1]!==undefined)try{prefix=JSON.parse('"'+prefix+'"');}catch{return;}
  const quote=match[1]!==undefined?'"':match[2]!==undefined?"'":undefined;
  return{prefix,start:match.index+match[0].indexOf('@'),end:cursor+(quote&&text[cursor]===quote?1:0)};
}
/** Completion is a UI read; browsing a prefix does not grant agent tool access. */
export async function referenceFiles(workspace:WorkspaceAccess,prefix=''):Promise<string[]> {
  const normalized=prefix.replaceAll('\\','/');
  if(!normalized.includes('/')&&!normalized.startsWith('~')){
    return [...await projectFiles(workspace.root,2000),...workspace.list().filter(entry=>entry.path!==workspace.root).map(entry=>entry.path+(entry.kind==='directory'?'/':''))].filter(value=>value.startsWith(prefix)).slice(0,200);
  }
  const slash=normalized.lastIndexOf('/'),base=slash<0?(normalized==='~'?'~/':''):normalized.slice(0,slash+1);
  const path=workspace.expand(base||'.'),needle=slash<0?normalized:normalized.slice(slash+1);
  try{return(await readdir(path,{withFileTypes:true})).filter(entry=>entry.name.startsWith(needle)).sort((a,b)=>Number(b.isDirectory())-Number(a.isDirectory())||a.name.localeCompare(b.name)).slice(0,200).map(entry=>base+entry.name+(entry.isDirectory()?'/':''));}
  catch(error){if(['ENOENT','ENOTDIR','EACCES'].includes((error as NodeJS.ErrnoException).code??''))return[];throw error;}
}
