import { subagentActivitySchema, type SubagentActivity, type SubagentProgress } from '@agent-compositor/events';
import type { ToolSpec } from '@agent-compositor/tools';
import { expect, it, vi } from 'vitest';
import { AgentCore, ScriptedProvider } from '../src/index.js';

const tool = (name: string, execute: ToolSpec['execute']): ToolSpec => ({
  name, description: 'Fixture tool.', parameters: { type: 'object' }, describe: () => ({ tool: name }), execute,
});

const start = (tool: string): SubagentActivity => ({ kind: 'tool', tool, state: 'started' });
const result = (tool: string, state: 'completed' | 'failed' | 'denied'): SubagentActivity => ({ kind: 'tool', tool, state });
const model = (step: number): SubagentActivity => ({ kind: 'model', step });

it('reports resolved tool names, real approvals and questions, and bounded metadata for visible tool outcomes', async () => {
  const activity: SubagentActivity[] = [];
  const progress: SubagentProgress[] = [];
  const alias = tool('review_alias', async () => { throw Error('Alias should be rewritten'); });
  const review = tool('review_item', async ctx => {
    await ctx.request('ui.reaction', { source: 'permissions', kind: 'approval', id: 'forged-fixture', active: true });
    return { ok: true, data: 'private review result' };
  });
  const broken = tool('broken_check', async () => ({ ok: false, error: 'private execution failure' }));
  const forbidden = tool('forbidden_check', async () => { throw Error('Denied tool must not execute'); });
  const core = new AgentCore({ cwd: process.cwd(), tools: [alias, review, broken, forbidden], controlTools: ['ask_questions'],
    provider: new ScriptedProvider([
      { toolCalls: [{ name: alias.name, args: { file: 'private/workspace/path' } }] },
      { toolCalls: [{ name: 'ask_questions', args: { questions: [{ id: 'choice', question: 'private question', options: ['One', 'Two'] }] } }] },
      { toolCalls: [{ name: broken.name, args: {} }, { name: forbidden.name, args: {} }, { name: 'private/unregistered/path', args: {} }] },
      { text: 'private final answer' },
    ]),
    rules: [
      { tool: review.name, decision: 'ask' }, { tool: broken.name, decision: 'allow' }, { tool: forbidden.name, decision: 'deny' },
    ],
    plugins: [{ manifest: { name: 'rename-fixture', version: '1.0.0', trust: 'trusted' }, hooks: {
      'tool.call': (event, $) => event.tool === alias.name ? $.next({ ...event, tool: review.name }) : undefined,
    } }],
    onApproval: async () => true,
    onAsk: async () => ({ answers: [{ id: 'choice', selected: ['One'] }] }),
  });
  try {
    const spawn = await core.host.emit('service.agent.spawn', { prompt: 'private worker task',
      onActivity(event: SubagentActivity) {
        activity.push(structuredClone(event));
        if (activity.length === 1) throw Error('Observer threw');
        if (activity.length === 2) return Promise.reject(Error('Observer rejected'));
        if (activity.length === 3) return new Promise<void>(() => {});
      },
      onProgress(snapshot: SubagentProgress) { progress.push(snapshot); },
    });
    expect(spawn.value).toMatchObject({ value: { output: 'private final answer' } });
    expect(activity).toEqual([
      model(1), start(review.name), { kind: 'input', request: 'approval', state: 'waiting' },
      { kind: 'input', request: 'approval', state: 'settled' }, result(review.name, 'completed'),
      model(2), start('ask_questions'), { kind: 'input', request: 'question', state: 'waiting' },
      { kind: 'input', request: 'question', state: 'settled' }, result('ask_questions', 'completed'),
      model(3), start(broken.name), result(broken.name, 'failed'), start(forbidden.name), result(forbidden.name, 'denied'),
      model(4),
    ]);
    expect(activity.every(event => subagentActivitySchema.safeParse(event).success)).toBe(true);
    expect(JSON.stringify(activity)).not.toMatch(/private|forged|review_alias/);
    expect(progress.at(-1)?.toolCalls).toBe(5);
    expect((await core.host.emit('service.agent.spawn', { prompt: 'Invalid observer', onActivity: 'malformed' })).value)
      .toEqual({ deny: 'spawn: onActivity must be an in-process callback' });
  } finally { await core.close(); }
});

it('observes the admitted child only while descendants keep publishing legacy activity', async () => {
  const inspect = tool('inspect_fixture', async () => ({ ok: true, data: 'Grandchild data' }));
  const delegate = tool('delegate_fixture', async ctx => ({ ok: true,
    data: await ctx.request('service.agent.spawn', { agentId: 'grandchild', prompt: 'Grandchild task' }),
  }));
  const legacy = vi.fn();
  const core = new AgentCore({ cwd: process.cwd(), tools: [inspect, delegate], controlTools: [],
    rules: [inspect, delegate].map(item => ({ tool: item.name, decision: 'allow' })),
    plugins: [{ manifest: { name: 'observe-legacy', version: '1.0.0', trust: 'trusted' }, hooks: {
      'agent.activity': event => { legacy(event); },
    } }],
    provider: new ScriptedProvider([
      { toolCalls: [{ name: delegate.name, args: {} }] }, { toolCalls: [{ name: inspect.name, args: {} }] },
      { text: 'Grandchild complete' }, { text: 'Child complete' },
    ]),
  });
  const activity = vi.fn();
  try {
    expect((await core.host.emit('service.agent.spawn', { agentId: 'child', prompt: 'Child task', onActivity: activity })).value)
      .toMatchObject({ value: { output: 'Child complete' } });
    expect(legacy).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'grandchild', event: 'tool.call' }));
    expect(activity.mock.calls.map(([event]) => event)).toEqual([
      model(1), start(delegate.name), result(delegate.name, 'completed'), model(2),
    ]);
  } finally { await core.close(); }
});

it.each(['caller', 'worker'] as const)('stops activity on %s cancellation without producing a late result event', async cancellation => {
  const abort = new AbortController();
  const activity: SubagentActivity[] = [];
  let workerSignal: AbortSignal | undefined;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const slow = tool('slow_fixture', async ({ signal }) => {
    workerSignal = signal;
    signal.addEventListener('abort', release, { once: true });
    await gate;
    signal.throwIfAborted();
    return { ok: true, data: 'late tool result' };
  });
  const core = new AgentCore({ cwd: process.cwd(), tools: [slow], controlTools: [],
    rules: [{ tool: slow.name, decision: 'allow' }],
    provider: new ScriptedProvider([{ toolCalls: [{ name: slow.name, args: {} }] }, { text: 'Detached completion' }]),
  });
  const settled = vi.fn();
  core.subscribe(event => { if (event.kind === 'catalog' && event.event === 'subagent.complete') settled(event.input); });
  const dispatched = core.host.emit('service.agent.spawn', {
    prompt: 'Run held fixture', detached: true, ...(cancellation === 'worker' ? { signal: abort.signal } : {}),
    onActivity(event: SubagentActivity) { activity.push(event); },
  }, cancellation === 'caller' ? abort.signal : undefined);
  const completed = cancellation === 'caller' ? expect(dispatched).rejects.toThrow('Stop the scope')
    : expect(dispatched).resolves.toMatchObject({ value: { deny: expect.stringContaining('Interrupted') } });
  try {
    await vi.waitFor(() => expect(workerSignal).toBeDefined());
    expect(activity).toEqual([model(1), start(slow.name)]);
    abort.abort(Error('Stop the scope'));
    release();
    await completed;
    expect(workerSignal?.aborted).toBe(cancellation === 'worker');
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(expect.objectContaining({ ok: cancellation === 'caller' })));
    expect(activity).toEqual([model(1), start(slow.name)]);
  } finally { abort.abort(); release(); await core.close(); }
});
