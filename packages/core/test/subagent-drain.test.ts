import { setImmediate as yieldToHost } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { HooksApi } from '@agent-compositor/hooks';
import type { ToolSpec } from '@agent-compositor/tools';
import { AgentCore, ScriptedProvider } from '../src/index.js';

const cores: AgentCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
});

const fixture = { name: 'worker-drain-fixture', version: '1.0.0', trust: 'trusted' } as const;

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it.each(['direct', 'nested'] as const)('drains a %s worker tool and Core close before a background SDK retry', async path => {
  const cleanup = gate(), closing = gate();
  const abort = new AbortController();
  const reason = Error('Retry this worker');
  const started = vi.fn(), cleanupStarted = vi.fn(), closeStarted = vi.fn();
  const tool: ToolSpec = {
    name: 'hold_tool', description: 'Run a cancellable tool', parameters: { type: 'object' },
    describe: () => ({ tool: 'hold_tool' }),
    async execute({ signal }) {
      started();
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      cleanupStarted();
      await cleanup.promise;
      return { ok: false, error: 'Cancelled after cleanup' };
    },
  };
  const usage = { inputTokens: 4, outputTokens: 2 };
  const provider = new ScriptedProvider([
    ...(path === 'nested' ? [{ toolCalls: [{ name: 'task', args: { prompt: 'Nested tool' } }], usage }] : []),
    { toolCalls: [{ name: tool.name, args: {} }], usage },
    { text: 'Replacement finished', usage },
  ]);
  let sdk!: HooksApi;
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [tool], controlTools: ['task'],
    rules: [{ tool: tool.name, decision: 'allow' }], plugins: [{ manifest: fixture, hooks: {
      'ui.press': (_event, $) => { sdk = $.background(); },
      'service.agent.spawn': (_event, $) => $.next(),
      async 'session.end'(_event, $) {
        if ($.session.id === core.sessionId) return;
        closeStarted();
        await closing.promise;
      },
    } }],
  });
  cores.push(core);
  await core.host.emit('ui.press', { site: fixture.name, key: 'start' });
  let settled = false;
  const initial = sdk.emit('service.agent.spawn', {
    prompt: 'First worker', agentId: 'same-worker', detached: true, drainOnAbort: true,
    ...(path === 'nested' ? { signal: abort.signal } : {}),
  }, abort.signal).then(value => { settled = true; return value; }, error => { settled = true; return error; });
  const retried = initial.then(async outcome => ({ outcome, worker: await sdk.emit('service.agent.spawn', {
    prompt: 'Replacement worker', agentId: 'same-worker', detached: true, drainOnAbort: true,
  }) }));
  try {
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    abort.abort(reason);
    await vi.waitFor(() => expect(cleanupStarted).toHaveBeenCalledOnce());
    await yieldToHost();
    expect(settled).toBe(false);
    expect(closeStarted).not.toHaveBeenCalled();
    expect(provider.requests).toHaveLength(path === 'nested' ? 2 : 1);

    cleanup.release();
    await vi.waitFor(() => expect(closeStarted).toHaveBeenCalled());
    expect(settled).toBe(false);
    expect(provider.requests).toHaveLength(path === 'nested' ? 2 : 1);
  } finally {
    abort.abort(reason);
    cleanup.release();
    closing.release();
  }
  await expect(retried).resolves.toMatchObject({ outcome: reason, worker: { value: { output: 'Replacement finished' } } });
});

it('does not create a drain barrier for a denied spawn or an aborted interceptor continuation', async () => {
  const provider = new ScriptedProvider([]);
  const pause = gate();
  let sdk!: HooksApi;
  const entering = vi.fn();
  const core = new AgentCore({ cwd: process.cwd(), provider, plugins: [{ manifest: fixture, hooks: {
    'ui.press': (_event, $) => { sdk = $.background(); },
    async 'service.agent.spawn'(event, $) {
      if (event.prompt === 'Refuse') return { deny: 'Worker disabled by policy' };
      entering();
      await pause.promise;
      return $.next();
    },
  } }] });
  cores.push(core);
  await core.host.emit('ui.press', { site: fixture.name, key: 'start' });
  await expect(sdk.emit('service.agent.spawn', { prompt: 'Refuse', detached: true, drainOnAbort: true }))
    .resolves.toEqual({ deny: 'Worker disabled by policy' });

  const cancellation = new AbortController();
  const reason = Error('Do not launch this worker');
  const attempt = sdk.emit('service.agent.spawn', { prompt: 'Held interceptor', detached: true, drainOnAbort: true }, cancellation.signal);
  const rejected = expect(attempt).rejects.toBe(reason);
  try {
    await vi.waitFor(() => expect(entering).toHaveBeenCalledOnce());
    cancellation.abort(reason);
    await rejected;
  } finally {
    cancellation.abort(reason);
    pause.release();
  }
  await yieldToHost();
  expect(provider.requests).toHaveLength(0);
});
