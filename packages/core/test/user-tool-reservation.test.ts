import type { SessionEvent } from '@agent-compositor/session';
import type { ToolSpec } from '@agent-compositor/tools';
import { expect, it, vi } from 'vitest';
import { AgentCore, replayTranscript, ScriptedProvider, type AgentCoreOptions, type CoreToolInvocation } from '../src/index.js';

const tool: ToolSpec = {
  name: 'verify_record', description: 'Verify a fixture record.', parameters: { type: 'object' },
  describe: () => ({ tool: 'verify_record' }),
  async execute() { return { ok: true, data: 'Verified fixture record.' }; },
};

function fixture(options: Partial<AgentCoreOptions> = {}) {
  const provider = new ScriptedProvider([{ text: 'Chat only' }]);
  const journal: SessionEvent[] = [];
  const core = new AgentCore({
    cwd: process.cwd(), provider, tools: [tool], rules: [{ tool: tool.name, decision: 'allow' }],
    sessions: { create: async () => {}, append: async (_id, events) => { journal.push(...events); } },
    ...options,
  });
  return { core, journal, provider };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it('reserves synchronously and uses the same identity for approval and the isolated operation journal', async () => {
  const approval = deferred<CoreToolInvocation | undefined>();
  let attached = false;
  const review = vi.fn<NonNullable<AgentCoreOptions['onApproval']>>(async (_request, context) => {
    expect(attached).toBe(true);
    approval.resolve(context?.origin.invocation);
    return true;
  });
  const { core, journal, provider } = fixture({ onApproval: review, rules: [{ tool: tool.name, decision: 'ask' }] });
  try {
    const before = structuredClone(core.getMessages());
    const handle = core.tryRunUserTool(tool.name, { observed: 'fixture record' })!;
    expect(handle).toBeDefined();
    expect(review).not.toHaveBeenCalled();
    expect(core.getOperations()).toMatchObject([{ id: handle.turnId, tool: tool.name }]);
    expect(core.tryRunUserTool(tool.name, {})).toBeUndefined();
    expect(core.tryRunTurn('Chat on occupied core')).toBeUndefined();
    attached = true;
    await expect(approval.promise).resolves.toMatchObject({ turnId: handle.turnId, tool: tool.name });
    await expect(handle.completion).resolves.toMatchObject({ ok: true, output: 'Verified fixture record.' });
    expect(provider.requests).toEqual([]);
    expect(core.getMessages()).toEqual(before);
    expect(replayTranscript(journal)).toEqual(replayTranscript(journal.filter(event => !event.operationId)));
    expect(journal.filter(event => event.type === 'tool.operation')).toMatchObject([
      { operationId: handle.turnId, phase: 'started' }, { operationId: handle.turnId, phase: 'completed', ok: true },
    ]);
    expect(journal.filter(event => event.type === 'tool.call' || event.type === 'tool.result')).toMatchObject([
      { operationId: handle.turnId, type: 'tool.call' }, { operationId: handle.turnId, type: 'tool.result', ok: true },
    ]);
    expect(journal.some(event => event.type.startsWith('prompt.') || event.type.startsWith('turn.'))).toBe(false);
  } finally { await core.close(); }
});

it('cancels only the reserved operation, holds other entry points, and releases later chat', async () => {
  const entered = deferred<AbortSignal>();
  const execute = vi.fn<ToolSpec['execute']>(async context => {
    entered.resolve(context.signal);
    await new Promise<void>(done => context.signal.addEventListener('abort', () => done(), { once: true }));
    context.signal.throwIfAborted();
    return { ok: true, data: 'unexpected result' };
  });
  const { core, provider } = fixture({ tools: [{ ...tool, execute }] });
  try {
    const prior = core.tryRunUserTool(tool.name, {})!;
    prior.cancel();
    await expect(prior.completion).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/cancelled/i) });
    expect(execute).not.toHaveBeenCalled();

    const active = core.tryRunUserTool(tool.name, {})!;
    const workerSignal = await entered.promise;
    prior.cancel();
    expect(workerSignal.aborted).toBe(false);
    await expect(core.invokeUserTool(tool.name, {})).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/busy/i) });
    await expect(core.invokeTool(tool.name, {})).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/busy/i) });
    const chat = core.dispatchInput('Actual chat request');
    expect(provider.requests).toEqual([]);
    active.cancel();
    await expect(active.completion).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/cancelled/i) });
    expect(workerSignal.aborted).toBe(true);
    await expect(chat.admitted).resolves.toBe('submitted');
    await chat.completion;
    expect(execute).toHaveBeenCalledTimes(1);
    expect(core.hasActiveOperations).toBe(false);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0].messages.filter(message => message.role === 'user').map(message => message.content)).toEqual([
      'Actual chat request',
    ]);
  } finally { await core.close(); }
});

it('fences model turns, plugin barriers, journal failures and closure', async () => {
  let globallyBlocked = true;
  let toolBlocked = false;
  const main = new ScriptedProvider([{ text: 'Model response', hold: true }]);
  const execute = vi.fn(tool.execute);
  const { core } = fixture({
    provider: main, tools: [{ ...tool, execute }], isWorkBlocked: () => globallyBlocked,
    isToolWorkBlocked: () => toolBlocked,
    sessions: { create: async () => {}, append: async (_id, events) => {
      if (events.some(event => event.type === 'tool.call' && event.operationId)) throw Error('Fixture audit disk unavailable');
    } },
  });
  try {
    expect(core.tryRunUserTool(tool.name, {})).toBeUndefined();
    globallyBlocked = false;
    toolBlocked = true;
    expect(core.tryRunUserTool(tool.name, {})).toBeUndefined();
    const turn = core.tryRunTurn('Model turn')!;
    toolBlocked = false;
    expect(core.tryRunUserTool(tool.name, {})).toBeUndefined();
    await vi.waitFor(() => expect(main.requests).toHaveLength(1));
    main.release();
    await turn.completion;

    const cancelledByBarrier = core.tryRunUserTool(tool.name, {})!;
    globallyBlocked = true;
    await expect(cancelledByBarrier.completion).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/reload/i) });
    globallyBlocked = false;
    const auditFailure = core.tryRunUserTool(tool.name, {})!;
    await expect(auditFailure.completion).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/journal failed/i) });
    expect(core.tryRunUserTool(tool.name, {})).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  } finally { await core.close(); }

  const closed = fixture({ tools: [{ ...tool, execute }] }).core;
  const closingOperation = closed.tryRunUserTool(tool.name, {})!;
  const closing = closed.close();
  expect(closed.tryRunUserTool(tool.name, {})).toBeUndefined();
  await expect(closingOperation.completion).resolves.toMatchObject({ ok: false });
  expect(execute).not.toHaveBeenCalled();
  await closing;
});
