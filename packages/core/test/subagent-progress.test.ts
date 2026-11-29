import { afterEach, expect, it, vi } from 'vitest';
import { subagentProgressSchema, type SubagentProgress } from '@agent-compositor/events';
import type { ToolSpec } from '@agent-compositor/tools';
import { AgentCore, ScriptedProvider, type AgentCoreOptions, type ModelProvider } from '../src/index.js';

const cores: AgentCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
});

const fixture = { name: 'worker-progress-fixture', version: '1.0.0', trust: 'trusted' } as const;

function harness(provider: ModelProvider, options: Partial<AgentCoreOptions> = {}) {
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [], controlTools: [], ...options });
  cores.push(core);
  return core;
}

function tool(execute: ToolSpec['execute']): ToolSpec {
  return { name: 'check_tool', description: 'Run checks', parameters: { type: 'object' }, describe: () => ({ tool: 'check_tool' }), execute };
}

it('reports gated activity, real cumulative usage and repeated provider call IDs without exposing private data', async () => {
  const snapshots: SubagentProgress[] = [];
  const activity = vi.fn();
  let requests = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const provider: ModelProvider = { name: 'reused-id-provider', async *complete() {
    const index = requests++;
    if (index < 2) {
      yield { type: 'usage', inputTokens: 3 + index, outputTokens: 2 };
      yield { type: 'tool_call', id: 'reused', name: 'check_tool', args: { privateArgument: 'metadata-hidden', fail: index > 0 } };
      yield { type: 'finish', reason: 'tool_calls' };
    } else {
      yield { type: 'usage', inputTokens: 3, outputTokens: 1 };
      yield { type: 'text_delta', text: 'private reply' };
      yield { type: 'finish', reason: 'stop' };
    }
  } };
  const execute = vi.fn<ToolSpec['execute']>(async (_ctx, input) => {
    if ((input as { fail: boolean }).fail) return { ok: false, error: 'private failure reason' };
    await gate;
    return { ok: true, data: 'private tool result' };
  });
  const core = harness(provider, {
    tools: [tool(execute)], rules: [{ tool: 'check_tool', decision: 'allow' }],
    plugins: [{ manifest: fixture, hooks: { 'agent.activity': event => { activity(event); } } }],
  });
  const working = core.host.emit('service.agent.spawn', {
    prompt: 'private worker prompt', agentId: 'worker',
    onProgress(snapshot: SubagentProgress) {
      snapshots.push(structuredClone(snapshot));
      if (snapshot.lastTool?.ok) snapshot.lastTool.name = 'callback mutation';
    },
  });
  try {
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    expect(snapshots.at(-1)).toEqual({ tokens: 5, toolCalls: 1, currentTool: 'check_tool' });
  } finally { release(); }
  const result = await working;
  expect(result.value).toMatchObject({ value: { output: 'private reply', tokens: 15 } });
  expect(snapshots).toContainEqual({ tokens: 5, toolCalls: 1, lastTool: { name: 'check_tool', ok: true } });
  expect(snapshots).toContainEqual({ tokens: 11, toolCalls: 2, currentTool: 'check_tool', lastTool: { name: 'check_tool', ok: true } });
  expect(snapshots.at(-1)).toEqual({ tokens: 15, toolCalls: 2, lastTool: { name: 'check_tool', ok: false } });
  expect(snapshots.every(snapshot => subagentProgressSchema.safeParse(snapshot).success)).toBe(true);
  expect(JSON.stringify(snapshots)).not.toMatch(/private|metadata-hidden|callback mutation/);
  expect(activity).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'worker', event: 'tool.call' }));
  expect(activity).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'worker', event: 'tool.result' }));
});

it('delivers a final snapshot before a failed spawn and ignores observer failures and pending work', async () => {
  const snapshots: SubagentProgress[] = [];
  const provider: ModelProvider = { name: 'failing-provider', async *complete() {
    yield { type: 'usage', inputTokens: 3, outputTokens: 2 };
    yield { type: 'usage', inputTokens: 1, outputTokens: 1 };
    yield { type: 'finish', reason: 'error', error: 'worker provider failed' };
  } };
  const core = harness(provider);
  expect((await core.host.emit('service.agent.spawn', {
    prompt: 'Observe failure',
    onProgress(snapshot: SubagentProgress) {
      snapshots.push(snapshot);
      if (snapshots.length === 1) throw Error('Broken observer');
      if (snapshots.length === 2) return Promise.reject(Error('Failed observer promise'));
      return new Promise<void>(() => {});
    },
  })).value).toMatchObject({ deny: expect.stringContaining('worker provider failed') });
  expect(snapshots).toEqual([{ tokens: 5, toolCalls: 0 }, { tokens: 7, toolCalls: 0 }, { tokens: 7, toolCalls: 0 }]);
  expect(snapshots[1]).not.toBe(snapshots[2]);
});

it('closes progress on caller cancellation while the detached worker completes', async () => {
  const controller = new AbortController();
  const snapshots: SubagentProgress[] = [];
  let executionSignal: AbortSignal | undefined;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: 'check_tool', args: {} }], usage: { inputTokens: 6, outputTokens: 2 } },
    { text: 'Detached worker finished', usage: { inputTokens: 1, outputTokens: 1 } },
  ]);
  const execute = vi.fn<ToolSpec['execute']>(async ({ signal }) => {
    executionSignal = signal;
    await gate;
    return { ok: true, data: null };
  });
  const core = harness(provider, { tools: [tool(execute)], rules: [{ tool: 'check_tool', decision: 'allow' }] });
  const completed = vi.fn();
  core.subscribe(event => { if (event.kind === 'catalog' && event.event === 'subagent.complete') completed(event.input); });
  const worker = core.host.emit('service.agent.spawn', {
    prompt: 'Finish independently', detached: true,
    onProgress(snapshot: SubagentProgress) { snapshots.push(snapshot); },
  }, controller.signal);
  const rejected = expect(worker).rejects.toThrow('Caller cancelled');
  try {
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    expect(snapshots.at(-1)).toEqual({ tokens: 8, toolCalls: 1, currentTool: 'check_tool' });
    controller.abort(Error('Caller cancelled'));
    await rejected;
    expect(executionSignal?.aborted).toBe(false);
    expect(snapshots.at(-1)).toEqual({ tokens: 8, toolCalls: 1 });
  } finally {
    controller.abort(Error('Caller cancelled'));
    release();
  }
  await vi.waitFor(() => expect(completed).toHaveBeenCalledWith(expect.objectContaining({ ok: true, output: 'Detached worker finished' })));
  expect(snapshots.at(-1)).toEqual({ tokens: 8, toolCalls: 1 });
});

it('cancels a detached worker through its explicit spawn signal and clears its active tool', async () => {
  const controller = new AbortController();
  const snapshots: SubagentProgress[] = [];
  let executionSignal: AbortSignal | undefined;
  const provider = new ScriptedProvider([{ toolCalls: [{ name: 'check_tool', args: {} }], usage: { inputTokens: 6, outputTokens: 2 } }]);
  const execute = vi.fn<ToolSpec['execute']>(async ({ signal }) => {
    executionSignal = signal;
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return { ok: true, data: null };
  });
  const core = harness(provider, { tools: [tool(execute)], rules: [{ tool: 'check_tool', decision: 'allow' }] });
  const worker = core.host.emit('service.agent.spawn', {
    prompt: 'Cancel the tool', detached: true, signal: controller.signal,
    onProgress(snapshot: SubagentProgress) { snapshots.push(snapshot); },
  });
  try {
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    expect(snapshots.at(-1)).toEqual({ tokens: 8, toolCalls: 1, currentTool: 'check_tool' });
  } finally { controller.abort(Error('Worker cancelled')); }
  expect((await worker).value).toMatchObject({ deny: expect.stringContaining('Interrupted') });
  expect(executionSignal?.aborted).toBe(true);
  expect(snapshots.at(-1)).toEqual({ tokens: 8, toolCalls: 1 });
});

it('counts result-only attempts and never copies malformed provider tool names into progress', async () => {
  const snapshots: SubagentProgress[] = [];
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: 'check_tool', args: {} }, { name: 'private\nmessage', args: {} }], usage: { inputTokens: 2, outputTokens: 2 } },
    { text: 'Finished', usage: { inputTokens: 2, outputTokens: 1 } },
  ]);
  const execute = vi.fn<ToolSpec['execute']>(async () => ({ ok: true, data: null }));
  const core = harness(provider, { tools: [tool(execute)], plugins: [{ manifest: fixture, hooks: {
    'service.agent.batch': () => ({ value: true }),
  } }] });
  const result = await core.host.emit('service.agent.spawn', {
    prompt: 'Observe unscheduled tool calls',
    onProgress(snapshot: SubagentProgress) { snapshots.push(snapshot); },
  });
  expect(result.value).toMatchObject({ value: { output: 'Finished' } });
  expect(snapshots).toContainEqual({ tokens: 4, toolCalls: 1, lastTool: { name: 'check_tool', ok: false } });
  expect(snapshots.at(-1)).toEqual({ tokens: 7, toolCalls: 2 });
  expect(JSON.stringify(snapshots)).not.toContain('private');
  expect(execute).not.toHaveBeenCalled();
  expect((await core.host.emit('service.agent.spawn', { prompt: 'Invalid observer', onProgress: 'invalid' })).value)
    .toEqual({ deny: 'spawn: onProgress must be an in-process callback' });
});
