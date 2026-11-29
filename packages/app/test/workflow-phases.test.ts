import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { WorkflowEngine, type EngineContext } from '../../../plugins/workflows/engine.js';

it('rejects invalid phase labels before admitting a workflow', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-phase-validation-'));
  const request = vi.fn(async () => { throw new Error('Unexpected worker'); });
  const engine = new WorkflowEngine({ cwd, request });
  const invalid = ['', ' Review ', 'Build\nReview', 'Review\u2028All', 'Review\u001b[2J', 'Review\u202eAll', 'x'.repeat(65), 42];
  try {
    for (const phase of invalid) {
      await expect(engine.start({ stages: [{ id: 'check', phase: phase as string, prompt: 'Check' }] }))
        .rejects.toThrow('readable single-line label');
    }
    expect(engine.runs.size).toBe(0);
    expect(request).not.toHaveBeenCalled();
  } finally {
    await engine.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('schedules across phases and preserves inherited labels when reloading a completed run', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-phase-reload-'));
  let releaseDiscovery!: () => void;
  const discovery = new Promise<void>(resolve => { releaseDiscovery = resolve; });
  const started: string[] = [];
  const context: EngineContext = {
    cwd,
    async request<T>(_service: string, payload: unknown) {
      const assignment = (payload as { prompt: string }).prompt.split('\n')[0];
      started.push(assignment);
      if (assignment === 'Discover') {
        await discovery;
        const tasks = JSON.stringify([{ id: 'worker', title: 'Worker', prompt: 'Inspect files', phase: 'Ignored' }]);
        return { output: '```json\n' + tasks + '\n```', tokens: 1 } as T;
      }
      return { output: 'Done', tokens: 1 } as T;
    },
  };
  const engine = new WorkflowEngine(context);
  try {
    const { id } = await engine.start({ concurrency: 2, completion: 'none', stages: [
      { id: 'discover', phase: 'Исследование 🧪', prompt: 'Discover', expand: true },
      { id: 'independent', phase: 'Review', prompt: 'Independent review' },
      { id: 'verify', prompt: 'Verify', dependsOn: ['discover'] },
    ] });
    await vi.waitFor(() => expect(started).toEqual(['Discover', 'Independent review']));
    releaseDiscovery();
    expect((await engine.wait(id))?.status).toBe('completed');
    expect(started).toEqual(['Discover', 'Independent review', 'Inspect files', 'Verify']);

    const restored = new WorkflowEngine(context);
    await restored.load();
    expect(restored.runs.get(id)?.stages.map(stage => [stage.id, stage.phase])).toEqual([
      ['discover', 'Исследование 🧪'], ['independent', 'Review'], ['verify', undefined], ['discover-worker', 'Исследование 🧪'],
    ]);
  } finally {
    releaseDiscovery();
    await engine.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
