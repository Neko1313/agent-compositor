import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { WorkflowWorkerAttempt } from '@agent-compositor/events';
import {
  createWorkflowHttpHandler, WorkflowWebError, type WorkflowWebAccess, type WorkflowWebRunSource,
} from '../../../plugins/workflows/web.js';
import { WorkflowEngine, type Run } from '../../../plugins/workflows/engine.js';
import { runWorkflowJavaScript, type WorkflowJavaScriptOptions } from '../../../plugins/workflows/js-runtime.js';
import { workflowWebCapability } from '../../../plugins/workflows/web-host.js';
import {
  listWorkflowTemplates, readWorkflowTemplate, saveWorkflowJavaScriptTemplate, saveWorkflowTemplate, templateInvocationPlan,
} from '../../../plugins/workflows/saved.js';

const base = 'http://localhost/workflows';
const id = 'bbbbbbbb-1111-2222-3333-bbbbbbbbbbbb';
const get = (path = '') => new Request(base + path);
const post = (path: string, data?: object) => new Request(base + path, {
  method: 'POST',
  ...(data && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }),
});

async function expectProblem(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ code, error: expect.any(String) });
}

it('publishes actual journal progress and bounds control to the selected workflow and stage', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-http-lifecycle-'));
  let release!: () => void;
  let firstStarted!: () => void;
  const active = new Promise<void>(resolve => { firstStarted = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let failSecond = true;
  const engine = new WorkflowEngine({
    cwd,
    async request<T>(_service: string, payload: unknown) {
      const { prompt } = payload as { prompt: string };
      if (prompt.startsWith('First private prompt')) {
        firstStarted();
        await gate;
      } else if (failSecond) {
        failSecond = false;
        throw Error('Synthetic stage failure');
      }
      return { output: 'Observed output', tokens: 1 } as T;
    },
  });
  const access: WorkflowWebAccess = {
    list: () => [...engine.runs.values()].map(run => ({
      ...run,
      completed: run.stages.filter(stage => stage.status === 'completed').length,
      total: run.stages.length,
    })),
    status: runId => {
      const run = engine.runs.get(runId);
      return run && { ...run, canSaveTemplate: true };
    },
    async control(operation) {
      if (!engine.runs.has(operation.id)) return;
      try {
        return await engine.control(operation.id, operation.action,
          operation.action === 'retry' ? operation.stageId : undefined);
      } catch {
        throw new WorkflowWebError('conflict');
      }
    },
  };
  const handle = createWorkflowHttpHandler({ resolveWorkflow: () => access });
  try {
    expect(await (await handle(get())).json()).toEqual({ runs: [] });
    const run = await engine.start({
      title: 'Real graph', concurrency: 1, completion: 'none',
      stages: [
        { id: 'inspect', prompt: 'First private prompt', title: 'Inspect', phase: 'Evidence' },
        { id: 'verify', prompt: 'Second private prompt', phase: 'Verify', dependsOn: ['inspect'] },
      ],
    });
    await active;
    const path = '/' + run.id;
    const listed = await handle(get());
    expect(listed.status).toBe(200);
    expect(listed.headers.get('cache-control')).toBe('no-store');
    expect(await listed.json()).toEqual({
      runs: [{ id: run.id, title: 'Real graph', status: 'running', completed: 0, total: 2 }],
    });
    const current = await (await handle(get(path))).json();
    expect(current.run).toMatchObject({
      id: run.id, status: 'running', completed: 0, total: 2, maxTokensTotal: 120000, tokensCharged: 0, canSaveTemplate: false,
      createdAt: expect.any(String), updatedAt: expect.any(String),
      stages: [
        { id: 'inspect', title: 'Inspect', phase: 'Evidence', status: 'running', attempts: 1, dependsOn: [], startedAt: expect.any(String) },
        { id: 'verify', phase: 'Verify', status: 'pending', attempts: 0, dependsOn: ['inspect'] },
      ],
    });
    expect(JSON.stringify(current)).not.toMatch(/initialPlan|agentId|private prompt/);

    const paused = await handle(post(path + '/pause'));
    expect(paused.status).toBe(200);
    expect((await paused.json()).run.status).toBe('paused');
    release();
    await engine.wait(run.id);

    const resumed = await handle(post(path + '/resume'));
    expect(resumed.status).toBe(200);
    expect((await resumed.json()).run.status).toBe('running');
    await engine.wait(run.id);
    const failed = await (await handle(get(path))).json();
    expect(failed.run).toMatchObject({
      status: 'failed', completed: 1,
      stages: [
        { id: 'inspect', status: 'completed', output: 'Observed output', tokens: 1, finishedAt: expect.any(String) },
        { id: 'verify', status: 'failed', error: 'The stage encountered a problem.' },
      ],
    });
    expect(JSON.stringify(failed)).not.toContain('Synthetic stage failure');
    await expectProblem(await handle(post(path + '/resume')), 409, 'conflict');

    const retry = await handle(post(path + '/retry', { stageId: 'verify' }));
    expect(retry.status).toBe(200);
    await engine.wait(run.id);
    expect((await (await handle(get(path))).json()).run).toMatchObject({
      status: 'completed', completed: 2, stages: [{ attempts: 1 }, { id: 'verify', attempts: 2, output: 'Observed output' }],
    });
    const stopped = await handle(post(path + '/stop'));
    expect(stopped.status).toBe(200);
    expect((await stopped.json()).run.status).toBe('stopped');
  } finally {
    release();
    await engine.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('enumerates scoped template names and delegates start and save with validated arguments', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-http-template-'));
  const paths = { home: join(cwd, 'home'), project: join(cwd, 'project') };
  const engine = new WorkflowEngine({
    cwd,
    async request<T>() { return { output: 'Observed result', tokens: 1 } as T; },
  });
  try {
    await mkdir(paths.home);
    await mkdir(paths.project);
    const plan = { title: 'Release review', completion: 'none' as const, stages: [{ id: 'check', prompt: 'Check the release' }] };
    const file = await saveWorkflowTemplate(paths, 'project', 'release-review', plan);
    await saveWorkflowTemplate(paths, 'user', 'personal-review', plan);
    await symlink(file, join(paths.project, '.agent-compositor', 'workflow-templates', 'outside.json'));
    const access: WorkflowWebAccess = {
      list: () => [],
      status: runId => engine.runs.get(runId),
      control: () => undefined,
      async listTemplates() {
        const graphs = await listWorkflowTemplates(paths);
        const script = { name: 'release-review', scope: 'project', kind: 'javascript', code: 'return "private";' } as const;
        return [...graphs, script];
      },
      async startTemplate({ scope, name, input }, signal) {
        const source = await readWorkflowTemplate(paths, scope, name);
        return source && { ...await engine.start(templateInvocationPlan(source, input), undefined, signal), canSaveTemplate: true };
      },
      async saveTemplate({ id: runId, scope, name }, signal) {
        const original = engine.runs.get(runId)?.initialPlan;
        if (!original) return;
        try {
          await saveWorkflowTemplate(paths, scope, name, original, signal);
          return { name, scope };
        } catch {
          throw new WorkflowWebError('conflict');
        }
      },
    };
    const handle = createWorkflowHttpHandler({ resolveWorkflow: () => access });
    const templates = await handle(get('/templates'));
    expect(templates.status).toBe(200);
    expect(await templates.json()).toEqual({ templates: [
      { name: 'release-review', scope: 'project' }, { name: 'personal-review', scope: 'user' },
      { name: 'release-review', scope: 'project', kind: 'javascript' },
    ] });
    await expectProblem(await handle(post('/templates/release-review/start', {
      scope: 'project', kind: 'javascript', code: 'return 1;',
    })), 400, 'invalid_request');
    const started = await handle(post('/templates/release-review/start', { scope: 'project', input: 'Check version 2' }));
    expect(started.status).toBe(201);
    const { run } = await started.json() as { run: Run & { canSaveTemplate?: boolean } };
    expect(run.title).toBe('Release review');
    expect(run.canSaveTemplate).toBe(true);
    await engine.wait(run.id);
    const save = await handle(post('/' + run.id + '/save-template', { scope: 'user', name: 'saved-review' }));
    expect(save.status).toBe(201);
    expect(await save.json()).toEqual({ template: { name: 'saved-review', scope: 'user' } });
    expect(await readWorkflowTemplate(paths, 'user', 'saved-review')).toMatchObject({
      stages: [{ prompt: expect.stringContaining('Check version 2') }],
    });
    await expectProblem(await handle(post('/' + run.id + '/save-template', { scope: 'user', name: 'saved-review' })), 409, 'conflict');
    await expectProblem(await handle(post('/templates/not-here/start', { scope: 'project' })), 404, 'not_found');
  } finally {
    await engine.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('saves the authorized JavaScript run snapshot as a scoped template without returning or accepting source', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-http-save-script-'));
  const paths = { home: join(cwd, 'home'), project: cwd };
  const engine = new WorkflowEngine({
    cwd,
    async request<T>(service: string, input: unknown, signal?: AbortSignal) {
      if (service !== 'service.workflow.javascript.run') throw Error(`Unexpected service ${service}`);
      return await runWorkflowJavaScript({ ...input as WorkflowJavaScriptOptions, signal }) as T;
    },
  });
  const bearer = `Bearer ${randomUUID()}`;
  const owner = { control: async () => ({ value: undefined, faults: [] }) };
  const resolveOwner = vi.fn((request: Request) => request.headers.get('authorization') === bearer ? owner
    : Response.json({ code: 'login', error: 'Login required.' }, { status: 401 }));
  const lifetime = new AbortController();
  let namedOnly = false;
  const handle = workflowWebCapability(engine, 'thread', lifetime.signal, paths, undefined, () => namedOnly)
    .bind({ resolveOwner }).http;
  const authorized = (request: Request) => {
    request.headers.set('authorization', bearer);
    return request;
  };
  const source = '// exact approved source ✓\nreturn args.private === undefined;\n';
  try {
    await mkdir(paths.home);
    await expectProblem(await handle(get('/templates')), 401, 'login');
    const empty = await handle(authorized(get('/templates')));
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ templates: [] });
    const run = await engine.startJavaScript({ code: source, args: { private: 'invocation-only' }, completion: 'none' });
    await engine.wait(run.id);
    const runPath = `/${run.id}`;
    const savePath = `${runPath}/save-template`;
    const body = { name: 'saved-script', scope: 'user' };
    const destination = join(paths.home, 'workflow-templates', 'saved-script.js');

    await expectProblem(await handle(post(savePath, body)), 401, 'login');
    await expect(readFile(destination)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const invalid of [{ ...body, code: 'return "replacement";' }, { scope: 'user' }, { ...body, scope: 'other' }]) {
      await expectProblem(await handle(authorized(post(savePath, invalid))), 400, 'invalid_request');
    }
    await expectProblem(await handle(authorized(post('/not-a-run/save-template', body))), 400, 'invalid_request');
    await expectProblem(await handle(authorized(post(`/${id}/save-template`, body))), 404, 'not_found');
    const detail = await (await handle(authorized(get(runPath)))).json();
    expect(detail.run).toMatchObject({ kind: 'javascript', status: 'completed', canSaveTemplate: true, canRevise: true });
    expect(JSON.stringify(detail)).not.toMatch(/program|exact approved source|invocation-only/);
    namedOnly = true;
    const limited = await handle(authorized(get(runPath)));
    expect(limited.status).toBe(200);
    const limitedDetail = await limited.json();
    expect(limitedDetail.run).toMatchObject({ kind: 'javascript', status: 'completed', canSaveTemplate: true });
    expect(limitedDetail.run).not.toHaveProperty('canRevise');

    const saved = await handle(authorized(post(savePath, body)));
    expect(saved.status).toBe(201);
    expect(saved.headers.get('cache-control')).toBe('no-store');
    expect(await saved.json()).toEqual({ template: { ...body, kind: 'javascript' } });
    expect(await readFile(destination)).toEqual(Buffer.from(source));
    await expectProblem(await handle(authorized(post(savePath, body))), 409, 'conflict');
    expect(await readFile(destination)).toEqual(Buffer.from(source));
    await saveWorkflowJavaScriptTemplate(paths, 'project', body.name, `
      export const meta = { name: 'internal-name', title: 'Review changes',
        description: 'Inspect changed files <as text>', whenToUse: 'Before shipping',
        phases: [{ title: 'Private phase' }] };
      return 'PRIVATE_SCRIPT_BODY';`);
    const catalog = await handle(authorized(get('/templates')));
    expect(catalog.status).toBe(200);
    expect(catalog.headers.get('cache-control')).toBe('no-store');
    expect(await catalog.json()).toEqual({ templates: [
      { ...body, scope: 'project', kind: 'javascript', title: 'Review changes',
        description: 'Inspect changed files <as text>', whenToUse: 'Before shipping' },
      { ...body, kind: 'javascript' },
    ] });
  } finally {
    lifetime.abort();
    await engine.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('validates methods and strict bounded bodies and authorizes every dispatch', async () => {
  const access: WorkflowWebAccess = {
    list: () => [], status: () => undefined, control: () => { throw Error('/private/policy/backend'); },
  };
  const resolveWorkflow = vi.fn((request: Request) => request.headers.has('x-deny')
    ? Response.json({ code: 'login', error: 'Login required.' }, { status: 401 }) : access);
  const handle = createWorkflowHttpHandler({ resolveWorkflow });

  const wrongMethod = await handle(post('/' + id));
  expect(wrongMethod.headers.get('allow')).toBe('GET');
  await expectProblem(wrongMethod, 405, 'method_not_allowed');
  await expectProblem(await handle(get('/outside/../not-a-run')), 400, 'invalid_request');
  await expectProblem(await handle(get('?filter=all')), 400, 'invalid_request');
  await expectProblem(await handle(post('/' + id + '/retry', { stageId: 'ok', id })), 400, 'invalid_request');
  await expectProblem(await handle(post('/' + id + '/retry')), 415, 'unsupported_media_type');
  await expectProblem(await handle(post('/' + id + '/pause', {})), 400, 'invalid_request');
  await expectProblem(await handle(post('/templates/release-review/start', { scope: 'account' })), 400, 'invalid_request');
  await expectProblem(await handle(post('/templates/release-review/start', { scope: 'project', input: '😀'.repeat(5000) })), 413, 'body_too_large');
  await expectProblem(await handle(post('/templates/%2Fetc/start', { scope: 'project' })), 400, 'invalid_request');
  const aborted = AbortSignal.abort(Error('caller-specific reason'));
  await expectProblem(await handle(new Request(base, { signal: aborted })), 408, 'request_aborted');
  expect(resolveWorkflow).not.toHaveBeenCalled();

  await expectProblem(await handle(new Request(base, { headers: { 'x-deny': '1' } })), 401, 'login');
  await expectProblem(await handle(get('/' + id)), 404, 'not_found');
  await expectProblem(await handle(get('/templates')), 503, 'unavailable');
  const failed = await handle(post('/' + id + '/retry', { stageId: 'verify' }));
  expect(failed.status).toBe(500);
  expect(await failed.json()).toEqual({ code: 'internal_error', error: 'Unable to complete the workflow request.' });
  expect(resolveWorkflow.mock.calls).toHaveLength(4);
});

it('cancels a stalled request body before the host sees the operation', async () => {
  const resolveWorkflow = vi.fn();
  const handle = createWorkflowHttpHandler({ resolveWorkflow });
  const controller = new AbortController();
  const cancelled = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel: cancelled });
  const request = new Request(base + '/' + id + '/retry', {
    method: 'POST', body, signal: controller.signal, headers: { 'content-type': 'application/json' },
    duplex: 'half',
  } as RequestInit);
  const response = handle(request);
  controller.abort();
  await expectProblem(await response, 408, 'request_aborted');
  expect(cancelled).toHaveBeenCalledOnce();
  expect(resolveWorkflow).not.toHaveBeenCalled();
});

const workerId = 'js-1234abcd';
const workerPath = `/${id}/workers/${workerId}`;

function workerControlFixture() {
  const run: WorkflowWebRunSource = {
    id, title: 'Active JavaScript workflow', kind: 'javascript', status: 'running', canControlWorkers: true,
    stages: [{ id: workerId, title: 'Worker', prompt: 'Private worker prompt', status: 'running', attempts: 2, canRetry: true }],
    maxTokensTotal: 1_000, tokensCharged: 5, createdAt: '2026-01-01', updatedAt: '2026-01-01',
  };
  const status = vi.fn<WorkflowWebAccess['status']>(() => run);
  const control = vi.fn<WorkflowWebAccess['control']>();
  const controlWorker = vi.fn<NonNullable<WorkflowWebAccess['controlWorker']>>(operation => {
    if (operation.attempt !== 2) throw new WorkflowWebError('conflict');
    const workerAction = operation.action === 'retryWorker' ? 'retry' : 'skip';
    return { ...run, stages: [{ ...run.stages[0], workerAction, canRetry: false }] };
  });
  const access: WorkflowWebAccess = { list: () => [], status, control, controlWorker };
  const resolveWorkflow = vi.fn((request: Request) => {
    if (request.headers.get('authorization') !== 'Bearer fixture-owner') {
      return Response.json({ code: 'login_required', error: 'Login required.' }, { status: 401 });
    }
    return access;
  });
  const handle = createWorkflowHttpHandler({ resolveWorkflow });
  const send = (path: string, input: object, authorized = true) => {
    const request = post(path, input);
    if (authorized) request.headers.set('authorization', 'Bearer fixture-owner');
    return handle(request);
  };
  return { run, access, status, control, controlWorker, resolveWorkflow, handle, send };
}

it('reads attempt history on demand with the exact authorized worker scope', async () => {
  const f = workerControlFixture();
  const history = [
    { attempt: 1, status: 'retried', events: [{ kind: 'input', request: 'question', state: 'waiting' }], dropped: 0 },
    { attempt: 2, status: 'running', events: [{ kind: 'model', step: 1 }], dropped: 0 },
  ] satisfies WorkflowWorkerAttempt[];
  f.run.stages[0]!.attemptHistory = history;
  f.run.stages[0]!.activityVersion = '2:running:1';
  const workerActivity = vi.fn<NonNullable<WorkflowWebAccess['workerActivity']>>(({ id: target, stageId }) =>
    target === id && stageId === workerId ? history : undefined);
  f.access.workerActivity = workerActivity;
  const authorized = (path: string) => {
    const request = get(path);
    request.headers.set('authorization', 'Bearer fixture-owner');
    return request;
  };
  const path = `${workerPath}/activity`;
  await expectProblem(await f.handle(get(path)), 401, 'login_required');
  expect(workerActivity).not.toHaveBeenCalled();
  const response = await f.handle(authorized(path));
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ attempts: history });
  expect(f.resolveWorkflow).toHaveBeenLastCalledWith(expect.any(Request), { action: 'workerActivity', id, stageId: workerId });
  expect(workerActivity).toHaveBeenCalledWith({ id, stageId: workerId }, expect.any(AbortSignal));
  const status = await (await f.handle(authorized(`/${id}`))).json();
  expect(status.run.stages[0].activityVersion).toBe('2:running:1');
  expect(status.run.stages[0]).not.toHaveProperty('attemptHistory');
  await expectProblem(await f.handle(authorized(`/${id}/workers/other-worker/activity`)), 404, 'not_found');
  workerActivity.mockReturnValueOnce([]);
  expect(await (await f.handle(authorized(path))).json()).toEqual({ attempts: [] });
  workerActivity.mockReturnValueOnce([{ ...history[0], events: [{ kind: 'tool', tool: 'read', state: 'completed', output: 'Private output' }] }] as never);
  await expectProblem(await f.handle(authorized(path)), 503, 'unavailable');
  f.access.workerActivity = undefined;
  await expectProblem(await f.handle(authorized(path)), 503, 'unavailable');
});

it('validates worker history routes before handing them to the host', async () => {
  const f = workerControlFixture();
  const response = await f.handle(post(`${workerPath}/activity`, {}));
  await expectProblem(response, 405, 'method_not_allowed');
  expect(response.headers.get('allow')).toBe('GET');
  await expectProblem(await f.handle(get(`${workerPath}/activity?attempt=1`)), 400, 'invalid_request');
  await expectProblem(await f.handle(get(`/${id}/workers/%20/activity`)), 400, 'invalid_request');
  expect(f.resolveWorkflow).not.toHaveBeenCalled();
});

it('authorizes worker commands by run, worker, and attempt, and projects the updated worker', async () => {
  const f = workerControlFixture();
  const denied = await f.send(`${workerPath}/retry`, { attempt: 2 }, false);
  await expectProblem(denied, 401, 'login_required');
  expect(f.status).not.toHaveBeenCalled();
  expect(f.controlWorker).not.toHaveBeenCalled();

  for (const [command, action] of [['retry', 'retryWorker'], ['skip', 'skipWorker']] as const) {
    const operation = { action, id, stageId: workerId, attempt: 2 };
    const response = await f.send(`${workerPath}/${command}`, { attempt: 2 });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect(body).toMatchObject({ run: { id, canControlWorkers: true, stages: [
      { id: workerId, status: 'running', attempts: 2, workerAction: command, canRetry: false },
    ] } });
    expect(body.run.stages[0]).not.toHaveProperty('prompt');
    expect(f.resolveWorkflow).toHaveBeenLastCalledWith(expect.any(Request), operation);
    expect(f.controlWorker).toHaveBeenLastCalledWith(operation, expect.any(AbortSignal));
  }
  expect(f.control).not.toHaveBeenCalled();
  for (const attempt of [1, 128]) {
    await expectProblem(await f.send(`${workerPath}/skip`, { attempt }), 409, 'conflict');
    expect(f.controlWorker).toHaveBeenLastCalledWith({ action: 'skipWorker', id, stageId: workerId, attempt }, expect.any(AbortSignal));
  }
});

it('rejects unbound, invisible, and ineligible worker controls before dispatch', async () => {
  const f = workerControlFixture();
  f.status.mockReturnValueOnce(undefined);
  await expectProblem(await f.send(`${workerPath}/retry`, { attempt: 2 }), 404, 'not_found');
  for (const run of [
    { ...f.run, kind: undefined },
    { ...f.run, status: 'paused' as const },
    { ...f.run, canControl: false },
    { ...f.run, canControlWorkers: false },
  ]) {
    f.status.mockReturnValueOnce(run);
    await expectProblem(await f.send(`${workerPath}/retry`, { attempt: 2 }), 409, 'conflict');
  }
  f.access.controlWorker = undefined;
  await expectProblem(await f.send(`${workerPath}/retry`, { attempt: 2 }), 503, 'unavailable');
  expect(f.controlWorker).not.toHaveBeenCalled();

  const request = get(`/${id}`);
  request.headers.set('authorization', 'Bearer fixture-owner');
  const body = await (await f.handle(request)).json();
  expect(body.run).not.toHaveProperty('canControlWorkers');
  expect(body.run.stages[0]).not.toHaveProperty('canRetry');
});

it('strictly validates worker IDs, paths, methods and attempt bounds before authorizing', async () => {
  const f = workerControlFixture();
  const route = `${workerPath}/retry`;
  const method = await f.handle(get(route));
  await expectProblem(method, 405, 'method_not_allowed');
  expect(method.headers.get('allow')).toBe('POST');
  await expectProblem(await f.handle(post(route)), 415, 'unsupported_media_type');
  for (const input of [{}, { attempt: 0 }, { attempt: 129 }, { attempt: 1.5 }, { attempt: '2' }, { attempt: 2, extra: true }]) {
    await expectProblem(await f.send(route, input), 400, 'invalid_request');
  }
  await expectProblem(await f.send(`/${id}/workers/%6A/retry`, { attempt: 2 }), 400, 'invalid_request');
  await expectProblem(await f.send(`${workerPath}/stop`, { attempt: 2 }), 404, 'not_found');
  await expectProblem(await f.send(`${route}/extra`, { attempt: 2 }), 404, 'not_found');
  expect(f.resolveWorkflow).not.toHaveBeenCalled();
  expect(f.controlWorker).not.toHaveBeenCalled();
});
