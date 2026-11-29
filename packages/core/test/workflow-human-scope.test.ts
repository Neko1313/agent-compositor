import type { BackgroundHumanOwner, HooksApi } from '@agent-compositor/hooks';
import type { ToolSpec } from '@agent-compositor/tools';
import { expect, it, vi } from 'vitest';
import { AgentCore, ScriptedProvider, type CoreBackgroundHumanOwner, type CoreHumanRequestContext } from '../src/index.js';

const launchTool: ToolSpec = {
  name: 'launch_fixture', description: 'Create a held workflow authority', parameters: { type: 'object' },
  describe: () => ({ tool: 'launch_fixture' }),
  execute: async context => ({ ok: true, data: await context.request('service.workflow.run', { action: 'list' }) }),
};

it('grants only matching detached dispatches and keeps their normal descendants in the attempt', async () => {
  let owner: BackgroundHumanOwner | undefined;
  let api!: HooksApi;
  let otherApi!: HooksApi;
  let captured: CoreHumanRequestContext | undefined;
  const requests = new Map<string, CoreHumanRequestContext>();
  const token = { internal: 'private workflow token value' };
  const closed = vi.fn();
  const register = vi.fn<CoreBackgroundHumanOwner>(() => ({ token, close: closed }));
  const core = new AgentCore({
    cwd: process.cwd(), provider: new ScriptedProvider([]), tools: [launchTool],
    rules: [{ tool: launchTool.name, decision: 'allow' }],
    onBackgroundHumanOwner(context) { captured = context; return register; },
    onAsk: async (request, context) => {
      requests.set(request.question, context!);
      return 'continue';
    },
    plugins: [
      {
        manifest: { name: 'workflow-test', version: '1.0.0', trust: 'trusted' },
        hooks: {
          'service.workflow.run': (_event, $) => {
            owner = $.captureBackgroundHumanOwner?.();
            api = $.background();
            expect(api.captureBackgroundHumanOwner?.()).toBeUndefined();
            return { value: 'held' };
          },
          'prompt.submit': async (event, $) => {
            await $.ui.ask({ question: event.text, options: ['continue'] });
            if (event.text === 'owned') {
              await $.emit('service.agent.spawn', { prompt: 'nested ordinary child', agentId: 'nested-ordinary' });
              await $.background().emit('service.agent.spawn', {
                prompt: 'nested detached child', agentId: 'nested-detached', detached: true,
              });
            }
            return { drop: 'Fixture supplied the interaction' };
          },
        },
      },
      {
        manifest: { name: 'different-plugin', version: '1.0.0', trust: 'trusted' },
        hooks: { 'session.start': (_event, $) => { if ($.session.id === core.sessionId) otherApi = $.background(); } },
      },
    ],
  });
  const events: unknown[] = [];
  core.subscribe(event => events.push(event));
  try {
    await core.start();
    expect(await core.invokeTool('launch_fixture', {})).toMatchObject({ ok: true, output: 'held' });
    expect(captured?.origin.invocation?.tool).toBe('launch_fixture');
    expect(captured?.root.host).toBe(core.host);
    expect(register).not.toHaveBeenCalled();
    const signal = new AbortController();
    const attempt = owner!.open({ runId: 'workflow-fixture', generation: 3, signal: signal.signal })!;
    expect(register).toHaveBeenCalledWith({ root: captured?.root, runId: 'workflow-fixture', generation: 3, signal: expect.any(AbortSignal) });
    await attempt.run(() => api.emit('service.agent.spawn', { prompt: 'owned', agentId: 'first', detached: true, drainOnAbort: true }));
    await attempt.run(() => otherApi.emit('service.agent.spawn', { prompt: 'different SDK', agentId: 'first', detached: true }));
    await attempt.run(() => core.host.emit('service.agent.spawn', {
      prompt: 'payload only', agentId: 'first', detached: true, backgroundHuman: token,
    }));
    expect(requests.get('owned')?.backgroundHuman).toBe(token);
    expect(requests.get('owned')?.delegatedFrom).toBeUndefined();
    expect(requests.get('owned')?.origin.agentId).toBe('first');
    expect(requests.get('nested ordinary child')?.backgroundHuman).toBe(token);
    expect(requests.get('nested ordinary child')?.delegatedFrom?.origin.agentId).toBe('first');
    for (const question of ['nested detached child', 'different SDK', 'payload only']) {
      expect(requests.has(question)).toBe(true);
      expect(requests.get(question)?.backgroundHuman).toBeUndefined();
    }
    attempt.close();
    signal.abort();
    expect(closed).toHaveBeenCalledOnce();
    expect(() => attempt.run(() => false)).toThrow('Background human attempt closed');
    expect(JSON.stringify(events)).not.toContain('private workflow token value');
    expect(JSON.stringify(core.getMessages())).not.toContain('private workflow token value');
  } finally {
    await core.close();
  }
});

it.each(['attempt', 'plugin', 'core'] as const)('revokes an owned worker and route on %s shutdown', async end => {
  let owner: BackgroundHumanOwner | undefined;
  let api!: HooksApi;
  let observed: CoreHumanRequestContext | undefined;
  const token = {};
  const closed = vi.fn();
  const registrar = vi.fn<CoreBackgroundHumanOwner>(() => ({ token, close: closed }));
  const core = new AgentCore({
    cwd: process.cwd(), provider: new ScriptedProvider([]),
    onAsk: (_request, context) => {
      observed = context;
      return new Promise((_resolve, reject) => context!.signal.addEventListener('abort', () => reject(Error('Worker request retired')), { once: true }));
    },
    plugins: [{
      manifest: { name: 'workflow-route', version: '1.0.0', trust: 'trusted' },
      hooks: {
        'service.workflow.run': (_event, $) => {
          owner = $.captureBackgroundHumanOwner?.();
          api = $.background();
          return { value: 'held' };
        },
        'prompt.submit': async (_event, $) => {
          await $.ui.ask({ question: 'Waiting worker', options: ['continue'] });
          return { drop: 'Fixture supplied the interaction' };
        },
      },
    }],
  });
  const controller = new AbortController();
  try {
    await core.withBackgroundHumanOwner(registrar, () => core.host.emit('service.workflow.run', { action: 'list' }));
    const attempt = owner!.open({ runId: 'workflow-fixture', generation: 1, signal: controller.signal })!;
    const running = attempt.run(() => api.emit('service.agent.spawn', { prompt: 'owned', detached: true })).catch(() => undefined);
    await expect.poll(() => observed?.backgroundHuman).toBe(token);
    if (end === 'attempt') controller.abort(Error('Workflow paused'));
    else if (end === 'plugin') core.host.unregisterPlugin('workflow-route');
    else await core.close();
    await running;
    expect(observed?.signal.aborted).toBe(true);
    expect(registrar.mock.calls[0][0].signal.aborted).toBe(true);
    expect(closed).toHaveBeenCalledOnce();
    expect(() => attempt.run(() => false)).toThrow();
    attempt.close();
    expect(closed).toHaveBeenCalledOnce();
  } finally {
    controller.abort();
    await core.close();
  }
});

it('does not reuse a host owner in work dispatched after the authorized control settled', async () => {
  let owner: BackgroundHumanOwner | undefined;
  const core = new AgentCore({ cwd: process.cwd(), provider: new ScriptedProvider([]), plugins: [{
    manifest: { name: 'workflow-route', version: '1.0.0', trust: 'trusted' },
    hooks: { 'service.workflow.run': (_event, $) => { owner = $.captureBackgroundHumanOwner?.(); return { value: true }; } },
  }] });
  const registrar: CoreBackgroundHumanOwner = () => ({ token: {}, close() {} });
  let start!: () => void;
  const gate = new Promise<void>(resolve => { start = resolve; });
  let late!: ReturnType<AgentCore['host']['emit']>;
  try {
    await core.withBackgroundHumanOwner(registrar, async () => {
      await core.host.emit('service.workflow.run', { action: 'list' });
      expect(owner).toBeDefined();
      late = gate.then(() => core.host.emit('service.workflow.run', { action: 'list' }));
    });
    start();
    await late;
    expect(owner).toBeUndefined();
  } finally {
    start();
    await late;
    await core.close();
  }
});

it('keeps human owner capture out of rendering and sandboxed SDKs', async () => {
  const renderCapture = vi.fn();
  const sandboxCapture = vi.fn();
  const registrar = vi.fn<CoreBackgroundHumanOwner>();
  const core = new AgentCore({ cwd: process.cwd(), provider: new ScriptedProvider([]), plugins: [
    {
      manifest: { name: 'rendering-fixture', version: '1.0.0', trust: 'trusted' },
      hooks: { 'ui.render': (_event, $) => { renderCapture($.captureBackgroundHumanOwner?.()); } },
    },
    {
      manifest: { name: 'sandboxed-fixture', version: '1.0.0', trust: 'sandboxed' },
      hooks: { 'session.start': (_event, $) => { sandboxCapture('captureBackgroundHumanOwner' in $); } },
    },
  ] });
  try {
    await core.withBackgroundHumanOwner(registrar, () => core.start());
    await core.withBackgroundHumanOwner(registrar, () => core.host.emit('ui.render', { site: 'test', surface: 'terminal', props: {} }));
    expect(renderCapture).toHaveBeenCalledWith(undefined);
    expect(sandboxCapture).toHaveBeenCalledWith(false);
    expect(registrar).not.toHaveBeenCalled();
  } finally {
    await core.close();
  }
});
