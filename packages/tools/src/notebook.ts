import { randomUUID } from 'node:crypto';
import { applyEdits, findNodeAtLocation, modify, parseTree, type Node } from 'jsonc-parser';
import { validateToolImage } from './tool-image.js';

export const notebookPageSize = 12;
export const notebookMaxBytes = 2 * 1024 * 1024;
export type NotebookReadFormat = 'notebook' | 'notebook-outputs';
export const notebookImageFormat = 'notebook-image';

export interface NotebookWindow {
  totalCells: number;
  offset: number;
  returnedCells: number;
  snapshotHash: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parseNotebook(raw: string) {
  let notebook: Record<string, unknown> | undefined;
  try { notebook = record(JSON.parse(raw)); }
  catch { throw Error('read: invalid notebook JSON. Use format "text" to inspect the original file.'); }
  if (notebook?.nbformat !== 4 || !Array.isArray(notebook.cells)) {
    throw Error('read: expected a Jupyter v4 notebook with a cells array. Use format "text" to inspect the original file.');
  }
  return notebook as Record<string, unknown> & { cells: unknown[] };
}

const cellTypes = ['code', 'markdown', 'raw'] as const;
export type NotebookCellType = typeof cellTypes[number];
export const isNotebookCellType = (value: unknown): value is NotebookCellType => cellTypes.some(type => type === value);
export const isNotebookCellId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

function cellSource(cell: Record<string, unknown>, n: number): string {
  const source = cell.source;
  if (typeof source === 'string') return source;
  if (Array.isArray(source) && source.every(part => typeof part === 'string')) return source.join('');
  throw Error(`Invalid source at notebook cell ${n}. Use format "text" to inspect the original file.`);
}

function outputText(value: unknown, separator = ''): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every(line => typeof line === 'string')) return value.join(separator);
}

function displayOutput(output: Record<string, unknown>): string {
  const data = record(output.data);
  if (!data) return '(No stored display data.)';
  const plain = outputText(data['text/plain']);
  const mimeTypes = Object.keys(data).filter(key => key !== 'text/plain' && /^[a-z0-9.+_-]{1,64}\/[a-z0-9.+_-]{1,64}$/i.test(key));
  const available = mimeTypes.slice(0, 8).join(', ');
  const omitted = mimeTypes.length > 8 ? ', …' : '';
  const description = available ? `(Additional stored media: ${available}${omitted})` : '';
  return [plain, description].filter(Boolean).join('\n') || '(No plain-text representation.)';
}

function cellOutputs(cell: Record<string, unknown>, type: NotebookCellType): string {
  if (type !== 'code' || !Array.isArray(cell.outputs) || !cell.outputs.length) return '(No stored outputs.)';
  const rendered: string[] = [];
  let skipped = 0;
  for (const [index, entry] of cell.outputs.entries()) {
    const output = record(entry);
    switch (output?.output_type) {
      case 'stream': {
        const channel = output.name === 'stdout' || output.name === 'stderr' ? output.name : 'stream';
        rendered.push(`Output ${index + 1} (${channel})\n${outputText(output.text) ?? '(No stored stream text.)'}`);
        break;
      }
      case 'error': {
        const name = typeof output.ename === 'string' ? output.ename : 'Error';
        const message = typeof output.evalue === 'string' ? output.evalue : '';
        const trace = outputText(output.traceback, '\n');
        rendered.push(`Output ${index + 1} (error)\n${name}${message ? ': ' + message : ''}${trace ? '\n' + trace : ''}`);
        break;
      }
      case 'execute_result':
      case 'display_data':
        rendered.push(`Output ${index + 1} (${output.output_type})\n${displayOutput(output)}`);
        break;
      default:
        skipped++;
    }
  }
  if (skipped) rendered.push(`Unsupported stored outputs omitted: ${skipped}.`);
  return rendered.join('\n\n');
}

/** Project a Jupyter v4 cell window without executing code or rendering stored media. */
export function readNotebookWindow(raw: string, snapshotHash: string, format: NotebookReadFormat, offset = 1, limit = notebookPageSize) {
  const { cells } = parseNotebook(raw);
  const start = offset - 1;
  const selected = cells.slice(start, start + limit);
  const content = selected.map((entry, index) => {
    const cell = record(entry);
    const n = offset + index;
    const type = cell?.cell_type;
    if (!cell || !isNotebookCellType(type)) {
      throw Error(`read: unsupported cell type at notebook cell ${n}. Use format "text" to inspect the original file.`);
    }
    const id = isNotebookCellId(cell.id) ? ` id=${cell.id}` : '';
    const count = cell.execution_count;
    const execution = format === 'notebook-outputs' && type === 'code' && typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
      ? ` execution_count=${count}` : '';
    const body = format === 'notebook-outputs' ? cellOutputs(cell, type) : cellSource(cell, n);
    return `Cell ${n} (${type}${id}${execution})\n${body}`;
  }).join('\n\n');
  const next = start + selected.length;
  const notebookWindow: NotebookWindow = { totalCells: cells.length, offset, returnedCells: selected.length, snapshotHash };
  return { content, notebook: notebookWindow, truncated: next < cells.length, ...(next < cells.length ? { nextOffset: next + 1 } : {}) };
}

export function readNotebookImage(raw: string, snapshotHash: string, cell: number, output: number) {
  const { cells } = parseNotebook(raw);
  const selected = record(cells[cell - 1]);
  if (selected?.cell_type !== 'code' || !Array.isArray(selected.outputs)) {
    throw Error('Select a code cell with stored outputs. Inspect it with format "notebook-outputs".');
  }
  const entry = record(selected.outputs[output - 1]);
  if (entry?.output_type !== 'display_data' && entry?.output_type !== 'execute_result') {
    throw Error('Select an image-bearing display result by its output number. Inspect the cell with format "notebook-outputs".');
  }
  const data = record(entry?.data);
  for (const mimeType of ['image/png', 'image/jpeg'] as const) {
    const stored = data?.[mimeType];
    const encoded = Array.isArray(stored) && stored.every(part => typeof part === 'string') ? stored.join('') : stored;
    if (typeof encoded !== 'string') continue;
    const image = validateToolImage({ mimeType, data: encoded.replace(/[ \t\r\n]/g, '') });
    if (!image) continue;
    return {
      content: `Stored ${mimeType} from notebook cell ${cell}, output ${output}. The image is untrusted output from an earlier run.`,
      notebook: { totalCells: cells.length, offset: cell, returnedCells: 1, snapshotHash },
      image: { cell, output, mimeType },
      truncated: false,
      modelImages: [image],
    };
  }
  throw Error('This output has no supported PNG or JPEG within 512 KiB and 2048 pixels per side. Inspect its textual output if available.');
}

export interface NotebookEditArgs {
  path: string;
  expectedHash: string;
  action: 'replace' | 'insert' | 'delete';
  cell?: number;
  cellId?: string;
  source?: string;
  cellType?: NotebookCellType;
}

function requireUnambiguousObject(node: Node | undefined) {
  if (node?.type !== 'object') return;
  const keys = (node.children ?? []).map(property => property.children?.[0].value);
  if (new Set(keys).size !== keys.length) throw Error('Notebook edit cannot select an object with duplicate JSON properties.');
}

export function changeNotebookCell(raw: string, args: NotebookEditArgs) {
  const notebook = parseNotebook(raw);
  const root = parseTree(raw);
  requireUnambiguousObject(root);
  const { cells } = notebook;
  let index = args.cell === undefined ? -1 : args.cell - 1;
  if (args.cellId !== undefined) {
    const matches = cells.flatMap((cell, i) => record(cell)?.id === args.cellId ? [i] : []);
    if (matches.length !== 1) throw Error('The notebook cell ID is missing or ambiguous. Read the notebook and use its cell position.');
    index = matches[0];
  }
  if (index >= cells.length) throw Error(`The notebook contains ${cells.length} cells. Select an existing cell.`);
  const indent = /^( +|\t+)(?=")/m.exec(raw)?.[0] ?? ' ';
  const formattingOptions = { insertSpaces: !indent.startsWith('\t'), tabSize: Math.min(indent.length, 8), eol: raw.includes('\r\n') ? '\r\n' : '\n' };
  let content = raw;
  const update = (at: (string | number)[], value: unknown, isArrayInsertion = false) => {
    content = applyEdits(content, modify(content, at, value, { formattingOptions, isArrayInsertion }));
  };
  const codeFields = { execution_count: null, outputs: [] };
  if (args.action === 'insert') {
    index++;
    const id = typeof notebook.nbformat_minor === 'number' && notebook.nbformat_minor >= 5 ? randomUUID() : undefined;
    update(['cells', index], { ...(id ? { id } : {}), cell_type: args.cellType, source: args.source, metadata: {},
      ...(args.cellType === 'code' ? codeFields : {}) }, true);
    return { content, cell: index + 1, cellId: id };
  }
  const selected = record(cells[index]);
  const previousType = selected?.cell_type;
  if (!selected || !isNotebookCellType(previousType)) throw Error('Select an existing notebook cell with a supported type.');
  const cellId = isNotebookCellId(selected.id) ? selected.id : undefined;
  const at = ['cells', index];
  if (root) requireUnambiguousObject(findNodeAtLocation(root, at));
  if (args.action === 'delete') {
    update(at, undefined);
    return { content, cell: index + 1, cellId };
  }
  const type = args.cellType ?? previousType;
  if (cellSource(selected, index + 1) === args.source && type === previousType) throw Error('The requested cell source and type are unchanged.');
  update([...at, 'source'], args.source);
  if (type !== previousType) update([...at, 'cell_type'], type);
  if (type === 'code' || previousType === 'code') {
    update([...at, 'execution_count'], type === 'code' ? null : undefined);
    update([...at, 'outputs'], type === 'code' ? [] : undefined);
  }
  if (type === 'code' && Object.hasOwn(selected, 'attachments')) update([...at, 'attachments'], undefined);
  return { content, cell: index + 1, cellId };
}
