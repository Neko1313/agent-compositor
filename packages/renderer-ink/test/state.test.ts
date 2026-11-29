import { describe, expect, it } from "vitest";
import type { WireMessage } from "@agent-compositor/protocol";
import { RendererState } from "../src/state.js";
import { RendererStore } from '../src/run.js';

const declare = (id: string, kind: "pane" | "status-bar" = "pane"): WireMessage => ({
  type: "declare",
  surfaces: [{ id, kind }],
});

it('notifies Ink once with the updated layout, focus and all surfaces in a batch', () => {
  const store = new RendererStore();
  const seen: unknown[] = [];
  store.subscribe(() => seen.push({
    focused: store.state.focused,
    width: store.state.layout?.width,
    conversation: store.state.grid('conversation')?.toLines(),
    input: store.state.grid('input')?.toLines(),
  }));
  store.batch(() => {
    store.apply(declare('conversation'));
    store.apply(declare('input'));
    store.apply({ type: 'layout', width: 60, height: 20, frames: [{ surface: 'conversation', x: 0, y: 0, width: 60, height: 15 }] });
    store.apply({ type: 'focus', surface: 'input' });
    store.apply({ type: 'render', mode: 'full', surface: 'conversation', flush: true, grid: [[{ ch: 'A' }]] });
    store.batch(() => store.apply({ type: 'render', mode: 'full', surface: 'input', flush: true, grid: [[{ ch: 'B' }]] }));
    expect(seen).toEqual([]);
  });
  expect(seen).toEqual([{ focused: 'input', width: 60, conversation: ['A'], input: ['B'] }]);
  store.batch(() => store.apply({ type: 'focus', surface: 'input' }));
  expect(seen).toHaveLength(1);
  store.apply({ type: 'focus', surface: 'conversation' });
  expect(seen).toHaveLength(2);
});

describe("RendererState", () => {
  it("declare registers surfaces and focuses the first", () => {
    const s = new RendererState();
    expect(s.apply(declare("session"))).toBe(true);
    s.apply(declare("status", "status-bar"));
    expect(s.surfaceList().map((x) => x.id)).toEqual(["session", "status"]);
    expect(s.focused).toBe("session");
  });

  it("full render installs a grid and can move focus", () => {
    const s = new RendererState();
    s.apply(declare("session"));
    s.apply(declare("status", "status-bar"));
    const changed = s.apply({
      type: "render",
      surface: "status",
      mode: "full",
      flush: true,
      focused: true,
      grid: [[{ ch: "R", bold: true }, { ch: "E", bold: true }, { ch: "A", bold: true }, { ch: "D", bold: true }, { ch: "Y", bold: true }]],
    });
    expect(changed).toBe(true);
    expect(s.focused).toBe("status");
    expect(s.grid("status")!.toLines()).toEqual(["READY"]);
  });

  it("diff renders repaint only on flush", () => {
    const s = new RendererState();
    s.apply(declare("session"));
    s.apply({ type: "render", surface: "session", mode: "full", flush: true, grid: [[{ ch: "a" }]] });
    expect(s.apply({ type: "render", surface: "session", mode: "diff", flush: false, ops: [{ op: "set", row: 0, col: 0, cells: [{ ch: "b" }] }] })).toBe(false);
    expect(s.grid("session")!.toLines()).toEqual(["b"]); // state updated even before flush
    expect(s.apply({ type: "render", surface: "session", mode: "diff", flush: true, ops: [{ op: "set", row: 0, col: 0, cells: [{ ch: "c" }] }] })).toBe(true);
    expect(s.grid("session")!.toLines()).toEqual(["c"]);
  });

  it("focus message switches the focused surface", () => {
    const s = new RendererState();
    s.apply(declare("session"));
    s.apply(declare("status", "status-bar"));
    expect(s.apply({ type: "focus", surface: "status" })).toBe(true);
    expect(s.focused).toBe("status");
    expect(s.apply({ type: "focus", surface: "ghost" })).toBe(false);
  });

  it("rendering an undeclared surface creates an implicit pane", () => {
    const s = new RendererState();
    s.apply({ type: "render", surface: "ad-hoc", mode: "full", flush: true, grid: [[{ ch: "x" }]] });
    expect(s.surfaceList().map((x) => x.id)).toEqual(["ad-hoc"]);
    expect(s.grid("ad-hoc")!.toLines()).toEqual(["x"]);
  });

  it("non-visual messages never dirty the state", () => {
    const s = new RendererState();
    s.apply(declare("session"));
    expect(s.apply({ type: "invalidate", surface: "session" })).toBe(false);
    expect(
      s.apply({ type: "input", surface: "session", data: { kind: "text", text: "x" } }),
    ).toBe(false);
  });
});

it('treats reordered wire fields as the same layout and tracks visual field changes', () => {
  const state = new RendererState();
  const chrome = { border: 'gray', accent: 'blue', text: 'white', muted: 'gray', titleBackground: 'black', warning: 'red', borderStyle: 'single', controls: 'focus' } as const;
  const frame = { surface: 'session', x: 0, y: 0, width: 80, height: 24, chrome };
  const layout = { type: 'layout' as const, width: 80, height: 24, frames: [frame] };
  const { controls, ...colors } = chrome;
  expect(state.apply(layout)).toBe(true);
  expect(state.apply({ height: 24, width: 80, frames: [{ ...frame, chrome: { controls, ...colors }, hovered: undefined }], type: 'layout' })).toBe(false);
  expect(state.apply({ ...layout, frames: [{ ...frame, hovered: true }] })).toBe(true);
  expect(state.apply({ ...layout, frames: [{ ...frame, hovered: true, chrome: { ...chrome, accent: 'cyan' } }] })).toBe(true);
  expect(state.apply({ type: 'declare', surfaces: [{ title: 'Main', id: 'session', kind: 'pane' }] })).toBe(true);
  expect(state.apply({ type: 'declare', surfaces: [{ id: 'session', kind: 'pane', title: 'Main' }] })).toBe(false);
  expect(state.apply({ type: 'declare', surfaces: [{ id: 'session', kind: 'pane', title: 'Renamed' }] })).toBe(true);
});

it('masks only the native image rectangle and restores the underlying cells when it moves or disappears', () => {
  const state = new RendererState(true);
  const grid = ['AAA', 'BBB', 'CCC'].map(value => [...value].map(ch => ({ ch, bold: true })));
  const raster = { width: 1, height: 1, rgba: 'AAECAw==', column: 1, row: 1, columns: 2, rows: 1 };
  const message = { type: 'render' as const, mode: 'full' as const, flush: true, surface: 'session', grid };
  state.apply({ ...message, raster });
  const cells = state.grid('session')!;
  const lines = () => Array.from({ length: cells.height }, (_, i) => cells.renderSegments(i).map(segment => segment.text).join(''));
  expect(lines()).toEqual(['AAA', 'B  ', 'CCC']);
  const first = cells.renderSegments(0), masked = cells.renderSegments(1);
  expect(masked[1].style.bold).toBeUndefined();
  state.apply({ ...message, raster: { ...raster, rgba: 'BAUGBw==' } });
  expect(state.textChanged).toBe(false);
  expect(cells.renderSegments(1)).toBe(masked);
  state.apply({ ...message, raster: { ...raster, row: 2, column: 2 } });
  expect(lines()).toEqual(['AAA', 'BBB', 'CC ']);
  expect(cells.renderSegments(0)).toBe(first);
  state.apply(message);
  expect(lines()).toEqual(['AAA', 'BBB', 'CCC']);
  expect(cells.renderSegments(2)[0].style.bold).toBe(true);
  expect(grid[1].map(cell => cell.ch).join('')).toBe('BBB');
});

it('changes native pixels without marking unchanged text, layout or declarations dirty',()=>{
 const state=new RendererState(true);
 const layout={type:'layout' as const,width:30,height:15,frames:[{surface:'image',x:0,y:0,width:20,height:10}]};
 expect(state.apply(layout)).toBe(true);expect(state.apply(structuredClone(layout))).toBe(false);
 const declare={type:'declare' as const,surfaces:[{id:'image',kind:'pane' as const,title:'Image'}]};
 expect(state.apply(declare)).toBe(true);expect(state.apply(structuredClone(declare))).toBe(false);
 const raster={width:1,height:1,rgba:Buffer.from([255,0,0,255]).toString('base64'),column:0,row:0,columns:1,rows:1};
 const render={type:'render' as const,surface:'image',mode:'full' as const,flush:true,grid:[[{ch:' '}]],raster};
 expect(state.apply(render)).toBe(true);
 const next={...raster,rgba:Buffer.from([0,255,0,255]).toString('base64')};
 expect(state.apply({...render,raster:next})).toBe(true);expect(state.textChanged).toBe(false);expect(state.rasterChanged).toBe(true);expect(state.rasters.get('image')).toEqual(next);
 expect(state.apply({...render,raster:undefined})).toBe(true);expect(state.textChanged).toBe(false);expect(state.rasterChanged).toBe(true);expect(state.rasters.has('image')).toBe(false);
});
