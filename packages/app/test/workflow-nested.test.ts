import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { WorkflowEngine, type EngineContext } from '../../../plugins/workflows/engine.js';
import { resolveNestedWorkflows } from '../../../plugins/workflows/nested.js';
import type { WorkflowPlan, WorkflowStagePlan } from '../../../plugins/workflows/plan.js';

function call(id: string, name: string, options: Partial<WorkflowStagePlan> = {}): WorkflowStagePlan {
  return { id, prompt: `Run workflow ${name}`, workflow: { name }, ...options };
}

it('joins each instance on every terminal and keeps phase, profiles, input, and guards within the graph', async () => {
  const child: WorkflowPlan = { stages: [
    { id: 'discover', prompt: 'Discover', profile: 'local', phase: 'Inspect', expand: true },
    { id: 'report', prompt: 'Report', dependsOn: ['discover'], when: { stage: 'discover', includes: 'work' } },
    { id: 'notes', prompt: 'Notes' },
  ] };
  let reads = 0;
  const read = async () => { reads++; return child; };
  const authored = [
    { id: 'gate', prompt: 'Gate' },
    call('first', 'audit', { workflow: { name: 'audit', input: 'first input' }, phase: 'One', dependsOn: ['gate'], conditions: [{ stage: 'gate', includes: 'go' }] }),
    call('second', 'audit', { dependsOn: ['first'], phase: 'Two' }),
    { id: 'finish', prompt: 'Finish', dependsOn: ['second'] },
  ];

  const result = await resolveNestedWorkflows(authored, read);
  expect(reads).toBe(1);
  const [gate, discovery, report, notes, secondDiscovery, secondReport, secondNotes, finish] = result;
  expect(gate.id).toBe('gate');
  expect(discovery).toMatchObject({ phase: 'Inspect', profile: 'local', expand: true, dependsOn: ['gate'] });
  expect(discovery.prompt).toContain('first input');
  expect(discovery.workerPrompt).toContain('first input');
  expect(report).toMatchObject({ phase: 'One', dependsOn: [discovery.id, 'gate'], conditions: [
    { stage: discovery.id, includes: 'work' }, { stage: 'gate', includes: 'go' },
  ] });
  expect(secondDiscovery.dependsOn).toEqual([report.id, notes.id]);
  expect(secondNotes.dependsOn).toEqual([report.id, notes.id]);
  expect(secondDiscovery.prompt).toBe('Discover');
  expect(secondReport.phase).toBe('Two');
  expect(finish.dependsOn).toEqual([secondReport.id, secondNotes.id]);
  expect(new Set(result.map(stage => stage.id)).size).toBe(result.length);
  expect(result.every(stage => stage.id.length <= 64 && !stage.workflow)).toBe(true);
  expect(await resolveNestedWorkflows(authored, read)).toEqual(result);
  expect(child.stages[0].prompt).toBe('Discover');
});

it('binds a conditional template result only when the template has a sole terminal', async () => {
  const authored = [
    call('review', 'review'),
    { id: 'accept', prompt: 'Accept', dependsOn: ['review'], conditions: [{ stage: 'review', includes: 'reject', negate: true }] },
  ];
  const child = { stages: [{ id: 'inspect', prompt: 'Inspect' }, { id: 'decision', prompt: 'Decide', dependsOn: ['inspect'] }] };
  const result = await resolveNestedWorkflows(authored, async () => child);
  expect(result[2]).toMatchObject({ dependsOn: [result[1].id], conditions: [{ stage: result[1].id, includes: 'reject', negate: true }] });
  await expect(resolveNestedWorkflows(authored, async () => ({ stages: [child.stages[0], { id: 'extra', prompt: 'Extra' }] })))
    .rejects.toThrow('must have one terminal stage');
});

it('rejects missing templates, nested cycles, excessive depth, and flattened stage overflow', async () => {
  await expect(resolveNestedWorkflows([call('missing', 'missing')], async () => undefined)).rejects.toThrow('Unknown workflow template');
  await expect(resolveNestedWorkflows([call('outer', 'outer')], async () => ({ stages: [call('again', 'outer')] })))
    .rejects.toThrow('Nested workflow cycle');
  const read = async (name: string) => ({ stages: name === 'a' ? [call('b', 'b')] : [{ id: 'work', prompt: 'Work' }] });
  await expect(resolveNestedWorkflows([call('a', 'a')], read)).rejects.toThrow('depth limit');
  expect((await resolveNestedWorkflows([call('a', 'a')], read, { maxDepth: 2 }))[0].prompt).toBe('Work');
  await expect(resolveNestedWorkflows([call('a', 'a')], async () => ({ stages: [
    { id: 'one', prompt: 'One' }, { id: 'two', prompt: 'Two' },
  ] }), { maxStages: 1 })).rejects.toThrow('1-stage limit');
});

it('runs expanded descendants through the same scheduler before the outer join', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-nested-'));
  const requests: string[] = [];
  const ctx: EngineContext = {
    cwd,
    async request<T>(_service: string, input: unknown) {
      const { prompt } = input as { prompt: string };
      requests.push(prompt);
      const output = prompt.startsWith('Discover')
        ? JSON.stringify([{ id: 'unit', prompt: 'Do the work' }])
        : prompt.startsWith('Do the work') ? 'completed child work' : 'done';
      return { output, tokens: 1 } as T;
    },
  };
  const engine = new WorkflowEngine(ctx);
  try {
    const leaves = await resolveNestedWorkflows([
      call('discover', 'discover'),
      { id: 'collect', prompt: 'Collect', dependsOn: ['discover'] },
    ], async () => ({ stages: [{ id: 'find', prompt: 'Discover', expand: true }] }));
    const run = await engine.start({ stages: leaves, completion: 'none' });
    const result = await engine.wait(run.id);
    expect(result?.status).toBe('completed');
    expect(requests.map(prompt => prompt.split('\n')[0])).toEqual(['Discover', 'Do the work', 'Collect']);
    expect(requests[2]).toContain('completed child work');
  } finally {
    await engine.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
