import { expect, it, vi } from 'vitest';
import { runWorkflowJavaScript, type WorkflowJavaScriptInvocation, type WorkflowJavaScriptOptions, type WorkflowJavaScriptProgressEntry } from '../../../plugins/workflows/js-runtime.js';
import { WorkflowTokenBudgetError, workflowBudgetMessages } from '../../../plugins/workflows/js-budget.js';

it('preserves only host-originated budget errors when the guest rejects a workflow', async () => {
  const agent = () => { throw new WorkflowTokenBudgetError('worker'); };
  await expect(runWorkflowJavaScript({code: 'return await agent("review");', agent})).rejects.toMatchObject({scope: 'worker'});
  await expect(runWorkflowJavaScript({code: 'return await parallel([({agent}) => agent("review")]);', agent}))
    .resolves.toEqual([null]);
  await expect(runWorkflowJavaScript({code: `try { await agent('review'); } catch (error) { throw Error(error.message); }`, agent}))
    .rejects.toThrow('Workflow JavaScript rejected or returned invalid JSON data.');
  await expect(runWorkflowJavaScript({code: `throw Error(${JSON.stringify(workflowBudgetMessages.worker)});`, agent}))
    .rejects.toThrow('Workflow JavaScript rejected or returned invalid JSON data.');
});

it('exposes a read-only live ledger to both root and child scripts', async () => {
  let spent = 75;
  const agent = () => { spent += 100; return 'done'; };
  const output = await runWorkflowJavaScript({
    code: `const before = [Object.isFrozen(budget), budget.total, budget.spent(), budget.remaining()];
      const after = await workflow('review');
      return { before, after, remaining: budget.remaining() };`,
    dependencies: [{ name: 'review', code: `await agent('Review'); return [budget.spent(), budget.remaining()];` }],
    agent, budget: { total: 500, spent: () => spent },
  });
  expect(output).toEqual({ before: [true, 500, 75, 425], after: [175, 325], remaining: 325 });
  await expect(runWorkflowJavaScript({ code: 'return [budget.total, budget.spent(), budget.remaining() === Infinity];', agent }))
    .resolves.toEqual([null, 0, true]);
  await expect(runWorkflowJavaScript({
    code: 'try { budget.spent(); } catch (error) { return error.message; }',
    agent, budget: { total: 500, spent: () => -1 },
  })).resolves.toBe('Workflow budget requires a nonnegative token count.');
});

it('executes async JavaScript over JSON arguments, loops and concurrent effects', async () => {
  const calls: string[] = [], logs: string[] = [];
  let active = 0, maximum = 0;
  const result = await runWorkflowJavaScript({
    code: [
      'const pending = [];',
      'for (const item of args.items) pending.push(agent(`Inspect ${item}`, { profile: args.profile }));',
      'const records = await Promise.all(pending);',
      'log(`Inspected ${records.length} files`);',
      'return { records, authority: [typeof process, typeof fetch, typeof require, typeof Date, typeof Proxy,',
      '  typeof WebAssembly, typeof eval, typeof Function, typeof (async () => {}).constructor] };',
    ].join('\n'),
    args: { items: ['a.ts', 'b.ts', 'c.ts'], profile: 'fixture' },
    concurrency: 2,
    async agent(prompt, options, signal) {
      expect(signal.aborted).toBe(false);
      expect(options).toEqual({ profile: 'fixture' });
      calls.push(prompt);
      maximum = Math.max(maximum, ++active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active--;
      return { prompt };
    },
    log(message) { logs.push(message); },
  });
  expect(maximum).toBe(2);
  expect(calls).toEqual(['Inspect a.ts', 'Inspect b.ts', 'Inspect c.ts']);
  expect(logs).toEqual(['Inspected 3 files']);
  expect(result).toEqual({
    records: calls.map(prompt => ({ prompt })),
    authority: Array(9).fill('undefined'),
  });
});

it('validates worker controls at the sandbox boundary before issuing an effect', async () => {
  const agent = vi.fn<WorkflowJavaScriptOptions['agent']>(() => 'worker result');
  await expect(runWorkflowJavaScript({
    code: `return await parallel([
      ({agent}) => agent('Review', {profile:'review', effort:' High ', maxTokens:36000, disallowedTools:['write', 'Bash', 'write'], isolation:'worktree', agentType:'code-reader'}),
      ({agent}) => agent('Check', {effort:'low', disallowedTools:[]}),
      ({agent}) => agent('Invalid effort', {effort:'high effort'}),
      ({agent}) => agent('Invalid tool', {disallowedTools:[' write']}),
      ({agent}) => agent('Invalid type', {disallowedTools:'write'}),
      ({agent}) => agent('Too many tools', {disallowedTools:Array(65).fill('write')}),
      ({agent}) => agent('Unsupported isolation', {isolation:'remote'}),
      ({agent}) => agent('Invalid role name', {agentType:'../Reader'}),
      ({agent}) => agent('Invalid budget', {maxTokens:99}),
      ({agent}) => agent('Oversized budget', {maxTokens:120001}),
      ({agent}) => agent('String budget', {maxTokens:'36000'}),
    ]);`,
    agent,
  })).resolves.toEqual(['worker result', 'worker result', null, null, null, null, null, null, null, null, null]);
  expect(agent.mock.calls.map(([prompt, options]) => [prompt, options])).toEqual([
    ['Review', { profile: 'review', effort: 'high', maxTokens: 36_000, disallowedTools: ['Bash', 'write'], isolation: 'worktree', agentType: 'code-reader' }],
    ['Check', { effort: 'low' }],
  ]);
});

it('announces phases once and assigns workers the selection at enqueue time', async () => {
  const progress: string[] = [];
  let unblock!: () => void;
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  const agent = vi.fn<WorkflowJavaScriptOptions['agent']>((prompt, _options, _signal, _invocation, phase) => [prompt, phase ?? null]);
  const completion = runWorkflowJavaScript({
    code: [
      'const unassigned = agent("No phase", {key:"intro"});',
      'phase("  Collect  "); log("Starting collection");',
      'const tasks = await parallel([({agent}) => agent("Collect"),',
      '  ({agent}) => { phase("Review"); log("Starting review"); return agent("Review"); },',
      '  ({agent}) => { phase("Collect"); return agent("Collect again"); }]);',
      'phase("Wrap up"); log("Complete");',
      'return [await unassigned, ...tasks];',
    ].join('\n'),
    concurrency: 1,
    agent,
    async phase(title) {
      progress.push(`phase ${title}`);
      if (title === 'Collect') await blocked;
    },
    async log(message) { progress.push(`log ${message}`); },
  });
  try {
    await vi.waitFor(() => expect(progress).toEqual(['phase Collect']));
    expect(agent).not.toHaveBeenCalled();
  } finally { unblock(); }
  await expect(completion).resolves.toEqual([
    ['No phase', null], ['Collect', 'Collect'], ['Review', 'Review'], ['Collect again', 'Collect'],
  ]);
  expect(progress).toEqual([
    'phase Collect', 'log Starting collection', 'phase Review', 'log Starting review', 'phase Wrap up', 'log Complete',
  ]);
  expect(agent.mock.calls[0]?.[1]).toEqual({ key: 'intro' });
  expect(agent.mock.calls[0]).toHaveLength(4);
  expect(agent.mock.calls[2]?.[3]).toEqual({ ancestry: ['parallel', 0, 1], ordinal: 0 });
});

it('continues to parse workflows that use a local variable named phase', async () => {
  const callback = vi.fn();
  await expect(runWorkflowJavaScript({
    code: 'const phase = "local"; return [phase, typeof globalThis.selectPhase];',
    phase: callback,
    agent: () => null,
  })).resolves.toEqual(['local', 'undefined']);
  expect(callback).not.toHaveBeenCalled();
});

it('invokes reviewed named and file workflows in fresh realms across scoped helpers', async () => {
  const timeline: string[] = [];
  const named = {
    name: 'reviewer', scope: 'user' as const,
    code: `export const meta = {name: 'Child', description: 'Review a dependency', phases: [
      {title: 'Private child phase', model: 'child-default'}, {title: 'Child worker', profile: 'child-explicit'}]};
      const globals = [typeof globalThis.parentOnly, typeof globalThis.reviewed];
      globalThis.reviewed = true; phase('Private child phase'); log('Reviewing');
      return { globals, result: await agent(args.prompt, args.prompt === 'Original'
        ? {key:'result', phase:'Child worker'} : {key:'result'}) };`,
  };
  const file = { scriptPath: './approved/scan.js', code: 'return await agent(args);' };
  await expect(runWorkflowJavaScript({
    code: `phase('Parent'); globalThis.parentOnly = true;
      const record = {prompt: 'Original'};
      const pending = workflow('reviewer', record);
      record.prompt = 'Mutated';
      const first = await pending;
      const files = await parallel([({workflow}) => workflow({scriptPath:'./approved/scan.js'}, 'File')]);
      const more = await pipeline(['Repeat'], (item, _, __, lane) => lane.workflow('reviewer', {prompt:item}));
      const last = await agent('Parent again');
      return {first, files, more, last, globals: [typeof reviewed, typeof require]};`,
    dependencies: [named, file],
    phase(title) { timeline.push(title); },
    log(message) { timeline.push(message); },
    agent(prompt, options, _signal, _invocation, phase) { return [prompt, phase ?? null, options.profile ?? null]; },
  })).resolves.toEqual({
    first: { globals: ['undefined', 'undefined'], result: ['Original', 'Workflow: reviewer', 'child-explicit'] },
    files: [['File', 'Workflow: scan.js', null]],
    more: [{ globals: ['undefined', 'undefined'], result: ['Repeat', 'Workflow: reviewer #2', 'child-default'] }],
    last: ['Parent again', 'Parent', null], globals: ['undefined', 'undefined'],
  });
  expect(timeline).toEqual([
    'Parent', 'Workflow: reviewer', '[Workflow: reviewer] Reviewing',
    'Workflow: scan.js', 'Workflow: reviewer #2', '[Workflow: reviewer #2] Reviewing',
  ]);
});

it('reserves stable isolated child coordinates without renumbering parent effects', async () => {
  const run = async (includeChild: boolean, revision = '') => {
    const invocations = new Map<string, WorkflowJavaScriptInvocation>();
    const code = `await agent('Before'); await parallel([async ({agent, workflow}) => {
      ${includeChild ? "await workflow('review', 'Child A');" : ''}
      await agent('Lane');
    }, async ({workflow}) => {${includeChild ? "await workflow('review', 'Child B');" : ''}}]);
    await agent('After');`;
    await runWorkflowJavaScript({
      code, dependencies: [{ name: 'review', code: `return await agent(args, {key:'review'}); ${revision}` }],
      agent(prompt, _options, _signal, invocation) { invocations.set(prompt, invocation); return null; },
    });
    return invocations;
  };
  const baseline = await run(false);
  const first = await run(true);
  const replay = await run(true);
  const changed = await run(true, '// revised dependency');
  for (const [prompt, invocation] of baseline) expect(first.get(prompt)).toEqual(invocation);
  expect(first).toEqual(replay);
  expect(first.get('Child A')).toEqual({ ancestry: ['workflow', expect.stringMatching(/^[a-f0-9]{64}$/), 'key', 'review'], ordinal: 0 });
  expect(first.get('Child B')).not.toEqual(first.get('Child A'));
  expect(changed.get('Child A')).not.toEqual(first.get('Child A'));
  expect(changed.get('Lane')).toEqual(first.get('Lane'));
});

it('never starts detached child effects or a child worker whose own result was dropped', async () => {
  const agent = vi.fn<WorkflowJavaScriptOptions['agent']>(() => null);
  const phase = vi.fn();
  const child = { name: 'review', code: 'return await agent("Child");' };
  await expect(runWorkflowJavaScript({
    code: `workflow('review'); await agent('Parent'); return 1;`, dependencies: [child], agent, phase,
  })).rejects.toThrow('unawaited work');
  expect(agent.mock.calls.map(([prompt]) => prompt)).toEqual(['Parent']);
  expect(phase).not.toHaveBeenCalled();
  agent.mockClear();
  await expect(runWorkflowJavaScript({
    code: `workflow('review').then(() => {}); return 1;`, dependencies: [child], agent, phase,
  })).rejects.toThrow('unawaited work');
  await expect(runWorkflowJavaScript({
    code: 'return await workflow("review");',
    dependencies: [{ ...child, code: 'agent("Child"); return 1;' }], agent,
  })).rejects.toThrow('unawaited work');
  expect(agent).not.toHaveBeenCalled();
  expect(phase).not.toHaveBeenCalled();
});

it('rejects unknown or malformed selectors, shields child errors and limits nesting to one level', async () => {
  const agent = vi.fn<WorkflowJavaScriptOptions['agent']>(() => null);
  const dependencies = [
    { name: 'review', code: `return await workflow('other');` },
    { name: 'other', code: `return await agent('Private child prompt');` },
    { scriptPath: './real.js', code: `throw new Error('Private script source');` },
  ];
  await expect(runWorkflowJavaScript({
    code: `const errors = [];
      for (const selector of ['missing', 'user/other', {scriptPath:'real.js'}, {scriptPath:'./real.js', extra:1},
        'review', {scriptPath:'./real.js'}]) {
        try { await workflow(selector); } catch (error) { errors.push(error.message); }
      }
      return errors;`,
    dependencies, agent,
  })).resolves.toEqual([
    'Workflow dependency is not approved.', 'Workflow dependency is not approved.', 'Workflow dependency is not approved.',
    'Expected an approved workflow name or a scriptPath selector.', 'Workflow dependency failed.', 'Workflow dependency failed.',
  ]);
  await expect(runWorkflowJavaScript({
    code: 'await agent("Parent");', dependencies: [{name:'broken', code:'}'}], agent,
  })).rejects.toThrow('Invalid workflow JavaScript');
  expect(agent).not.toHaveBeenCalled();
});

it('shares agent quotas, concurrency, CPU and cancellation across child realms', async () => {
  let active = 0, peak = 0;
  const agent = vi.fn<WorkflowJavaScriptOptions['agent']>(async (prompt) => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 8));
    active--;
    return prompt;
  });
  await expect(runWorkflowJavaScript({
    code: `const first = await Promise.all([agent('Parent'), workflow('review', 'Child')]);
      try { await workflow('review', 'Above quota'); } catch (error) { return [...first, error.message]; }`,
    dependencies: [{ name: 'review', code: 'return await agent(args);' }], agent, maxAgents: 2, concurrency: 1,
  })).resolves.toEqual(['Parent', 'Child', 'Workflow dependency failed.']);
  expect(peak).toBe(1);
  expect(agent.mock.calls.map(([prompt]) => prompt)).toEqual(['Parent', 'Child']);
  await expect(runWorkflowJavaScript({
    code: `return await workflow('review');`, dependencies: [{ name:'review', code:'while (true) {}' }], agent, cpuMs: 50,
  })).rejects.toThrow('CPU limit exceeded');

  const controller = new AbortController();
  const childAgent = vi.fn<WorkflowJavaScriptOptions['agent']>((_prompt, _opts, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const running = runWorkflowJavaScript({
    code: `return await workflow('review');`, dependencies: [{ name:'review', code:'return await agent("Child");' }],
    agent: childAgent, signal: controller.signal,
  });
  const rejected = expect(running).rejects.toThrow('Stop nested run');
  await vi.waitFor(() => expect(childAgent).toHaveBeenCalledTimes(1));
  controller.abort(Error('Stop nested run'));
  await rejected;
  expect(childAgent.mock.calls[0]?.[2].aborted).toBe(true);
});

it('checks aggregate heap usage across realms before dispatching workers', async () => {
  const agent = vi.fn<WorkflowJavaScriptOptions['agent']>(() => null);
  const allocate = 'const bytes = new Uint8Array(18 * 1024 * 1024); bytes[0] = 1;';
  const dependencies = [{ name: 'large', code: `${allocate} await agent('Child'); return bytes.length;` }];
  await expect(runWorkflowJavaScript({ code: `return await workflow('large');`, dependencies, agent }))
    .resolves.toBe(18 * 1024 * 1024);
  expect(agent).toHaveBeenCalledTimes(1);
  agent.mockClear();
  await expect(runWorkflowJavaScript({
    code: `${allocate} return [await workflow('large'), bytes[0]];`, dependencies, agent,
  })).rejects.toThrow('memory limit exceeded');
  expect(agent).not.toHaveBeenCalled();
});

it('publishes ordered batches before effects and before returning and bypasses individual callbacks', async () => {
  const timeline: (readonly WorkflowJavaScriptProgressEntry[] | string)[] = [];
  const phase = vi.fn(), log = vi.fn();
  const result = await runWorkflowJavaScript({
    code: 'phase("Load"); log("Queued"); log("Ready"); await agent("Worker"); phase("Finish"); log("Result"); return 7;',
    phase, log,
    async progress(entries) {
      await Promise.resolve();
      timeline.push(entries);
    },
    agent(prompt) { timeline.push(prompt); return null; },
  });
  expect(result).toBe(7);
  expect(timeline).toEqual([
    [{ type: 'phase', title: 'Load' }, { type: 'log', message: 'Queued' }, { type: 'log', message: 'Ready' }],
    'Worker',
    [{ type: 'phase', title: 'Finish' }, { type: 'log', message: 'Result' }],
  ]);
  expect(phase).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
});

it('enforces bounded readable phase names and preserves the current phase after an invalid declaration', async () => {
  const title = 'x'.repeat(64);
  const phase = vi.fn();
  const result = await runWorkflowJavaScript({
    code: [
      'phase(` ${args} `);',
      'for (let index = 1; index < 64; index++) phase(`Heading ${index}`);',
      'phase(args);',
      'let rejected = 0;',
      'for (const invalid of ["", "   ", {}, "two\\nlines", "hide\\u202E", `${args}x`, "One too many"]) {',
      '  try { phase(invalid); } catch { rejected++; }',
      '  try { await agent("Invalid", {phase: invalid, key: "valid"}); } catch { rejected++; }',
      '}',
      'return [rejected, await agent("Current phase", {key: "valid"}), await agent("Existing phase", {phase: "Heading 1"})];',
    ].join('\n'),
    args: title,
    phase,
    agent: (_prompt, _options, _signal, _invocation, selected) => selected ?? null,
  });
  expect(result).toEqual([14, title, 'Heading 1']);
  expect(phase).toHaveBeenCalledTimes(64);
  expect(phase).toHaveBeenNthCalledWith(1, title);
  expect(phase).toHaveBeenLastCalledWith('Heading 63');
});

it('groups concurrent workers by call without changing the default group or the worker options', async () => {
  const timeline: string[] = [];
  const workerPhases = new Map<string, string | undefined>();
  const result = await runWorkflowJavaScript({
    code: `phase('Default');
      return await pipeline(['A', 'B'], async (item, _, index, {agent}) => {
        await agent(item + ' start', {phase: ' Inspect '});
        await agent(item + ' verify', {phase: 'Verify ' + item});
        return await agent(item + ' finish');
      });`,
    phase(title) { timeline.push(title); },
    async agent(prompt, options, _signal, _invocation, selected) {
      expect(options).toEqual({});
      expect(timeline).toContain(selected);
      workerPhases.set(prompt, selected);
      return selected ?? null;
    },
  });
  expect(result).toEqual(['Default', 'Default']);
  expect(timeline).toEqual(['Default', 'Inspect', 'Verify A', 'Verify B']);
  expect(workerPhases).toEqual(new Map([
    ['A start', 'Inspect'], ['B start', 'Inspect'],
    ['A verify', 'Verify A'], ['B verify', 'Verify B'],
    ['A finish', 'Default'], ['B finish', 'Default'],
  ]));
});

it('publishes literal metadata phases in declaration order and keeps the header out of guest globals', async () => {
  const timeline: string[] = [];
  await expect(runWorkflowJavaScript({
    code: `// Header comments are allowed.
      export const meta = {
        name: 'Review', description: 'Check results', phases: [{title:'Plan'}, {title:'Verify'}],
      }
      phase('Verify');
      return [typeof meta, await agent('Check', {phase:'Extra'})];`,
    phase(title) { timeline.push(title); },
    agent(_prompt, _options, _signal, _invocation, selected) {
      expect(timeline).toEqual(['Plan', 'Verify', 'Extra']);
      return selected ?? null;
    },
  })).resolves.toEqual(['undefined', 'Extra']);
});

it('rejects computed or invalid workflow metadata before dispatching workers', async () => {
  const agent = vi.fn(() => null);
  const headers = [
    "export const meta = {name: 'test', description: agent('Execute')};",
    "export const meta = {name: 'test', description: 'Text', ...{}};",
    "export const meta = {name: 'test', get description() { return 'Text'; }};",
    "export const meta = {name: 'test', description: 'Text', phases: [{title: 'Same'}, {title: 'Same'}]};",
    "export const meta = {name: 'test', description: 'Text', phases: [{title: 'Test', model: 'one', profile: 'two'}]};",
    "; export const meta = {name: 'test', description: 'Text'};",
    "export const meta = {name: 'test', description: 'Text'}; export const other = 1;",
  ];
  for (const header of headers) {
    await expect(runWorkflowJavaScript({ code: header + "\nreturn await agent('Execute');", agent })).rejects.toThrow();
  }
  await expect(runWorkflowJavaScript({
    code: `try {
      return await agent('Execute', {model: 'one', profile: 'two'});
    } catch (error) {
      return error.message;
    }`,
    agent,
  })).resolves.toBe('Specify profile or model for an agent.');
  expect(agent).not.toHaveBeenCalled();
});

it('aborts a pending progress callback without dispatching queued workers or publishing later progress', async () => {
  const controller = new AbortController();
  let rejectLate!: (reason: Error) => void;
  const blocked = new Promise<void>((_resolve, reject) => { rejectLate = reject; });
  const phase = vi.fn(() => blocked), log = vi.fn(), agent = vi.fn(() => null);
  const running = runWorkflowJavaScript({
    code: 'phase("Wait"); log("Do not publish"); return await agent("Do not start");',
    signal: controller.signal, phase, log, agent,
  });
  const rejected = expect(running).rejects.toThrow('Progress cancelled');
  await vi.waitFor(() => expect(phase).toHaveBeenCalledWith('Wait'));
  controller.abort(Error('Progress cancelled'));
  await rejected;
  rejectLate(Error('Late callback failure'));
  await expect(runWorkflowJavaScript({ code: 'return 9;', agent })).resolves.toBe(9);
  expect(log).not.toHaveBeenCalled();
  expect(agent).not.toHaveBeenCalled();
});

it('assigns stable scoped and keyed invocation identities when pipeline workers finish out of order', async () => {
  const identities = new Map<string, WorkflowJavaScriptInvocation>();
  const starts: string[] = [];
  let release!: () => void;
  const first = new Promise<void>(resolve => { release = resolve; });
  const completion = runWorkflowJavaScript({
    code: [
      'const lanes = await pipeline(["early", "late"],',
      '  (item, _orig, _index, lane) => lane.agent(item),',
      '  (previous, original, _index, lane) => lane.agent(`Verify ${previous}`, {key:original}));',
      'const more = await parallel([({agent}) => agent("Parallel"), () => agent("Named", {key: "global"})]);',
      'return [lanes, more];',
    ].join('\n'),
    async agent(prompt, _options, _signal, invocation) {
      starts.push(prompt);
      identities.set(prompt, invocation);
      if (prompt === 'early') await first;
      return prompt;
    },
  });
  try {
    await vi.waitFor(() => expect(starts).toContain('Verify late'));
    expect(starts).not.toContain('Verify early');
  } finally { release(); }
  expect(await completion).toEqual([['Verify early', 'Verify late'], ['Parallel', 'Named']]);
  expect(identities.get('early')).toEqual({ ancestry: ['pipeline', 0, 0], ordinal: 0 });
  expect(identities.get('late')).toEqual({ ancestry: ['pipeline', 0, 1], ordinal: 0 });
  expect(identities.get('Verify early')).toEqual({ ancestry: ['pipeline', 0, 0, 'key', 'early'], ordinal: 0 });
  expect(identities.get('Verify late')).toEqual({ ancestry: ['pipeline', 0, 1, 'key', 'late'], ordinal: 0 });
  expect(identities.get('Parallel')).toEqual({ ancestry: ['parallel', 1, 0], ordinal: 0 });
  expect(identities.get('Named')).toEqual({ ancestry: ['key', 'global'], ordinal: 0 });
});

it('blocks host access and marshals only bounded JSON values', async () => {
  const agent = vi.fn(() => 'unused');
  await expect(runWorkflowJavaScript({ code: 'return await import("node:fs")', agent })).rejects.toThrow('Workflow JavaScript');
  await expect(runWorkflowJavaScript({ code: 'return new Function("return process")()', agent })).rejects.toThrow('Workflow JavaScript');
  await expect(runWorkflowJavaScript({ code: '}), (async function() { return "outside the body";', agent }))
    .rejects.toThrow('Invalid workflow JavaScript');
  await expect(runWorkflowJavaScript({ code: 'return 1; }\nasync function extra() { return 2;', agent }))
    .rejects.toThrow('Invalid workflow JavaScript');
  await expect(runWorkflowJavaScript({ code: 'return Math.random()', agent })).rejects.toThrow('Workflow JavaScript');
  await expect(runWorkflowJavaScript({ code: 'return {get secret(){ return 1 }}', agent })).rejects.toThrow('invalid JSON');
  await expect(runWorkflowJavaScript({ code: 'return new Array(5000000).fill("x").join("")', agent })).rejects.toThrow('Workflow JavaScript');
  await expect(runWorkflowJavaScript({ code: 'return await agent("valid", {command:"ignored"})', agent })).rejects.toThrow('Workflow JavaScript');
  await expect(runWorkflowJavaScript({ code: 'return await agent("valid", {schema:[]})', agent })).rejects.toThrow('Workflow JavaScript');
  expect(agent).not.toHaveBeenCalled();
});

it('settles failed helper lanes to ordered nulls and keeps direct agent rejection catchable', async () => {
  const agent = vi.fn((prompt: string) => {
    if (prompt === 'broken' || prompt === 'direct failure') throw Error('Private backend error');
    return prompt;
  });
  const result = await runWorkflowJavaScript({
    code: [
      'const many = await parallel([({agent}) => agent("first"),',
      '  () => { throw Error("broken thunk"); }, ({agent}) => agent("third")]);',
      'const lanes = await pipeline(["original", "broken"],',
      '  (item, _original, _i, lane) => lane.agent(item),',
      '  (previous, _original, _i, lane) => lane.agent(`Checked ${previous}`));',
      'let message;',
      'try { await agent("direct failure"); } catch (error) { message = error.message; }',
      'return {many, lanes, message};',
    ].join('\n'),
    agent,
  });
  expect(result).toEqual({
    many: ['first', null, 'third'],
    lanes: ['Checked original', null],
    message: 'Workflow agent failed.',
  });
  expect(agent.mock.calls.map(([prompt]) => prompt)).not.toContain('Checked broken');
});

it('interrupts synchronous and async guest loops within the CPU budget', async () => {
  const agent = vi.fn(() => null);
  await expect(runWorkflowJavaScript({ code: 'while (true) {}', cpuMs: 25, timeoutMs: 1000, agent }))
    .rejects.toThrow('CPU limit');
  await expect(runWorkflowJavaScript({ code: 'while (true) await Promise.resolve();', cpuMs: 25, timeoutMs: 1000, agent }))
    .rejects.toThrow('CPU limit');
  await expect(runWorkflowJavaScript({
    code: 'for (;;) { try { agent("excess"); } catch {} }', cpuMs: 50, timeoutMs: 2000, maxAgents: 1, agent,
  })).rejects.toThrow('CPU limit');
  await expect(runWorkflowJavaScript({
    code: 'for (;;) { try { log("excess"); } catch {} }', cpuMs: 50, timeoutMs: 2000, agent,
  })).rejects.toThrow('CPU limit');
  expect(agent).not.toHaveBeenCalled();
});

it('cancels active effects and leaves late replies isolated from future runtimes', async () => {
  const controller = new AbortController();
  let effectSignal!: AbortSignal;
  let release!: (value: string) => void;
  const outstanding = new Promise<string>(resolve => { release = resolve; });
  const running = runWorkflowJavaScript({
    code: 'return await agent("Wait for response")',
    signal: controller.signal,
    agent: (_prompt, _options, signal) => { effectSignal = signal; return outstanding; },
  });
  const rejected = expect(running).rejects.toThrow('Test cancelled');
  await vi.waitFor(() => expect(effectSignal).toBeDefined());
  controller.abort(Error('Test cancelled'));
  await rejected;
  expect(effectSignal.aborted).toBe(true);
  release('Late response');
  await expect(runWorkflowJavaScript({ code: 'return await agent("Second runtime")', agent: prompt => prompt }))
    .resolves.toBe('Second runtime');
});

it('enforces the wall timeout when a host callback leaves its promise pending', async () => {
  let effectSignal: AbortSignal | undefined;
  await expect(runWorkflowJavaScript({
    code: 'return await agent("Never completes")',
    timeoutMs: 500,
    agent: (_prompt, _options, signal) => {
      effectSignal = signal;
      return new Promise(() => {});
    },
  })).rejects.toThrow('timed out');
  expect(effectSignal?.aborted).toBe(true);
});

it('terminates unowned promises, unawaited effects and repeated identities', async () => {
  const agent = vi.fn(() => 'effect result');
  await expect(runWorkflowJavaScript({ code: 'return await new Promise(() => {})', agent })).rejects.toThrow('no pending work');
  await expect(runWorkflowJavaScript({ code: 'agent("unawaited"); await Promise.resolve(); return "done"', agent }))
    .rejects.toThrow('unawaited work');
  await expect(runWorkflowJavaScript({ code: 'return await Promise.all([agent("first",{key:"same"}), agent("second",{key:"same"})])', agent }))
    .rejects.toThrow('Workflow JavaScript');
  expect(agent).not.toHaveBeenCalled();
});
