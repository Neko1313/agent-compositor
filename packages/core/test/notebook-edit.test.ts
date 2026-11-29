import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { AgentCore, ScriptedProvider } from '../src/index.js';

it('uses ordinary edit approval and a fresh notebook snapshot for each cell mutation', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'notebook-edit-'));
  const path = 'analysis.ipynb';
  const raw = `{
  "nbformat": 4,
  "nbformat_minor": 5,
  "metadata": {"wide": 9007199254740993},
  "cells": [
    {"id": "stats", "cell_type": "code", "metadata": {}, "source": ["a=1"], "outputs": [{"text": "old"}], "execution_count": 2},
    {"id": "notes", "cell_type": "markdown", "source": "# Keep", "metadata": {}}
  ]
}\n`;
  let allow = false;
  let approvals = 0;
  const core = new AgentCore({ cwd, provider: new ScriptedProvider([]), onApproval: async request => {
    expect(request.tool).toBe('notebook_edit');
    expect(request.descriptor).toMatchObject({ tool: 'edit', path: join(cwd, path) });
    approvals++;
    return allow;
  } });
  const snapshot = async () => {
    const result = await core.invokeTool('read', { path, format: 'notebook' });
    expect(result.ok).toBe(true);
    return (result.output as { notebook: { snapshotHash: string } }).notebook.snapshotHash;
  };
  try {
    const file = join(cwd, path);
    await writeFile(file, raw);
    const expectedHash = await snapshot();
    const replace = { path, expectedHash, action: 'replace', cellId: 'stats', source: 'a=2' };
    expect(await core.invokeTool('notebook_edit', replace)).toMatchObject({ ok: false, error: expect.stringContaining('denied') });
    expect(await readFile(file, 'utf8')).toBe(raw);
    allow = true;
    expect(await core.invokeTool('notebook_edit', replace)).toMatchObject({ ok: true, output: { action: 'replace', cellId: 'stats', cell: 1 } });
    const updated = await readFile(file, 'utf8');
    expect(updated).toContain('9007199254740993');
    expect(JSON.parse(updated).cells).toMatchObject([
      { id: 'stats', source: 'a=2', outputs: [], execution_count: null },
      { id: 'notes', source: '# Keep' },
    ]);
    expect(await core.invokeTool('notebook_edit', replace)).toMatchObject({ ok: false, error: expect.stringContaining('stale') });
    const inserted = await core.invokeTool('notebook_edit', {
      path, expectedHash: await snapshot(), action: 'insert', cell: 1, cellType: 'markdown', source: 'New cell',
    });
    expect(inserted).toMatchObject({ ok: true, output: { cell: 2, cellId: expect.any(String) } });
    expect(await core.invokeTool('notebook_edit', { path, expectedHash: await snapshot(), action: 'delete', cell: 2 }))
      .toMatchObject({ ok: true, output: { action: 'delete', cell: 2 } });
    expect(JSON.parse(await readFile(file, 'utf8')).cells.map((cell: { id: string }) => cell.id)).toEqual(['stats', 'notes']);
    expect(approvals).toBe(5);
  } finally {
    await core.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
