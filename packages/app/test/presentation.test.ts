import { describe, expect, it, vi } from "vitest";
import { marked } from 'marked';
import { AgentCore, ScriptedProvider, type ModelProvider } from "@agent-compositor/core";
import { hello, type WireMessage } from "@agent-compositor/protocol";
import { uiAppearanceSchema, uiTextViewSchema } from "@agent-compositor/events";
import themeHooks from "../../../plugins/ui-theme/hooks.js";
import { AppUI } from "../src/ui.js";
import { appearanceFrom, isLightBackground, clean, gridFrom, transcriptRows, transcriptViewport, wrap, textRows, viewRows,rowActions,actionAt, type TranscriptBlock } from "../src/presentation.js";
import { markdownRows, StreamingMarkdown } from '../src/markdown.js';

function setup(provider: ModelProvider = new ScriptedProvider([])) {
  const ui = new AppUI(approve => new AgentCore({ cwd: process.cwd(), provider, onApproval: approve }));
  const messages: WireMessage[] = [];
  ui.connect(message => messages.push(message));
  ui.receive(hello("renderer", { surfaces: ["terminal"], sites: [], elements: ["Layout", "Text"], encodings: ["jsonl"] }));
  const latest = (surface: string) => messages.filter(m => m.type === "render" && m.surface === surface).at(-1);
  const text = (surface: string) => { const m = latest(surface); return m?.type === "render" ? m.grid?.map(row => row.map(c => c.ch).join("")).join("\n") : ""; };
  return { ui, messages, latest, text };
}
const manifest = (name: string) => ({ name, version: "1.0.0", trust: "trusted" as const });

it('paints only conversation panes for streamed text and still redraws the whole frame on resize', async () => {
  let next!: () => void, finish!: () => void;
  const waitForNext = new Promise<void>(resolve => { next = resolve; });
  const waitForFinish = new Promise<void>(resolve => { finish = resolve; });
  const provider: ModelProvider = { name: 'paint-fixture', async *complete() {
    yield { type: 'text_delta', text: 'First fragment' };
    await waitForNext;
    yield { type: 'text_delta', text: ' second fragment' };
    await waitForFinish;
    yield { type: 'finish', reason: 'stop' };
  } };
  const { ui, messages, text } = setup(provider);
  const running = ui.core.submit('Stream into the conversation');
  try {
    await vi.waitFor(() => expect(text('session')).toContain('First fragment'));
    messages.length = 0;
    ui.resize(39, 25);
    expect(messages.some(({ type }) => type === 'layout')).toBe(true);
    expect(messages.some(message => message.type === 'render' && message.surface === 'input')).toBe(true);
    messages.length = 0;
    next();
    await vi.waitFor(() => expect(text('session')).toContain('second fragment'));
    expect(messages.length).toBeGreaterThan(0);
    expect(messages.every(message => message.type === 'render' && message.surface === 'session')).toBe(true);
    finish();
    await running;
    expect(messages.some(message => message.type === 'render' && message.surface === 'status')).toBe(true);
  } finally {
    next();
    finish();
    await running;
    ui.close();
    await ui.core.close();
  }
});

it('renders the conversation viewport with the same rows and clamps scroll at both ends', () => {
  const theme = appearanceFrom([{ presentation: { toolDetails: true } }]);
  const blocks: TranscriptBlock[] = [
    { kind: 'notice', text: 'Ready' },
    { kind: 'user', text: 'Inspect the transcript' },
    { kind: 'tool', tool: 'read', state: 'done', text: 'returned contents', args: '{ "path": "fixture.txt" }' },
    { kind: 'assistant', text: '# Result\n\n**Done**, with multiline contents.\n\n- Item 1\n- Item 2' },
  ];
  for (const view of [[], blocks.slice(0, 1), blocks]) {
    for (const prefix of [[], [{ text: '' }, { text: 'Welcome', bold: true }, { text: '' }]]) {
      for (const width of [12, 40]) {
        const rows = [...prefix, ...transcriptRows(view, width, theme)];
        for (const height of [1, 5, 16]) {
          for (let offset = 0; offset <= rows.length + 1; offset += 0.5) {
            const end = rows.length - Math.min(offset, Math.max(0, rows.length - height));
            expect(transcriptViewport(view, width, theme, height, offset, prefix)).toEqual(rows.slice(Math.max(0, end - height), end));
          }
        }
      }
    }
  }
});

it('keeps history outside a tail viewport untouched during streaming', () => {
  let oldReads = 0;
  const history: TranscriptBlock = { kind: 'notice', get text() { oldReads++; return 'Old notice'; } };
  const answer: TranscriptBlock = { kind: 'assistant', text: 'First line' };
  const theme = appearanceFrom([]);
  expect(transcriptViewport([history, answer], 30, theme, 1, 0, []).at(-1)?.text).toBe('First line');
  answer.text += '\n\nLatest visible line';
  expect(transcriptViewport([history, answer], 30, theme, 1, 0, []).at(-1)?.text).toBe('Latest visible line');
  expect(oldReads).toBe(0);
});

it('matches whole-document Markdown for partial structures and references resolved late in the stream', () => {
  const theme = appearanceFrom([]);
  const source = [
    'Introduction with [deferred][ref].', '## Heading', 'Paragraph with **emphasis** and [inline](./path).',
    '> Quote\n> - nested bullet\n> continuation', '- task one\n- [x] task two',
    '| Name | Result |\n| --- | --- |\n| 日本語 | `é` |', '```ts\nconst result = {x: 1};\n```',
    'Setext\n------', 'Paragraph\n\nNext paragraph', '[ref]: https://example.test/path', 'Tail 🙂',
  ].join('\n\n');
  for (const width of [14, 38]) {
    const stream = new StreamingMarkdown(width, theme);
    for (let end = 0; end <= source.length; end++) {
      const prefix = source.slice(0, end);
      expect(stream.rows(prefix), `width ${width}, prefix ${end}`).toEqual(markdownRows(prefix, width, theme));
    }
  }
});

it('reuses rendered rows and lexes only the tail until a rewrite invalidates the stream', () => {
  const theme = appearanceFrom([]);
  const stream = new StreamingMarkdown(42, theme);
  const baseline = 'First block\n\n# Stable section\n\nStreaming text';
  const previous = stream.rows(baseline);
  const lexer = vi.spyOn(marked, 'lexer');
  try {
    const next = stream.rows(`${baseline} and more`);
    expect(next[0]).toBe(previous[0]);
    expect(lexer.mock.calls.map(([source]) => source)).toEqual(['# Stable section\n\nStreaming text and more']);
    lexer.mockClear();
    const rewritten = 'First block\n\nA rewritten paragraph';
    const replaced = stream.rows(rewritten);
    expect(lexer.mock.calls.map(([source]) => source)).toEqual([rewritten]);
    expect(replaced).toEqual(markdownRows(rewritten, 42, theme));
  } finally { lexer.mockRestore(); }
});

describe("pluggable presentation", () => {
  it('keeps default foregrounds readable on intermediate and colored terminal backgrounds',()=>{
    const luminance=(rgb:readonly number[])=>rgb.map(value=>{const v=value/255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;}).reduce((sum,value,index)=>sum+value*[.2126,.7152,.0722][index],0);
    const rgb=(hex:string)=>[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16));
    const contrast=(a:readonly number[],b:readonly number[])=>{const x=luminance(a),y=luminance(b);return(Math.max(x,y)+.05)/(Math.min(x,y)+.05);};
    for(const bg of [[0,0,0],[119,119,119],[160,160,160],[255,0,0],[255,255,255]] as const){
      const theme=appearanceFrom([],isLightBackground(bg),bg);
      for(const key of ['text','muted','accent','success','warning','danger'] as const){
        expect(contrast(rgb(theme.colors[key]),bg),`${key} on ${bg}`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(rgb(theme.colors[key]),rgb(theme.colors.titleBackground)),`${key} on title`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(rgb(theme.colors.border),bg)).toBeGreaterThanOrEqual(3);
    }
  });
  it('adapts defaults to terminal background while keeping plugin colors authoritative', async () => {
    const {ui,messages}=setup();
    ui.core.host.registerPlugin(manifest('theme'),{});
    const chrome=()=>messages.filter(m=>m.type==='layout').at(-1)?.frames[0].chrome;
    ui.setTerminalBackground([255,255,255]);
    expect(chrome()?.accent).toBe(appearanceFrom([],true).colors.accent);
    await ui.core.host.emit('service.ui.configure',{plugin:'theme',appearance:{colors:{accent:'#aa22bb'}}});
    expect(chrome()?.accent).toBe('#aa22bb');
    ui.setTerminalBackground([0,0,0]);expect(chrome()?.accent).toBe('#aa22bb');
    ui.core.host.unregisterPlugin('theme');
    expect(chrome()?.accent).toBe(appearanceFrom([]).colors.accent);
    ui.close();
  });
  it('updates colors when the background changes within the same light range',()=>{
    const {ui,messages}=setup();
    const accent=()=>messages.filter(m=>m.type==='layout').at(-1)?.frames[0].chrome?.accent;
    ui.setTerminalBackground([160,160,160]);const medium=accent();
    ui.setTerminalBackground([255,255,255]);expect(accent()).not.toBe(medium);
    ui.close();
  });
  it("starts with a readable conversation and no empty tools pane", () => {
    const { ui, text } = setup();
    expect(ui.windows.ids()).toEqual(["session"]);
    expect(text("session")).toContain("What would you like");
    ui.close();
  });
  it("merges independent plugin fields, replaces contributions and removes them on unload", async () => {
    const { ui, messages, latest } = setup();
    ui.core.host.registerPlugin(manifest("theme"), {});
    await ui.core.host.emit("service.ui.configure", { plugin: "theme", appearance: { colors: { accent: "#ffeeaa" }, chrome: { borderStyle: "round" } } });
    await ui.core.host.emit("service.ui.configure", { plugin: "second", appearance: { colors: { success: "#aabbcc" } } });
    expect(messages.filter(m => m.type === "layout").at(-1)?.frames[0].chrome).toMatchObject({ accent: "#ffeeaa", borderStyle: "round" });
    await ui.core.host.emit("service.ui.configure", { plugin: "theme", appearance: { colors: { accent: "#ffffff" } } });
    expect(messages.filter(m => m.type === "layout").at(-1)?.frames[0].chrome?.borderStyle).toBe("single");
    ui.core.host.unregisterPlugin("theme");
    expect(messages.filter(m => m.type === "layout").at(-1)?.frames[0].chrome?.accent).toBe(appearanceFrom([]).colors.accent);
    expect(latest("input")?.type).toBe("render");
    await expect(ui.core.host.emit("service.ui.configure", { appearance: { colors: { text: "\x1b[31m" } } })).rejects.toThrow();
    ui.close();
  });
  it("replaces a named view, sanitizes plugin output and restores the default on unload", async () => {
    const { ui, text } = setup();
    let content = "Custom conversation\x1b[31m";
    ui.core.host.registerPlugin(manifest("view"), { "ui.render": event => event.site === "conversation" ? { tree: { lines: [{ text: content, tone: "accent" }] } } : undefined });
    ui.resize(100, 30); await ui.settled();
    expect(text("session")).toBe("Custom conversation");
    content = "Updated view";
    await ui.core.host.emit("ui.invalidate", { site: "conversation" }); await ui.settled();
    expect(text("session")).toBe("Updated view");
    ui.core.host.unregisterPlugin("view"); await ui.settled();
    expect(text("session")).toContain("What would you like"); ui.close();
  });
  it("keeps multiline drafts intact and restores the unsent draft after browsing history", async () => {
    const provider = new ScriptedProvider([{ text: "done" }]);
    const { ui, text } = setup(provider);
    const input = (value: string) => ui.receive({ type: "input", surface: "input", data: { kind: "text", text: value } });
    const key = (key: string, modifiers: string[] = []) => ui.receive({ type: "input", surface: "input", data: { kind: "key", key, modifiers } });
    input("first line"); key("j", ["ctrl"]); input("second line");
    expect(text("input")).toContain("first line\nsecond line");
    expect(provider.requests).toHaveLength(0);
    key("enter"); await ui.settled();
    expect(provider.requests[0].messages[0].content).toBe("first line\nsecond line");
    input("unsent draft"); key("up"); expect(text("input")).toContain("second line");
    key("down"); expect(text("input")).toContain("unsent draft"); ui.close();
  });
  it("discards stale async view responses and keeps the default for invalid answers", async () => {
    const { ui, text } = setup();
    let release!: (value: unknown) => void;
    ui.core.host.registerPlugin(manifest("slow"), { "ui.render": event => {
      if (event.site !== "conversation") return;
      if (event.viewport.columns > 90) return new Promise(resolve => { release = resolve; });
      return { tree: { lines: [{ text: "Current width" }] } };
    } });
    ui.resize(100, 30);
    for (let i = 0; i < 10 && !release; i++) await Promise.resolve();
    ui.resize(70, 24); release({ tree: { lines: [{ text: "Stale width" }] } }); await ui.settled();
    expect(text("session")).toBe("Current width");
    ui.core.host.unregisterPlugin("slow");
    ui.core.host.registerPlugin(manifest("bad"), { "ui.render": () => ({ tree: { lines: "invalid" } }) });
    ui.resize(80, 24); await ui.settled();
    expect(text("session")).toContain("What would you like"); ui.close();
  });
  it("wraps by words and summarizes tool arguments unless details are enabled", () => {
    expect(wrap("Verify drag and persistence", 20)).toEqual(["Verify drag and", "persistence"]);
    expect(clean("safe\x1b]22;pointer\x07 text\x1b[31m")).toBe("safe text");
    const blocks = [{ kind: "tool" as const, tool: "read", text: "src/app.ts", state: "done" as const, args: '{"path":"src/app.ts"}' }];
    expect(transcriptRows(blocks, 80, appearanceFrom([])).map(r => r.text).join("\n")).not.toContain('"path"');
    expect(transcriptRows(blocks, 80, appearanceFrom([{ presentation: { toolDetails: true } }])).map(r => r.text).join("\n")).toContain('"path"');
  });
});

it('parses Markdown before wrapping and preserves emphasis, lists, quotes, links and literal code',()=>{
  const theme=appearanceFrom([]),render=(text:string,width=22)=>transcriptRows([{kind:'assistant',text}],width,theme);
  const rows=render('## Heading\n\n**A long bold phrase that crosses the viewport boundary**\n\n*italic* [docs](https://example.com)\n\n- first\n- second\n\n> quoted\n\n```ts\nconst s = "**literal**";\n```');
  const body=rows.map(r=>r.text).join('\n');expect(body).not.toContain('##');expect(body).not.toContain('**A long');expect(body).toContain('• first');expect(body).toContain('│ quoted');expect(body).toContain('**literal**');
  expect(rows.filter(r=>r.cells?.some(c=>c.ch==='A')).some(r=>r.cells?.find(c=>c.ch==='A')?.bold)).toBe(true);
  expect(rows.some(r=>r.cells?.some(c=>c.italic))).toBe(true);expect(rows.some(r=>r.cells?.some(c=>c.underline))).toBe(true);
  expect(render('**partial stream').map(r=>r.text).join('')).toContain('partial stream');
});
it('renders tables within a narrow viewport and sanitizes control sequences in Markdown',()=>{
  const rows=transcriptRows([{kind:'assistant',text:'| Name | Result |\n| --- | --- |\n| module | **passed** |\n\nText \x1b]22;pointer\x07 safe'}],24,appearanceFrom([]));
  const body=rows.map(r=>r.text).join('\n');expect(body).toContain('Name');expect(body).toContain('passed');expect(body).not.toContain('**');expect(body).not.toContain('\x1b');expect(rows.every(r=>Array.from(r.text).length<=24)).toBe(true);
});


it('uses a readable selection foreground for muted actions and preserves Markdown cell styles',()=>{
  const base=appearanceFrom([]);
  const action={text:'Close',tone:'muted' as const,selected:true};
  const selected=gridFrom([action],base,20)[0];
  expect(selected.every(cell=>cell.fg===base.colors.selectionText&&cell.bg===base.colors.selectionBackground)).toBe(true);
  expect(selected[0].fg).not.toBe(selected[0].bg);
  const custom=appearanceFrom([{colors:{selectionText:'#ffeedd',selectionBackground:'#123456'}}]);
  const rich={text:'link',selected:true,cells:[{ch:'x',fg:'#ff0000',bold:true,underline:true}]};
  expect(gridFrom([rich],custom,20)[0][0]).toEqual({ch:'x',fg:'#ffeedd',bg:'#123456',bold:true,underline:true});
  expect(gridFrom([{...rich,selected:false}],custom,20)[0][0].fg).toBe('#ff0000');
});
it('keeps monochrome selected text distinct from its background',async()=>{
  let appearance:any;
  const $:any={state:{set:()=>{},get:()=> 'mono'},ui:{configure:async(value:any)=>{appearance=value;},notify:async()=>{}},fs:{write:async()=>{}}};
  await themeHooks['prompt.submit']({text:'/theme mono'},$);
  const theme=appearanceFrom([appearance]);
  expect(theme.colors.muted).toBe('#b8b8b8');
  expect(gridFrom([{text:'Action',tone:'muted',selected:true}],theme,20)[0][0]).toMatchObject({fg:'#101010',bg:'#b8b8b8'});
});
it('accepts optional plugin hints and input labels without changing legacy view validity',()=>{
  const legacy={lines:[{text:'Browse'}],input:{id:'search',value:''}};
  expect(uiTextViewSchema.parse(legacy)).toEqual(legacy);
  expect(uiTextViewSchema.parse({...legacy,hint:'Enter opens the selected item',input:{...legacy.input,label:'Filter'}}).hint).toContain('Enter');
  expect(uiTextViewSchema.safeParse({...legacy,hint:'x'.repeat(201)}).success).toBe(false);
  expect(uiTextViewSchema.safeParse({...legacy,input:{...legacy.input,label:'x'.repeat(61)}}).success).toBe(false);
  expect(uiAppearanceSchema.parse({colors:{selectionText:'black'}})).toEqual({colors:{selectionText:'black'}});
});

it('keeps whole task words in narrow columns instead of preferring a half-width hard break',()=>{
 const rows=textRows('[ ] Build interactive UI',20);expect(rows.map(r=>r.text)).toEqual(['[ ] Build','    interactive UI']);
 expect(rows.map(r=>r.text.trim()).join(' ')).toBe('[ ] Build interactive UI');
 expect(wrap('    identifierWithoutSpaces',12).every(line=>line.length<=12)).toBe(true);
});

it('renders semantic table columns, stacked narrow data and actionable expanded details',()=>{
 const view=uiTextViewSchema.parse({lines:[],table:{columns:[{label:'Agent',width:12},{label:'State',width:8}],rows:[{id:'one',cells:['Long agent name','running'],action:'expand:one',expanded:true,details:[{text:'Complete detail retained across resize'},{text:'Open conversation',action:'open:one'}]}]}});
 const wide=viewRows(view,40,20),narrow=viewRows(view,14,20);
 expect(wide[0].text).toContain('State');expect(wide.map(row=>row.text).join('\n')).toContain('Long agent…');
 expect(narrow.map(row=>row.text).join('\n')).toContain('State: running');
 expect(narrow.filter(row=>row.action==='expand:one').map(row=>row.text).join(' ')).toContain('Long agent');
 expect(wide.some(row=>row.action==='open:one')).toBe(true);expect(narrow.some(row=>row.action==='open:one')).toBe(true);
 expect(narrow.every(row=>Array.from(row.text).length<=14)).toBe(true);
 expect(viewRows({...view,table:{...view.table!,rows:[],empty:'No matching agents'}},40,20)[0].text).toBe('No matching agents');
 expect(uiTextViewSchema.safeParse({lines:[],table:{...view.table,rows:[{id:'bad',cells:['only one']} ]}}).success).toBe(false);
 expect(uiTextViewSchema.safeParse({lines:[],table:{...view.table,rows:[view.table!.rows[0],view.table!.rows[0]]}}).success).toBe(false);
});

it('keeps tab hit ranges separate, wraps narrow labels and renders literal active/disabled states',()=>{
 const tabs=[{id:'one',label:'**One**',action:'one',selected:true},{id:'off',label:'Disabled',action:'off',disabled:true},{id:'two',label:'Two',action:'two'}];
 const view=uiTextViewSchema.parse({lines:[],tabs}),rows=viewRows(view,80,20),row=rows[0],theme=appearanceFrom([]);
 expect(rowActions(row)).toEqual(['one','two']);
 expect(actionAt(row,0)).toBe('one');expect(actionAt(row,9)).toBeUndefined();
 const disabled=row.actions!.find(range=>range.disabled)!;expect(actionAt(row,disabled.start)).toBeUndefined();
 const second=row.actions!.find(range=>range.action==='two')!;expect(actionAt(row,second.start)).toBe('two');
 const cells=gridFrom([row],theme,80)[0];expect(cells.map(cell=>cell.ch).join('')).toBe(row.text);expect(cells[0]).toMatchObject({bold:true,underline:true,fg:theme.colors.accent});
 const focused=gridFrom([{...row,actions:row.actions!.map(range=>({...range,focused:range.action==='two'}))}],theme,80)[0];
 expect(focused[second.start].bg).toBe(theme.colors.selectionBackground);expect(focused[0].bg).toBeUndefined();
 const narrow=viewRows(view,10,20);expect(narrow.length).toBe(3);expect(narrow.every(row=>Array.from(row.text).length<=10)).toBe(true);
 expect(narrow.flatMap(rowActions)).toEqual(['one','two']);
 expect(uiTextViewSchema.safeParse({...view,tabs:[tabs[0],{...tabs[0],id:'other',selected:false}]}).success).toBe(false);
 expect(uiTextViewSchema.safeParse({...view,tabs:[tabs[0],{...tabs[0],action:'other',selected:false}]}).success).toBe(false);
 expect(uiTextViewSchema.safeParse({...view,tabs:[tabs[0],{...tabs[2],selected:true}]}).success).toBe(false);
 expect(uiTextViewSchema.safeParse({lines:[],tabs:Array.from({length:13},(_,index)=>({id:String(index),label:'Tab',action:String(index)}))}).success).toBe(false);
});
