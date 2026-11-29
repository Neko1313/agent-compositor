import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, expect, it, vi } from 'vitest';
import type { SubagentActivity, SubagentProgress } from '@agent-compositor/events';
import { WorkflowEngine, workflowResult, workflowTemplateSource, type EngineContext } from '../../../plugins/workflows/engine.js';
import { runWorkflowJavaScript, type WorkflowJavaScriptOptions } from '../../../plugins/workflows/js-runtime.js';
import { readWorkflowJavaScriptTemplate, saveWorkflowRunTemplate } from '../../../plugins/workflows/saved.js';

const metadataWrite = vi.hoisted(() => ({ afterWrite: undefined as ((file: string) => Promise<void>) | undefined }));
vi.mock('@agent-compositor/config', async importOriginal => {
  const actual = await importOriginal<typeof import('@agent-compositor/config')>();
  return { ...actual, async atomicJson(file: string, value: unknown) {
    await actual.atomicJson(file, value);
    await metadataWrite.afterWrite?.(file);
  } };
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture(request: EngineContext['request']) {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-js-background-'));
  cleanup.push(() => rm(cwd, { recursive: true, force: true }));
  const notifications: { id: string; status: string; mode: string }[] = [];
  const context: EngineContext = {
    cwd, stateDir: join(cwd, 'state'), request,
    async complete(run, mode) { notifications.push({ id: run.id, status: run.status, mode }); },
  };
  const open = () => {
    const engine = new WorkflowEngine(context);
    cleanup.push(() => engine.close());
    return engine;
  };
  return { open, notifications, context };
}

it.each(['worker', 'run'] as const)('reports an exhausted %s budget after reload', async scope => {
  const {open} = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service === 'service.workflow.javascript.run') {
      return await runWorkflowJavaScript({...input as WorkflowJavaScriptOptions, signal}) as T;
    }
    if (service !== 'service.agent.spawn') throw Error(`Unexpected service ${service}`);
    if (scope === 'run') return {output: 'First result', tokens: 120_000} as T;
    (input as {onTokenBudgetExhausted: () => void}).onTokenBudgetExhausted();
    throw Error('Private provider failure');
  });
  const engine = open();
  const started = await engine.startJavaScript({completion: 'none', code: scope === 'run'
    ? `await agent('first', {maxTokens: 120000}); return await agent('second');`
    : `return await agent('first');`});
  const expected = scope === 'worker' ? /worker token budget exhausted/ : /^JavaScript workflow token budget exhausted/;
  const finished = await engine.wait(started.id);
  expect(finished).toMatchObject({status: 'failed', error: expect.stringMatching(expected)});
  expect(finished?.stages.at(-1)).toMatchObject({status: 'failed', error: expect.stringMatching(expected)});
  expect(JSON.stringify(finished)).not.toContain('Private provider failure');
  await engine.close();
  const reopened = open();
  await reopened.load();
  expect(reopened.runs.get(started.id)).toMatchObject({status: 'failed', error: expect.stringMatching(expected)});
  expect(reopened.runs.get(started.id)?.stages.at(-1)?.error).toMatch(expected);
});

it('keeps a guest rejection generic even when a successful worker used the remaining budget', async () => {
  const {open} = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service === 'service.workflow.javascript.run') {
      return await runWorkflowJavaScript({...input as WorkflowJavaScriptOptions, signal}) as T;
    }
    if (service !== 'service.agent.spawn') throw Error(`Unexpected service ${service}`);
    return {output: 'Finished', tokens: 120_000} as T;
  });
  const engine = open();
  const started = await engine.startJavaScript({completion: 'none',
    code: `await agent('one', {maxTokens: 120000}); throw Error('Private guest error');`});
  expect(await engine.wait(started.id)).toMatchObject({status: 'failed', tokensCharged: 120_000,
    error: 'JavaScript workflow execution failed.', stages: [{status: 'completed'}]});
});

it('reserves per-worker allowances within the run budget and invalidates results when the allowance changes', async () => {
  const allocations: number[] = [];
  const {open} = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service === 'service.workflow.javascript.run') {
      return await runWorkflowJavaScript({...input as WorkflowJavaScriptOptions, signal}) as T;
    }
    if (service !== 'service.agent.spawn') throw Error(`Unexpected service ${service}`);
    const worker = input as {prompt: string; maxTokens: number};
    allocations.push(worker.maxTokens);
    return {output: worker.prompt, tokens: worker.prompt === 'first' ? 90_000 : 11} as T;
  });
  const engine = open();
  const code = (second: number, phase: string) =>
    `return [await agent('first', {maxTokens:90000, phase:${JSON.stringify(phase)}}), await agent('second', {maxTokens:${second}})];`;
  const source = await engine.startJavaScript({code: code(60_000, 'Inspect'), completion: 'none', maxTokensTotal: 145_000});
  expect(await engine.wait(source.id)).toMatchObject({status: 'completed', maxTokensTotal: 145_000, tokensCharged: 90_011});
  expect(allocations).toEqual([90_000, 55_000]);

  const revised = await engine.startJavaScript({code: code(20_000, 'Inspect fixtures'), completion: 'none', maxTokensTotal: 10_000,
    resumeFromRunId: source.id, resumeRevision: await engine.reviewJavaScriptSource(source.id)});
  expect(await engine.wait(revised.id)).toMatchObject({status: 'completed', maxTokensTotal: 10_000, tokensCharged: 11,
    javascript: {replayed: 1, ran: 1, output: ['first', 'second'], phases: ['Inspect fixtures']},
    stages: [{phase: 'Inspect fixtures', output: 'first'}, {output: 'second'}]});
  expect(allocations).toEqual([90_000, 55_000, 10_000]);
});

it('lets a completed lane observe the reservation still held by a parallel lane', async () => {
  const bothStarted = deferred();
  const finishSlow = deferred();
  const allowances: number[] = [];
  const { open } = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service === 'service.workflow.javascript.run') {
      return await runWorkflowJavaScript({ ...input as WorkflowJavaScriptOptions, signal }) as T;
    }
    if (service !== 'service.agent.spawn') throw Error(`Unexpected service ${service}`);
    const { prompt, maxTokens } = input as { prompt: string; maxTokens: number };
    allowances.push(maxTokens);
    if (allowances.length === 2) bothStarted.resolve();
    await (prompt === 'Slow' ? finishSlow.promise : bothStarted.promise);
    return { output: prompt, tokens: 30 } as T;
  });
  const engine = open();
  try {
    const started = await engine.startJavaScript({ completion: 'none', maxTokensTotal: 1000, code: `
      await parallel([
        async ({agent}) => {
          await agent('Fast', {maxTokens: 700});
          log(String(budget.spent()));
        },
        ({agent}) => agent('Slow', {maxTokens: 700}),
      ]);
      return [budget.spent(), budget.remaining()];` });
    await vi.waitFor(() => expect(engine.runs.get(started.id)?.javascript?.logs).toEqual(['330']));
    expect(allowances).toEqual([700, 300]);
    finishSlow.resolve();
    expect(await engine.wait(started.id)).toMatchObject({
      status: 'completed', tokensCharged: 60, javascript: { output: [60, 940] },
    });
  } finally {
    bothStarted.resolve();
    finishSlow.resolve();
  }
});

it('replays a revised phase with an equivalent profile and reruns workers whose profile changed', async () => {
  const calls: string[] = [];
  const { open } = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service === 'service.workflow.javascript.run') {
      return await runWorkflowJavaScript({ ...input as WorkflowJavaScriptOptions, signal }) as T;
    }
    if (service !== 'service.agent.spawn') throw Error(`Unexpected service ${service}`);
    const { prompt, profile } = input as { prompt: string; profile: string };
    calls.push(`${prompt}:${profile}`);
    return { output: profile, tokens: 5 } as T;
  });
  const engine = open();
  const code = (field: 'model' | 'profile', profile: string) => `
    export const meta = {name: 'review', description: 'Review the fixture', phases: [
      {title: 'Read', ${field}: 'fast'}, {title: 'Verify', profile: '${profile}'}]};
    phase('Read');
    return [await agent('Read'), await agent('Verify', {phase:'Verify'})];`;
  const original = await engine.startJavaScript({ code: code('model', 'balanced'), completion: 'none' });
  expect(await engine.wait(original.id)).toMatchObject({ javascript: { output: ['fast', 'balanced'] } });
  const revised = await engine.startJavaScript({
    code: code('profile', 'deep'), completion: 'none', resumeFromRunId: original.id,
    resumeRevision: await engine.reviewJavaScriptSource(original.id),
  });
  expect(await engine.wait(revised.id)).toMatchObject({
    status: 'completed', javascript: { replayed: 1, ran: 1, output: ['fast', 'deep'] },
    stages: [{ profile: 'fast', phase: 'Read' }, { profile: 'deep', phase: 'Verify' }],
  });
  expect(calls).toEqual(['Read:fast', 'Verify:balanced', 'Verify:deep']);
});

it('returns the launch handle, fences a second owner, and replays completed workers after reopening', async () => {
  const secondStarted = deferred();
  const secondAborted = deferred();
  const drain = deferred();
  const calls: string[] = [];
  const { open, notifications } = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service === 'service.workflow.javascript.run') {
      return await runWorkflowJavaScript({ ...input as WorkflowJavaScriptOptions, signal }) as T;
    }
    if (service !== 'service.agent.spawn') throw Error(`Unexpected service ${service}`);
    const worker = input as { prompt: string; detached: boolean; maxTokens: number };
    expect(worker.detached).toBe(true);
    expect(worker.maxTokens).toBe(12_000);
    calls.push(worker.prompt);
    if (worker.prompt === 'private second worker' && calls.length === 2) {
      signal!.addEventListener('abort', secondAborted.resolve, { once: true });
      secondStarted.resolve();
      await drain.promise;
      signal!.throwIfAborted();
    }
    return { output: worker.prompt === 'private first worker' ? 'one' : 'two', tokens: 9 } as T;
  });
  const owner = open();
  const started = await owner.startJavaScript({
    title: 'Replay after pause', args: { secret: 'private argument' }, completion: 'wake', maxTokensTotal: 25_000,
    code: `export const meta = {name: 'replay-example', description: 'Collect two results', phases: [{title: 'Plan'}]};
      phase('Plan');
      const before = [budget.total, budget.spent(), budget.remaining()];
      phase('Inspect');
      const first = await agent('private first worker', {label: 'First'});
      phase('Verify');
      log('Produced ' + first);
      const second = await agent('private second worker', {label: 'Second'});
      return { first, second, before, after: [budget.spent(), budget.remaining()] };`,
  });
  expect(started).toMatchObject({ kind: 'javascript', status: 'running', maxTokensTotal: 25_000, canSaveTemplate: true, stages: [] });
  expect(started).not.toHaveProperty('program');
  await secondStarted.promise;
  const pausing = owner.control(started.id, 'pause');
  try {
    await secondAborted.promise;
    const competitor = open();
    await competitor.load();
    expect(competitor.hasUnverifiedOwner(started.id)).toBe(true);
    await expect(competitor.control(started.id, 'resume')).rejects.toThrow('owned by a running process');
    expect(notifications).toEqual([]);
  } finally {
    drain.resolve();
  }
  expect(await pausing).toMatchObject({ status: 'paused', stages: [{ status: 'completed' }, { status: 'pending' }] });
  await owner.close();

  const reopened = open();
  await reopened.load();
  const restored = workflowResult(reopened.runs.get(started.id)!);
  expect(restored).toMatchObject({
    status: 'paused', kind: 'javascript', maxTokensTotal: 25_000, canSaveTemplate: true, tokensCharged: 12_009,
    javascript: { phases: ['Plan', 'Inspect', 'Verify'], logs: ['Produced one'],
      metadata: { name: 'replay-example', phases: [{ title: 'Plan' }] } },
    stages: [{ phase: 'Inspect', status: 'completed' }, { phase: 'Verify', status: 'pending' }],
  });
  expect(JSON.stringify(restored)).not.toContain('private');
  expect(await reopened.control(started.id, 'resume')).toMatchObject({ id: started.id, status: 'running' });
  expect(await reopened.wait(started.id)).toMatchObject({
    status: 'completed', title: 'Replay after pause', maxTokensTotal: 25_000, tokensCharged: 12_018,
    javascript: { output: { first: 'one', second: 'two', before: [25_000, 12_009, 12_991], after: [12_018, 12_982] },
      logs: ['Produced one'], phases: ['Plan', 'Inspect', 'Verify'],
      steps: 2, replayed: 1, ran: 1, metadata: { name: 'replay-example', phases: [{ title: 'Plan' }] } },
    stages: [{ phase: 'Inspect', status: 'completed', attempts: 1, tokens: 9 },
      { phase: 'Verify', status: 'completed', attempts: 2, tokens: 9 }],
  });
  expect(calls).toEqual(['private first worker', 'private second worker', 'private second worker']);
  expect(notifications).toEqual([{ id: started.id, status: 'completed', mode: 'wake' }]);
});

it('saves the immutable JavaScript source alone and shares the scoped template writer limits', async () => {
  const { open, context } = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service !== 'service.workflow.javascript.run') throw Error(`Unexpected service ${service}`);
    return await runWorkflowJavaScript({ ...input as WorkflowJavaScriptOptions, signal }) as T;
  });
  const engine = open();
  const code = '\ufeffreturn await workflow("child", args);\r\n// Review ✓\r\n';
  const dependencies = [{ name: 'child', code: 'return "private dependency source";' }];
  const started = await engine.startJavaScript({ code, args: { secret: 'private invocation argument' }, dependencies, completion: 'none' });
  expect(workflowResult(started)).toMatchObject({ canSaveTemplate: true });
  expect(workflowResult(started)).not.toHaveProperty('program');
  expect(workflowTemplateSource(started)).toBeUndefined();

  const source = workflowTemplateSource(engine.runs.get(started.id)!);
  expect(source).toEqual({ kind: 'javascript', code });
  const home = join(context.cwd, 'home');
  await mkdir(home);
  const paths = { project: context.cwd, home };
  for (const scope of ['project', 'user'] as const) {
    const path = await saveWorkflowRunTemplate(paths, scope, 'saved-review', source!);
    expect(path).toMatch(/workflow-templates[/\\]saved-review\.js$/u);
    expect(await readFile(path, 'utf8')).toBe(code);
    expect(await readWorkflowJavaScriptTemplate(paths, scope, 'saved-review')).toBe(code);
    await expect(saveWorkflowRunTemplate(paths, scope, 'saved-review', source!)).rejects.toThrow('already exists');
  }
  expect(await engine.wait(started.id)).toMatchObject({ status: 'completed' });

  const sized = (bytes: number) => {
    const remaining = bytes - Buffer.byteLength('return 1;\n/**/');
    return 'return 1;\n/*' + '界'.repeat(Math.floor(remaining / 3)) + '!'.repeat(remaining % 3) + '*/';
  };
  const limit = sized(64 * 1024);
  const accepted = await engine.startJavaScript({ code: limit, completion: 'none' });
  const rejected = await engine.startJavaScript({ code: sized(64 * 1024 + 1), completion: 'none' });
  expect(workflowResult(accepted).canSaveTemplate).toBe(true);
  expect(workflowResult(rejected).canSaveTemplate).toBe(false);
  expect(workflowTemplateSource(engine.runs.get(accepted.id)!)).toEqual({ kind: 'javascript', code: limit });
  expect(workflowTemplateSource(engine.runs.get(rejected.id)!)).toBeUndefined();
  const record = join(context.stateDir!, 'workflows', 'runs', `${rejected.id}.json`);
  await engine.wait(rejected.id);
  const persisted = JSON.parse(await readFile(record, 'utf8'));
  expect(persisted).not.toHaveProperty('canSaveTemplate');
  await writeFile(record, JSON.stringify({ ...persisted, canSaveTemplate: true }));
  const reopened = open();
  await reopened.load();
  expect(workflowResult(reopened.runs.get(rejected.id)!).canSaveTemplate).toBe(false);
});

it('persists ordered phase and batched log progress before dispatching a worker', async () => {
  const { open, context } = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service === 'service.workflow.javascript.run') {
      return await runWorkflowJavaScript({ ...input as WorkflowJavaScriptOptions, signal }) as T;
    }
    if (service !== 'service.agent.spawn') throw Error(`Unexpected service ${service}`);
    return { output: 'Review complete', tokens: 4 } as T;
  });
  const engine = open();
  const beforeWorker: unknown[] = [];
  engine.onChange(async () => {
    for (const run of engine.runs.values()) {
      if (!run.javascript?.logs.length || run.stages.length) continue;
      const saved = await readFile(join(context.stateDir!, 'workflows', 'runs', `${run.id}.json`), 'utf8');
      const { javascript } = JSON.parse(saved);
      beforeWorker.push(javascript);
    }
  });
  const started = await engine.startJavaScript({ completion: 'none', code: `
    phase('Explore');
    log('first');
    phase('Review');
    log('second');
    phase('Explore');
    return await agent('Review the fixture', {label: 'Worker'});` });
  const completed = await engine.wait(started.id);
  expect(beforeWorker).toEqual([{ phases: ['Explore', 'Review'], logs: ['first', 'second'], steps: 0, replayed: 0, ran: 0 }]);
  expect(completed).toMatchObject({ status: 'completed', stages: [{ phase: 'Explore', output: 'Review complete' }] });
});

it('persists bounded live worker activity and fences late progress from a cancelled attempt', async () => {
  const startedWorker = deferred();
  const resumedWorker = deferred();
  const finish = deferred();
  const observers: ((value: SubagentProgress) => void)[] = [];
  const activityObservers: ((value: SubagentActivity) => void)[] = [];
  const { open, context } = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service === 'service.workflow.javascript.run') {
      return await runWorkflowJavaScript({ ...input as WorkflowJavaScriptOptions, signal }) as T;
    }
    if (service !== 'service.agent.spawn') throw Error(`Unexpected service ${service}`);
    const { onProgress, onActivity } = input as {
      onProgress(value: SubagentProgress): void; onActivity(value: SubagentActivity): void;
    };
    observers.push(onProgress);
    activityObservers.push(onActivity);
    if (observers.length === 1) {
      for (let step = 1; step <= 36; step++) onActivity({ kind: 'model', step });
      (onActivity as (value: unknown) => void)({ kind: 'tool', tool: 'read', state: 'started', args: 'PRIVATE_TELEMETRY' });
      onProgress({ tokens: 4, toolCalls: 0 });
      onProgress({ tokens: 12, toolCalls: 1, currentTool: 'write' });
      startedWorker.resolve();
      await new Promise<never>((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
    }
    onActivity({ kind: 'input', request: 'approval', state: 'waiting' });
    onProgress({ tokens: 3, toolCalls: 0 });
    resumedWorker.resolve();
    await finish.promise;
    onActivity({ kind: 'input', request: 'approval', state: 'settled' });
    onProgress({ tokens: 7, toolCalls: 1, currentTool: 'read', lastTool: { name: 'read', ok: true } });
    return { output: 'done', tokens: 7 } as T;
  });
  const engine = open();
  try {
    const { id } = await engine.startJavaScript({ code: 'return await agent("Observe");', completion: 'none' });
    const record = join(context.stateDir!, 'workflows', 'runs', `${id}.json`);
    const savedStage = async () => JSON.parse(await readFile(record, 'utf8')).stages[0];
    const savedProgress = async () => (await savedStage())?.progress;
    await startedWorker.promise;
    const retained = Array.from({ length: 32 }, (_, index) => ({ kind: 'model', step: index + 5 }));
    await vi.waitFor(async () => expect(await savedStage()).toMatchObject({
      progress: { tokens: 12, toolCalls: 1, currentTool: 'write' },
      attemptHistory: [{ attempt: 1, status: 'running', dropped: 4, events: retained }],
    }));
    expect(await readFile(record, 'utf8')).not.toContain('PRIVATE_TELEMETRY');
    expect(await savedStage()).not.toHaveProperty('activityVersion');
    const projectedRunning = workflowResult(engine.runs.get(id)!);
    expect(projectedRunning.stages[0]).toMatchObject({ activityVersion: '1:running:36' });
    expect(projectedRunning.stages[0]).not.toHaveProperty('attemptHistory');
    expect(await engine.control(id, 'pause')).toMatchObject({ status: 'paused', stages: [{ progress: { tokens: 12, toolCalls: 1 } }] });
    expect(await savedProgress()).toEqual({ tokens: 12, toolCalls: 1 });

    await engine.control(id, 'resume');
    await resumedWorker.promise;
    observers[0]({ tokens: 90, toolCalls: 8, currentTool: 'late' });
    activityObservers[0]({ kind: 'tool', tool: 'late', state: 'denied' });
    await vi.waitFor(async () => expect(await savedProgress()).toEqual({ tokens: 3, toolCalls: 0 }));
    finish.resolve();
    expect(await engine.wait(id)).toMatchObject({ status: 'completed', stages: [{ tokens: 7, attempts: 2 }] });
    const expected = { tokens: 7, toolCalls: 1, lastTool: { name: 'read', ok: true } };
    expect(await savedProgress()).toEqual(expected);
    const reopened = open();
    await reopened.load();
    expect(reopened.runs.get(id)?.stages[0]?.progress).toEqual(expected);
    expect(reopened.runs.get(id)?.stages[0]?.attemptHistory).toEqual([
      { attempt: 1, status: 'stopped', dropped: 4, events: retained },
      { attempt: 2, status: 'completed', dropped: 0, events: [
        { kind: 'input', request: 'approval', state: 'waiting' }, { kind: 'input', request: 'approval', state: 'settled' },
      ] },
    ]);
    expect(workflowResult(reopened.runs.get(id)!).stages[0]?.activityVersion).toBe('2:completed:2');
  } finally { finish.resolve(); }
});

it('keeps recording an in-flight graph worker while scheduling is paused', async () => {
  const finish = deferred();
  const entered = deferred();
  let publish!: (progress: SubagentProgress) => void;
  let activity!: (event: SubagentActivity) => void;
  const { open, context } = await fixture(async <T>(service: string, input: unknown) => {
    if (service !== 'service.agent.spawn') throw Error(`Unexpected service ${service}`);
    publish = (input as { onProgress: typeof publish }).onProgress;
    activity = (input as { onActivity: typeof activity }).onActivity;
    entered.resolve();
    await finish.promise;
    return { output: 'done', tokens: 9 } as T;
  });
  const engine = open();
  try {
    const { id } = await engine.start({ completion: 'none', stages: [{ id: 'check', prompt: 'Check fixtures' }] });
    await entered.promise;
    expect(await engine.control(id, 'pause')).toMatchObject({ status: 'paused', stages: [{ status: 'running' }] });
    const progress = { tokens: 9, toolCalls: 1, lastTool: { name: 'read', ok: true } };
    publish(progress);
    const event = { kind: 'tool', tool: 'read', state: 'completed' } as const;
    activity(event);
    const record = join(context.stateDir!, 'workflows', 'runs', `${id}.json`);
    await vi.waitFor(async () => {
      const saved = JSON.parse(await readFile(record, 'utf8'));
      expect(saved).toMatchObject({ status: 'paused', stages: [{ status: 'running', progress,
        attemptHistory: [{ attempt: 1, status: 'running', events: [event] }] }] });
    });
    finish.resolve();
    expect(await engine.wait(id)).toMatchObject({ status: 'paused', stages: [{ status: 'completed', progress, tokens: 9,
      attemptHistory: [{ attempt: 1, status: 'completed', events: [event], dropped: 0 }] }] });
  } finally { finish.resolve(); }
});

it('keeps the latest four graph attempts and loads journals without history', async () => {
  let dispatches = 0;
  const { open, context } = await fixture(async <T>(service: string, input: unknown) => {
    if (service !== 'service.agent.spawn') throw Error(`Unexpected service ${service}`);
    const { onActivity } = input as { onActivity(value: SubagentActivity): void };
    onActivity({ kind: 'model', step: ++dispatches });
    if (dispatches < 6) throw Error('Fixture failed');
    return { output: 'done', tokens: 7 } as T;
  });
  const engine = open();
  const { id } = await engine.start({ completion: 'none', maxTokensPerStage: 1000, stages: [{ id: 'check', prompt: 'Check fixtures' }] });
  for (let attempt = 1; attempt < 6; attempt++) {
    expect(await engine.wait(id)).toMatchObject({ status: 'failed', stages: [{ attempts: attempt }] });
    await engine.control(id, 'retry', 'check');
  }
  expect(await engine.wait(id)).toMatchObject({ status: 'completed', stages: [{ attempts: 6 }] });
  const expected = [3, 4, 5, 6].map(attempt => ({ attempt, status: attempt === 6 ? 'completed' : 'failed',
    events: [{ kind: 'model', step: attempt }], dropped: 0 }));
  const reopened = open();
  await reopened.load();
  expect(reopened.runs.get(id)?.stages[0]?.attemptHistory).toEqual(expected);
  const file = join(context.stateDir!, 'workflows', 'runs', `${id}.json`);
  const legacy = JSON.parse(await readFile(file, 'utf8'));
  delete legacy.stages[0].attemptHistory;
  await writeFile(file, JSON.stringify(legacy));
  const reader = open();
  await reader.load();
  expect(reader.runs.get(id)).toMatchObject({ status: 'completed', stages: [{ attempts: 6 }] });
  expect(reader.runs.get(id)?.stages[0]).not.toHaveProperty('attemptHistory');
  expect(workflowResult(reader.runs.get(id)!).stages[0]).not.toHaveProperty('activityVersion');
});

it('retries one admitted attempt after cleanup and keeps an operator skip on replay', async () => {
  const firstEntered = deferred();
  const firstAborted = deferred();
  const firstCleanup = deferred();
  const siblingEntered = deferred();
  const nextStage = deferred();
  const calls: string[] = [];
  let siblingSignal: AbortSignal | undefined;
  const waitForAbort = (signal: AbortSignal, notice?: () => void) => new Promise<void>(resolve => {
    const abort = () => { notice?.(); resolve(); };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  const { open } = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service === 'service.workflow.javascript.run') {
      return await runWorkflowJavaScript({ ...input as WorkflowJavaScriptOptions, signal }) as T;
    }
    if (service !== 'service.agent.spawn') throw Error(`Unexpected service ${service}`);
    const { prompt, drainOnAbort, onActivity } = input as {
      prompt: string; drainOnAbort: boolean; onActivity(value: SubagentActivity): void;
    };
    expect(drainOnAbort).toBe(true);
    const first = !calls.includes(prompt);
    calls.push(prompt);
    onActivity({ kind: 'model', step: first ? 1 : 2 });
    if (prompt === 'retry' && first) {
      firstEntered.resolve();
      await waitForAbort(signal!, firstAborted.resolve);
      await firstCleanup.promise;
    } else if (prompt === 'skip') {
      siblingSignal = signal;
      siblingEntered.resolve();
      await waitForAbort(signal!);
    } else if (prompt === 'final' && first) {
      nextStage.resolve();
      await waitForAbort(signal!);
    }
    signal!.throwIfAborted();
    return { output: prompt, tokens: 5 } as T;
  });
  const engine = open();
  try {
    const { id } = await engine.startJavaScript({ completion: 'none', code: `
      const pair = await parallel([
        ({agent}) => agent('retry', {label:'Retry this worker'}),
        ({agent}) => agent('skip', {label:'Skip this worker'}),
      ]);
      return [pair, await agent('final')];` });
    await Promise.all([firstEntered.promise, siblingEntered.promise]);
    const { stages } = engine.runs.get(id)!;
    const retry = stages.find(stage => stage.title === 'Retry this worker')!;
    const skip = stages.find(stage => stage.title === 'Skip this worker')!;
    await engine.controlJavaScriptWorker(id, retry.id, 'retry', 1);
    await firstAborted.promise;
    await expect(engine.controlJavaScriptWorker(id, retry.id, 'skip', 1)).rejects.toThrow('worker attempt');
    expect(calls.filter(prompt => prompt === 'retry')).toHaveLength(1);
    expect(siblingSignal?.aborted).toBe(false);
    firstCleanup.resolve();
    await engine.controlJavaScriptWorker(id, skip.id, 'skip', 1);
    await nextStage.promise;
    expect(await engine.control(id, 'pause')).toMatchObject({ status: 'paused' });
    expect(engine.runs.get(id)?.stages).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: retry.id, status: 'completed', attempts: 2, tokens: 12_005 }),
      expect.objectContaining({ id: skip.id, status: 'skipped', attempts: 1, output: 'null' }),
    ]));
    const histories = (instance: WorkflowEngine) => instance.runs.get(id)?.stages.filter(stage => stage.id === retry.id || stage.id === skip.id)
      .map(stage => [stage.id, stage.attemptHistory]);
    const retained = structuredClone(histories(engine));
    expect(retained).toEqual(expect.arrayContaining([
      [retry.id, [
        { attempt: 1, status: 'retried', events: [{ kind: 'model', step: 1 }], dropped: 0 },
        { attempt: 2, status: 'completed', events: [{ kind: 'model', step: 2 }], dropped: 0 },
      ]],
      [skip.id, [{ attempt: 1, status: 'skipped', events: [{ kind: 'model', step: 1 }], dropped: 0 }]],
    ]));
    await engine.close();
    const reopened = open();
    await reopened.load();
    await reopened.control(id, 'resume');
    expect(await reopened.wait(id)).toMatchObject({
      status: 'completed', javascript: { output: [['retry', null], 'final'], replayed: 2, ran: 1 },
    });
    expect(histories(reopened)).toEqual(retained);
    expect(calls).toEqual(['retry', 'skip', 'retry', 'final', 'final']);
  } finally { firstCleanup.resolve(); }
});

it('records role revisions in issuance order and replays only matching worker policies', async () => {
  const lookingUpRole = deferred();
  const releaseLookup = deferred();
  const calls: string[] = [];
  let revision = 'a'.repeat(64);
  let first = true;
  const { open } = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service === 'service.workflow.javascript.run') {
      return await runWorkflowJavaScript({ ...input as WorkflowJavaScriptOptions, signal }) as T;
    }
    if (service === 'service.agent.type') {
      if (first) {
        first = false;
        lookingUpRole.resolve();
        await releaseLookup.promise;
      }
      return { agentType: 'reviewer', revision, profile: 'review', reasoningEffort: 'low' } as T;
    }
    if (service !== 'service.agent.spawn') throw Error(`Unexpected service ${service}`);
    const { prompt, agentTypeRevision } = input as { prompt: string; agentTypeRevision?: string };
    expect(agentTypeRevision).toBe(prompt === 'typed' ? revision : undefined);
    calls.push(prompt);
    return { output: `${prompt}:${calls.length}`, tokens: 5 } as T;
  });
  const engine = open();
  const code = `return await parallel([({agent}) => agent('typed', {agentType:'reviewer'}), ({agent}) => agent('plain')]);`;
  const revise = async (id: string) => engine.startJavaScript({ code, completion: 'none', resumeFromRunId: id,
    resumeRevision: await engine.reviewJavaScriptSource(id) });
  try {
    const source = await engine.startJavaScript({ code, completion: 'none' });
    await lookingUpRole.promise;
    expect(calls).toEqual([]);
    releaseLookup.resolve();
    expect(await engine.wait(source.id)).toMatchObject({ status: 'completed', javascript: { output: ['typed:1', 'plain:2'] },
      stages: expect.arrayContaining([expect.objectContaining({ agentType: 'reviewer', profile: 'review', reasoningEffort: 'low' })]),
    });
    const reused = await revise(source.id);
    expect(await engine.wait(reused.id)).toMatchObject({ javascript: { output: ['typed:1', 'plain:2'], inherited: 2, ran: 0 } });

    revision = 'b'.repeat(64);
    const changed = await revise(source.id);
    expect(await engine.wait(changed.id)).toMatchObject({ javascript: { output: ['typed:3', 'plain:4'], replayed: 0, ran: 2 } });
    expect(calls).toEqual(['typed', 'plain', 'typed', 'plain']);
  } finally { releaseLookup.resolve(); }
});

it('stops the runtime call itself before any worker was dispatched', async () => {
  const runtimeStarted = deferred();
  const { open, notifications } = await fixture(async (_: string, _input: unknown, signal?: AbortSignal) => {
    return await new Promise((_, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
      runtimeStarted.resolve();
    });
  });
  const engine = open();
  const started = await engine.startJavaScript({ code: 'return 1;', completion: 'wake' });
  await runtimeStarted.promise;
  expect(await engine.control(started.id, 'stop')).toMatchObject({ status: 'stopped', stages: [] });
  expect(notifications).toEqual([{ id: started.id, status: 'stopped', mode: 'notify' }]);
});

it.skipIf(process.platform !== 'linux')('recovers a crashed run and reconciles persisted effects after resume', async () => {
  const calls: string[] = [];
  const { open, context } = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service === 'service.workflow.javascript.run') {
      return await runWorkflowJavaScript({ ...input as WorkflowJavaScriptOptions, signal }) as T;
    }
    if (service !== 'service.agent.spawn') throw Error(`Unexpected service ${service}`);
    const { prompt, onActivity } = input as { prompt: string; onActivity(value: SubagentActivity): void };
    calls.push(prompt);
    onActivity({ kind: 'model', step: 2 });
    return { output: 'after crash', tokens: 2 } as T;
  });
  const engineModule = new URL('../../../plugins/workflows/engine.ts', import.meta.url).href;
  const runtimeModule = new URL('../../../plugins/workflows/js-runtime.ts', import.meta.url).href;
  const script = `
    import { WorkflowEngine } from ${JSON.stringify(engineModule)};
    import { runWorkflowJavaScript } from ${JSON.stringify(runtimeModule)};
    let entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const engine = new WorkflowEngine({ cwd: process.argv[1], stateDir: process.argv[2],
      async request(service, input, signal) {
        if (service === 'service.workflow.javascript.run') return runWorkflowJavaScript({ ...input, signal });
        input.onActivity({ kind: 'model', step: 1 });
        if (input.prompt === 'first') return { output: 'before crash', tokens: 3 };
        entered();
        return new Promise(() => {});
      },
    });
    const { id } = await engine.startJavaScript({ code: "return [await agent('first'), await agent('second')];" });
    await waiting;
    process.stdout.write(id + '\\n');
    await new Promise(resolve => { process.stdin.once('end', resolve); process.stdin.resume(); });
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script, context.cwd, context.stateDir!], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const ended = new Promise<string | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (_code, signal) => resolve(signal));
  });
  const lines = createInterface({ input: child.stdout });
  try {
    const id = (await lines[Symbol.asyncIterator]().next()).value;
    if (typeof id !== 'string') throw Error('The workflow process exited before publishing its run ID');
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    const record = join(context.stateDir!, 'workflows', 'runs', `${id}.json`);
    await vi.waitFor(async () => expect(JSON.parse(await readFile(record, 'utf8')).stages[1]?.attemptHistory).toEqual([
      { attempt: 1, status: 'running', events: [{ kind: 'model', step: 1 }], dropped: 0 },
    ]));
    child.kill('SIGKILL');
    expect(await ended).toBe('SIGKILL');

    const engine = open();
    await engine.load();
    expect(workflowResult(engine.runs.get(id)!)).toMatchObject({
      status: 'paused', tokensCharged: 12_003,
      stages: [{ status: 'completed', activityVersion: '1:completed:1' }, { status: 'pending', activityVersion: '1:stopped:1' }],
    });
    await engine.control(id, 'resume');
    expect(await engine.wait(id)).toMatchObject({
      status: 'completed', tokensCharged: 12_005,
      javascript: { output: ['before crash', 'after crash'], replayed: 1, ran: 1 },
      stages: [{ attemptHistory: [{ attempt: 1, status: 'completed', events: [{ kind: 'model', step: 1 }] }] },
        { attemptHistory: [{ attempt: 1, status: 'stopped', events: [{ kind: 'model', step: 1 }] },
          { attempt: 2, status: 'completed', events: [{ kind: 'model', step: 2 }] }] }],
    });
    expect(calls).toEqual(['second']);
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await ended;
  }
}, 15_000);

it('validates JavaScript before publishing a run journal', async () => {
  const { open, context } = await fixture(async () => { throw Error('No service should run'); });
  const engine = open();
  await expect(engine.startJavaScript({ code: 'return {' })).rejects.toThrow('Invalid workflow JavaScript');
  const names = await readdir(join(context.stateDir!, 'workflows', 'runs')).catch(() => []);
  expect(engine.runs.size).toBe(0);
  expect(names).toEqual([]);
});

it('keeps arguments out of failure reports when guest code throws them', async () => {
  const { open } = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    expect(service).toBe('service.workflow.javascript.run');
    return await runWorkflowJavaScript({ ...input as WorkflowJavaScriptOptions, signal }) as T;
  });
  const engine = open();
  const { id } = await engine.startJavaScript({ code: 'throw new Error(args.secret);', args: { secret: 'private failure detail' } });
  expect(await engine.wait(id)).toMatchObject({ status: 'failed', error: 'JavaScript workflow execution failed.' });
  expect(JSON.stringify(workflowResult(engine.runs.get(id)!))).not.toContain('private failure detail');
});

it('continues only the verified worker prefix when reviewed JavaScript changes', async () => {
  const calls: string[] = [];
  const { open, context } = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service === 'service.workflow.javascript.run') return await runWorkflowJavaScript({ ...input as WorkflowJavaScriptOptions, signal }) as T;
    expect(service).toBe('service.agent.spawn');
    const { prompt } = input as { prompt: string };
    calls.push(prompt);
    return { output: `${prompt}/${calls.length}`, tokens: 7 } as T;
  });
  const original = open();
  const source = await original.startJavaScript({
    title: 'Original', completion: 'none',
    code: "return [await agent('keep'), await agent('old'), await agent('downstream')];",
  });
  await original.wait(source.id);
  const metadata = join(context.stateDir!, 'workflows', 'runs', `${source.id}.json`);
  const before = await readFile(metadata, 'utf8');
  const reopened = open();
  const resumeRevision = await reopened.reviewJavaScriptSource(source.id);
  expect(resumeRevision).toMatch(/^[a-f0-9]{64}$/);
  const revised = await reopened.startJavaScript({
    title: 'Revised', completion: 'none', resumeFromRunId: source.id, resumeRevision,
    code: "return [await agent('keep'), await agent('new'), await agent('downstream')];",
  });
  expect(revised.id).not.toBe(source.id);
  expect(revised).toMatchObject({ resumedFromRunId: source.id, reusedStages: 0, stages: [] });
  expect(revised).not.toHaveProperty('resumeRevision');
  expect(await reopened.wait(revised.id)).toMatchObject({
    status: 'completed', resumedFromRunId: source.id, reusedStages: 1, tokensCharged: 14,
    javascript: { output: ['keep/1', 'new/4', 'downstream/5'], steps: 3, ran: 2, replayed: 1, inherited: 1 },
    stages: [{ status: 'completed', reusedFromRunId: source.id, attempts: 0 }, { attempts: 1 }, { attempts: 1 }],
  });
  expect(reopened.runs.get(revised.id)?.stages[0]).not.toHaveProperty('attemptHistory');
  expect(reopened.runs.get(revised.id)?.stages.slice(1).map(stage => stage.attemptHistory)).toEqual([
    [{ attempt: 1, status: 'completed', events: [], dropped: 0 }],
    [{ attempt: 1, status: 'completed', events: [], dropped: 0 }],
  ]);
  expect(calls).toEqual(['keep', 'old', 'downstream', 'new', 'downstream']);
  expect(await readFile(metadata, 'utf8')).toBe(before);
});

it('reopens the approved dependency sources and invalidates child effects when the dependency changes', async () => {
  const waiting = deferred();
  const calls: string[] = [];
  const { open, context } = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service === 'service.workflow.javascript.run') return await runWorkflowJavaScript({ ...input as WorkflowJavaScriptOptions, signal }) as T;
    expect(service).toBe('service.agent.spawn');
    const { prompt } = input as { prompt: string };
    calls.push(prompt);
    if (prompt === 'child held' && calls.length === 3) {
      return await new Promise<T>((_, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
        waiting.resolve();
      });
    }
    return { output: `${prompt}/${calls.length}`, tokens: 7 } as T;
  });
  const code = `return [await agent('outer before'), await workflow('review', { next: 'child held' }), await agent('outer after')];`;
  const childCode = `/* private dependency source */ return [await agent('child first'), await agent(args.next)];`;
  const dependencies = [{ name: 'review', scope: 'project' as const, code: childCode }];
  const first = open();
  const source = await first.startJavaScript({ code, dependencies, completion: 'none' });
  dependencies[0].code = 'return "edited outside the approved run";';
  await waiting.promise;
  expect(await first.control(source.id, 'pause')).toMatchObject({ status: 'paused' });
  const metadata = join(context.stateDir!, 'workflows', 'runs', `${source.id}.json`);
  expect(JSON.parse(await readFile(metadata, 'utf8')).program.dependencies).toEqual([{ name: 'review', scope: 'project', code: childCode }]);
  expect(JSON.stringify(workflowResult(first.runs.get(source.id)!))).not.toContain('private dependency source');
  await first.close();

  const reopened = open();
  await reopened.control(source.id, 'resume');
  expect(await reopened.wait(source.id)).toMatchObject({
    status: 'completed', javascript: { output: ['outer before/1', ['child first/2', 'child held/4'], 'outer after/5'], replayed: 2, ran: 2 },
  });
  const revision = await reopened.startJavaScript({ code, completion: 'none', resumeFromRunId: source.id,
    resumeRevision: await reopened.reviewJavaScriptSource(source.id),
    dependencies: [{ name: 'review', scope: 'project', code: `${childCode}\n// Newly reviewed source` }],
  });
  expect(await reopened.wait(revision.id)).toMatchObject({
    status: 'completed', javascript: { output: ['outer before/1', ['child first/6', 'child held/7'], 'outer after/8'], inherited: 1, ran: 3 },
  });
  expect(calls).toEqual(['outer before', 'child first', 'child held', 'child held', 'outer after', 'child first', 'child held', 'outer after']);
});

it('keeps the reviewed candidates private and usable after pausing the new run before its first effect', async () => {
  const pending = deferred();
  let holdRevision = false;
  const calls: string[] = [];
  const { open, context } = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service === 'service.workflow.javascript.run') {
      if (holdRevision) {
        holdRevision = false;
        return await new Promise<T>((_, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
          pending.resolve();
        });
      }
      return await runWorkflowJavaScript({ ...input as WorkflowJavaScriptOptions, signal }) as T;
    }
    expect(service).toBe('service.agent.spawn');
    const { prompt } = input as { prompt: string };
    calls.push(prompt);
    return { output: prompt, tokens: 1 } as T;
  });
  const engine = open();
  const source = await engine.startJavaScript({ code: "return await agent('kept');", completion: 'none' });
  await engine.wait(source.id);
  const resumeRevision = await engine.reviewJavaScriptSource(source.id);
  holdRevision = true;
  const revised = await engine.startJavaScript({
    code: "return [await agent('kept'), await agent('added')];", completion: 'none', resumeFromRunId: source.id, resumeRevision,
  });
  await pending.promise;
  expect(await engine.control(revised.id, 'pause')).toMatchObject({ status: 'paused', resumedFromRunId: source.id, reusedStages: 0 });
  await engine.close();
  const sourceEffects = join(context.stateDir!, 'workflows', 'js-run-effects-v1', source.id);
  await rename(sourceEffects, join(context.cwd, 'archived-source-fixture'));

  const restarted = open();
  await restarted.load();
  expect(workflowResult(restarted.runs.get(revised.id)!)).not.toHaveProperty('program');
  await restarted.control(revised.id, 'resume');
  expect(await restarted.wait(revised.id)).toMatchObject({
    status: 'completed', resumedFromRunId: source.id, reusedStages: 1, tokensCharged: 1,
    javascript: { output: ['kept', 'added'], inherited: 1, replayed: 1, ran: 1 },
  });
  expect(calls).toEqual(['kept', 'added']);
});

it('rejects active, stale and wrong-kind sources and rolls back cancelled edited admission', async () => {
  const worker = deferred();
  const busy = deferred();
  const { open, context } = await fixture(async <T>(service: string, input: unknown, signal?: AbortSignal) => {
    if (service === 'service.workflow.javascript.run') return await runWorkflowJavaScript({ ...input as WorkflowJavaScriptOptions, signal }) as T;
    const { prompt } = input as { prompt: string };
    if (prompt === 'hold') await worker.promise;
    if (prompt.startsWith('Busy')) await busy.promise;
    return { output: 'done', tokens: 1 } as T;
  });
  const engine = open();
  const observer = open();
  const input = { code: "return await agent('hold');", completion: 'none' } as const;
  const source = await engine.startJavaScript(input);
  try {
    await expect(engine.reviewJavaScriptSource(source.id)).rejects.toThrow('still active');
    await expect(observer.reviewJavaScriptSource(source.id)).rejects.toThrow(/owned|active/i);
  } finally { worker.resolve(); }
  await engine.wait(source.id);
  await expect(observer.reviewJavaScriptSource(source.id)).rejects.toThrow('changed in another process');
  await observer.refresh();
  const resumeRevision = await observer.reviewJavaScriptSource(source.id);
  const target = { ...input, resumeFromRunId: source.id, resumeRevision };
  const state = join(context.stateDir!, 'workflows');
  const metadata = join(state, 'runs', `${source.id}.json`);
  const record = JSON.parse(await readFile(metadata, 'utf8'));
  await writeFile(metadata, JSON.stringify({ ...record, title: 'Updated since review' }, null, 2));
  await observer.refresh();
  await expect(observer.startJavaScript(target)).rejects.toThrow('changed after review');
  await expect(observer.startJavaScript({ ...target, resumeRevision: undefined })).rejects.toThrow('Review the source workflow');

  const abort = new AbortController();
  const busyRuns = await Promise.all([1, 2, 3].map(worker => observer.start({ completion: 'none', stages: [{ id: 'busy', prompt: `Busy ${worker}` }] })));
  const published = deferred();
  const finishWrite = deferred();
  metadataWrite.afterWrite = async file => {
    if (file === metadata || busyRuns.some(run => file.endsWith(`${run.id}.json`))) return;
    published.resolve();
    await finishWrite.promise;
  };
  const provisional = observer.startJavaScript({ ...target, resumeRevision: await observer.reviewJavaScriptSource(source.id) }, undefined, abort.signal);
  const before = [source.id, ...busyRuns.map(run => run.id)];
  try {
    await Promise.race([published.promise, provisional.then(() => { throw Error('The revised run was published unexpectedly'); })]);
    expect([...observer.runs.keys()].sort()).toEqual(before.slice().sort());
    await expect(observer.start({ completion: 'none', stages: [{ id: 'extra', prompt: 'Extra' }] })).rejects.toThrow('At most four');
    abort.abort(Error('Edited admission cancelled'));
  } finally {
    metadataWrite.afterWrite = undefined;
    finishWrite.resolve();
    busy.resolve();
  }
  await expect(provisional).rejects.toThrow('Edited admission cancelled');
  await Promise.all(busyRuns.map(run => observer.wait(run.id)));
  expect((await readdir(join(state, 'runs'))).sort()).toEqual(before.map(id => `${id}.json`).sort());
  expect([...observer.runs.keys()].sort()).toEqual(before.sort());

  const graph = await observer.start({ completion: 'none', stages: [{ id: 'graph', prompt: 'Graph worker' }] });
  await observer.wait(graph.id);
  await expect(observer.reviewJavaScriptSource(graph.id)).rejects.toThrow('not a JavaScript run');
});
