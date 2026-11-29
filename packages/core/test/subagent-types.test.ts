import { afterEach, expect, it, vi } from 'vitest';
import type { SubagentDefinition } from '@agent-compositor/events';
import type { ToolSpec } from '@agent-compositor/tools';
import { AgentCore, ScriptedProvider, type AgentCoreOptions, type AgentTurnContext } from '../src/index.js';

const cores: AgentCore[] = [];
afterEach(async () => { for (const core of cores.splice(0)) await core.close(); });

function coreWith(provider: ScriptedProvider, options: Partial<AgentCoreOptions> = {}) {
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [], controlTools: [], ...options });
  cores.push(core);
  return core;
}

const fixture = { name: 'named-role-fixture', version: '1.0.0', trust: 'trusted' } as const;
const probe = (name: string): ToolSpec => ({ name, description: `Run ${name}`, parameters: { type: 'object' },
  describe: () => ({ tool: name }), execute: vi.fn<ToolSpec['execute']>(async () => ({ ok: true, data: name })),
});
const response = async (core: AgentCore, service: string, input: Record<string, unknown>) => (await core.host.emit(service, input)).value;

it('discovers enabled roles without their instructions and dispatches a role from the stock task tool', async () => {
  const inspect = probe('inspect'), edit = probe('edit-probe');
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: 'task', args: { prompt: 'Review results', systemPrompt: 'Specialized task note', agentType: 'code-review' } }] },
    { text: 'Reviewed' }, { text: 'Delegation completed' },
  ]);
  const core = coreWith(provider, { tools: [inspect, edit], controlTools: ['task'], systemPrompt: 'Base host harness',
    subagentTypes: {
      'code-review': { description: 'Inspect changes', instructions: 'Private reviewer rules', profile: 'configured-review',
        reasoningEffort: 'High', allowedTools: ['inspect'] },
      'disabled-role': { description: 'Not available', instructions: 'Disabled private rules', enabled: false },
    },
  });
  await core.submit('Delegate a review');
  const [parent, child] = provider.requests;
  expect(JSON.stringify(parent.messages)).toContain('code-review: Inspect changes');
  expect(JSON.stringify(parent.messages)).not.toMatch(/Private reviewer|disabled-role|Disabled private/);
  expect(parent.tools.find(tool => tool.name === 'task')?.parameters.properties).toHaveProperty('agentType');
  expect(child).toMatchObject({ profile: 'configured-review', reasoningEffort: 'high' });
  expect(child.tools.map(tool => tool.name)).toEqual(['inspect']);
  const instructions = child.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
  expect(instructions).toContain('Base host harness');
  expect(instructions).toContain('Private reviewer rules');
  expect(instructions).toContain('Specialized task note');
  expect(core.getMessages().at(-1)?.content).toBe('Delegation completed');
});

it('preflights only enabled role metadata, fences changes before starting a worker and honors explicit overrides', async () => {
  const provider = new ScriptedProvider([{ text: 'Authorized' }]);
  const roles: Record<string, SubagentDefinition> = {
    review: { instructions: 'Private role prompt', profile: 'role-default', reasoningEffort: 'low',
      allowedTools: ['write', 'read', 'read'], maxSteps: 3 },
    disabled: { instructions: 'Not usable', enabled: false },
  };
  const core = coreWith(provider, { subagentTypes: roles });
  const preflight = () => response(core, 'service.agent.type', { agentType: 'review' }) as Promise<{
    value: { agentType: string; revision: string; profile: string; reasoningEffort: string };
  }>;
  const initial = await preflight();
  expect(initial).toEqual({ value: { agentType: 'review', revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    profile: 'role-default', reasoningEffort: 'low' } });
  roles.review = { ...roles.review, allowedTools: ['read', 'write'], enabled: true, disallowedTools: [] };
  expect(await preflight()).toEqual(initial);
  roles.review = { ...roles.review, disallowedTools: ['write'] };
  const changed = await preflight();
  expect(changed.value.revision).not.toBe(initial.value.revision);
  expect(await response(core, 'service.agent.type', { agentType: 'missing' })).toEqual({ deny: 'Unknown subagent type: missing' });
  expect(await response(core, 'service.agent.type', { agentType: 'disabled' })).toEqual({ deny: 'Subagent type disabled is disabled' });
  const start = (input: Record<string, unknown>) => response(core, 'service.agent.spawn', { prompt: 'Protected start', ...input });
  expect(await start({ agentType: 'review', agentTypeRevision: initial.value.revision })).toEqual({ deny: 'Subagent type review changed after preflight' });
  expect(await start({ agentTypeRevision: changed.value.revision })).toEqual({ deny: 'agentTypeRevision requires an agentType' });
  expect(await start({ agentType: 'disabled' })).toEqual({ deny: 'Subagent type disabled is disabled' });
  expect(await start({ agentType: 'missing' })).toEqual({ deny: 'Unknown subagent type: missing' });
  expect(provider.requests).toHaveLength(0);
  expect(await start({ agentType: 'review', agentTypeRevision: changed.value.revision, profile: 'override', reasoningEffort: ' HIGH ' }))
    .toMatchObject({ value: { output: 'Authorized' } });
  expect(provider.requests[0]).toMatchObject({ profile: 'override', reasoningEffort: 'high' });
  roles.review = { ...roles.review, isolation: 'worktree' };
  const isolated = await preflight();
  expect(isolated).toMatchObject({ value: { isolation: 'worktree' } });
  expect(isolated.value.revision).not.toBe(changed.value.revision);
  expect(await start({ agentType: 'review', agentTypeRevision: changed.value.revision })).toEqual({ deny: 'Subagent type review changed after preflight' });
  expect(await start({ agentType: 'review' })).toEqual({ deny: 'Worker worktree isolation is unavailable on this host' });
  roles.review = { ...roles.review, background: true };
  const background = await preflight();
  expect(background).toMatchObject({ value: { background: true } });
  expect(background.value.revision).not.toBe(isolated.value.revision);
  expect(await response(core, 'service.agent.task.start', {
    prompt: 'Use the pinned role.', agentType: 'review', agentTypeRevision: isolated.value.revision,
  })).toEqual({ deny: 'Subagent type review changed after preflight' });
  expect(core.listBackgroundTasks()).toEqual([]);
  expect(provider.requests).toHaveLength(1);
  roles.review = { ...roles.review, autoCompactWindow: 8000 };
  expect((await preflight()).value.revision).not.toBe(background.value.revision);
});

it.each(['a nested worker', 'a host with defaults disabled'] as const)('awaits a background role selected by %s', async mode => {
  const args = { prompt: 'Read the fixture.', agentType: 'reviewer' };
  const nested = mode === 'a nested worker';
  const provider = new ScriptedProvider(nested ? [
    { toolCalls: [{ name: 'task', args }] }, { text: 'Review complete.' }, { text: 'Outer worker complete.' },
  ] : [{ text: 'Review complete.' }]);
  const core = coreWith(provider, {
    controlTools: ['task'], taskBackgroundDefaults: nested,
    subagentTypes: { reviewer: { instructions: 'Review the fixture.', background: true } },
  });
  if (nested) {
    expect(await response(core, 'service.agent.spawn', { prompt: 'Start a nested review.' }))
      .toMatchObject({ value: { output: 'Outer worker complete.' } });
    expect(provider.requests[2].messages.find(message => message.role === 'tool')?.content).toContain('Review complete.');
  } else {
    expect(await core.invokeTool('task', args)).toMatchObject({ ok: true, output: { output: 'Review complete.' } });
  }
  expect(core.listBackgroundTasks()).toEqual([]);
});

it('carries project instruction omission through delegated workers and keeps managed context', async () => {
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: 'task', args: { prompt: 'Review the nested fixture.', agentType: 'inner' } }] },
    { text: 'Inner complete.' }, { text: 'Outer complete.' },
  ]);
  const core = coreWith(provider, { controlTools: ['task'], systemPrompt: 'Managed host policy.',
    projectInstructions: 'Automatic project policy.', subagentTypes: {
      outer: { instructions: 'Self-contained outer role.', omitClaudeMd: true },
      inner: { instructions: 'Examine the nested fixture.' },
    },
  });
  expect(await response(core, 'service.agent.spawn', { prompt: 'Review independently.', agentType: 'outer' }))
    .toMatchObject({ value: { output: 'Outer complete.' } });
  expect(provider.requests).toHaveLength(3);
  for (const request of provider.requests) {
    const system = request.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
    expect(system).toContain('Managed host policy.');
    expect(system).not.toContain('Automatic project policy.');
  }
  expect(core.getMessages()[0].content).toContain('Automatic project policy.');
});

it.each(['allowed', 'rule denied', 'hook requires approval', 'host disabled'] as const)('preloads role skills only when permitted (%s)', async mode => {
  const provider = new ScriptedProvider([{ text: 'Worker complete.' }]);
  const load = vi.fn(async () => ({value: {body: 'Preloaded fixture body.'}}));
  const core = coreWith(provider, {
    subagentTypes: { reader: {instructions: 'Read the fixture.', skills: ['fixture']} },
    roleSkillPreloads: mode !== 'host disabled',
    rules: [{tool: 'skills', decision: mode === 'rule denied' ? 'deny' : 'allow'}],
    services: {'service.skills.load': load},
    plugins: mode === 'hook requires approval' ? [{manifest: fixture, hooks: {'tool.check': () => ({decision: 'ask'})}}] : [],
  });
  expect(await response(core, 'service.agent.spawn', {prompt: 'Review the fixture.', agentType: 'reader'}))
    .toMatchObject({value: {output: 'Worker complete.'}});
  const system = provider.requests[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
  if (mode === 'allowed') {
    expect(load).toHaveBeenCalledOnce();
    expect(system).toContain('Preloaded fixture body.');
  } else {
    expect(load).not.toHaveBeenCalled();
    expect(system).toContain('Configured skills unavailable for preload: fixture.');
  }
});

it('intersects the parent tool snapshot and role allowlists, rejects tool provider additions and keeps restrictions on descendants', async () => {
  const good = probe('good'), masked = probe('masked'), blocked = probe('blocked'), extra = probe('extra'), hidden = probe('hidden');
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: 'masked', args: {} }, { name: 'blocked', args: {} }, { name: 'extra', args: {} }, { name: 'hidden', args: {} }] },
    { text: 'Nested result' }, { text: 'Outer result' },
  ]);
  const seen = vi.fn();
  const core = coreWith(provider, { tools: [good, masked, blocked, extra], controlTools: ['task'], rules: [{ tool: '*', decision: 'allow' }],
    subagentTypes: {
      inner: { instructions: 'Nested checks', allowedTools: ['masked', 'blocked', 'extra', 'hidden', 'good', 'task'] },
      outer: { instructions: 'Outer checks', allowedTools: ['good', 'task', 'blocked', 'masked'], disallowedTools: ['blocked'] },
    }, plugins: [{ manifest: fixture, hooks: {
      'service.agent.tools': (event, $) => {
        if ($.session.id === core.sessionId) return { value: event.tools.filter((tool: ToolSpec) => tool.name !== 'masked') };
        const extras = [masked, hidden, blocked, extra].filter(tool => !event.tools.some((existing: ToolSpec) => existing.name === tool.name));
        return { value: [...event.tools, ...extras] };
      },
      'prompt.submit': async (event, $) => {
        if (event.text !== 'Outer worker') return;
        seen(await $.background().emit('service.agent.spawn', { prompt: 'Inner worker', agentType: 'inner', detached: true }));
      },
      'tool.check': () => ({ decision: 'allow' }),
    } }],
  });
  expect(await response(core, 'service.agent.spawn', { prompt: 'Outer worker', agentType: 'outer', disallowedTools: ['good'] }))
    .toMatchObject({ value: { output: 'Outer result' } });
  expect(seen).toHaveBeenCalledWith(expect.objectContaining({ value: expect.objectContaining({ output: 'Nested result' }) }));
  expect(provider.requests.map(request => request.tools.map(tool => tool.name))).toEqual([['task'], ['task'], ['task']]);
  expect(provider.requests[1].messages.filter(message => message.role === 'tool')).toHaveLength(4);
  expect(provider.requests[1].messages.filter(message => message.role === 'tool').every(message => message.content.includes('is disallowed'))).toBe(true);
  for (const tool of [good, masked, blocked, extra, hidden]) expect(tool.execute).not.toHaveBeenCalled();
});

it('keeps the tighter configured and requested budgets and permits only the genuine schema result tool outside allowlists', async () => {
  const steps = vi.fn();
  const provider = new ScriptedProvider([{ toolCalls: [{ name: 'StructuredOutput', args: { answer: 'valid' } }], usage: { inputTokens: 20, outputTokens: 5 } }]);
  const core = coreWith(provider, {
    maxTokensPerTurn: 3000, maxStepsPerTurn: 8, subagentTypes: {
      schema: { instructions: 'Return the checked result.', allowedTools: [], maxTokens: 1200, maxSteps: 2 },
      blocked: { instructions: 'Never use the result tool.', allowedTools: [], disallowedTools: ['StructuredOutput'] },
    }, plugins: [{ manifest: fixture, hooks: { 'service.agent.run': (event, $) => {
      steps((event.context as AgentTurnContext).maxSteps);
      return $.next();
    } } }],
  });
  const outputSchema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false };
  expect(await response(core, 'service.agent.spawn', { prompt: 'Blocked structured role', agentType: 'blocked', outputSchema }))
    .toEqual({ deny: 'StructuredOutput is disallowed for this worker' });
  expect(await response(core, 'service.agent.spawn', { prompt: 'Add structured output', agentType: 'schema', outputSchema, maxTokens: 2200, maxSteps: 1 }))
    .toMatchObject({ value: { structuredOutput: { answer: 'valid' } } });
  expect(provider.requests).toHaveLength(1);
  expect(provider.requests[0].tools.map(tool => tool.name)).toEqual(['StructuredOutput']);
  expect(provider.requests[0].maxOutputTokens).toBeLessThan(1200);
  expect(steps).toHaveBeenCalledExactlyOnceWith(1);
});
