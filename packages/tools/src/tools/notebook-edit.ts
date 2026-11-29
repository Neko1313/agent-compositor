import * as path from 'node:path';
import type { ToolSpec } from '../types.js';
import { editTool, type EditOutcome } from './edit.js';
import { changeNotebookCell, isNotebookCellId, isNotebookCellType, notebookMaxBytes, type NotebookEditArgs } from '../notebook.js';
import { readHash } from '../read-cursor.js';

interface NotebookEditOutcome extends EditOutcome {
  action: NotebookEditArgs['action'];
  cell: number;
  cellId?: string;
}

function validate(args: NotebookEditArgs): string | undefined {
  if (typeof args?.path !== 'string' || !args.path || path.extname(args.path).toLowerCase() !== '.ipynb') return 'notebook_edit.path must select an existing .ipynb file.';
  if (typeof args.expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(args.expectedHash)) return 'Copy notebook.snapshotHash from a fresh read in notebook format into expectedHash.';
  if (args.action !== 'insert' && args.action !== 'delete' && args.action !== 'replace') return 'notebook_edit.action must be replace, insert, or delete.';
  if (args.cell !== undefined && (!Number.isSafeInteger(args.cell) || args.cell < 1)) return 'notebook_edit.cell must be a 1-based cell position.';
  if (args.cellId !== undefined && !isNotebookCellId(args.cellId)) return 'notebook_edit.cellId must be a valid ID from read.';
  if (args.cell !== undefined && args.cellId !== undefined) return 'Select either cell or cellId.';
  if (args.action !== 'insert' && args.cell === undefined && args.cellId === undefined) return 'Select a cell or cellId returned by read.';
  if (args.action === 'delete') return args.source === undefined && args.cellType === undefined ? undefined : 'Delete takes a selector only, without source or cellType.';
  if (typeof args.source !== 'string' || Buffer.byteLength(args.source) > notebookMaxBytes) return 'Supply the full replacement or inserted source, at most 2 MiB.';
  if ((args.action === 'insert' || args.cellType !== undefined) && !isNotebookCellType(args.cellType)) return 'Set cellType to code, markdown, or raw when inserting or changing a cell type.';
}

export const notebookEditTool: ToolSpec<NotebookEditArgs, NotebookEditOutcome> = {
  name: 'notebook_edit',
  description: 'Replace, insert, or delete one Jupyter cell. Read the notebook first with format notebook and pass notebook.snapshotHash as expectedHash. Select a 1-based cell or its cellId. Insert after the selected cell, or at the beginning when neither selector is supplied. Replace and insert take full source. Set cellType when inserting. Changing a code cell clears its stored outputs and execution count. This tool does not execute cells.',
  parameters: {
    type: 'object',
    required: ['path', 'expectedHash', 'action'],
    properties: {
      path: { type: 'string' },
      expectedHash: { type: 'string', description: 'Exact notebook.snapshotHash from read.' },
      action: { type: 'string', enum: ['replace', 'insert', 'delete'] },
      cell: { type: 'integer', minimum: 1, description: '1-based position from read. Use this or cellId.' },
      cellId: { type: 'string', description: 'Cell ID from read. Use this or cell.' },
      source: { type: 'string', description: 'Full new source for replace or insert.' },
      cellType: { type: 'string', enum: ['code', 'markdown', 'raw'], description: 'Required for insert. Optional for replace.' },
    },
  },
  // Use the same permission dimension as plain edits.
  describe: args => ({ tool: 'edit', path: path.resolve(args.path) }),
  validate,
  async execute(ctx, args) {
    const error = validate(args);
    if (error) return { ok: false, error };
    try {
      const target = ctx.resolvePath ? await ctx.resolvePath(args.path) : path.resolve(ctx.cwd, args.path);
      const raw = await ctx.request<string | null>('service.file.readText', { path: target, maxBytes: notebookMaxBytes });
      if (typeof raw !== 'string') throw Error('Notebook edit requires an existing text file.');
      if (Buffer.byteLength(raw) > notebookMaxBytes) throw Error('Notebook exceeds the 2 MiB edit limit.');
      if (readHash(raw) !== args.expectedHash) throw Error('Notebook snapshot is stale. Read it again in notebook format before editing.');
      const { content, cell, cellId } = changeNotebookCell(raw, args);
      if (Buffer.byteLength(content) > notebookMaxBytes) throw Error('Edited notebook would exceed 2 MiB.');
      ctx.signal.throwIfAborted();
      const result = await editTool.execute(ctx, {
        path: target, oldText: raw, newText: content, expectedHash: args.expectedHash,
        range: { start: 0, end: raw.length }, strict: true,
      });
      if (!result.ok) return result;
      return { ok: true, data: { ...result.data, action: args.action, cell, ...(cellId ? { cellId } : {}) } };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
};
