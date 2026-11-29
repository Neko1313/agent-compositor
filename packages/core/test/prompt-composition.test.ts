import { afterEach, expect, it } from 'vitest';
import { estimateMessageTokens, TokenBudget } from '@agent-compositor/context';
import { AgentCore, ScriptedProvider, type AgentCoreOptions } from '../src/index.js';
import { composePromptInstructions } from '../src/prompt-composition.js';

const cores: AgentCore[] = [];
afterEach(async () => { for (const core of cores.splice(0)) await core.close(); });

function createCore(options: Partial<AgentCoreOptions>) {
  const core = new AgentCore({ cwd: process.cwd(), ...options });
  cores.push(core);
  return core;
}

it('appends complete unique sections in order within the contribution budget', () => {
  const tooLarge = '🚀'.repeat(12_001);
  const sections = [
    { id: 'too-large', text: tooLarge },
    { id: ' greeting ', text: '  Indented guidance' },
    { id: 'greeting', text: 'Duplicate' },
    { id: '', text: 'Unnamed' },
    { id: 'empty', text: ' ' },
    { id: 'report', text: 'Describe the result.' },
  ];
  expect(composePromptInstructions('Existing base', { sections })).toBe('Existing base\n\n  Indented guidance\n\nDescribe the result.');
  expect(composePromptInstructions(' ', undefined)).toBe(' ');
  const many = Array.from({ length: 40 }, (_, i) => ({ id: `section-${i}`, text: `Text ${i}` }));
  expect(composePromptInstructions(undefined, { sections: many }).split('\n\n')).toEqual(many.slice(0, 32).map(section => section.text));
  expect(composePromptInstructions('Base', { sections: [{ id: 'cap', text: 'x'.repeat(24_000) }] })).toBe('Base');
});

it('composes once per turn and keeps ephemeral sections out of the transcript and journal', async () => {
  const provider = new ScriptedProvider([{ text: 'First answer' }, { text: 'Second answer' }]);
  const journal: unknown[] = [];
  let visits = 0;
  const core = createCore({
    provider, systemPrompt: 'Project instructions',
    services: { 'service.agent.instructions': () => ({ value: 'Existing base' }) },
    sessions: { async create() {}, async append(_id, events) { journal.push(...events); } },
  });
  core.host.registerPlugin({ name: 'module-instructions', version: '1.0.0', trust: 'trusted' }, {
    'prompt.compose': () => ({ sections: [
      { id: 'stable', text: 'Independent evidence section' },
      { id: 'dynamic', scope: 'session', text: `Transient section ${++visits}` },
    ] }),
  });
  await core.submit('First question');
  await core.submit('Second question');
  expect(visits).toBe(2);
  for (const [index, request] of provider.requests.entries()) {
    expect(request.messages.filter(message => message.role === 'system').map(message => message.content)).toEqual([
      `Existing base\n\nIndependent evidence section\n\nTransient section ${index + 1}`,
      'Project instructions',
    ]);
  }
  expect(JSON.stringify(core.getMessages())).not.toMatch(/Independent evidence section|Transient section/);
  expect(JSON.stringify(journal)).not.toMatch(/prompt\.compose|Independent evidence section|Transient section/);
});

it('keeps base instructions when the optional composer faults or returns a malformed response', async () => {
  const provider = new ScriptedProvider([{ text: 'Done' }]);
  const core = createCore({ provider, services: { 'service.agent.instructions': () => ({ value: 'Existing base' }) } });
  expect(() => core.host.registerPlugin({ name: 'render-policy', version: '1.0.0', trust: 'render-only' }, {
    'prompt.compose': () => ({ sections: [{ id: 'render', text: 'Unreachable policy' }] }),
  })).toThrow('render-only plugins may not hook');
  core.host.registerPlugin({ name: 'faulty-guidance', version: '1.0.0', trust: 'trusted' }, {
    'prompt.compose': () => { throw Error('Fixture error'); },
  });
  core.host.registerPlugin({ name: 'invalid-guidance', version: '1.0.0', trust: 'trusted' }, {
    'prompt.compose': () => ({ sections: [{ id: 'bad', text: 42 }] }),
  });
  await core.submit('Continue with the base');
  expect(provider.requests).toHaveLength(1);
  expect(provider.requests[0].messages[0]).toEqual({ role: 'system', content: 'Existing base' });
  expect(core.failure).toBeUndefined();
});

it('includes composed instructions in the measured context pressure', async () => {
  const measure = async (text?: string) => {
    const limits = { contextWindow: 8192, reserveOutput: 700, reserveSystem: 0 };
    const core = createCore({
      provider: new ScriptedProvider([{ text: 'Done' }]), tools: [], controlTools: [],
      compaction: { budget: new TokenBudget(limits), limits: () => limits, summarize: async () => 'Progress' },
    });
    if (text) core.host.registerPlugin({ name: 'sized-guidance', version: '1.0.0', trust: 'trusted' }, {
      'prompt.compose': () => ({ sections: [{ id: 'sized', text }] }),
    });
    let used: number | undefined;
    core.subscribe(event => {
      if (event.kind === 'catalog' && event.event === 'context.pressure') used = Number(event.input.used);
    });
    await core.submit('Measure context');
    expect(used).toBeTypeOf('number');
    return used!;
  };
  const text = 'sample guidance '.repeat(64);
  expect(await measure(text) - await measure()).toBe(estimateMessageTokens({ role: 'system', content: text }));
});

it('gives a delegated subagent its own composed instructions and reuses the parent snapshot for later tool steps', async () => {
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: 'task', args: { prompt: 'Inspect the fixture' } }] },
    { text: 'Worker done' }, { text: 'Parent done' },
  ]);
  const visits: string[] = [];
  const core = createCore({
    provider, sessionId: 'composition-parent',
    plugins: [{ manifest: { name: 'session-guidance', version: '1.0.0', trust: 'trusted' }, hooks: {
      'prompt.compose': (_event, $) => {
        visits.push($.session.id);
        return { sections: [{ id: 'session', text: $.session.id === 'composition-parent' ? 'Parent-only guidance' : 'Child-only guidance' }] };
      },
    } }],
  });
  await core.submit('Delegate one task');
  expect(visits).toHaveLength(2);
  expect(visits[0]).toBe(core.sessionId);
  expect(visits[1]).not.toBe(core.sessionId);
  expect(provider.requests.map(request => request.messages[0].content)).toEqual([
    'Parent-only guidance', expect.stringMatching(/^Child-only guidance\n\nYour plan tools use the parent session's task IDs/),
    'Parent-only guidance',
  ]);
  expect(core.failure).toBeUndefined();
});
