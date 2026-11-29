import {markdownRows, StreamingMarkdown} from "./markdown.js";
import type { UiAppearance, UiTextView } from "@agent-compositor/events";
import { retainRenderRow, type RenderMessage } from "@agent-compositor/protocol";
import {mergeAppearance} from './appearance-contributions.js';

export const DEFAULT_APPEARANCE = {
  colors: {
    text: "#dce3e9",
    muted: "#9aa9b6",
    accent: "#8fc7dd",
    success: "#a8cca0",
    warning: "#e5c18c",
    danger: "#ef9c9c",
    border: "#46525c",
    titleBackground: "#202b34",
    selectionBackground: "#314652",
    selectionText: "#f3f7fa",
  },
  chrome: {
    borderStyle: "single" as "single" | "round" | "double",
    controls: "focus" as "always" | "focus",
  },
  presentation: {
    userLabel: "You",
    agentLabel: "Agent",
    welcome: "What would you like to work on?",
    toolDetails: false,
    hints: true,
    showTools: false,
  },
};
export const LIGHT_APPEARANCE: typeof DEFAULT_APPEARANCE = {
  ...DEFAULT_APPEARANCE,
  colors: {
    text: '#202a33', muted: '#53616d', accent: '#135c78', success: '#32632f',
    warning: '#805000', danger: '#a32929', border: '#6b7881',
    titleBackground: '#e2e9ed', selectionBackground: '#244f64', selectionText: '#ffffff',
  },
};
type Background = readonly [number,number,number];
function luminance(rgb:Background):number {
  const linear=rgb.map(value=>{const v=value/255;return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4;});
  return 0.2126*linear[0]+0.7152*linear[1]+0.0722*linear[2];
}
export function isLightBackground(rgb:Background):boolean {return luminance(rgb)>0.179;}
function readable(color:string,background:Background,title:Background,light:boolean,minimum:number):string {
  const original=[1,3,5].map(i=>parseInt(color.slice(i,i+2),16));
  const target=light?0:255;
  const contrast=(a:Background,b:Background)=>{const x=luminance(a),y=luminance(b);return (Math.max(x,y)+0.05)/(Math.min(x,y)+0.05);};
  const at=(amount:number)=>original.map(value=>Math.round(value+(target-value)*amount)) as [number,number,number];
  const meets=(rgb:Background)=>contrast(rgb,background)>=minimum&&contrast(rgb,title)>=minimum;
  if(meets(at(0)))return color;
  let low=0,high=1;
  for(let i=0;i<10;i++){const mid=(low+high)/2;if(meets(at(mid)))high=mid;else low=mid;}
  return '#'+at(high).map(value=>value.toString(16).padStart(2,'0')).join('');
}
export type Appearance = typeof DEFAULT_APPEARANCE;
export type Tone = NonNullable<UiTextView["lines"][number]["tone"]>;
export type Row = UiTextView["lines"][number] & { cells?: Grid[number];actions?:{start:number;end:number;action?:string;selected?:boolean;focused?:boolean;disabled?:boolean}[] };
export const rowActions=(row:Row):string[]=>[...new Set([...(row.action?[row.action]:[]),...(row.actions??[]).flatMap(range=>range.action?[range.action]:[])])];
export const actionAt=(row:Row|undefined,column:number)=>row?.actions?.find(range=>column>=range.start&&column<range.end)?.action??(row?.actions?undefined:row?.action);
export type Grid = NonNullable<RenderMessage["grid"]>;
export interface TranscriptBlock {
  kind: "user" | "assistant" | "tool" | "notice";
  text: string;
  tone?: Tone;
  tool?: string;
  callId?: string;
  turnId?: string;
  progress?: string;
  args?: string;
  state?: "running" | "done" | "error";
}

/** Contributions replace per plugin; later publishers win per field. */
export function appearanceFrom(
  contributions: Iterable<UiAppearance>, light = false, background?:Background
): Appearance {
  const result: Appearance = structuredClone(light ? LIGHT_APPEARANCE : DEFAULT_APPEARANCE), patch = mergeAppearance(contributions);
  if(background){
    const title=[1,3,5].map(i=>parseInt(result.colors.titleBackground.slice(i,i+2),16)) as [number,number,number];
    for(const key of ['text','muted','accent','success','warning','danger','border'] as const)
      result.colors[key]=readable(result.colors[key],background,title,light,key==='border'?3:4.5);
  }
  Object.assign(result.colors, patch.colors);
  Object.assign(result.chrome, patch.chrome);
  Object.assign(result.presentation, patch.presentation);
  return result;
}

/** Strip all controls, including OSC payload escapes, before creating cells. */
export function clean(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(/\t/g, "  ");
}

export function wrap(text: string, columns: number): string[] {
  const width = Math.max(1, columns);
  return clean(text)
    .split("\n")
    .flatMap((line) => {
      const result: string[] = [];
      let chars = Array.from(line);
      while (chars.length > width) {
        let cut = chars.slice(0, width + 1).lastIndexOf(" ");
        if (cut <= 0 || !chars.slice(0, cut).join("").trim()) cut = width;
        result.push(chars.slice(0, cut).join(""));
        chars = chars.slice(cut + (chars[cut] === " " ? 1 : 0));
      }
      result.push(chars.join(""));
      return result;
    });
}

export function textRows(
  text: string,
  columns: number,
  tone: Tone = "text"
): Row[] {
  return clean(text)
    .split("\n")
    .flatMap((line) => {
      const indent = /^\[[ x~]\] /.test(line) && columns > 12 ? "    " : "";
      const lines = wrap(line, columns);
      if (!indent || lines.length < 2)
        return lines.map((text) => ({ text, tone }));
      const remainder = line.slice(lines[0].length).trimStart();
      return [
        { text: lines[0], tone },
        ...wrap(remainder, columns - indent.length).map((text) => ({
          text: indent + text,
          tone,
        })),
      ];
    });
}

const markdownCache=new WeakMap<TranscriptBlock,{kind:TranscriptBlock['kind'];text:string;columns:number;theme:Appearance;rows:Row[];stream?:StreamingMarkdown}>();

function transcriptBlockRows(block: TranscriptBlock, columns: number, theme: Appearance): Row[] {
  if (block.kind === 'tool') {
    const symbol = block.state === 'done' ? '✓' : block.state === 'error' ? '!' : '…';
    const tone = block.state === 'done' ? 'success' : block.state === 'error' ? 'danger' : 'muted';
    const text = block.state === 'running' && block.progress ? block.progress : block.text;
    const rows = textRows(`${symbol} ${block.tool} · ${text}`, columns, tone);
    if (theme.presentation.toolDetails && block.args) rows.push(...textRows(block.args, columns, 'muted'));
    return rows;
  }
  if (block.kind === 'notice') return textRows(block.text, columns, block.tone ?? 'muted');
  let cached = markdownCache.get(block);
  if (!cached || cached.kind !== block.kind || cached.text !== block.text || cached.columns !== columns || cached.theme !== theme) {
    const heading: Row = {
      text: block.kind === 'user' ? theme.presentation.userLabel : theme.presentation.agentLabel,
      tone: block.kind === 'user' ? 'accent' : 'muted',
      bold: true,
    };
    const previousStream = cached?.columns === columns && cached.theme === theme ? cached.stream : undefined;
    const stream = block.kind === 'assistant' ? previousStream ?? new StreamingMarkdown(columns, theme) : undefined;
    const source = clean(block.text);
    cached = { kind: block.kind, text: block.text, columns, theme, stream,
      rows: [heading, ...(stream ? stream.rows(source) : markdownRows(source, columns, theme))] };
    markdownCache.set(block, cached);
  }
  return cached.rows;
}

export function transcriptRows(
  blocks: TranscriptBlock[],
  columns: number,
  theme: Appearance
): Row[] {
  const rows: Row[] = [];
  for (const block of blocks) {
    if (rows.length) rows.push({ text: "" });
    rows.push(...transcriptBlockRows(block, columns, theme));
  }
  return rows;
}

/** Read only enough blocks from the tail to fill the conversation viewport. */
export function transcriptViewport(
  blocks: TranscriptBlock[], columns: number, theme: Appearance, height: number, offset: number, prefix: Row[],
): Row[] {
  const separator: Row[] = [{ text: '' }];
  const groups: Row[][] = [];
  // Scroll intents can use fractional rows. The former slice truncated the end index.
  let skip = Math.max(0, Math.ceil(offset));
  let room = height;
  function takeTail(rows: Row[]) {
    if (skip >= rows.length) { skip -= rows.length; return; }
    const end = rows.length - skip;
    const start = Math.max(0, end - room);
    groups.push(rows.slice(start, end));
    room -= end - start;
    skip = 0;
  }
  for (let i = blocks.length - 1; i >= 0 && room; i--) {
    takeTail(transcriptBlockRows(blocks[i], columns, theme));
    if (i && room) takeTail(separator);
  }
  if (room) takeTail(prefix);
  if (!room || !offset) return groups.reverse().flat();

  // The requested scroll would go past the first complete viewport.
  const head = prefix.slice(0, height);
  for (let i = 0; i < blocks.length && head.length < height; i++) {
    if (i) head.push(separator[0]);
    if (head.length === height) break;
    head.push(...transcriptBlockRows(blocks[i], columns, theme).slice(0, height - head.length));
  }
  return head;
}

/** Simple inline Markdown in the default view; plugins can replace the entire view. */
export function gridFrom(
  rows: Row[],
  theme: Appearance,
  columns: number,
  literal = false
): Grid {
  return rows.map(row => gridRowFrom(row, theme, columns, literal));
}

/** Cache the visible cells of a surface at its current width and appearance. */
export class PaintedSurfaceRows {
  private previous?: { rows: readonly Row[]; grid: Grid; theme: Appearance; columns: number; literal: boolean };

  paint(rows: readonly Row[], theme: Appearance, columns: number, literal: boolean): Grid {
    const last = this.previous;
    const previous = last?.theme === theme && last.columns === columns && last.literal === literal ? last : undefined;
    let rowIndex: Map<string | Grid[number], number[]> | undefined;
    let unchanged = previous?.rows.length === rows.length;
    const grid = rows.map((row, index) => {
      const before = previous?.rows[index];
      if (before && previous && equalPaintedRow(before, row)) return previous.grid[index];
      unchanged = false;
      if (previous && !row.actions) {
        // A viewport shift changes row coordinates. Match the prior viewport
        // before generating new cells for content that just moved.
        if (!rowIndex) {
          const candidates = new Map<string | Grid[number], number[]>();
          previous.rows.forEach((candidate, position) => {
            if (candidate.actions) return;
            const key = candidate.cells ?? candidate.text;
            const positions = candidates.get(key);
            if (positions) positions.push(position);
            else candidates.set(key, [position]);
          });
          rowIndex = candidates;
        }
        const moved = rowIndex.get(row.cells ?? row.text)?.find(position => equalPaintedRow(previous.rows[position], row));
        if (moved !== undefined) return previous.grid[moved];
      }
      return retainRenderRow(gridRowFrom(row, theme, columns, literal));
    });
    if (unchanged && previous) return previous.grid;
    this.previous = { rows, grid, theme, columns, literal };
    return grid;
  }
}

function equalPaintedRow(a: Row, b: Row): boolean {
  // Action ranges carry live selection and focus. Repaint them from the current view.
  if (a.actions || b.actions || a.selected !== b.selected) return false;
  // Markdown owns its cell arrays and publishes a new one when a row changes.
  if (a.cells || b.cells) return a.cells === b.cells;
  return a.text === b.text && a.tone === b.tone && a.bold === b.bold;
}

function gridRowFrom(row: Row, theme: Appearance, columns: number, literal: boolean): Grid[number] {
  if(row.actions)return Array.from(clean(row.text)).slice(0,columns).map((ch,index)=>{
    const range=row.actions!.find(range=>index>=range.start&&index<range.end);
    return{ch,fg:range?.disabled?theme.colors.muted:range?.focused?theme.colors.selectionText:range?.selected?theme.colors.accent:theme.colors.muted,
      ...(range?.focused&&!range.disabled?{bg:theme.colors.selectionBackground}:{}),...(range?.selected&&!range.disabled?{bold:true,underline:true}:{})};
  });
  if (row.cells) return row.cells.slice(0, columns).map(cell => row.selected
    ? { ...cell, fg: theme.colors.selectionText, bg: theme.colors.selectionBackground }
    : cell);
  const cells: Grid[number] = [];
  const parts = literal ? [clean(row.text)] : clean(row.text).split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  for (const part of parts) {
    const code =
      !literal && part.startsWith("`") && part.endsWith("`") && part.length > 1;
    const strong =
      !literal && part.startsWith("**") && part.endsWith("**") && part.length > 3;
    const text = code ? part.slice(1, -1) : strong ? part.slice(2, -2) : part;
    for (const ch of Array.from(text))
      cells.push({
        ch,
        fg: row.selected ? theme.colors.selectionText : theme.colors[code ? "accent" : row.tone ?? "text"],
        ...(row.selected ? { bg: theme.colors.selectionBackground } : {}),
        ...(row.bold || strong ? { bold: true } : {}),
      });
  }
  return cells.slice(0, Math.max(1, columns));
}

/** Allocate the same cell rectangle for graphics and the portable fallback. */
export function rasterForView(view: UiTextView, columns: number, height: number): RenderMessage['raster'] {
  const image = view.raster;
  if (!image || columns < 1) return;
  const textCount = view.lines.flatMap(row => wrap(row.text, columns)).length+(view.table?tableRows(view.table,columns).length:0)+tabRows(view.tabs,columns).length;
  const available = Math.max(0, height - textCount);
  if (!available) return;
  const scale = Math.min(columns / image.width, available * 2 / image.height, 1);
  const w = Math.max(1, Math.floor(image.width * scale));
  const h = Math.max(1, Math.floor(image.height * scale));
  return { ...image, column: Math.floor((columns - w) / 2), row: 0, columns: w, rows: Math.ceil(h / 2) };
}

/** Portable true-colour half-block raster rendering, shared by all plugins. */
export function tabRows(tabs:UiTextView['tabs'],columns:number):Row[]{
  const rows:Row[]=[];let row:Row={text:'',actions:[]};const width=Math.max(1,columns);
  for(const tab of tabs??[]){
    const label=Array.from(clean(tab.label).replace(/\s+/g,' '));
    const shown=label.length>width-2?label.slice(0,Math.max(0,width-3)).join('')+'…':label.join('');
    const text=Array.from('['+shown+']').slice(0,width).join('');
    const length=Array.from(row.text).length,size=Array.from(text).length;
    if(length&&length+1+size>width){rows.push(row);row={text:'',actions:[]};}
    const start=Array.from(row.text).length+(row.text?1:0);
    row.text+=(row.text?' ':'')+text;
    row.actions!.push({start,end:start+size,...(!tab.disabled?{action:tab.action}:{}),selected:tab.selected,disabled:tab.disabled});
  }
  if(row.text)rows.push(row);return rows;
}

export function tableRows(table:NonNullable<UiTextView['table']>,columns:number):Row[]{
  const result:Row[]=[];
  const widths=table.columns.map(column=>column.width??16);
  const stacked=columns<widths.reduce((sum,width)=>sum+width,2)+(widths.length-1)*3;
  const fit=(text:string,width:number)=>{
    const chars=Array.from(clean(text).replace(/\s+/g,' '));
    return(chars.length>width?chars.slice(0,Math.max(0,width-1)).join('').trimEnd()+'…':chars.join('')).padEnd(width,' ');
  };
  if(!table.rows.length)return textRows(table.empty??'No rows.',columns,'muted');
  if(!stacked)result.push({text:'  '+table.columns.map((column,index)=>fit(column.label,widths[index])).join('   '),bold:true,tone:'muted'});
  for(const row of table.rows){
    const marker=row.details?.length?(row.expanded?'- ':'+ '):'  ';
    if(stacked){
      result.push(...wrap(marker+row.cells[0],columns).map(text=>({text,bold:true,action:row.action,tone:row.tone})));
      for(let index=1;index<row.cells.length;index++)result.push(...wrap(`${table.columns[index].label}: ${row.cells[index]}`,columns).map(text=>({text,action:row.action,tone:row.tone})));
    }else result.push({text:marker+row.cells.map((cell,index)=>fit(cell,widths[index])).join('   '),action:row.action,tone:row.tone});
    if(row.expanded)for(const detail of row.details??[]){const indent=' '.repeat(Math.min(2,Math.max(0,columns-1)));result.push(...wrap(detail.text,Math.max(1,columns-indent.length)).map(text=>({...detail,text:indent+text})));}
  }
  return result;
}

export function viewRows(
  view: UiTextView,
  columns: number,
  height: number,
  nativeRaster = false
): Row[] {
  const text = [...tabRows(view.tabs,columns),...view.lines.flatMap((row) =>
    wrap(row.text, columns).map((text) => ({ ...row, text }))
  ),...(view.table?tableRows(view.table,columns):[])];
  const image = view.raster;
  const available = Math.max(0, height - text.length);
  if (!image || !available) return text;
  // Native graphics already carry the source pixels. Reserve their rectangle
  // without decoding/downsampling the same RGBA frame into disposable text art.
  if(nativeRaster)return [...Array.from({length:rasterForView(view,columns,height)?.rows??0},()=>({text:''})),...text];
  const rgba = Buffer.from(image.rgba, "base64");
  if (rgba.length !== image.width * image.height * 4) return text;
  const scale = Math.min(
    columns / image.width,
    (available * 2) / image.height,
    1
  );
  const w = Math.max(1, Math.floor(image.width * scale)),
    h = Math.max(1, Math.floor(image.height * scale));
  const color = (x: number, y: number): string | undefined => {
    if (y >= h) return;
    const i =
      (Math.min(image.height - 1, Math.floor(y / scale)) * image.width +
        Math.min(image.width - 1, Math.floor(x / scale))) *
      4;
    return rgba[i + 3] < 16
      ? undefined
      : "#" + rgba.subarray(i, i + 3).toString("hex");
  };
  const rows: Row[] = [];
  for (let y = 0; y < h; y += 2) {
    const cells: Grid[number] = Array.from(
      { length: Math.floor((columns - w) / 2) },
      () => ({ ch: " " })
    );
    for (let x = 0; x < w; x++) {
      const top = color(x, y),
        bottom = color(x, y + 1);
      cells.push(
        top
          ? { ch: "▀", fg: top, ...(bottom ? { bg: bottom } : {}) }
          : bottom
          ? { ch: "▄", fg: bottom }
          : { ch: " " }
      );
    }
    rows.push({ text: "", cells });
  }
  return [...rows, ...text];
}
