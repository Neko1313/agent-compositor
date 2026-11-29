import { describe, expect, it, vi } from "vitest";
import xterm from "@xterm/xterm";

const { default: logUpdate } = await import(new URL("./log-update.js", import.meta.resolve("ink")).href);
const { default: Output, OutputTextCache } = await import(new URL("./output.js", import.meta.resolve("ink")).href);
const columns = 80;
const rows = 16;

function screen(terminal: xterm.Terminal) {
  const buffer = terminal.buffer.active;
  return {
    cursor: [buffer.cursorX, buffer.cursorY],
    cells: Array.from({ length: rows }, (_, y) => {
      const line = buffer.getLine(y)!;
      return Array.from({ length: columns }, (_, x) => {
        const cell = line.getCell(x)!;
        return [cell.getChars(), cell.getWidth(), cell.getFgColorMode(), cell.getFgColor(),
          cell.getBgColorMode(), cell.getBgColor(), cell.isBold(), cell.isDim(), cell.isInverse(), cell.isUnderline()];
      });
    }),
  };
}

async function write(terminal: xterm.Terminal, data: string) {
  await new Promise<void>(resolve => terminal.write(data, resolve));
}

describe("Ink incremental terminal output", () => {
  it("composes disjoint styled spans in column order and falls back on overlapping wide cells", () => {
    const textCache = new OutputTextCache();
    function frame(from: number, to: number) {
      const output = new Output({width:columns,height:2,textCache});
      const draw = (x:number,y:number,text:string)=>output.write(x,y,text,{transformers:[]});
      draw(22,0,"\x1b[1m\x1b[48;5;25mright \x1b[0m");
      output.clip({x1:from,x2:to,y1:0,y2:1});
      draw(0,0,"\x1b[38;2;20;70;140mA界👩‍💻é  \x1b[0mB");
      output.unclip();
      draw(0,1,"\x1b[44mA界cd\x1b[0m");
      draw(2,1,"\x1b[1m!\x1b[0m");
      return output;
    }
    for (const [from,to] of [[0,9],[0,9],[2,5],[0,9]]) {
      const actual = frame(from,to);
      const expected = frame(from,to);
      const fallback = vi.spyOn(actual,"paintCells");
      vi.spyOn(expected,"paintRow").mockImplementation((writes,columns)=>expected.paintCells(writes,columns));
      expect(actual.get()).toEqual(expected.get());
      expect(fallback).toHaveBeenCalledTimes(1);
      expect(fallback).toHaveBeenCalledWith(expect.arrayContaining([2]),columns);
    }
  });

  it("reuses composed rows and repaints after transformed writes move, disappear, or change order", () => {
    const frameCache = {};
    const textCache = new OutputTextCache();
    const scalars = { overlay: "!", calls: 0 };
    const transform = () => {
      scalars.calls++;
      return scalars.overlay;
    };
    function makeFrame(width: number, overlayRow: number | undefined, reversed: boolean, cache?: object) {
      const output = new Output({ width, height: 3, textCache, frameCache: cache });
      const base = () => output.write(0, 0, "\x1b[44mAB界界CD\x1b[0m\nThe next row", { transformers: [] });
      const overlay = () => {
        if (overlayRow !== undefined) {
          output.clip({ x1: 0, x2: 6, y1: 0, y2: 2 });
          output.write(3, overlayRow, "overlay", { transformers: [transform] });
          output.unclip();
        }
      };
      if (reversed) {
        overlay();
        base();
      } else {
        base();
        overlay();
      }
      return output;
    }

    function check(width: number, overlayRow: number | undefined, repainted: number, reversed = false) {
      const output = makeFrame(width, overlayRow, reversed, frameCache);
      const paint = vi.spyOn(output, "paintRow");
      const calls = scalars.calls;
      const visible = output.get();
      expect(paint).toHaveBeenCalledTimes(repainted);
      expect(scalars.calls - calls).toBe(overlayRow === undefined ? 0 : 1);
      expect(visible).toEqual(makeFrame(width, overlayRow, reversed).get());
      expect(visible.height).toBe(3);
    }

    check(columns, 0, 2);
    check(columns, 0, 0);
    scalars.overlay = "?";
    check(columns, 0, 1);
    check(columns, 1, 2);
    check(columns, 1, 1, true);
    check(columns, undefined, 1);
    check(columns + 1, undefined, 2);
  });

  it("reuses a shifted row only when all its writes match", () => {
    const frameCache = {};
    const initial = new Output({ width: columns, height: 3, frameCache });
    initial.write(0, 0, "first\nshared\nlast", { transformers: [] });
    initial.write(12, 1, "\x1b[1mstill here\x1b[0m", { transformers: [] });
    initial.get();

    const next = new Output({ width: columns, height: 3, frameCache });
    next.write(0, 0, "shared\nlast\nshared", { transformers: [] });
    next.write(12, 0, "\x1b[1mstill here\x1b[0m", { transformers: [] });
    const paint = vi.spyOn(next, "paintRow");
    expect(next.get().output).toBe("shared      \x1b[1mstill here\x1b[22m\nlast\nshared");
    expect(paint).toHaveBeenCalledTimes(1);
    expect(paint.mock.calls[0][0]).toEqual([0, "shared"]);
  });

  it("preserves compound styles on clipped wide cells and resets them before adjacent writes", async () => {
    const actual = new xterm.Terminal({ cols: columns, rows, convertEol: true });
    const reference = new xterm.Terminal({ cols: columns, rows, convertEol: true });
    const textCache = new OutputTextCache();
    try {
      for (const suffix of ["end", "new"]) {
        const output = new Output({ width: columns, height: 2, textCache });
        output.clip({ x1: 2, x2: 7, y1: 0, y2: 2 });
        output.write(0, 0, "\x1b[1m\x1b[2m\x1b[48;5;25mA界B\nCD\x1b[22m\x1b[49m!", { transformers: [] });
        output.unclip();
        output.write(4, 0, suffix, { transformers: [] });
        actual.reset();
        reference.reset();
        await write(actual, output.get().output);
        await write(reference, `  \x1b[1m\x1b[2m\x1b[48;5;25m B\x1b[0m${suffix}\n  !`);
        expect(screen(actual)).toEqual(screen(reference));
      }
    } finally {
      actual.dispose();
      reference.dispose();
    }
  });

  it("paints disjoint styled edits and jumps over consecutive unchanged rows", async () => {
    const actual = new xterm.Terminal({ cols: columns, rows, convertEol: true });
    const reference = new xterm.Terminal({ cols: columns, rows, convertEol: true });
    try {
      let data = "";
      const render = logUpdate.create({ columns, write(chunk: string) { data += chunk; } },
        { showCursor: true, incremental: true });
      const suffix = " - retain this visible text and its trailing columns";
      const oldRow = `item \x1b[1m\x1b[48;5;25mA\x1b[49m\x1b[22m = 42${suffix}`;
      const newRow = `item \x1b[38;2;45;150;212mB\x1b[39m = 43${suffix}`;
      const untouched = Array.from({ length: 8 }, (_, index) => `unchanged row ${index}`);
      const next = ["banner", ...untouched, newRow].join("\n");
      render(["banner", ...untouched, oldRow].join("\n"));
      await write(actual, data);
      data = "";
      render(next);
      expect(data).toContain("\x1b[9E");
      expect(data).not.toContain(suffix);
      expect(data).not.toContain("\x1b[K");
      await write(actual, data);
      await write(reference, next);
      expect(screen(actual)).toEqual(screen(reference));
    } finally {
      actual.dispose();
      reference.dispose();
    }
  });

  it.each([
    ["full-width edge", "X".repeat(columns), "Y" + "X".repeat(columns - 1)],
    ["wide graphemes", "a界b", "a界c"],
    ["shorter line", "long rendered row", "short"],
  ])("matches a fresh frame with %s and a trailing newline", async (_name, previous, next) => {
    const actual = new xterm.Terminal({ cols: columns, rows, convertEol: true });
    const reference = new xterm.Terminal({ cols: columns, rows, convertEol: true });
    try {
      let data = "";
      const render = logUpdate.create({ columns, write(chunk: string) { data += chunk; } },
        { showCursor: true, incremental: true });
      const frame = (line: string) => `first\n${line}\nthird\nfourth\n`;
      render.setCursorPosition({ x: 2, y: 0 });
      render(frame(previous));
      await write(actual, data);
      data = "";
      render.setCursorPosition({ x: 1, y: 2 });
      render(frame(next));
      await write(actual, data);
      await write(reference, frame(next) + "\x1b[2A\x1b[2G");
      expect(screen(actual)).toEqual(screen(reference));
    } finally {
      actual.dispose();
      reference.dispose();
    }
  });
});
