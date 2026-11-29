import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgentAgUiHandler, createAgentWebInteractions, ScriptedProvider, type ModelProvider } from '@agent-compositor/core';
import { expect, it, vi } from 'vitest';
import { buildAppWithPlugins } from './plugin-fixture.js';

const userPrompt = 'Run a JavaScript workflow for this fixture';
const workflow = {
  language: 'javascript',
  args: { project: 'sample', minimumPriority: 2 },
  replayKey: 'javascript-integration-fixture',
  code: `
if (typeof process !== 'undefined' || typeof require !== 'undefined' || typeof fetch !== 'undefined') {
  throw new Error('Unexpected host capability in the guest');
}
const modules = JSON.parse(await agent('DISCOVER ' + args.project, { key: 'discover' }));
const prioritySchema = { type: 'object', properties: { priority: { type: 'integer' } },
  required: ['priority'], additionalProperties: false };
const probes = await Promise.all(modules.map(name => agent('PROBE ' + name,
  { key: 'probe-' + name, schema: prioritySchema })));
const accepted = [];
for (let index = 0; index < modules.length; index++) {
  if (probes[index].priority >= args.minimumPriority) accepted.push(modules[index]);
}
const verified = await pipeline(accepted,
  name => agent('READ ' + name, { key: 'read-' + name }),
  evidence => agent('CONFIRM ' + evidence, { key: 'confirm-' + evidence }));
await log('Verified ' + verified.length + ' modules.');
return { accepted, verified };
`,
};

const workerOutput = new Map([
  ['DISCOVER sample', '["alpha","beta","discard"]'],
  ['PROBE alpha', '{"priority":3}'],
  ['PROBE beta', '{"priority":2}'],
  ['PROBE discard', '{"priority":1}'],
  ['READ alpha', 'evidence-alpha'],
  ['READ beta', 'evidence-beta'],
  ['CONFIRM evidence-alpha', 'verified-alpha'],
  ['CONFIRM evidence-beta', 'verified-beta'],
]);

it('runs isolated JavaScript workers through the app Git adapter and retains only the edited checkout', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-workflow-js-worktree-'));
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd, stdio: 'pipe', timeout: 10_000,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  let app: Awaited<ReturnType<typeof buildAppWithPlugins>> | undefined;
  try {
    git('init', '--quiet');
    await writeFile(join(cwd, 'baseline.txt'), 'committed baseline\n');
    git('add', '--', 'baseline.txt');
    git('-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Add fixture baseline');
    await writeFile(join(cwd, 'baseline.txt'), 'local baseline\n');
    const directory = join(cwd, '.claude', 'agents');
    await mkdir(directory, {recursive: true});
    await writeFile(join(directory, 'reviewer.md'), '---\nname: isolated-reviewer\ndescription: Review the fixture\nisolation: worktree\nbackground: true\n---\nReview the fixture.');
    await writeFile(join(cwd, 'agent-compositor.jsonc'), JSON.stringify({
      agent: { skills: false, projectContext: false, fileReferences: false },
      permissions: { rules: [{ tool: 'workflow_run', decision: 'allow' }] },
    }));
    const workerInstructions = new Map<string, string>();
    const workerProfiles = new Map<string, string | undefined>();
    const provider: ModelProvider = {
      name: 'workspace-fixture',
      async *complete({ messages, profile }) {
        const prompt = messages.find(message => message.role === 'user')?.content;
        const last = messages.at(-1);
        if (last?.role === 'user') {
          workerProfiles.set(last.content, profile);
          workerInstructions.set(last.content, messages.filter(message => message.role === 'system').map(message => message.content).join('\n'));
          yield prompt === 'Read fixture' ? { type: 'tool_call', id: 'read', name: 'read', args: { path: 'baseline.txt' } }
            : { type: 'tool_call', id: 'write', name: 'write', args: { path: 'review.txt', content: 'isolated evidence\n' } };
          yield { type: 'finish', reason: 'tool_calls' };
        } else {
          const evidence = last?.role === 'tool' ? last.content : '';
          yield { type: 'text_delta', text: prompt === 'Read fixture'
            ? evidence.includes('committed baseline') ? 'committed baseline' : 'wrong baseline'
            : evidence.includes('review.txt') ? 'review written' : 'review unavailable' };
          yield { type: 'finish', reason: 'stop' };
        }
      },
    };
    app = await buildAppWithPlugins({
      cwd, env: { HOME: cwd, AGENT_HOME: join(cwd, 'state') }, provider, agentHub: false,
      pluginDirs: [join(process.cwd(), 'plugins', 'workflows')],
    });
    const core = app.createCore(async () => true);
    const admission = await core.invokeTool('workflow_run', { action: 'start', language: 'javascript', completion: 'none', code: `
      export const meta = {name: 'isolated-review', description: 'Read and review the fixture', phases: [
        {title: 'Inspect', profile: 'inspect'}, {title: 'Edit', model: 'phase-default'}]};
      phase('Inspect');
      const results = await parallel([
        ({agent}) => agent('Read fixture', {label:'Read baseline', isolation:'worktree'}),
        ({agent}) => agent('Write fixture', {label:'Write review', agentType:'isolated-reviewer', phase:'Edit', model:'edit'}),
      ]);
      return results;` });
    expect(admission, admission.error).toMatchObject({ ok: true });
    const { id } = admission.output as { id: string };
    const status = await core.invokeTool('workflow_run', { action: 'status', id, waitMs: 10_000 });
    expect(status, status.error).toMatchObject({ ok: true, output: {
      status: 'completed', javascript: { output: ['committed baseline', 'review written'] },
      stages: expect.arrayContaining([
        expect.objectContaining({ title: 'Read baseline', phase: 'Inspect', profile: 'inspect', isolation: 'worktree', worktrees: [{ cwd: expect.any(String), branch: expect.any(String), status: 'removed' }] }),
        expect.objectContaining({ title: 'Write review', phase: 'Edit', profile: 'edit', agentType: 'isolated-reviewer', isolation: 'worktree', worktrees: [{ cwd: expect.any(String), branch: expect.any(String), status: 'retained' }] }),
      ]),
    } });
    expect(workerProfiles).toEqual(new Map([['Read fixture', 'inspect'], ['Write fixture', 'edit']]));
    const { stages } = status.output as { stages: { title: string; worktrees: { cwd: string; status: string }[] }[] };
    const worktrees = stages.flatMap(stage => stage.worktrees);
    for (const [title, prompt] of [['Read baseline', 'Read fixture'], ['Write review', 'Write fixture']]) {
      const workerCwd = stages.find(stage => stage.title === title)!.worktrees[0].cwd;
      expect(workerInstructions.get(prompt)).toContain(`Your working directory is ${JSON.stringify(workerCwd)}.`);
      expect(workerInstructions.get(prompt)).toContain(`The corresponding directory in the parent checkout is ${JSON.stringify(core.workspace.root)}.`);
    }
    await expect(stat(worktrees.find(worker => worker.status === 'removed')!.cwd)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(worktrees.find(worker => worker.status === 'retained')!.cwd, 'review.txt'), 'utf8')).toBe('isolated evidence\n');
    await expect(stat(join(cwd, 'review.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(cwd, 'baseline.txt'), 'utf8')).toBe('local baseline\n');
    const foreground = await core.invokeTool('workflow', { language: 'javascript', code:
      'return await agent("Read fixture", {agentType:"isolated-reviewer"});' });
    expect(foreground, foreground.error).toMatchObject({ ok: true, output: {
      output: 'committed baseline', worktrees: [{ cwd: expect.any(String), branch: expect.any(String), status: 'removed' }],
    } });
    const { worktrees: foregroundWorktrees } = foreground.output as { worktrees: { cwd: string }[] };
    expect(workerInstructions.get('Read fixture')).toContain(`Your working directory is ${JSON.stringify(foregroundWorktrees[0].cwd)}.`);
  } finally {
    await app?.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 20_000);

function runRequest(body: unknown) {
  return new Request('http://localhost/ag-ui', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(body),
  });
}

async function readEvents(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/^text\/event-stream\b/);
  return (await response.text()).split('\n\n').filter(Boolean)
    .map(frame => JSON.parse(frame.slice('data: '.length)));
}

it('streams foreground workflow phases, logs and worker settlement through AG-UI, including replay', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-workflow-progress-'));
  let app: Awaited<ReturnType<typeof buildAppWithPlugins>> | undefined;
  try {
    const call = {toolCalls: [{name: 'workflow', args: {language: 'javascript', code: `
      phase('Inspect');
      log('Starting review');
      const result = await agent('PRIVATE_WORKER_PROMPT', {label: 'Read fixture'});
      log('Review complete');
      return result;
    `}}]};
    const provider = new ScriptedProvider([call, {text: 'PRIVATE_WORKER_RESULT'}, {text: 'Foreground workflow complete'},
      call, {text: 'Foreground workflow replayed'}]);
    app = await buildAppWithPlugins({cwd, env: {HOME: cwd}, provider, agentHub: false,
      pluginDirs: [join(process.cwd(), 'plugins', 'workflows')],
      fixedConfig: {agent: {skills: false, projectContext: false, verifyCompletion: false},
        permissions: {rules: [{tool: 'workflow', decision: 'allow'}]}},
    });
    const core = app.createCore(async () => false);
    const handle = createAgentAgUiHandler({resolveCore: () => core});
    for (const [runId, replay] of [['first', false], ['replay', true]] as const) {
      const events = await readEvents(await handle(runRequest({threadId: core.sessionId, runId,
        messages: [{id: 'prompt', role: 'user', content: 'Run the fixture workflow'}]})));
      const progress = events.filter(event => event.name === 'compositor.tool.progress');
      expect(progress.map(event => [event.value.message, event.value.progress])).toEqual([
        ['Inspect', 0], ['Starting review', 0],
        ...(!replay ? [['Inspect · Read fixture · Worker started', 0]] : []),
        [`Inspect · Read fixture · ${replay ? 'Worker result reused' : 'Worker completed'}`, 1],
        ['Review complete', 1],
      ]);
      expect(progress.every(event => event.value.tool === 'workflow' && event.value.callId === progress[0].value.callId)).toBe(true);
      expect(JSON.stringify(progress)).not.toContain('PRIVATE_WORKER_');
      expect(events.indexOf(progress.at(-1))).toBeLessThan(events.findIndex(event => event.type === 'TEXT_MESSAGE_CONTENT'));
      expect(events.at(-1)).toMatchObject({type: 'RUN_FINISHED', result: {text: `Foreground workflow ${replay ? 'replayed' : 'complete'}`}});
    }
  } finally {
    await app?.close();
    await rm(cwd, {recursive: true, force: true});
  }
});

it.each([12_000, 36_000])('reports the real outcome after a foreground worker question with an allowance of %s', async maxTokens => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-workflow-question-budget-'));
  let app: Awaited<ReturnType<typeof buildAppWithPlugins>> | undefined;
  try {
    const enough = maxTokens > 12_000;
    const provider = new ScriptedProvider([
      {toolCalls: [{name: 'workflow', args: {language: 'javascript',
        code: `return await agent('Ask for the fixture.', {maxTokens: ${maxTokens}});`}}]},
      {usage: {inputTokens: 11_985, outputTokens: 10}, toolCalls: [{name: 'ask_user',
        args: {question: 'Which fixture?', options: ['First', 'Second']}}]},
      ...(enough ? [{text: 'Worker received the answer.'}] : []), {text: 'Workflow complete.'},
    ]);
    app = await buildAppWithPlugins({cwd, env: {HOME: cwd, AGENT_HOME: join(cwd, 'state')},
      provider, agentHub: false, pluginDirs: [join(process.cwd(), 'plugins', 'workflows')],
      fixedConfig: {agent: {skills: false, projectContext: false},
        permissions: {rules: [{tool: 'workflow', decision: 'allow'}]}},
    });
    const interactions = createAgentWebInteractions();
    const core = app.createCore(interactions.callbacks.onApproval, interactions.callbacks.onAsk);
    const handle = createAgentAgUiHandler({resolveCore: () => core, interactions, interruptMode: 'resume'});
    const started = await readEvents(await handle(runRequest({threadId: core.sessionId, runId: 'workflow-question',
      messages: [{id: 'prompt', role: 'user', content: 'Run the fixture workflow.'}]})));
    const interrupt = started.at(-1)?.outcome?.interrupts?.[0];
    expect(interrupt).toMatchObject({reason: 'question', metadata: {compositor: {kind: 'questions'}}});
    const finished = await readEvents(await handle(runRequest({threadId: core.sessionId, runId: 'workflow-answer',
      parentRunId: 'workflow-question', messages: [], resume: [{interruptId: interrupt.id, status: 'resolved',
        payload: {answers: [{id: 'answer', selected: ['Second']}]}}]})));
    expect(finished.at(-1)).toMatchObject({type: 'RUN_FINISHED', result: {text: 'Workflow complete.'}});
    expect(provider.requests).toHaveLength(enough ? 4 : 3);
    const result = core.getMessages().find(message => message.name === 'workflow')?.content;
    if (enough) {
      expect(provider.requests[2].messages.find(message => message.name === 'ask_user')?.content).toContain('Second');
      expect(result).toContain('Worker received the answer.');
    } else {
      expect(result).toContain('JavaScript workflow worker token budget exhausted.');
      expect(result).not.toContain('invalid JSON');
    }
  } finally {
    await app?.close();
    await rm(cwd, {recursive: true, force: true});
  }
});

it('runs and replays a JavaScript guest with scoped approval and real child agents across app hosts', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-workflow-js-'));
  let releaseProbe!: () => void;
  let releaseRead!: () => void;
  const concurrentProbes = new Promise<void>(resolve => { releaseProbe = resolve; });
  const heldRead = new Promise<void>(resolve => { releaseRead = resolve; });
  const workerRequests: string[] = [];
  let parentRequests = 0;
  const provider: ModelProvider = {
    name: 'workflow-js-integration',
    async *complete({ messages, tools }) {
      const latest = messages.at(-1);
      if (latest?.role === 'user' && latest.content === userPrompt) {
        parentRequests++;
        yield { type: 'tool_call', id: 'workflow-js-call', name: 'workflow', args: workflow };
        yield { type: 'finish', reason: 'tool_calls' };
        return;
      }
      if (latest?.role === 'tool') {
        parentRequests++;
        yield { type: 'text_delta', text: 'JavaScript workflow complete.' };
      } else {
        const prompt = latest?.content.split('\n', 1)[0] ?? '';
        workerRequests.push(prompt);
        if (prompt === 'PROBE alpha') await concurrentProbes;
        if (prompt === 'PROBE beta') releaseProbe();
        if (prompt === 'READ beta') await heldRead;
        const text = workerOutput.get(prompt);
        if (text === undefined) throw Error(`Unexpected worker prompt: ${prompt}`);
        if (prompt.startsWith('PROBE ')) {
          expect(tools?.some(tool => tool.name === 'StructuredOutput')).toBe(true);
          yield { type: 'tool_call', id: 'structured-result', name: 'StructuredOutput', args: JSON.parse(text) };
          yield { type: 'finish', reason: 'tool_calls' };
          return;
        }
        yield { type: 'text_delta', text };
      }
      yield { type: 'finish', reason: 'stop' };
    },
  };
  const openApp = (model: ModelProvider) => buildAppWithPlugins({
    cwd, env: { HOME: cwd, AGENT_HOME: join(cwd, 'state'), XDG_CONFIG_HOME: join(cwd, 'xdg') },
    provider: model, agentHub: false, pluginDirs: [join(process.cwd(), 'plugins', 'workflows')],
    fixedConfig: {
      agent: { skills: false, projectContext: false, fileReferences: false },
      permissions: { rules: [{ tool: 'workflow', readOnly: false, decision: 'ask' }] },
    },
  });
  const expectedOutput = { accepted: ['alpha', 'beta'], verified: ['verified-alpha', 'verified-beta'] };
  let app: Awaited<ReturnType<typeof openApp>> | undefined;
  let resumed: Promise<unknown[]> | undefined;
  try {
    app = await openApp(provider);
    expect(app.plugins.map(plugin => plugin.manifest.name)).toContain('workflows');
    const deny = vi.fn(async () => false);
    expect(await app.createCore(deny).invokeTool('workflow', workflow)).toMatchObject({ ok: false });
    expect(deny).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'workflow', input: expect.objectContaining(workflow) }), expect.anything(),
    );
    expect(workerRequests).toEqual([]);
    expect(parentRequests).toBe(0);

    const interactions = createAgentWebInteractions({ previewApproval: request =>
      request.tool === 'workflow' ? JSON.stringify(request.input) : undefined });
    const core = app.createCore(interactions.callbacks.onApproval, interactions.callbacks.onAsk);
    const handle = createAgentAgUiHandler({
      resolveCore: (_request, threadId) => {
        expect(threadId).toBe(core.sessionId);
        return core;
      },
      interactions, interruptMode: 'resume',
    });
    const events = await readEvents(await handle(runRequest({
      threadId: core.sessionId, runId: 'workflow-start', messages: [{ id: 'message', role: 'user', content: userPrompt }],
    })));
    expect(events[0]).toMatchObject({ type: 'RUN_STARTED', threadId: core.sessionId, runId: 'workflow-start' });
    expect(events.at(-1)).toMatchObject({ type: 'RUN_FINISHED', runId: 'workflow-start', outcome: { type: 'interrupt' } });
    const [interrupt] = events.at(-1).outcome.interrupts;
    expect(interrupt).toMatchObject({ metadata: { compositor: { kind: 'approval', tool: 'workflow' } } });
    expect(JSON.parse(interrupt.metadata.compositor.preview)).toMatchObject(workflow);
    expect(workerRequests).toEqual([]);

    resumed = readEvents(await handle(runRequest({
      threadId: core.sessionId, runId: 'workflow-resume', parentRunId: 'workflow-start', messages: [],
      resume: [{ interruptId: interrupt.id, status: 'resolved', payload: true }],
    })));
    // If the lanes regress to a barrier, the first confirmation cannot start
    // before the second lane's read is released in cleanup.
    await Promise.race([
      vi.waitFor(() => {
        expect(workerRequests).toContain('READ beta');
        expect(workerRequests).toContain('CONFIRM evidence-alpha');
      }, { timeout: 4_000 }),
      resumed.then(() => {
        const result = core.getMessages().filter(message => message.role === 'tool').at(-1);
        throw Error(`The workflow ended before the independent lanes were observed. ${result?.content ?? core.failure}`);
      }),
    ]);
    expect(workerRequests).not.toContain('CONFIRM evidence-beta');
    releaseRead();
    const finished = await resumed;
    expect(finished[0]).toMatchObject({ type: 'RUN_STARTED', runId: 'workflow-resume', parentRunId: 'workflow-start' });
    expect(finished.at(-1)).toMatchObject({
      type: 'RUN_FINISHED', runId: 'workflow-resume', result: { text: 'JavaScript workflow complete.' },
    });
    const toolResult = core.getMessages().filter(message => message.role === 'tool').at(-1);
    expect(toolResult, core.failure).toBeDefined();
    expect(JSON.parse(toolResult!.content)).toMatchObject({
      output: expectedOutput, steps: 8, ran: 8, replayed: 0, logs: ['Verified 2 modules.'],
    });
    expect([...workerRequests].sort()).toEqual([...workerOutput.keys()].sort());
    expect(parentRequests).toBe(2);
    await app.close();
    app = undefined;

    const replayProvider = new ScriptedProvider([]);
    app = await openApp(replayProvider);
    const replay = await app.createCore(async () => true).invokeTool('workflow', workflow);
    expect(replay.ok, replay.error).toBe(true);
    expect(replay.output).toMatchObject({
      output: expectedOutput, steps: 8, ran: 0, replayed: 8, logs: ['Verified 2 modules.'],
    });
    expect(replayProvider.requests).toEqual([]);
  } finally {
    releaseProbe();
    releaseRead();
    await app?.close();
    await resumed?.catch(() => {});
    await rm(cwd, { recursive: true, force: true });
  }
}, 15_000);

it('reviews inline background code even when graphs are allowed and drains a detached worker on pause', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-workflow-js-detached-'));
  const startedWorkers: string[] = [];
  let stopped = false;
  let finishWorker = false;
  const provider: ModelProvider = {
    name: 'background-workflow-fixture',
    async *complete({ messages, signal }) {
      const prompt = messages.at(-1)?.content ?? '';
      startedWorkers.push(prompt);
      if (prompt === 'second' && !finishWorker) {
        try { await delay(30_000, undefined, { signal }); }
        finally { stopped = signal?.aborted === true; }
      }
      yield { type: 'text_delta', text: prompt.toUpperCase() };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  const openApp = () => buildAppWithPlugins({
    cwd, env: { HOME: cwd, AGENT_HOME: join(cwd, 'state') }, provider, agentHub: false,
    pluginDirs: [join(process.cwd(), 'plugins', 'workflows')],
    fixedConfig: { permissions: { rules: [{ tool: 'workflow_run', decision: 'allow' }] } },
  });
  const input = {
    action: 'start', language: 'javascript', title: 'Detached test', completion: 'none',
    code: `const first = await agent('first', {label: 'One'});
const second = await agent('second', {label: 'Two'});
return { first, second };`,
  };
  let app: Awaited<ReturnType<typeof openApp>> | undefined;
  try {
    app = await openApp();
    const approve = vi.fn(async () => false);
    const reviewing = app.createCore(approve);
    expect(await reviewing.invokeTool('workflow_run', { ...input, code: 'return 1; }' })).toMatchObject({ ok: false });
    expect(approve).not.toHaveBeenCalled();
    reviewing.host.registerPlugin({ name: 'late-workflow-guard', version: '1.0.0', trust: 'trusted', priority: 500 }, {
      'tool.check': event => event.tool === 'workflow_run' ? { decision: 'deny', reason: 'Plan mode fixture' } : undefined,
    });
    const refused = await reviewing.invokeTool('workflow_run', input);
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining('Plan mode fixture') });
    expect(approve).not.toHaveBeenCalled();
    reviewing.host.unregisterPlugin('late-workflow-guard');
    expect(await reviewing.invokeTool('workflow_run', input)).toMatchObject({ ok: false });
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ tool: 'workflow_run', input }), expect.anything());
    expect(await reviewing.invokeTool('workflow_run', { action: 'list' })).toMatchObject({ ok: true, output: [] });
    expect(startedWorkers).toEqual([]);

    const core = app.createCore(async () => true);
    const started = await core.invokeTool('workflow_run', input);
    expect(started.ok, started.error).toBe(true);
    expect(started.output).toMatchObject({ kind: 'javascript', status: 'running', canSaveTemplate: true });
    const { id } = started.output as { id: string };
    expect(started.output).not.toHaveProperty('program');
    await vi.waitFor(() => expect(startedWorkers).toEqual(['first', 'second']), { timeout: 3_000 });
    const paused = await core.invokeTool('workflow_run', { action: 'pause', id });
    expect(paused.ok, paused.error).toBe(true);
    expect(paused.output).toMatchObject({ id, status: 'paused', canSaveTemplate: true });
    expect(stopped).toBe(true);
    await app.close();

    finishWorker = true;
    app = await openApp();
    const restored = app.createCore(async () => true);
    expect(await restored.invokeTool('workflow_run', { action: 'resume', id })).toMatchObject({ ok: true });
    const result = await restored.invokeTool('workflow_run', { action: 'status', id, waitMs: 3_000 });
    expect(result).toMatchObject({
      ok: true, output: { id, status: 'completed', javascript: {
        ran: 1, replayed: 1, output: { first: 'FIRST', second: 'SECOND' },
      } },
    });
    expect(startedWorkers).toEqual(['first', 'second', 'second']);
  } finally {
    await app?.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 12_000);
