import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ScriptedProvider, type ModelProvider } from '@agent-compositor/core';
import stringWidth from 'string-width';
import { ApprovalDialog } from '../src/approval.js';
import { workflowApprovalArguments } from '../src/workflow-approval.js';
import { saveWorkflowTemplate } from '../../../plugins/workflows/saved.js';
import { buildAppWithPlugins } from './plugin-fixture.js';

const pluginDirs = ['workflows', 'guard-secrets', 'plan-mode'].map(name => join(process.cwd(), 'plugins', name));
const launchInstruction = 'The user selected a dynamic workflow for this turn.';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it('holds the explicit workflow allowance across reviewed starts and releases a denied allocation', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-launch-budget-'));
  const workers = deferred();
  const start = (label: string, maxTokensTotal: number) => ({
    name: 'workflow_run', args: { action: 'start', language: 'javascript', code: `return await agent("Hold fixture: ${label}");`,
      completion: 'none', maxTokensTotal },
  });
  const provider = new ScriptedProvider([
    { toolCalls: [start('decline', 22000), start('first', 10000), start('second', 50000), start('exhausted', 100)] },
    { text: 'Workflow runs started. [workflow running]' },
    { toolCalls: [start('independent', 40000)] },
    { text: 'Independent workflow started. [workflow running]' },
  ]);
  const controlled: ModelProvider = {
    name: provider.name,
    async *complete(request) {
      if (!request.messages.at(-1)?.content.startsWith('Hold fixture:')) {
        yield* provider.complete(request);
        return;
      }
      await workers.promise;
      yield { type: 'usage', inputTokens: 270, outputTokens: 30 };
      yield { type: 'text_delta', text: 'Fixture complete' };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  const app = await buildAppWithPlugins({ cwd, env: { AGENT_HOME: join(cwd, 'state') }, provider: controlled, agentHub: false, pluginDirs,
    fixedConfig: { agent: { verifyCompletion: false, skills: false, projectContext: false, fileReferences: false } },
  });
  try {
    const caps: number[] = [];
    const core = app.createCore(async request => {
      const input = request.input as { code: string; maxTokensTotal: number };
      caps.push(input.maxTokensTotal);
      return !input.code.includes('decline');
    });
    await core.submit('/workflow +25k Review the fixture');
    expect(provider.requests[0].messages.some(message => message.content.includes('total allowance of 25000 tokens'))).toBe(true);
    expect(provider.requests[1].messages.some(message => message.role === 'tool' && message.content.includes('allowance for this turn has been allocated'))).toBe(true);
    expect(caps).toEqual([22000, 10000, 15000]);
    await core.submit('Start an independent fixture run');
    expect(caps).toEqual([22000, 10000, 15000, 40000]);
    workers.resolve();
    const runs = await core.invokeTool('workflow_run', { action: 'list' });
    expect(runs.output).toHaveLength(3);
    const savedCaps: number[] = [];
    for (const { id } of runs.output as { id: string }[]) {
      const status = await core.invokeTool('workflow_run', { action: 'status', id, waitMs: 2000 });
      expect(status, status.error).toMatchObject({ ok: true, output: { status: 'completed' } });
      savedCaps.push((status.output as { maxTokensTotal: number }).maxTokensTotal);
    }
    expect(savedCaps.sort((a, b) => a - b)).toEqual([10000, 15000, 40000]);
  } finally {
    workers.resolve();
    await app.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it.each([
  { outcome: 'completed', query: true },
  { outcome: 'completed', query: false },
  { outcome: 'failed', query: true },
] as const)('reconciles a $outcome reservation with allowance query $query', async ({ outcome, query }) => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-launch-settlement-'));
  const worker = deferred();
  const workerPrompt = 'Collect evidence about the fixture';
  let parentRequests = 0;
  let observedRunId: string | undefined;
  let nextResult: string | undefined;
  let waitForOutcome: () => Promise<void>;
  const provider: ModelProvider = {
    name: 'workflow-budget-settlement',
    async *complete({ messages }) {
      const last = messages.at(-1);
      if (last?.role === 'user' && last.content === workerPrompt) {
        await worker.promise;
        yield { type: 'usage', inputTokens: 270, outputTokens: 30 };
        yield { type: 'text_delta', text: 'Fixture evidence' };
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      const call = (args: Record<string, unknown>) => ({
        type: 'tool_call' as const, id: `workflow-${parentRequests}`, name: 'workflow_run', args,
      });
      ++parentRequests;
      if (parentRequests === (query ? 5 : 4)) {
        nextResult = last?.content;
        yield { type: 'text_delta', text: 'Budget checked. [workflow running]' };
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      switch (parentRequests) {
        case 1:
          yield call({ action: 'start', language: 'javascript', completion: 'none',
            code: `const result = await agent(${JSON.stringify(workerPrompt)}); ${outcome === 'completed' ? 'return result;' : 'throw Error("Fixture failure");'}` });
          break;
        case 2:
          observedRunId = JSON.parse(last?.content ?? '{}').id;
          yield call({ action: 'budget' });
          break;
        case 3:
          expect(JSON.parse(last?.content ?? '{}')).toEqual({
            allowance: { total: 8000, remaining: 0, spent: 0, reserved: 8000 },
          });
          worker.resolve();
          await waitForOutcome();
          yield call(query ? { action: 'budget' } :
            { action: 'start', language: 'javascript', completion: 'none', code: 'return 42;' });
          break;
        case 4:
          expect(JSON.parse(last?.content ?? '{}')).toEqual({ allowance: outcome === 'completed'
            ? { total: 8000, remaining: 7700, spent: 300, reserved: 0 }
            : { total: 8000, remaining: 0, spent: 0, reserved: 8000 } });
          yield call({ action: 'start', language: 'javascript', completion: 'none', code: 'return 42;' });
          break;
      }
      yield { type: 'finish', reason: 'tool_calls' };
    },
  };
  const app = await buildAppWithPlugins({ cwd, env: { AGENT_HOME: join(cwd, 'state') }, provider, agentHub: false, pluginDirs,
    fixedConfig: { agent: { verifyCompletion: false, skills: false, projectContext: false, fileReferences: false } },
  });
  try {
    const caps: number[] = [];
    const core = app.createCore(async request => {
      caps.push((request.input as { maxTokensTotal: number }).maxTokensTotal);
      return true;
    });
    waitForOutcome = async () => {
      // Poll on the independent user route, without a model status tool call.
      const result = await core.invokeUserTool('workflow_run', { action: 'status', id: observedRunId, waitMs: 4000 });
      expect(result).toMatchObject({ ok: true, output: { id: observedRunId, status: outcome, tokensCharged: 300 } });
    };
    await core.submit('/workflow +8k Review the fixture');
    expect(parentRequests, core.failure).toBe(query ? 5 : 4);
    if (outcome === 'completed') {
      expect(caps).toEqual([8000, 7700]);
      expect(JSON.parse(nextResult ?? '{}')).toMatchObject({ maxTokensTotal: 7700 });
    } else {
      expect(caps).toEqual([8000]);
      expect(nextResult).toContain('allowance for this turn has been allocated');
    }
    const budget = await core.invokeTool('workflow_run', { action: 'budget' });
    expect(budget).toMatchObject({ ok: true, output: { allowance: null } });
    const invalid = await core.invokeTool('workflow_run', { action: 'budget', turnId: 'other' });
    expect(invalid).toMatchObject({ ok: false, error: expect.stringContaining('Use only action') });
  } finally {
    worker.resolve();
    await app.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('reviews the compiled JSON pipeline before launching workers and runs the reviewed prompts', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-args-review-'));
  const provider = new ScriptedProvider(Array.from({ length: 4 }, () => ({ text: 'Worker completed' })));
  const app = await buildAppWithPlugins({
    cwd, env: { AGENT_HOME: join(cwd, 'state') }, provider, agentHub: false, pluginDirs,
    fixedConfig: { permissions: { rules: [{ tool: 'workflow_run', decision: 'ask', readOnly: false }] } },
  });
  const args = { files: [{ path: 'alpha.ts' }, { path: 'beta.ts' }] };
  const input = {
    action: 'start', args, completion: 'none',
    script: 'await pipeline(args.files, file => agent(`Read ${file.path}`), (_previous, file) => agent(`Verify ${file.path}`))',
  };
  const expectedPrompts = ['Read alpha.ts', 'Read beta.ts', 'Verify alpha.ts', 'Verify beta.ts'];
  let allow = false;
  try {
    await app.storage.configure('workflows.json', { maxStages: 4, maxTokensTotal: 40000 });
    const core = app.createCore(async request => {
      expect(provider.requests).toHaveLength(0);
      expect(request.input).not.toHaveProperty('script');
      expect(request.input).not.toHaveProperty('args');
      const reviewed = request.input as { maxStages: number; maxTokensTotal: number; stages: { id: string; prompt: string; dependsOn: string[] }[] };
      expect(reviewed).toMatchObject({ maxStages: 4, maxTokensTotal: 40000 });
      expect(reviewed.stages.map(stage => stage.prompt).sort()).toEqual(expectedPrompts);
      for (const stage of reviewed.stages.filter(stage => stage.prompt.startsWith('Verify'))) {
        expect(stage.dependsOn).toEqual([reviewed.stages.find(source => source.prompt === stage.prompt.replace('Verify', 'Read'))?.id]);
      }
      if (allow) {
        args.files[0].path = 'unreviewed.ts';
        await app.storage.configure('workflows.json', { maxStages: 1, maxTokensTotal: 20000 });
      }
      return allow;
    });
    expect((await core.invokeTool('workflow_run', input)).ok).toBe(false);
    expect(provider.requests).toHaveLength(0);
    allow = true;
    const started = await core.invokeTool('workflow_run', input);
    expect(started.ok, started.error).toBe(true);
    const { id } = started.output as { id: string };
    const status = await core.invokeTool('workflow_run', { action: 'status', id, waitMs: 2000 });
    expect(status.output).toMatchObject({ status: 'completed', maxStages: 4, maxTokensTotal: 40000 });
    expect(provider.requests.map(request =>
      request.messages.find(message => message.role === 'user')?.content.split('\n', 1)[0]).sort()).toEqual(expectedPrompts);
  } finally {
    await app.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('expands only explicit user launches, preserves the original goal, and honors downstream prompt guards', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-launch-'));
  const provider = new ScriptedProvider(Array.from({ length: 5 }, () => ({ text: 'received' })));
  const app = await buildAppWithPlugins({ cwd, env: { AGENT_HOME: join(cwd, 'state') }, agentHub: false, provider, pluginDirs });
  try {
    expect(app.commands()).toContainEqual(expect.objectContaining({ name: '/workflow', usage: '/workflow <goal>' }));
    const core = app.createCore(async () => false);
    const notices: string[] = [];
    core.subscribe(event => {
      if (event.kind === 'catalog' && event.event === 'ui.notification') notices.push(String(event.input.message));
    });
    await core.submit('/workflow Compare the parsers\nInclude the fixtures');
    expect(core.getMessages().find(message => message.role === 'user')).toMatchObject({
      userRequest: '/workflow Compare the parsers\nInclude the fixtures',
      content: expect.stringContaining(launchInstruction),
    });
    await core.submit('ULTRACODE: Check the test layout');
    await core.submit('Find where `ultracode:` is documented');
    await core.submit('/workflow This came from an agent', 'agent');
    await core.submit('ultracode: This also came from an agent', 'agent');
    await core.submit('/workflow');
    await core.submit('/workflow Check sk-fixture_only_test_token_0123456789');

    const delivered = provider.requests.map(request => request.messages.filter(message => message.role === 'user').at(-1)?.content);
    expect(delivered).toEqual([
      expect.stringContaining(launchInstruction),
      expect.stringContaining(launchInstruction),
      'Find where `ultracode:` is documented',
      '/workflow This came from an agent',
      'ultracode: This also came from an agent',
    ]);
    expect(delivered[0]).toContain('phase(title) sets the default display group');
    expect(delivered[0]).toContain('agent(prompt, {phase: title}) to choose a group for one worker');
    expect(delivered[0]).toContain('log(message) for short progress updates visible in Workflows');
    expect(notices).toContain('Usage: /workflow <goal>');
    expect(notices.some(notice => notice.includes('API key detected'))).toBe(true);
  } finally {
    await app.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('sets workflow effort immediately and only guides human prompts in its current session', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-effort-'));
  const provider = new ScriptedProvider(Array.from({ length: 4 }, () => ({ text: 'received' })));
  const app = await buildAppWithPlugins({ cwd, env: { AGENT_HOME: join(cwd, 'state') }, agentHub: false, provider, pluginDirs });
  try {
    const core = app.createCore(async () => false);
    const mode = 'This session has automatic workflow orchestration enabled.';
    expect(core.hasImmediateCommand('/effort ultracode')).toBe(true);
    await core.submit('/effort ultracode');
    expect(provider.requests).toHaveLength(0);
    await core.submit('Compare the fixture layouts');
    await core.submit('Automated workflow completion is ready', 'agent');
    await core.submit('/effort ultracode off');
    await core.submit('Follow up on the fixtures');
    await app.createCore(async () => false).submit('Start another session');

    const delivered = provider.requests.map(request => request.messages.filter(message => message.role === 'user').at(-1)?.content);
    expect(delivered).toEqual([
      expect.stringContaining(mode),
      'Automated workflow completion is ready',
      'Follow up on the fixtures',
      'Start another session',
    ]);
  } finally {
    await app.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('compiles literal scripts through the authorized workflow tool and keeps template internals private', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-script-launch-'));
  const provider = new ScriptedProvider([{ text: 'Worker result' }]);
  const app = await buildAppWithPlugins({
    cwd, env: { AGENT_HOME: join(cwd, 'state') }, agentHub: false, provider, pluginDirs,
    fixedConfig: { permissions: { rules: [{ tool: 'workflow_run', decision: 'ask', readOnly: false }] } },
  });
  try {
    let permit = false;
    const core = app.createCore(async request => {
      expect(new ApprovalDialog(request).rows(110).map(row => row.text).join('\n')).toContain('Workflow script');
      return permit;
    });
    const args = { action: 'start', completion: 'none', script: 'phase("Review"); await agent("Check the fixtures", {label: "Review fixtures"});' };
    expect((await core.invokeTool('workflow_run', args)).ok).toBe(false);
    expect(provider.requests).toHaveLength(0);
    permit = true;
    const started = await core.invokeTool('workflow_run', args);
    expect(started.ok).toBe(true);
    expect(started.output).not.toHaveProperty('initialPlan');
    const { id } = started.output as { id: string };
    const result = await core.invokeTool('workflow_run', { action: 'status', id, waitMs: 1000 });
    expect(result.output).not.toHaveProperty('initialPlan');
    expect(result.output).toMatchObject({ status: 'completed', stages: [{ phase: 'Review', title: 'Review fixtures', output: 'Worker result' }] });
  } finally {
    await app.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('launches a named workflow only in the matched branch and reuses its results after a script edit', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-script-branch-'));
  const calls: { name: string; input: string }[] = [];
  const provider: ModelProvider = {
    name: 'workflow-script-branch-fixture',
    async *complete(request) {
      const input = request.messages.filter(message => message.role === 'user').at(-1)?.content ?? '';
      const name = input.split('\n')[0];
      calls.push({ name, input });
      yield { type: 'text_delta', text: name === 'Probe the fixture' ? 'ready for review' : `Result from ${name}` };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  const app = await buildAppWithPlugins({ cwd, env: { AGENT_HOME: join(cwd, 'state') }, agentHub: false, provider, pluginDirs });
  try {
    await saveWorkflowTemplate(app.storage.paths, 'project', 'fixture-review', {
      stages: [{ id: 'inspect', prompt: 'Review the fixture' }],
    });
    const core = app.createCore(async () => true);
    const script = [
      'const probe = await agent("Probe the fixture");',
      'if (probe.includes("ready for review")) {',
      '  await workflow("fixture-review", "fixture-input");',
      '} else {',
      '  await agent("Report that the fixture is pending");',
      '}',
      'await agent("Summarize the first run");',
    ].join('\n');
    const run = async (source: string, resumeFromRunId?: string) => {
      const start = await core.invokeTool('workflow_run', { action: 'start', completion: 'none', script: source, ...(resumeFromRunId ? { resumeFromRunId } : {}) });
      expect(start.ok, start.error).toBe(true);
      const { id } = start.output as { id: string };
      const status = await core.invokeTool('workflow_run', { action: 'status', id, waitMs: 3000 });
      expect(status.output).toMatchObject({ status: 'completed' });
      return id;
    };

    const previous = await run(script);
    expect(calls.map(call => call.name)).toEqual(['Probe the fixture', 'Review the fixture', 'Summarize the first run']);
    expect(calls[1].input).toContain('fixture-input');
    expect(calls[2].input).toContain('Result from Review the fixture');

    const resumed = await run(script.replace('Summarize the first run', 'Summarize the revised run'), previous);
    expect(resumed).not.toBe(previous);
    expect(calls.slice(3).map(call => call.name)).toEqual(['Summarize the revised run']);
    expect(calls[3].input).toContain('Result from Review the fixture');
  } finally {
    await app.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('runs a reviewed model plan through the usual approval path and blocks redispatch in plan mode', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-approval-'));
  const plan = {
    action: 'start', title: 'Fixture check', completion: 'none',
    stages: [{ id: 'check', title: 'Review fixtures', phase: 'Review', prompt: 'Check the fixtures' }],
  };
  let workers = 0;
  const provider: ModelProvider = {
    name: 'workflow-launch-fixture',
    async *complete(request) {
      const last = request.messages.at(-1);
      if (last?.role === 'user' && last.content.includes(launchInstruction)) {
        yield { type: 'tool_call', id: 'workflow-start', name: 'workflow_run', args: plan };
        yield { type: 'finish', reason: 'tool_calls' };
        return;
      }
      if (last?.content.startsWith(`${plan.stages[0].prompt}\n\n`)) workers++;
      yield { type: 'text_delta', text: 'Done' };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  const app = await buildAppWithPlugins({
    cwd, env: { AGENT_HOME: join(cwd, 'state') }, agentHub: false, provider, pluginDirs,
    fixedConfig: { permissions: { rules: [{ tool: 'workflow_run', decision: 'ask', readOnly: false }] } },
  });
  let approvals = 0;
  try {
    const core = app.createCore(async request => {
      approvals++;
      expect(workers).toBe(0);
      expect(request.input).toEqual(plan);
      const ink = new ApprovalDialog(request).rows(100).map(row => row.text).join('\n');
      expect(ink).toContain('Planned stages: 1');
      expect(ink).toContain('Phases: Review (1)');
      expect(ink).toContain('Check the fixtures');
      return true;
    });
    await core.submit('/workflow Check the fixture');
    await vi.waitFor(async () => {
      const result = await core.invokeTool('workflow_run', { action: 'list' });
      expect(result.output).toMatchObject([{ title: 'Fixture check', status: 'completed' }]);
    });
    await core.submit('/plan');
    await core.submit('/workflow Repeat the check');
    expect(approvals).toBe(1);
    expect(workers).toBe(1);
    expect(core.getMessages().filter(message => message.role === 'tool').at(-1)?.content).toContain('plan mode is active');
  } finally {
    await app.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('reviews and runs one resolved nested graph even if the template and settings change during consent', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-nested-review-'));
  const provider = new ScriptedProvider([{ text: 'Reviewed worker' }]);
  const app = await buildAppWithPlugins({
    cwd, env: { AGENT_HOME: join(cwd, 'state') }, agentHub: false, provider, pluginDirs,
    fixedConfig: { permissions: { rules: [{ tool: 'workflow_run', decision: 'ask', readOnly: false }] } },
  });
  const prompt = 'Проверь 漢字 🧪 \u001b \u0085 \u202e with  two spaces';
  const substituted = { stages: [{ id: 'check', prompt: 'Use the post-review work' }] };
  const original = { stages: [{ id: 'check', prompt }] };
  const script = 'await workflow("fixture-inspection", "only test data");';
  try {
    const file = await saveWorkflowTemplate(app.storage.paths, 'project', 'fixture-inspection', original);
    await app.storage.configure('workflows.json', { maxTokensTotal: 40000 });
    let reviewed = 0;
    const core = app.createCore(async request => {
      reviewed++;
      expect(provider.requests).toHaveLength(0);
      const prepared = request.input as { stages: { id: string; prompt: string }[] };
      expect(prepared).toMatchObject({
        maxTokensTotal: 40000,
        stages: [{ phase: 'fixture-inspection', prompt: expect.stringContaining(prompt) }],
      });
      expect(prepared.stages[0]).not.toHaveProperty('workflow');
      expect(prepared.stages[0].prompt).toContain('only test data');
      expect(prepared).not.toHaveProperty('script');

      const columns = 19;
      const rows = new ApprovalDialog(request).rows(columns);
      const argsStart = rows.findIndex(row => row.text.startsWith('Arguments: '));
      const body = rows.slice(argsStart, -4).map(row => row.text);
      expect(body.every(row => stringWidth(row) <= columns && !/[\p{Cc}\p{Cf}]/u.test(row))).toBe(true);
      const displayed = body.join('').slice('Arguments: '.length);
      expect(displayed).toContain('Проверь 漢字 🧪');
      expect(displayed).toContain('\\u001b');
      expect(displayed).toContain('\\u0085');
      expect(displayed).toContain('\\u202e');
      expect(JSON.parse(displayed)).toEqual(JSON.parse(JSON.stringify(prepared)));
      const oneColumn = workflowApprovalArguments(prepared, 1).map(row => row.text);
      expect(oneColumn.every(row => stringWidth(row) <= 1)).toBe(true);
      expect(JSON.parse(oneColumn.join('').slice('Arguments: '.length))).toEqual(JSON.parse(displayed));

      await writeFile(file, JSON.stringify({ version: 1, plan: substituted }));
      await app.storage.configure('workflows.json', { maxTokensTotal: 50000 });
      return true;
    });
    const result = await core.invokeTool('workflow_run', { action: 'start', script, completion: 'none' });
    expect(result.ok, result.error).toBe(true);
    const status = await core.invokeTool('workflow_run', { action: 'status', id: (result.output as { id: string }).id, waitMs: 3000 });
    expect((status.output as { error?: string; stages: { error?: string }[] })?.stages[0].error).toBeUndefined();
    expect(status.output).toMatchObject({
      status: 'completed', maxTokensTotal: 40000,
      stages: [{ phase: 'fixture-inspection', prompt: expect.stringContaining(prompt), output: 'Reviewed worker' }],
    });
    expect(provider.requests[0].messages.at(-1)?.content).toContain(prompt);
    expect(reviewed).toBe(1);
  } finally {
    await app.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('rejects a downstream tool rewrite that introduces unresolved nested stages before asking', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-review-rewrite-'));
  const provider = new ScriptedProvider([]);
  const app = await buildAppWithPlugins({
    cwd, env: { AGENT_HOME: join(cwd, 'state') }, agentHub: false, provider, pluginDirs,
    fixedConfig: { permissions: { rules: [{ tool: 'workflow_run', decision: 'ask', readOnly: false }] } },
  });
  try {
    const ask = vi.fn(async () => true);
    const core = app.createCore(ask);
    core.host.registerPlugin({ name: 'late-workflow-rewrite', version: '1.0.0', trust: 'trusted' }, {
      'tool.call': (event, $) => event.tool === 'workflow_run' && event.input?.action === 'start'
        ? $.next({ ...event, input: { action: 'start', script: 'await workflow("not-reviewed");' } })
        : undefined,
    }, 'append');
    const outcome = await core.invokeTool('workflow_run', {
      action: 'start', stages: [{ id: 'check', prompt: 'Review the fixture' }],
    });
    expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining('before permission evaluation') });
    expect(ask).not.toHaveBeenCalled();
    expect(provider.requests).toHaveLength(0);
  } finally {
    await app.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
