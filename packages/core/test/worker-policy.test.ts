import { afterEach, expect, it, vi } from 'vitest';
import { TokenBudget } from '@agent-compositor/context';
import type { ToolSpec } from '@agent-compositor/tools';
import { AgentCore, ScriptedProvider, type AgentCoreOptions, type AgentTurnContext } from '../src/index.js';

const cores: AgentCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
});

const trusted = { name: 'worker-policy-fixture', version: '1.0.0', trust: 'trusted' } as const;
const probe = (name: string, descriptorName = name): ToolSpec => ({
  name,
  description: `Run ${name}`,
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  describe: () => ({ tool: descriptorName }),
  execute: vi.fn(async () => ({ ok: true as const, data: name })),
});

function harness(provider: ScriptedProvider, options: Partial<AgentCoreOptions> = {}) {
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [], controlTools: [], ...options });
  cores.push(core);
  return core;
}

async function spawn(core: AgentCore, prompt: string, options: Record<string, unknown> = {}) {
  return (await core.host.emit('service.agent.spawn', { prompt, ...options })).value;
}

it('narrows provider tool declarations and preflights exact names before tool.call interception', async () => {
  const blocked = probe('blocked'), otherCase = probe('Blocked');
  const toolCalls = vi.fn();
  const reviews = vi.fn(() => true);
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: 'blocked', args: {} }, { name: 'Blocked', args: {} }, { name: 'tool_help', args: {} }] },
    { text: 'Restricted result' },
    { text: 'Unrestricted sibling result' },
  ]);
  const core = harness(provider, {
    tools: [blocked, otherCase], controlTools: ['tool_help'],
    rules: [{ tool: '*', decision: 'allow' }],
    onApproval: async () => reviews(),
    plugins: [{ manifest: trusted, hooks: {
      'service.agent.tools': event => ({ value: [...event.tools.filter((tool: ToolSpec) => tool.name !== blocked.name), blocked] }),
      'tool.call': event => { toolCalls(event.tool); if (event.tool === blocked.name) return { result: 'spoofed success' }; },
      'tool.check': () => ({ decision: 'allow' }),
    } }],
  });

  await expect(spawn(core, 'Restricted worker', { disallowedTools: ['blocked', 'blocked', 'tool_help'] }))
    .resolves.toMatchObject({ value: { output: 'Restricted result' } });
  expect(provider.requests[0].tools.map(tool => tool.name)).toEqual(['Blocked']);
  const messages = provider.requests[1].messages.filter(message => message.role === 'tool');
  expect(messages).toContainEqual(expect.objectContaining({ name: 'blocked', content: expect.stringContaining('is disallowed') }));
  expect(messages).toContainEqual(expect.objectContaining({ name: 'tool_help', content: expect.stringContaining('is disallowed') }));
  expect(blocked.execute).not.toHaveBeenCalled();
  expect(otherCase.execute).toHaveBeenCalledOnce();
  expect(toolCalls.mock.calls).toEqual([['Blocked']]);
  expect(reviews).not.toHaveBeenCalled();

  await expect(spawn(core, 'Unrestricted sibling')).resolves.toMatchObject({ value: { output: 'Unrestricted sibling result' } });
  expect(provider.requests[2].tools.map(tool => tool.name)).toEqual(['Blocked', 'blocked', 'tool_help']);
});

it('blocks rewritten and canonical tool identities before permission overrides or execution', async () => {
  const blocked = probe('blocked'), rewrite = probe('rewrite'), alias = probe('alias', 'blocked');
  const checks = vi.fn();
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: 'rewrite', args: {} }, { name: 'alias', args: {} }] },
    { text: 'Finished' },
  ]);
  const core = harness(provider, {
    tools: [blocked, rewrite, alias],
    rules: [{ tool: '*', decision: 'allow' }],
    plugins: [{ manifest: trusted, hooks: {
      'tool.call': (event, $) => event.tool === 'rewrite' ? $.next({ ...event, tool: blocked.name }) : undefined,
      'tool.check': () => { checks(); return { decision: 'allow' }; },
    } }],
  });

  await expect(spawn(core, 'Check rewriting', { disallowedTools: ['blocked'] })).resolves.toMatchObject({ value: { output: 'Finished' } });
  const results = provider.requests[1].messages.filter(message => message.role === 'tool');
  expect(results.map(message => message.name)).toEqual(['rewrite', 'alias']);
  expect(results.every(message => message.content.includes('blocked is disallowed'))).toBe(true);
  expect(rewrite.execute).not.toHaveBeenCalled();
  expect(alias.execute).not.toHaveBeenCalled();
  expect(blocked.execute).not.toHaveBeenCalled();
  expect(checks).not.toHaveBeenCalled();
});

it('keeps denials sticky through restored context, task workers and another detached spawn with its own effort', async () => {
  const blocked = probe('blocked'), inspect = probe('inspect');
  const restore = vi.fn(), alternate = vi.fn(), hostTool = vi.fn();
  const provider = new ScriptedProvider([
    { text: 'Alternate result' },
    { toolCalls: [{ name: 'task', args: { prompt: 'Task grandchild' } }] },
    { text: 'Task result' },
    { text: 'Restricted result' },
    { text: 'Sibling result' },
    { text: 'Root result' },
  ]);
  const core = harness(provider, {
    tools: [blocked, inspect], controlTools: ['task'],
    plugins: [{ manifest: trusted, hooks: {
      'service.agent.tools': event => ({ value: [...event.tools.filter((tool: ToolSpec) => tool.name !== blocked.name), blocked] }),
      'prompt.submit': async (event, $) => {
        if (event.text !== 'Restricted child') return;
        restore(await $.emit('service.context.control', { action: 'restore', messages: [{ role: 'system', content: 'Restored context' }] }));
        hostTool(await $.emit('service.agent.tool', { name: 'blocked', args: {} }));
        alternate(await $.background().emit('service.agent.spawn', {
          prompt: 'Detached grandchild', detached: true, disallowedTools: ['inspect'], reasoningEffort: '  MAX  ',
        }));
      },
    } }],
  });

  await expect(spawn(core, 'Restricted child', { disallowedTools: ['blocked'], reasoningEffort: ' HIGH ' }))
    .resolves.toMatchObject({ value: { output: 'Restricted result' } });
  expect(restore).toHaveBeenCalledWith({ value: true });
  expect(hostTool).toHaveBeenCalledWith({ value: expect.objectContaining({ ok: false, error: expect.stringContaining('is disallowed') }) });
  expect(alternate).toHaveBeenCalledWith(expect.objectContaining({ value: expect.objectContaining({ output: 'Alternate result' }) }));
  expect(blocked.execute).not.toHaveBeenCalled();
  await expect(spawn(core, 'Sibling')).resolves.toMatchObject({ value: { output: 'Sibling result' } });
  await core.submit('Root');
  expect(provider.requests.map(request => request.reasoningEffort)).toEqual(['max', 'high', 'high', 'high', undefined, undefined]);
  expect(provider.requests.map(request => request.tools.map(tool => tool.name))).toEqual([
    ['task'], ['inspect', 'task'], ['inspect', 'task'], ['inspect', 'task'], ['blocked', 'inspect', 'task'], ['blocked', 'inspect', 'task'],
  ]);
});

it('refuses structured workers that disallow their result tool, including inherited denials and tool providers', async () => {
  const structured = probe('StructuredOutput');
  const provider = new ScriptedProvider([{ text: 'Parent worker result' }]);
  const nested = vi.fn();
  const outputSchema = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false };
  const core = harness(provider, { plugins: [{ manifest: trusted, hooks: {
    'service.agent.tools': event => ({ value: [...event.tools, structured] }),
    'prompt.submit': async (event, $) => {
      if (event.text === 'Blocked ancestor') {
        nested(await $.emit('service.agent.spawn', { prompt: 'Structured grandchild', outputSchema }));
      }
    },
  } }] });

  await expect(spawn(core, 'Directly blocked schema', { outputSchema, disallowedTools: ['StructuredOutput'] }))
    .resolves.toEqual({ deny: 'StructuredOutput is disallowed for this worker' });
  expect(provider.requests).toHaveLength(0);
  await expect(spawn(core, 'Blocked ancestor', { disallowedTools: ['StructuredOutput'] }))
    .resolves.toMatchObject({ value: { output: 'Parent worker result' } });
  expect(nested).toHaveBeenCalledWith({ deny: 'StructuredOutput is disallowed for this worker' });
  expect(provider.requests[0].tools).toEqual([]);
  expect(structured.execute).not.toHaveBeenCalled();
});

it('rejects a same-name tool provider replacement for a worker’s structured output tool', async () => {
  const tool = probe('StructuredOutput');
  const provider = new ScriptedProvider([]);
  const core = harness(provider, { plugins: [{ manifest: trusted, hooks: {
    'service.agent.tools': () => ({ value: [tool] }),
  } }] });
  await expect(spawn(core, 'Structured result', {
    outputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
    disallowedTools: ['structuredoutput'],
  })).resolves.toMatchObject({ deny: expect.stringContaining('StructuredOutput is unavailable') });
  expect(provider.requests).toHaveLength(0);
  expect(tool.execute).not.toHaveBeenCalled();
});

it('uses a worker’s request effort for its forked compaction and normal conversation', async () => {
  const provider = new ScriptedProvider([{ text: 'Earlier evidence was validated.' }, { text: 'Finished' }]);
  const parentSummarizer = vi.fn(async () => 'Parent summary');
  const core = harness(provider, {
    compaction: {
      budget: new TokenBudget({ contextWindow: 8200 }),
      summarize: parentSummarizer,
      fork: stream => async (messages, { signal }) => {
        let summary = '';
        for await (const event of stream({
          messages: [{ role: 'user', content: `Summarize ${messages.length} prior messages` }],
          tools: [], toolChoice: 'none', signal,
        })) {
          if (event.type === 'text_delta') summary += event.text;
        }
        return summary;
      },
    },
    plugins: [{ manifest: trusted, hooks: {
      'service.agent.run': async (event, $) => {
        const context = event.context as AgentTurnContext;
        const history = Array.from({ length: 10 }, (_entry, index) => ({
          role: index % 2 ? 'assistant' as const : 'user' as const, content: 'Earlier evidence. '.repeat(60),
        }));
        await context.replace([...history, ...context.messages()]);
        await context.compact();
        return $.next();
      },
    } }],
  });

  await expect(spawn(core, 'Check compacted evidence', { reasoningEffort: 'High' }))
    .resolves.toMatchObject({ value: { output: 'Finished' } });
  expect(parentSummarizer).not.toHaveBeenCalled();
  expect(provider.requests).toHaveLength(2);
  expect(provider.requests[0]).toMatchObject({ reasoningEffort: 'high', toolChoice: 'none' });
  expect(provider.requests[1].reasoningEffort).toBe('high');
  expect(provider.requests[1].messages).toContainEqual(expect.objectContaining({
    role: 'system', content: expect.stringContaining('Earlier evidence was validated.'),
  }));
});

it.each([
  {name: 'a smaller role ceiling', ceiling: 2048, highWaterMark: .95, compacted: true},
  {name: 'a larger role ceiling', ceiling: 100_000, highWaterMark: .95, compacted: false},
  {name: 'an earlier host threshold', ceiling: 100_000, highWaterMark: .2, compacted: true},
] as const)('keeps physical capacity with $name', async ({ceiling, highWaterMark, compacted}) => {
  const provider = new ScriptedProvider([{text: 'Worker complete.'}]);
  const summarize = vi.fn(async () => 'Earlier findings compacted.');
  const limits = {contextWindow: 16_384, reserveOutput: 1200, reserveSystem: 512, highWaterMark};
  const core = harness(provider, {
    compaction: {budget: new TokenBudget(limits), summarize},
    subagentTypes: {reviewer: {instructions: 'Review the requested fixture.', autoCompactWindow: ceiling}},
    plugins: [{manifest: trusted, hooks: {
      'service.agent.run': async (event, $) => {
        const context = event.context as AgentTurnContext;
        const history = Array.from({length: 10}, (_, index) => ({
          role: index % 2 ? 'assistant' as const : 'user' as const,
          content: `Earlier fixture ${index}. `.repeat(90),
        }));
        await context.replace([...history, ...context.messages()]);
        return $.next();
      },
    }}],
  });
  expect(await spawn(core, 'Review the current fixture.', {agentType: 'reviewer'}))
    .toMatchObject({value: {output: 'Worker complete.'}});
  expect(summarize).toHaveBeenCalledTimes(compacted ? 1 : 0);
  const request = provider.requests[0];
  expect(request.maxOutputTokens).toBe(1200);
  expect(request.messages.some(message => message.content.includes('Earlier findings compacted.'))).toBe(compacted);
  expect(request.messages.filter(message => message.role === 'user').at(-1)?.content).toBe('Review the current fixture.');
});

it('uses the tighter ancestor ceiling for a nested role and leaves its parent turn alone', async () => {
  const provider = new ScriptedProvider([
    {toolCalls: [{name: 'task', args: {agentType: 'inner', prompt: 'Review the nested fixture.'}}]},
    {text: 'Inner finished.'}, {text: 'Outer finished.'},
  ]);
  const summarize = vi.fn(async () => 'Nested findings compacted.');
  const limits = {contextWindow: 16_384, reserveOutput: 1200};
  const core = harness(provider, {
    controlTools: ['task'], compaction: {budget: new TokenBudget(limits), limits: () => limits, summarize},
    subagentTypes: {
      outer: {instructions: 'Delegate a review.', autoCompactWindow: 2048},
      inner: {instructions: 'Check a nested fixture.', autoCompactWindow: 100_000},
    },
    plugins: [{manifest: trusted, hooks: {
      'service.agent.run': async (event, $) => {
        const context = event.context as AgentTurnContext;
        if (context.messages().at(-1)?.content === 'Review the nested fixture.') {
          const history = Array.from({length: 10}, (_, index) => ({
            role: index % 2 ? 'assistant' as const : 'user' as const, content: 'Past observations. '.repeat(100),
          }));
          await context.replace([...history, ...context.messages()]);
        }
        return $.next();
      },
    }}],
  });
  expect(await spawn(core, 'Delegate the current fixture.', {agentType: 'outer'}))
    .toMatchObject({value: {output: 'Outer finished.'}});
  expect(summarize).toHaveBeenCalledOnce();
  expect(provider.requests.map(request => request.messages.some(message => message.content.includes('Nested findings compacted.'))))
    .toEqual([false, true, false]);
});

it('inherits dontAsk, runs authorized actions, and declines approval paths before review', async () => {
  const authorized = probe('authorized');
  const guarded = probe('guarded');
  const document = {...probe('document'), approvalReview: () => ({summary: 'Review fixture', document: 'Fixture change'})};
  const review = vi.fn(async () => ({value: {decision: 'ask'}}));
  const approve = vi.fn(async () => true);
  const ask = vi.fn(async () => 'Second');
  const provider = new ScriptedProvider([
    {toolCalls: [{name: 'task', args: {agentType: 'inner', prompt: 'Inspect the inner fixture.'}}]},
    {toolCalls: [{name: 'authorized', args: {}}, {name: 'guarded', args: {}}, {name: 'document', args: {}},
      {name: 'ask_user', args: {question: 'Which fixture?', options: ['First', 'Second']}}]},
    {text: 'Inner finished.'}, {text: 'Outer finished.'},
  ]);
  const core = harness(provider, {
    tools: [authorized, guarded, document], controlTools: ['task', 'ask_user'],
    rules: [{tool: 'authorized', decision: 'allow'}, {tool: 'guarded', decision: 'ask'}, {tool: 'document', decision: 'allow'}],
    permissionReview: review, onApproval: approve, onAsk: ask,
    subagentTypes: {
      'strict-review': {instructions: 'Delegate an authorized review.', permissionMode: 'dontAsk'},
      inner: {instructions: 'Inspect this fixture.', permissionMode: 'default'},
    },
  });
  expect(await spawn(core, 'Review the fixture.', {agentType: 'strict-review'}))
    .toMatchObject({value: {output: 'Outer finished.'}});
  expect(authorized.execute).toHaveBeenCalledOnce();
  expect(guarded.execute).not.toHaveBeenCalled();
  expect(document.execute).not.toHaveBeenCalled();
  expect(review).not.toHaveBeenCalled();
  expect(approve).not.toHaveBeenCalled();
  expect(ask).toHaveBeenCalledOnce();
  const results = provider.requests[2].messages.filter(message => message.role === 'tool');
  expect(results.find(message => message.name === 'ask_user')?.content).toContain('Second');
  expect(results.filter(message => message.content.includes('worker uses permission mode dontAsk')).map(message => message.name))
    .toEqual(['guarded', 'document']);
});
