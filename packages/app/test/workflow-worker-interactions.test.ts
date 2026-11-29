import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectStorage } from '@agent-compositor/config';
import { AgentCore, createAgentAgUiHandler, createAgentWebInteractions, type ModelProvider } from '@agent-compositor/core';
import type { ToolSpec } from '@agent-compositor/tools';
import { expect, it, vi } from 'vitest';
import workflowHooks, { dispose, type WorkflowWebCapability } from '../../../plugins/workflows/hooks.js';
import { WorkflowEngine } from '../../../plugins/workflows/engine.js';
import { workflowRunTool } from '../../../plugins/workflows/tools.js';

const approvalDocument = 'Confirm the detached action. 🧪\n'.repeat(350);
const workerProgram = `return {results: await parallel([
  ({agent}) => agent('WORKER_QUESTION'),
  ({agent}) => agent('WORKER_APPROVAL')
])};`;

function request(path: string, principal: string, body?: unknown, method = 'POST') {
  return new Request('http://loopback.test' + path, {
    method, headers: { 'content-type': 'application/json', 'x-fixture-principal': principal },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function frames(text: string) {
  return text.split('\n\n').filter(Boolean).map(frame => JSON.parse(frame.slice('data: '.length)));
}

it('owns detached worker requests after chat, separates principals, and revokes the attempt on pause', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-worker-interactions-'));
  const storage = new ProjectStorage(cwd, { AGENT_HOME: join(cwd, 'home') });
  await storage.init();
  let releaseWorkers!: () => void;
  let releaseMain!: () => void;
  const waitForParent = new Promise<void>(resolve => { releaseWorkers = resolve; });
  const waitForMain = new Promise<void>(resolve => { releaseMain = resolve; });
  const executed: string[] = [];
  let unrelatedTurnStarted = false;
  const writeMarker: ToolSpec = {
    name: 'write_review_marker', description: 'Record the approved review in the fixture.',
    parameters: { type: 'object' }, describe: () => ({ tool: 'write_review_marker' }),
    async execute() { executed.push('recorded'); return { ok: true, data: 'Record saved.' }; },
  };
  const provider: ModelProvider = {
    name: 'worker-input-fixture',
    async *complete({ messages }) {
      const user = messages.filter(message => message.role === 'user').at(-1)?.content.split('\n', 1)[0];
      const last = messages.at(-1);
      if ((user === 'launch workers' || user === 'launch graph') && last?.role === 'user') {
        const specification = user === 'launch graph' ? {
          stages: [{ id: 'question', prompt: 'WORKER_QUESTION' }, { id: 'approval', prompt: 'WORKER_APPROVAL' }],
        } : { language: 'javascript', code: workerProgram };
        yield { type: 'tool_call', id: 'workflow', name: 'workflow_run', args: {
          action: 'start', completion: 'none', ...specification,
        } };
        yield { type: 'finish', reason: 'tool_calls' };
        return;
      }
      if ((user === 'WORKER_QUESTION' || user === 'WORKER_APPROVAL') && last?.role === 'user') {
        await waitForParent;
        if (user === 'WORKER_QUESTION') yield { type: 'tool_call', id: 'question', name: 'ask_questions', args: {
          questions: [{ id: 'scope', question: 'Choose a scope', options: ['One', 'Two'] }],
        } };
        else yield { type: 'tool_call', id: 'approval', name: writeMarker.name, args: {} };
        yield { type: 'finish', reason: 'tool_calls' };
        return;
      }
      let text = 'Worker workflow started.';
      if (user === 'WORKER_QUESTION') text = 'Scope: ' + JSON.parse(last?.content ?? '{}').answers[0].selected[0];
      if (user === 'WORKER_APPROVAL') text = 'Record passed.';
      if (user === 'hold Main') {
        unrelatedTurnStarted = true;
        await waitForMain;
        text = 'Main finished.';
      }
      yield { type: 'text_delta', text };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  const interactions = createAgentWebInteractions({ previewApproval: approval =>
    approval.tool === writeMarker.name ? { preview: 'Review the record', document: approvalDocument } : 'Review workflow start',
  });
  const core = new AgentCore({
    cwd, provider, storage, tools: [workflowRunTool, writeMarker], controlTools: ['ask_questions'],
    plugins: [{ manifest: { name: 'workflows', version: '1.0.0', trust: 'trusted' }, hooks: workflowHooks }],
    rules: [{ tool: 'workflow_run', decision: 'ask', readOnly: false }, { tool: writeMarker.name, decision: 'ask' }],
    ...interactions.callbacks,
  });
  const principal = (input: Request) => input.headers.get('x-fixture-principal')!;
  const chat = createAgentAgUiHandler({ resolveCore: () => core, interactions, interruptMode: 'resume',
    resolveApprovalOwner: principal });
  async function service<T>(args: unknown): Promise<T> {
    const result = await core.host.emit('service.workflow.run', args);
    const payload = result.value as { value?: T; deny?: string };
    if (payload.deny) throw Error(payload.deny);
    return payload.value!;
  }
  const a = 'viewer-a';
  const b = 'viewer-b';
  let cancelState: (() => Promise<void>) | undefined;
  try {
    await core.start();
    const threadId = core.sessionId;
    const route = await core.host.emit('service.workflow.web', {});
    expect(route.faults).toEqual([]);
    const capability = (route.value as { value: WorkflowWebCapability }).value;
    const host: Parameters<WorkflowWebCapability['bind']>[0] = { resolveOwner: input => {
      const owner = principal(input);
      if (!owner) return Response.json({ code: 'login_required', error: 'Login required.' }, { status: 401 });
      const expireOwner = input.headers.has('x-fixture-expire-owner');
      let ownerChecks = 0;
      return {
        control: (operation, signal) => core.withBackgroundHumanOwner(interactions.backgroundOwner(core, owner),
          () => core.host.emit('service.workflow.run', operation, signal)),
        startTemplate: (plan, signal) => core.withBackgroundHumanOwner(interactions.backgroundOwner(core, owner),
          () => core.invokeUserTool('workflow_run', { ...plan, action: 'start' }, { signal })),
        interactions: {
          list: id => expireOwner && ownerChecks++ > 0 ? undefined : interactions.backgroundInteractions(core, owner, id),
          answer: (id, requestId, answer) => interactions.respondToBackgroundInteraction(core, owner, id, requestId, answer),
          document: (id, requestId) => interactions.backgroundApprovalDocument(core, owner, id, requestId),
          subscribe: (id, listener) => interactions.subscribeBackgroundInteractions(core, owner, id, listener),
        },
      };
    } };
    const { active, http: workflows, agUi: workflowState } = capability.bind(host);
    expect(active()).toBe(true);
    const unauthenticated = await workflows(new Request('http://loopback.test/workflows'));
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toEqual({ code: 'login_required', error: 'Login required.' });
    const wrongThread = await workflowState(request('/ag-ui/workflows', a, {
      threadId: 'wrong-thread', runId: 'view-wrong', messages: [],
    }));
    expect(wrongThread.status).toBe(404);
    expect(await wrongThread.json()).toEqual({ code: 'thread_not_found', error: expect.any(String) });
    const start = (runId: string, content: string) => ({ threadId, runId,
      messages: [{ id: runId, role: 'user', content }] });
    const launch = async (runId: string, content = 'launch workers') => {
      const pending = frames(await (await chat(request('/ag-ui', a, start(runId, content)))).text()).at(-1);
      expect(pending?.outcome?.type).toBe('interrupt');
      const { id: interruptId } = pending.outcome.interrupts[0];
      const resumed = await chat(request('/ag-ui', a, { threadId, runId: `${runId}-approved`, messages: [],
        resume: [{ interruptId, status: 'resolved', payload: true }] }));
      expect(frames(await resumed.text()).at(-1)).toMatchObject({ type: 'RUN_FINISHED', result: { text: 'Worker workflow started.' } });
      const runs = await service<{ id: string }[]>({ action: 'list' });
      return runs.at(-1)!.id;
    };
    const id = await launch('launch-first');
    releaseWorkers();
    const pendingFor = async (runId: string, owner: string) => {
      let entries: { requestId: string; agentId?: string; request: { kind: string } }[] = [];
      await vi.waitFor(async () => {
        const result = await workflows(request(`/workflows/${runId}/interactions`, owner, undefined, 'GET'));
        expect(result.status).toBe(200);
        ({ interactions: entries } = await result.json());
        expect(entries).toHaveLength(2);
      }, { timeout: 3_000 });
      expect(new Set(entries.map(entry => entry.agentId)).size).toBe(2);
      return {
        question: entries.find(entry => entry.request.kind === 'questions')!.requestId,
        approval: entries.find(entry => entry.request.kind === 'approval')!.requestId,
      };
    };
    const first = await pendingFor(id, a);
    const response = await workflowState(request('/ag-ui/workflows', a, {
      threadId, runId: 'view-live', messages: [], forwardedProps: { compositor: { workflowId: id } },
    }));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    cancelState = () => reader.cancel();
    await reader.read();
    const snapshot = await reader.read();
    const live = frames(new TextDecoder().decode(snapshot.value))[0];
    expect(live).toMatchObject({
      type: 'STATE_SNAPSHOT', snapshot: { run: { id, canInteract: true, canControlWorkers: true },
        interactions: expect.arrayContaining([{ agentId: expect.any(String), requestId: first.approval,
          request: expect.objectContaining({ kind: 'approval' }), agentLabel: expect.any(String) }]) },
    });
    const stage = live.snapshot.run.stages[0];
    const expiredOwner = request(`/workflows/${id}/workers/${stage.id}/skip`, a, { attempt: stage.attempts });
    expiredOwner.headers.set('x-fixture-expire-owner', '1');
    const deniedWorkerControl = await workflows(expiredOwner);
    expect(deniedWorkerControl.status).toBe(403);
    expect(await deniedWorkerControl.json()).toEqual({ code: 'forbidden', error: expect.any(String) });
    expect(await pendingFor(id, a)).toEqual(first);
    const pathFor = (run: string, requestId: string, action: 'answer' | 'document') => `/workflows/${run}/interactions/${requestId}/${action}`;
    const answerQuestion = { answers: [{ id: 'scope', selected: ['Two'] }] };
    expect((await workflows(request(`/workflows/${id}/interactions`, b, undefined, 'GET'))).status).toBe(404);
    expect((await workflows(request(pathFor(id, first.approval, 'document'), b))).status).toBe(404);
    expect((await workflows(request(pathFor(id, first.question, 'answer'), b, { answer: answerQuestion }))).status).toBe(404);

    const another = await chat(request('/ag-ui', a, start('new-main', 'hold Main')));
    await vi.waitFor(() => expect(unrelatedTurnStarted).toBe(true));
    expect((await workflows(request(pathFor(id, first.approval, 'answer'), a, { answer: true }))).status).toBe(400);
    const document = await workflows(request(pathFor(id, first.approval, 'document'), a));
    expect(document.status).toBe(200);
    expect(await document.text()).toBe(approvalDocument);
    const receipt = document.headers.get('x-compositor-approval-receipt');
    expect(receipt).toBeTruthy();
    expect((await workflows(request(pathFor(id, first.approval, 'answer'), a, { answer: { approved: true, receipt } }))).status).toBe(204);
    expect((await workflows(request(pathFor(id, first.question, 'answer'), a, { answer: answerQuestion }))).status).toBe(204);
    expect(await service({ action: 'status', id, waitMs: 3_000 })).toMatchObject({ status: 'completed', javascript: {
      output: { results: ['Scope: Two', 'Record passed.'] },
    } });
    expect(core.getState()).toBe('running');
    releaseMain();
    expect(frames(await another.text()).at(-1)).toMatchObject({ type: 'RUN_FINISHED', result: { text: 'Main finished.' } });

    const secondId = await launch('launch-second');
    const old = await pendingFor(secondId, a);
    expect((await workflows(request(`/workflows/${secondId}/pause`, a))).status).toBe(200);
    expect((await workflows(request(pathFor(secondId, old.approval, 'document'), a))).status).toBe(404);
    expect((await workflows(request(`/workflows/${secondId}/resume`, b))).status).toBe(200);
    const resumed = await pendingFor(secondId, b);
    expect(resumed.question).not.toBe(old.question);
    expect(resumed.approval).not.toBe(old.approval);
    expect((await workflows(request(pathFor(secondId, old.question, 'answer'), b, { answer: answerQuestion }))).status).toBe(404);
    expect((await workflows(request(pathFor(secondId, resumed.question, 'answer'), a, { answer: answerQuestion }))).status).toBe(404);
    expect((await workflows(request(`/workflows/${secondId}/stop`, b))).status).toBe(200);
    expect((await workflows(request(pathFor(secondId, resumed.approval, 'document'), b))).status).toBe(404);

    const graphId = await launch('launch-graph', 'launch graph');
    const graph = await pendingFor(graphId, a);
    expect((await workflows(request(`/workflows/${graphId}/pause`, a))).status).toBe(200);
    expect(await pendingFor(graphId, a)).toEqual(graph);
    expect((await workflows(request(`/workflows/${graphId}/stop`, a))).status).toBe(200);
    expect((await workflows(request(pathFor(graphId, graph.approval, 'document'), a))).status).toBe(404);
    expect(executed).toEqual(['recorded']);

    const saved = await workflows(request(`/workflows/${graphId}/save-template`, a, { scope: 'project', name: 'graph' }));
    expect(saved.status).toBe(201);
    expect(await saved.json()).toEqual({ template: { scope: 'project', name: 'graph' } });
    const templates = await workflows(request('/workflows/templates', a, undefined, 'GET'));
    expect(templates.status).toBe(200);
    expect(await templates.json()).toEqual({ templates: [{ scope: 'project', name: 'graph' }] });
    const blocked = await workflows(request('/workflows/templates/graph/start', a, { scope: 'project' }));
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual({ code: 'conflict', error: expect.any(String) });
    expect(await service<{ id: string }[]>({ action: 'list' })).toHaveLength(3);

    const externalEngine = new WorkflowEngine({ cwd, stateDir: storage.paths.state,
      async request<T>() { return { output: 'External fixture result', tokens: 1 } as T; },
    });
    try {
      const external = await externalEngine.start({ title: 'Other process journal', completion: 'none',
        stages: [{ id: 'record', prompt: 'Private external worker prompt' }],
      });
      await externalEngine.wait(external.id);
      const externalView = await workflowState(request('/ag-ui/workflows', a, {
        threadId, runId: 'view-external', messages: [], forwardedProps: { compositor: { workflowId: external.id } },
      }));
      expect(externalView.status).toBe(200);
      const externalReader = externalView.body!.getReader();
      try {
        await externalReader.read();
        const externalSnapshot = frames(new TextDecoder().decode((await externalReader.read()).value))[0];
        expect(externalSnapshot.snapshot.run).toMatchObject({ id: external.id, status: 'completed',
          stages: [{ id: 'record', output: 'External fixture result' }],
        });
        expect(JSON.stringify(externalSnapshot)).not.toContain('Private external worker prompt');
      } finally { await externalReader.cancel(); }
    } finally { await externalEngine.close(); }

    expect(core.host.unregisterPlugin('workflows')).toBe(true);
    expect(active()).toBe(false);
    const stale = await workflows(request('/workflows', a, undefined, 'GET'));
    expect(stale.status).toBe(503);
    expect(await stale.json()).toEqual({ code: 'unavailable', error: expect.any(String) });
    // A snapshot already buffered before removal may still be queued. The
    // stream closes without waiting for its usual segment timeout.
    while (!(await reader.read()).done) { /* Drain buffered data. */ }

    await dispose();
    core.host.registerPlugin({ name: 'workflows', version: '1.0.0', trust: 'trusted' }, workflowHooks);
    const rebound = await core.host.emit('service.workflow.web', {});
    expect(rebound.faults).toEqual([]);
    const replacement = (rebound.value as { value: WorkflowWebCapability }).value.bind(host);
    expect(replacement.active()).toBe(true);
    const reloaded = await replacement.http(request('/workflows', a, undefined, 'GET'));
    expect(reloaded.status).toBe(200);
    expect((await reloaded.json()).runs).toHaveLength(4);
    expect(active()).toBe(false);
  } finally {
    await cancelState?.();
    releaseWorkers();
    releaseMain();
    await dispose();
    await core.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 15_000);
