import React, { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { renderToString, Box, Text } from "ink";
import chalk from "chalk";
import { retainRenderRow } from "@agent-compositor/protocol";
import { RendererStore } from "../src/run.js";
import { RendererApp } from "../src/app.js";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const declareAndRender = (store: RendererStore) => {
  act(() => {
    store.apply({
      type: "declare",
      surfaces: [
        { id: "session", kind: "pane", title: "session" },
        { id: "status", kind: "status-bar" },
      ],
    });
    store.apply({
      type: "render",
      surface: "session",
      mode: "full",
      flush: true,
      grid: [
        [{ ch: "h" }, { ch: "i" }],
        [{ ch: "o" }, { ch: "k" }],
      ],
    });
    store.apply({
      type: "render",
      surface: "status",
      mode: "full",
      flush: true,
      grid: [[{ ch: "R" }, { ch: "E" }, { ch: "A" }, { ch: "D" }, { ch: "Y" }]],
    });
  });
};

describe("RendererApp", () => {
  it("draws declared surfaces with content", () => {
    const store = new RendererStore();
    const onKey = vi.fn();
    const app = render(<RendererApp store={store} onKey={onKey} />);
    declareAndRender(store);
    const frame = app.lastFrame()!;
    expect(frame).toContain("hi");
    expect(frame).toContain("ok");
    expect(frame).toContain("READY");
    app.unmount();
  });

  it("panes get a border, the status bar does not", () => {
    const store = new RendererStore();
    const app = render(<RendererApp store={store} onKey={() => {}} />);
    declareAndRender(store);
    const frame = app.lastFrame()!;
    expect(frame).toMatch(/[╭┌]/); // rounded/square border on the pane
    const statusLine = frame.split("\n").find((l) => l.includes("READY"))!;
    expect(statusLine).not.toMatch(/[╭┌│]/);
    app.unmount();
  });

  it("renders only rows visible inside a positioned frame and reveals retained rows on resize", () => {
    const store = new RendererStore();
    const app = render(<RendererApp store={store} onKey={() => {}} />);
    const layout = (height: number) => store.apply({
      type: "layout", width: 30, height,
      frames: [{ surface: "session", x: 0, y: 0, width: 30, height }],
    });
    act(() => {
      store.apply({ type: "declare", surfaces: [{ id: "session", kind: "pane", title: "Conversation" }] });
      layout(5);
    });
    const grid = store.state.grid("session")!;
    const renderSegments = vi.spyOn(grid, "renderSegments");
    act(() => {
      store.apply({
        type: "render", surface: "session", mode: "full", flush: true,
        grid: Array.from({ length: 1000 }, (_, row) => Array.from(`row ${row}!`, ch => ({ ch }))),
      });
    });
    expect(renderSegments.mock.calls.map(([row]) => row)).toEqual([0, 1]);
    expect(app.lastFrame()).toContain("row 1!");
    expect(app.lastFrame()).not.toContain("row 2!");

    renderSegments.mockClear();
    act(() => store.apply({
      type: "render", surface: "session", mode: "diff", flush: true,
      ops: [{ op: "set", row: 2, col: 0, cells: Array.from("updated!", ch => ({ ch })) }],
    }));
    expect(renderSegments.mock.calls.every(([row]) => row < 2)).toBe(true);
    expect(app.lastFrame()).not.toContain("updated!");

    renderSegments.mockClear();
    act(() => layout(6));
    expect(renderSegments.mock.calls.map(([row]) => row)).toEqual([0, 1, 2]);
    expect(app.lastFrame()).toContain("updated!");

    act(() => layout(2));
    expect(app.lastFrame()).not.toContain("row 0!");
    app.unmount();
  });

  it("diff renders update the frame after flush", () => {
    const store = new RendererStore();
    const app = render(<RendererApp store={store} onKey={() => {}} />);
    declareAndRender(store);
    act(() => {
      store.apply({
        type: "render",
        surface: "session",
        mode: "diff",
        flush: true,
        ops: [{ op: "set", row: 0, col: 0, cells: [{ ch: "b" }, { ch: "y" }, { ch: "e" }] }],
      });
    });
    const frame = app.lastFrame()!;
    expect(frame).toContain("bye");
    expect(frame).not.toContain("hi ");
    app.unmount();
  });

  it("keeps Ink span styling and truncation while rendering literal control characters", () => {
    const level = chalk.level;
    chalk.level = 3;
    try {
      const store = new RendererStore();
      store.apply({ type: "declare", surfaces: [{ id: "status", kind: "status-bar" }] });
      store.apply({
        type: "render", surface: "status", mode: "full", flush: true,
        grid: [[
          { ch: "巨", fg: "cyanBright", bold: true },
          { ch: "b", bg: "ansi256(44)", dim: true, underline: true },
          { ch: "c", fg: "rgb(99, 128, 255)", italic: true },
          { ch: "\x1b" }, { ch: "[" }, { ch: "H" },
        ]],
      });
      const expected = (columns: number) => renderToString(
        <Box flexDirection="column" overflow="hidden">
          <Box height={1}>
            <Text wrap="truncate-end">
              <Text color="cyanBright" bold>巨</Text>
              <Text backgroundColor="ansi256(44)" dimColor underline>b</Text>
              <Text color="rgb(99, 128, 255)" italic>c</Text>
              <Text>{"\\u001b[H"}</Text>
            </Text>
          </Box>
        </Box>,
        { columns },
      );
      for (const columns of [7, 30]) {
        const actual = renderToString(<RendererApp store={store} onKey={() => {}} />, { columns });
        expect(actual).toBe(expected(columns));
      }

      vi.stubEnv("INK_SCREEN_READER", "true");
      const app = render(<RendererApp store={store} onKey={() => {}} />);
      try {
        expect(app.lastFrame()?.trim()).toBe("巨bc\\u001b[H");
      } finally {
        app.unmount();
        vi.unstubAllEnvs();
      }
    } finally {
      chalk.level = level;
    }
  });

  it('does not scan rows in an unchanged surface when another surface flushes', () => {
    const store = new RendererStore();
    const app = render(<RendererApp store={store} onKey={() => {}} />);
    declareAndRender(store);
    const statusRows = vi.spyOn(store.state.grid('status')!, 'renderSegments');
    act(() => store.apply({ type: 'render', surface: 'session', mode: 'diff', flush: true,
      ops: [{ op: 'set', row: 0, col: 0, cells: [{ ch: 'n' }, { ch: 'e' }, { ch: 'w' }] }] }));
    expect(app.lastFrame()).toContain('new');
    expect(app.lastFrame()).toContain('READY');
    expect(statusRows).not.toHaveBeenCalled();
    act(() => store.apply({ type: 'render', surface: 'status', mode: 'full', flush: true, grid: [[{ ch: 'X' }]] }));
    expect(statusRows).toHaveBeenCalledOnce();
    expect(app.lastFrame()).toContain('X');
    app.unmount();
  });

  it("reuses styled text at new positions and clips it to the current pane width", () => {
    const level = chalk.level;
    chalk.level = 3;
    const store = new RendererStore();
    const app = render(<RendererApp store={store} onKey={() => {}} />);
    try {
      const row = retainRenderRow(Array.from("界ab", ch => ({ ch, fg: "cyanBright", bold: true })));
      const other = retainRenderRow(Array.from("tool", ch => ({ ch, fg: "green" })));
      const layout = (x: number, width: number) => store.apply({
        type: "layout", width: 12, height: 4,
        frames: [{ surface: "status", x, y: 0, width, height: 2 }],
      });
      const paint = (grid: typeof row[]) => store.apply({ type: "render", surface: "status", mode: "full", flush: true, grid });
      act(() => {
        store.apply({ type: "declare", surfaces: [{ id: "status", kind: "status-bar" }] });
        layout(0, 6);
        paint([other, row]);
      });
      const initial = app.lastFrame()!.split("\n");
      act(() => paint([row, other]));
      const full = app.lastFrame()!;
      expect(full).toContain(chalk.bold.cyanBright("界ab"));
      expect(full.split("\n").slice(0, 2)).toEqual([initial[1], initial[0]]);

      act(() => layout(3, 3));
      const clipped = app.lastFrame()!;
      const fresh = renderToString(<RendererApp store={store} onKey={() => {}} />, { columns: 12 });
      expect(clipped.trimEnd()).toBe(fresh.trimEnd());
      expect(clipped).not.toContain("界ab");

      act(() => layout(0, 6));
      expect(app.lastFrame()).toBe(full);
    } finally {
      app.unmount();
      chalk.level = level;
    }
  });

  it("keystrokes on the focused surface become protocol input", () => {
    const store = new RendererStore();
    const onKey = vi.fn();
    const app = render(<RendererApp store={store} onKey={onKey} />);
    declareAndRender(store);
    act(() => {
      app.stdin.write("x");
    });
    expect(onKey).toHaveBeenCalledWith("session", { kind: "text", text: "x" });
    act(() => {
      app.stdin.write("\r");
    });
    expect(onKey).toHaveBeenCalledWith("session", { kind: "key", key: "enter", modifiers: [] });
    app.unmount();
  });

  it("focus message retargets input", () => {
    const store = new RendererStore();
    const onKey = vi.fn();
    const app = render(<RendererApp store={store} onKey={onKey} />);
    declareAndRender(store);
    act(() => {
      store.apply({ type: "focus", surface: "status" });
    });
    act(() => {
      app.stdin.write("q");
    });
    expect(onKey).toHaveBeenCalledWith("status", { kind: "text", text: "q" });
    app.unmount();
  });

  it("marks bracketed paste as text even for a single command character", () => {
    const store = new RendererStore();
    const onKey = vi.fn();
    const app = render(<RendererApp store={store} onKey={onKey} />);
    declareAndRender(store);
    act(() => {
      app.stdin.write("\x1b[200~q\x1b[201~");
    });
    expect(onKey.mock.calls).toEqual([["session", {kind: "text", text: "q", paste: true}]]);
    app.unmount();
  });
});

it('keeps styled spans in one constrained text row after a narrow layout',()=>{
  const store=new RendererStore();const app=render(<RendererApp store={store} onKey={()=>{}} />);
  act(()=>{
    store.apply({type:'declare',surfaces:[{id:'session',kind:'pane',title:'Conversation'}]});
    store.apply({type:'layout',width:60,height:20,frames:[{surface:'session',x:0,y:0,width:30,height:18}]});
    store.apply({type:'render',surface:'session',mode:'full',flush:true,grid:[Array.from('Markdown verified',ch=>({ch,bold:true,fg:'#8fc7dd'})),[...Array.from('Bold text',ch=>({ch,bold:true})),...Array.from(' and italic',ch=>({ch,italic:true}))]]});
  });
  const frame=app.lastFrame()!.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'');
  expect(frame).toContain('Markdown verified');expect(frame).toContain('Bold text and italic');app.unmount();
});
