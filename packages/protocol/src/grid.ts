import type { RenderMessage } from "./messages.js";
import type { Cell, StyledCell } from "./cell.js";
import { blankCell, styleKey } from "./cell.js";

type DiffOp = NonNullable<RenderMessage["ops"]>[number];
type CellRectangle = Pick<NonNullable<RenderMessage['raster']>, 'row' | 'column' | 'rows' | 'columns'>;

export interface Segment {
  text: string;
  style: Omit<StyledCell, "ch">;
}

export interface Cursor {
  row: number;
  col: number;
}

type RenderSegments = readonly Readonly<Segment>[];
const emptySegments: RenderSegments = Object.freeze([]);
const maskedCell = blankCell();
const retainedRows = new WeakSet<Cell[]>();

/** Create an owned, immutable row that an in-process renderer can retain by identity. */
export function retainRenderRow(cells: readonly Cell[]): Cell[] {
  const row = cells.map(cell => Object.freeze({ ...cell }));
  Object.freeze(row);
  retainedRows.add(row);
  return row;
}

function equalRows(current: Cell[], next: Cell[], blankStart = 0, blankEnd = 0): boolean {
  if (current.length !== next.length) return false;
  for (let column = 0; column < current.length; column++) {
    const a = current[column];
    const b = column >= blankStart && column < blankEnd ? maskedCell : next[column];
    if (a.ch !== b.ch || a.fg !== b.fg || a.bg !== b.bg || a.bold !== b.bold || a.dim !== b.dim ||
        a.italic !== b.italic || a.underline !== b.underline) return false;
  }
  return true;
}

/**
 * A surface's virtual cell grid. Neovim-style semantics: a full render
 * replaces everything; diff ops mutate in place and a flush repaints.
 * The grid grows to fit ops; rows are ragged only until a full render
 * or a wide op regularizes them.
 */
export class SurfaceGrid {
  private rows: Cell[][] = [];
  private changeCount = 0;
  private readonly renderCache = new WeakMap<Cell[], { plain?: RenderSegments; cursor?: { column: number; segments: RenderSegments } }>();
  cursor: Cursor | undefined;

  /** Changes only when a full render modifies cells or diff ops are applied. */
  get revision(): number { return this.changeCount; }

  get width(): number {
    let w = 0;
    for (const row of this.rows) w = Math.max(w, row.length);
    return w;
  }

  get height(): number {
    return this.rows.length;
  }

  equals(grid:Cell[][]):boolean {
    return this.rows.length === grid.length && this.rows.every((row, index) => equalRows(row, grid[index]));
  }

  applyFull(grid: Cell[][], blankRegion?: CellRectangle): boolean {
    let rows = this.rows.length === grid.length ? undefined : this.rows.slice(0, grid.length);
    for (let index = 0; index < grid.length; index++) {
      const row = grid[index];
      const current = this.rows[index];
      const mask = blankRegion && index >= blankRegion.row && index < blankRegion.row + blankRegion.rows ? blankRegion : undefined;
      const start = mask?.column ?? 0;
      const end = start + (mask?.columns ?? 0);
      const retained = end <= start && retainedRows.has(row);
      if (current === row && retained) continue;
      if (current && equalRows(current, row, start, end)) continue;
      rows ??= this.rows.slice();
      rows[index] = retained ? row : row.map((cell, column) => column >= start && column < end ? blankCell() : { ...cell });
    }
    if (!rows) return false;
    this.rows = rows;
    this.changeCount++;
    return true;
  }

  applyOps(ops: DiffOp[]): void {
    for (const op of ops) {
      switch (op.op) {
        case "clear":
          this.rows = [];
          this.cursor = undefined;
          break;
        case "set":
          this.set(op.row, op.col, op.cells);
          break;
        case "scroll":
          this.scroll(op.rows);
          break;
        case "cursor":
          this.cursor = { row: op.row, col: op.col };
          break;
      }
    }
    if (ops.length) this.changeCount++;
  }

  private ensureRow(row: number): Cell[] {
    while (this.rows.length <= row) this.rows.push([]);
    return this.rows[row];
  }

  private set(row: number, col: number, cells: Cell[]): void {
    let target = this.ensureRow(row);
    if (retainedRows.has(target)) target = this.rows[row] = target.slice();
    this.renderCache.delete(target);
    while (target.length < col) target.push(blankCell());
    for (let i = 0; i < cells.length; i++) {
      target[col + i] = { ...cells[i] };
    }
  }

  /** Positive n scrolls content up n rows; negative scrolls down. Blank rows fill the gap. */
  private scroll(n: number): void {
    const width = this.width;
    if (n > 0) {
      this.rows = this.rows.slice(n);
      for (let i = 0; i < n; i++) this.rows.push(Array.from({ length: width }, blankCell));
    } else if (n < 0) {
      this.rows = Array.from({ length: -n }, () => Array.from({ length: width }, blankCell)).concat(this.rows);
    }
  }

  /** Row content as styled segments, consecutive same-style cells merged. */
  segments(row: number, inverseAt?: Cursor): Segment[] {
    return this.mergeSegments(this.rows[row] ?? [], inverseAt?.row === row ? inverseAt.col : undefined);
  }

  /** Immutable segments retain identity while the row and its cursor column match. */
  renderSegments(row: number, inverseAt?: Cursor): RenderSegments {
    const cells = this.rows[row];
    if (!cells?.length) return emptySegments;
    let cache = this.renderCache.get(cells);
    if (!cache) {
      cache = {};
      this.renderCache.set(cells, cache);
    }
    const column = inverseAt?.row === row ? inverseAt.col : undefined;
    if (column === undefined || column < 0 || column >= cells.length) {
      return cache.plain ??= this.immutableSegments(cells);
    }
    if (cache.cursor?.column !== column) cache.cursor = { column, segments: this.immutableSegments(cells, column) };
    return cache.cursor.segments;
  }

  private immutableSegments(cells: Cell[], column?: number): RenderSegments {
    return Object.freeze(this.mergeSegments(cells, column).map(segment => {
      Object.freeze(segment.style);
      return Object.freeze(segment);
    }));
  }

  private mergeSegments(cells: Cell[], column?: number): Segment[] {
    if (cells.length === 0) return [];
    const out: Segment[] = [];
    let cur: StyledCell = column === 0 ? { ...cells[0], inverse: true } : cells[0];
    let key = styleKey(cur);
    let text = cur.ch;
    const push = (c: StyledCell) => {
      const { ch: _ch, ...style } = c;
      out.push({ text, style });
    };
    for (let i = 1; i < cells.length; i++) {
      const c: StyledCell = column === i ? { ...cells[i], inverse: true } : cells[i];
      const nextKey = styleKey(c);
      if (nextKey === key) {
        text += c.ch;
      } else {
        push(cur);
        cur = c;
        key = nextKey;
        text = c.ch;
      }
    }
    push(cur);
    return out;
  }

  /** Plain-text lines (styles dropped) — handy for tests, snapshots, headless mode. */
  toLines(): string[] {
    return this.rows.map((row) => row.map((c) => c.ch).join("").replace(/\s+$/, ""));
  }
}
