import * as fs from "node:fs/promises";
import * as path from "node:path";
import { StringDecoder } from 'node:string_decoder';

const HEADER_BYTES = 64 * 1024;
const DESCRIPTION_CHARS = 1536;
const DEFAULT_INDEX_CHARS = 8192;
const indexHeading = 'Available skills (load with the skills tool):';
const searchHint = 'Use skills with query to find more skills or longer descriptions.';

/** Compact descriptor — safe to show the model in a system prompt. */
export interface SkillSummary {
  name: string;
  description: string;
  /** where the full body lives */
  location: string;
  /** which source tier provided it */
  source: string;
  /** Available to explicit user operations only. */
  manualOnly?: true;
}

/** Full body, loaded on demand (progressive disclosure). */
export interface SkillDetail extends SkillSummary {
  /** raw markdown after frontmatter */
  body: string;
  /** optional frontmatter fields (allowed-tools, license, metadata…) */
  frontmatter: Record<string, string>;
}

export interface SkillRegistryConfig {
  /**
   * Directories to scan, in priority order. Each may contain
   * `<skill-name>/SKILL.md` entries (or loose `*.md` files).
   * Earlier sources shadow later ones by name (workspace wins).
   */
  sources: { name: string; dir: string; boundary?: string; transformBody?: (body: string) => string }[];
}

/**
 * Skill registry. Discovery reads a bounded prefix for frontmatter.
 * full bodies stay on disk until load() asks for them, mirroring the
 * progressive-disclosure pattern: the model sees a compact index, and
 * pulling a full skill is an explicit, observable action.
 */
export class SkillRegistry {
  constructor(private config: SkillRegistryConfig) {}

  /** Scan all sources; returns compact summaries, first-source-wins by name. */
  async list(signal?: AbortSignal): Promise<SkillSummary[]> {
    const found = new Map<string, SkillSummary>();
    for (const source of this.config.sources) {
      for await (const file of this.skillFiles(source, signal)) {
        const skill = await this.readSkill(file, source, signal);
        if (skill && !found.has(skill.name)) found.set(skill.name, skill);
      }
    }
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Load the full body; throws if the skill does not exist anywhere. */
  async load(name: string, signal?: AbortSignal): Promise<SkillDetail> {
    for (const source of this.config.sources) {
      for await (const file of this.skillFiles(source, signal)) {
        const match = await this.readSkill(file, source, signal, name);
        if (match && 'body' in match) return match;
      }
    }
    throw new Error(`skill not found: ${name}`);
  }

  /** Keyword scoring over name+description; poor-man's retrieval. */
  async search(query: string, limit = 5, signal?: AbortSignal, modelOnly = false): Promise<SkillSummary[]> {
    const terms = tokenize(query);
    const all = (await this.list(signal)).filter(skill => !modelOnly || !skill.manualOnly);
    const scored = all
      .map((s) => {
        const hay = tokenize(`${s.name} ${s.description}`);
        let score = 0;
        for (const t of terms) {
          if (hay.includes(t)) score += s.name.toLowerCase().includes(t) ? 3 : 1;
        }
        return { s, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.s.name.localeCompare(b.s.name));
    return scored.slice(0, limit).map((x) => x.s);
  }

  /** Render the compact index for system-prompt injection. */
  async renderIndex(signal?: AbortSignal, maxCharacters = DEFAULT_INDEX_CHARS): Promise<string> {
    const all = (await this.list(signal)).filter(skill => !skill.manualOnly);
    if (all.length === 0) return "";
    const entries = all.map(({name, description}) => ({ name: `- ${name}`, description: oneLine(description) }));
    const lines = entries.map(({name, description}) => `${name}: ${clipText(description, DESCRIPTION_CHARS)}`);
    const fullLength = lines.reduce((length, line) => length + 1 + line.length, indexHeading.length);
    if (fullLength <= maxCharacters && entries.every(({description}) => description.length <= DESCRIPTION_CHARS)) {
      return [indexHeading, ...lines].join('\n');
    }

    const heading = `${indexHeading}\n${searchHint}`;
    if (heading.length >= maxCharacters) return clipText(searchHint, maxCharacters);
    let remaining = maxCharacters - heading.length;
    const visible = entries.filter(entry => {
      const cost = entry.name.length + 1;
      if (cost > remaining) return false;
      remaining -= cost;
      return true;
    });
    const compact = visible.map(({name, description}, index) => {
      const share = Math.floor(remaining / (visible.length - index));
      if (share <= 2) return name;
      const shortened = clipText(description, Math.min(DESCRIPTION_CHARS, share - 2));
      remaining -= shortened.length + 2;
      return `${name}: ${shortened}`;
    });
    return [heading, ...compact].join('\n');
  }

  private async *skillFiles(source: SkillRegistryConfig['sources'][number], signal?: AbortSignal) {
    signal?.throwIfAborted();
    let entries: string[] = [];
    try {
      entries = await fs.readdir(source.dir);
    } catch {
      signal?.throwIfAborted();
      return;
    }
    for (const entry of entries.sort()) {
      signal?.throwIfAborted();
      const full = path.join(source.dir, entry);
      const stat = await fs.stat(full).catch(() => undefined);
      if (!stat) continue;
      if (stat.isDirectory()) yield path.join(full, "SKILL.md");
      else if (entry.endsWith(".md")) yield full;
    }
  }

  private async readSkill(
    file: string, source: SkillRegistryConfig['sources'][number], signal?: AbortSignal, name?: string,
  ): Promise<SkillSummary | SkillDetail | undefined> {
    let handle: fs.FileHandle | undefined;
    try {
      const canonical = source.boundary ? await fs.realpath(file) : file;
      if (source.boundary) {
        const relative = path.relative(source.boundary, canonical);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return;
      }
      if (!(await fs.stat(canonical)).isFile()) return;
      handle = await fs.open(canonical, 'r');
      if (!(await handle.stat()).isFile()) return;
      const { frontmatter } = splitFrontmatter(await readHeader(handle, signal));
      const summary = skillSummary(frontmatter, file, source.name);
      if (name === undefined || summary?.name !== name) return name === undefined ? summary : undefined;
      const { frontmatter: loaded, body } = splitFrontmatter(await handle.readFile({encoding: 'utf8', signal}));
      const current = skillSummary(loaded, file, source.name);
      if (current?.name === name) {
        return { ...current, body: (source.transformBody?.(body) ?? body).trim(), frontmatter: loaded };
      }
    } catch {
      signal?.throwIfAborted();
    } finally {
      await handle?.close();
    }
  }
}

function skillSummary(frontmatter: Record<string, string>, file: string, source: string): SkillSummary | undefined {
  const name = frontmatter.name ?? path.basename(path.dirname(file));
  if (!frontmatter.description) return;
  return { name, description: frontmatter.description, location: file, source,
    ...(isManualSkill(frontmatter) ? { manualOnly: true } : {}) };
}

export function isManualSkill(frontmatter: Record<string, unknown> | undefined): boolean {
  const value = frontmatter?.['disable-model-invocation'];
  return value === true || (typeof value === 'string' && /^(?:true|'true'|"true")$/i.test(value.trim()));
}

function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
}

export function skillDescription(text: string): string {
  return clipText(oneLine(text), DESCRIPTION_CHARS);
}

function clipText(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  return text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';
}

async function readHeader(file: fs.FileHandle, signal?: AbortSignal): Promise<string> {
  const buffer = Buffer.allocUnsafe(4096);
  const decoder = new StringDecoder('utf8');
  let length = 0, text = '';
  while (length < HEADER_BYTES) {
    signal?.throwIfAborted();
    const {bytesRead} = await file.read(buffer, 0, Math.min(buffer.length, HEADER_BYTES - length), length);
    length += bytesRead;
    text += bytesRead ? decoder.write(buffer.subarray(0, bytesRead)) : decoder.end();
    if (!/^\uFEFF?---[ \t]*(?:\r?\n|\r?$)/.test(text)) return '';
    if (/\n---[ \t]*\r?\n/.test(text) || bytesRead === 0) return text;
  }
  return '';
}

export function splitFrontmatter(raw: string): { frontmatter: Record<string, string>; body: string } {
  const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(raw);
  if (!opening) return { frontmatter: {}, body: raw };
  const rest = raw.slice(opening[0].length);
  const end = /^---[ \t]*(?=\r?\n|$)/m.exec(rest);
  if (!end) return { frontmatter: {}, body: raw };
  const frontmatter: Record<string, string> = {};
  for (const line of rest.slice(0, end.index).split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    frontmatter[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { frontmatter, body: rest.slice(end.index + end[0].length) };
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1);
}
