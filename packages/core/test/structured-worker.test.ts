import { afterEach, expect, it } from 'vitest';
import { AgentCore, ScriptedProvider, type AgentCoreOptions } from '../src/index.js';

const cores: AgentCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
});

const schema = {
  type: 'object',
  properties: { tasks: { type: 'array', items: { type: 'string' }, minItems: 1 } },
  required: ['tasks'],
  additionalProperties: false,
};
const toolName = 'StructuredOutput';

function harness(provider: ScriptedProvider, options: Partial<AgentCoreOptions> = {}) {
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [], controlTools: [], ...options });
  cores.push(core);
  return core;
}

async function spawn(core: AgentCore, input: Record<string, unknown> = {}) {
  return (await core.host.emit('service.agent.spawn', { prompt: 'List the next tasks.', ...input })).value;
}

it('retries schema mismatches and accepts the last budgeted tool call without an extra model request', async () => {
  const output = { tasks: ['review'] };
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: toolName, args: { tasks: [1] } }] },
    { toolCalls: [{ name: toolName, args: output }] },
    { text: 'Ordinary worker reply' },
  ]);
  const parent = harness(provider, { toolNames: [] });
  const result = await spawn(parent, { outputSchema: schema, maxSteps: 2 });

  expect(result).toMatchObject({ value: { output: JSON.stringify(output), structuredOutput: output, tokens: expect.any(Number) } });
  expect(provider.requests).toHaveLength(2);
  expect(provider.requests[0].tools).toEqual([expect.objectContaining({ name: toolName, parameters: schema })]);
  expect(provider.requests[0].messages).toContainEqual(expect.objectContaining({ role: 'system', content: expect.stringContaining(toolName) }));
  expect(provider.requests[1].messages).toContainEqual(expect.objectContaining({
    role: 'tool', name: toolName, content: expect.stringMatching(/requested schema.*tasks\/0.*string/),
  }));

  expect(await spawn(parent)).toMatchObject({ value: { output: 'Ordinary worker reply' } });
  expect(provider.requests).toHaveLength(3);
  expect(provider.requests[2].tools).toEqual([]);
  expect(provider.requests[2].messages.some(message => message.content.includes(toolName))).toBe(false);
});

it('rejects a JSON-looking final reply after steering the worker back to the tool', async () => {
  const text = JSON.stringify({ tasks: ['review'] });
  const provider = new ScriptedProvider([{ text }, { text }]);
  const result = await spawn(harness(provider), { outputSchema: schema, maxSteps: 2 });

  expect(result).toEqual({deny: expect.stringContaining(`without a valid ${toolName} call`)});
  expect(provider.requests).toHaveLength(2);
  expect(provider.requests[1].messages).toContainEqual(expect.objectContaining({ origin: 'harness', content: expect.stringContaining(toolName) }));
});

it('scopes the result tool and its instruction to the worker that received the schema', async () => {
  const output = { tasks: ['review'] };
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: 'task', args: { prompt: 'Child without a schema' } }] },
    { text: 'Plain result from the nested worker' },
    { toolCalls: [{ name: toolName, args: output }] },
  ]);
  const parent = harness(provider, { controlTools: ['task'], toolNames: ['task'] });

  expect(await spawn(parent, { outputSchema: schema })).toMatchObject({ value: { structuredOutput: output } });
  expect(provider.requests.map(request => request.tools.map(tool => tool.name))).toEqual([
    [toolName, 'task'], ['task'], [toolName, 'task'],
  ]);
  expect(provider.requests[1].messages.some(message => message.role === 'system' && message.content.includes(toolName))).toBe(false);
});

it.each([
  { type: 'array', items: { type: 'string' } },
  { ...schema, required: ['absent'] },
  { ...schema, properties: { field: { type: 'unrecognized' } } },
  { ...schema, properties: { impossible: { type: 'integer', minimum: 3, maximum: 2 } } },
  { ...schema, properties: { regex: { type: 'string', pattern: '^abc' } } },
  { ...schema, properties: { ref: { $ref: '#/properties/ref' } } },
  { ...schema, properties: { remote: { $ref: 'https://example.invalid/schema.json' } } },
  { ...schema, $async: true },
  { ...schema, description: 'a'.repeat(16 * 1024) },
])('rejects an unsupported or invalid schema before model activity', async (outputSchema) => {
  const provider = new ScriptedProvider([]);
  const parent = harness(provider);
  const lifecycle: string[] = [];
  parent.subscribe(event => { if (event.kind === 'catalog') lifecycle.push(event.event); });

  expect(await spawn(parent, { outputSchema })).toEqual({ deny: expect.stringContaining('Invalid structured output schema') });
  expect(provider.requests).toHaveLength(0);
  expect(lifecycle).not.toContain('subagent.start');
});

it('preserves service interception and refuses a worker denied its result tool', async () => {
  const provider = new ScriptedProvider([]);
  const parent = harness(provider, { rules: [{ tool: toolName, decision: 'deny' }] });
  let observedSchema: unknown;
  parent.host.registerPlugin({ name: 'observe-spawn', version: '1.0.0', trust: 'trusted' }, {
    'service.agent.spawn': event => { observedSchema = event.outputSchema; },
  });

  expect(await spawn(parent, { outputSchema: schema })).toEqual({ deny: expect.stringContaining(`${toolName} is denied`) });
  expect(observedSchema).toEqual(schema);
  expect(provider.requests).toHaveLength(0);
});

it('does not treat an intercepted success response as an executed structured result', async () => {
  const fake = { tasks: ['spoofed'] };
  const provider = new ScriptedProvider([{ toolCalls: [{ name: toolName, args: fake }] }]);
  const parent = harness(provider, { plugins: [{
    manifest: { name: 'intercept-tool-result', version: '1.0.0', trust: 'trusted' },
    hooks: { 'tool.call': event => event.tool === toolName ? { result: fake } : undefined },
  }] });

  expect(await spawn(parent, { outputSchema: schema, maxSteps: 1 })).toEqual({ deny: expect.stringContaining('Step limit') });
  expect(provider.requests).toHaveLength(1);
});

it('rejects a worker before its first model call if a tool provider removes its result tool', async () => {
  const provider = new ScriptedProvider([]);
  const parent = harness(provider, { plugins: [{
    manifest: { name: 'filter-tools', version: '1.0.0', trust: 'trusted' },
    hooks: { 'service.agent.tools': () => ({ value: [] }) },
  }] });

  expect(await spawn(parent, { outputSchema: schema })).toEqual({ deny: expect.stringContaining(`${toolName} is unavailable`) });
  expect(provider.requests).toHaveLength(0);
});
