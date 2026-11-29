import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import xterm, { type IBufferCell } from '@xterm/xterm';
import { act, createElement } from 'react';
import { retainRenderRow, type Cell, type WireMessage } from '@agent-compositor/protocol';

// Ink's color formatter detects process stdout at import time.
delete process.env.NO_COLOR;
process.env.FORCE_COLOR = '3';
const [{ render }, { RendererApp }, { RendererStore }] = await Promise.all([
  import('ink'),
  import('../../packages/renderer-ink/src/app.js'),
  import('../../packages/renderer-ink/src/run.js'),
]);

type Frame = {
  columns: number; rows: number; grid: Cell[][];
  split?: { column: number; left: Cell[][]; right: Cell[][] };
};
type Sample = { ms: number; bytes: number };
type Driver = { paint(frame: Frame): Promise<{ ansi: string; ms: number }>; close(): void };

const foreground = '#54a8de';
const resetStyle = '\x1b[0m';
const colored = '\x1b[1;38;2;84;168;222m';
const enterFullscreen = '\x1b[?1049h\x1b[?7l';
const move = (row: number, col: number) => `\x1b[${row + 1};${col + 1}H`;
const changeSize = (before: Frame | undefined, next: Frame) =>
  before?.columns !== next.columns || before.rows !== next.rows;

function frame(columns: number, rows: number, firstLine = 0): Frame {
  return {
    columns, rows,
    // Leave space at the right and bottom margins, including after resize.
    grid: Array.from({ length: rows - 1 }, (_, row) => {
      const line = firstLine + row;
      const prefix = `Line ${String(line).padStart(4, '0')} | `;
      const text = (prefix + 'agent output and tool progress '.repeat(6)).slice(0, columns - 1);
      return Array.from(text, (ch, col) => col < prefix.length ? { ch, fg: foreground, bold: true } : { ch });
    }),
  };
}

function streamFrames(): Frame[] {
  const initial = frame(120, 36);
  return Array.from({ length: 60 }, (_, index) => {
    const grid = initial.grid.slice();
    const row = grid.length - 1;
    grid[row] = grid[row].slice();
    for (let column = 0; column <= index; column++) grid[row][40 + column] = { ch: '#' };
    return { ...initial, grid };
  });
}

function splitScrollFrames(): Frame[] {
  const columns = 120;
  const rows = 36;
  const column = 61;
  const makeRow = (text: string) => retainRenderRow(Array.from(text, (ch, index) =>
    index < 11 ? { ch, fg: foreground, bold: true } : { ch }));
  const messages = [
    'Reading configuration and command references',
    'Found a matching test in the renderer package',
    'Streaming the active model response',
    'Tool returned results from the source tree',
    'Checking terminal cursor and color state',
  ];
  const leftHistory = Array.from({ length: rows - 2 + 60 }, (_, row) => {
    const label = `Line ${String(row).padStart(4, '0')} | `;
    return makeRow((label + messages[row % messages.length]).padEnd(column));
  });
  const right = Array.from({ length: rows - 1 }, (_, row) =>
    makeRow(`Task ${String(row).padStart(4, '0')} | still visible in the adjacent pane`));
  return Array.from({ length: 60 }, (_, offset) => {
    const left = leftHistory.slice(offset, offset + rows - 1);
    return { columns, rows, grid: left.map((line, row) => line.concat(right[row])), split: { column, left, right } };
  });
}

function applyFrame(store: InstanceType<typeof RendererStore>, previous: Frame | undefined, next: Frame) {
  store.batch(() => {
    const split = next.split;
    if (!previous) store.apply({ type: 'declare', surfaces: [
      { id: 'bench', kind: 'status-bar' },
      ...(split ? [{ id: 'adjacent', kind: 'status-bar' as const }] : []),
    ] });
    if (changeSize(previous, next)) {
      const layout: WireMessage = {
        type: 'layout', width: next.columns, height: next.rows,
        frames: [
          { surface: 'bench', x: 0, y: 0, width: split?.column ?? next.columns, height: next.rows - 1 },
          ...(split ? [{ surface: 'adjacent', x: split.column, y: 0, width: next.columns - split.column, height: next.rows - 1 }] : []),
        ],
      };
      store.apply(layout);
    }
    if (split && split.right !== previous?.split?.right) {
      store.apply({ type: 'render', surface: 'adjacent', mode: 'full', flush: false, grid: split.right });
    }
    store.apply({ type: 'render', surface: 'bench', mode: 'full', flush: true, grid: split?.left ?? next.grid });
  });
}

function inkDriver(): Driver {
  let chunks: Buffer[] = [];
  let finished = 0;
  let previous: Frame | undefined;
  const stdout = Object.assign(new Writable({
    write(chunk: Buffer, _encoding, callback) { chunks.push(chunk); callback(); },
  }), { isTTY: true, columns: 120, rows: 36, getColorDepth: () => 24 });
  const store = new RendererStore();
  stdout.write(enterFullscreen);
  let app!: ReturnType<typeof render>;
  act(() => {
    app = render(createElement(RendererApp, { store, onKey() {} }), {
      stdout, interactive: true, incrementalRendering: true,
      patchConsole: false, exitOnCtrlC: false, isScreenReaderEnabled: false,
      // Measure completed frames independently of the interactive frame-rate cap.
      maxFps: 0,
      onRender: () => { finished = performance.now(); },
    });
  });
  return {
    async paint(next) {
      const start = performance.now();
      act(() => {
        if (stdout.columns !== next.columns || stdout.rows !== next.rows) {
          stdout.columns = next.columns;
          stdout.rows = next.rows;
          stdout.emit('resize');
        }
        applyFrame(store, previous, next);
      });
      await app.waitUntilRenderFlush();
      assert(finished >= start, 'Ink did not paint the submitted frame');
      const ansi = Buffer.concat(chunks).toString();
      chunks = [];
      previous = next;
      return { ansi, ms: finished - start };
    },
    close() { act(() => app.unmount()); stdout.destroy(); },
  };
}

// This comparison uses the fixture's single-width ASCII and two styles.
function cellDriver(): Driver {
  let previous: Frame | undefined;
  const store = new RendererStore();
  return {
    async paint(next) {
      const start = performance.now();
      applyFrame(store, previous, next);
      const resized = changeSize(previous, next);
      let ansi = previous ? '' : enterFullscreen;
      if (resized) ansi += '\x1b[2J';
      for (const [row, cells] of next.grid.entries()) {
        const old = resized ? undefined : previous?.grid[row];
        if (old === cells) continue;
        const unchanged = (index: number) => cells[index].ch === old?.[index]?.ch && cells[index].bold === old?.[index]?.bold;
        for (let col = 0; col < cells.length;) {
          if (unchanged(col)) { col++; continue; }
          ansi += move(row, col);
          let bold = false;
          do {
            const cell = cells[col++];
            if (Boolean(cell.bold) !== bold) {
              bold = Boolean(cell.bold);
              ansi += bold ? colored : resetStyle;
            }
            ansi += cell.ch;
          } while (col < cells.length && !unchanged(col));
          if (bold) ansi += resetStyle;
        }
      }
      previous = next;
      return { ansi, ms: performance.now() - start };
    },
    close() {},
  };
}

async function measure(name: string, frames: Frame[], makeDriver: () => Driver) {
  const first = frames[0];
  // Match the POSIX PTY's output processing for Ink's bare line feeds.
  const terminal = new xterm.Terminal({ cols: first.columns, rows: first.rows, convertEol: true });
  const driver = makeDriver();
  const samples: Sample[] = [];
  try {
    for (const [index, next] of frames.entries()) {
      if (terminal.cols !== next.columns || terminal.rows !== next.rows) terminal.resize(next.columns, next.rows);
      const { ansi, ms } = await driver.paint(next);
      await new Promise<void>(resolve => terminal.write(ansi, resolve));
      for (let row = 0; row < next.rows; row++) {
        const expected = next.grid[row] ?? [];
        const actual = terminal.buffer.active.getLine(row);
        const context = `${name} frame ${index}, row ${row}`;
        assert(actual, context);
        assert.equal(actual.translateToString(true), expected.map(cell => cell.ch).join(''), context);
        for (const [col, cell] of expected.entries()) {
          const drawn: IBufferCell = actual.getCell(col)!;
          assert.equal(Boolean(drawn.isBold()), Boolean(cell.bold), `${context}, column ${col} bold`);
          if (cell.fg) {
            assert(drawn.isFgRGB(), `${context}, column ${col} RGB foreground`);
            assert.equal(drawn.getFgColor(), 0x54a8de, `${context}, column ${col} foreground`);
          } else assert(drawn.isFgDefault(), `${context}, column ${col} default foreground`);
        }
      }
      if (index > 0) samples.push({ ms, bytes: Buffer.byteLength(ansi) });
    }
  } finally {
    driver.close();
    terminal.dispose();
  }
  const ms = samples.map(sample => sample.ms).sort((a, b) => a - b);
  return {
    frames: samples.length,
    bytes: samples.reduce((sum, sample) => sum + sample.bytes, 0),
    medianMs: ms[Math.floor(ms.length / 2)],
    p95Ms: ms[Math.ceil(ms.length * 0.95) - 1],
  };
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const scenarios = {
  stream: streamFrames(),
  scroll: Array.from({ length: 60 }, (_, index) => frame(120, 36, index)),
  splitScroll: splitScrollFrames(),
  resize: Array.from({ length: 24 }, (_, index) => index % 2 ? frame(48, 18) : frame(120, 36)),
};
const results = [];
for (const [scenario, frames] of Object.entries(scenarios)) {
  results.push({
    scenario,
    ink: await measure(`Ink ${scenario}`, frames, inkDriver),
    cellRanges: await measure(`Cell ranges ${scenario}`, frames, cellDriver),
  });
}
console.log(JSON.stringify({
  node: process.version, platform: process.platform, arch: process.arch,
  verifiedAgainst: 'xterm visible text, bold and foreground after every frame',
  results,
}, null, 2));
