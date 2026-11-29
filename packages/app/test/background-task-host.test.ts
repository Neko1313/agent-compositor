import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedProvider, type AgentCore, type ModelProvider } from '@agent-compositor/core';
import type { BackgroundTaskSummary } from '@agent-compositor/events';
import { expect, it, vi } from 'vitest';
import { startConfiguredAgUiHost } from '../src/ag-ui-host.js';
import { buildApp } from '../src/build.js';

it.each(['controls', 'interactions', 'stop while waiting'] as const)('provides authorized background task %s in configured Web', async mode => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-task-host-'));
  const provider = new ScriptedProvider([{ text: 'private partial worker output', hold: true }]);
  const workerPrompt = 'Worker needs fixture input';
  const content = 'Private reviewed note\n' + '界🧪'.repeat(3000);
  const main = new ScriptedProvider([{ toolCalls: [{ name: 'task', args: {
    prompt: workerPrompt, description: 'Review fixture', agentType: 'reviewer', runInBackground: false,
  } }] }, { text: 'Main finished' }, { text: 'Main received the completion' }, { text: 'Main received the follow-up' }]);
  const worker = new ScriptedProvider([
    { toolCalls: [{ name: 'ask_user', args: { question: 'Which fixture?', options: ['First', 'Second'] } }] },
    { toolCalls: [{ name: 'write', args: { path: 'reviewed.txt', content } }] },
    { text: 'Worker finished' },
    { toolCalls: [{ name: 'ask_user', args: { question: 'Continue with which option?', options: ['First', 'Second'] } }] },
    { text: 'Follow-up finished' },
  ]);
  const reviewProvider: ModelProvider = { name: 'scoped-review-fixture', complete(request) {
    return (request.messages.find(message => message.role === 'user')?.content.startsWith(workerPrompt) ? worker : main).complete(request);
  } };
  const listener = { port: 45127, timeout() {}, async stop() {} };
  let dispatch!: (request: Request) => Promise<Response>;
  let core!: AgentCore;
  vi.stubGlobal('Bun', {
    build: async () => ({ success: true, outputs: [new Blob(['fixture'])], logs: [] }),
    serve(options: { fetch: (request: Request, server: typeof listener) => Promise<Response> }) {
      dispatch = request => options.fetch(request, listener);
      return listener;
    },
  });
  let host: Awaited<ReturnType<typeof startConfiguredAgUiHost>> | undefined;
  try {
    host = await startConfiguredAgUiHost({ port: listener.port, build: async onBackgroundHumanOwner => {
      const app = await buildApp({ cwd, env: { HOME: cwd, AGENT_HOME: join(cwd, 'home') }, provider: mode === 'controls' ? provider : reviewProvider, agentHub: false,
        onBackgroundHumanOwner, fixedConfig: { enabledPlugins: ['session-manager'],
          agent: { subagents: { reviewer: { instructions: 'Review the selected fixture.', background: true } } },
          permissions: { rules: [{ tool: 'task', decision: 'allow' }] } },
      });
      return { ...app, createCore(...args) { return core = app.createCore(...args); } };
    } });
    const { origin, host: hostHeader, hash } = new URL(host.url);
    const send = (path: string, options: RequestInit = {}, authorized = true) => {
      const headers = new Headers(options.headers);
      headers.set('host', hostHeader);
      if (!headers.has('origin')) headers.set('origin', origin);
      if (authorized) headers.set('authorization', `Bearer ${hash.slice(1)}`);
      return dispatch(new Request(origin + path, { ...options, headers }));
    };
    if (mode !== 'controls') {
      const json = (data: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
      const response = await send('/ag-ui', json({ threadId: core.sessionId, runId: randomUUID(),
        messages: [{ id: randomUUID(), role: 'user', content: 'Start the worker fixture' }] }));
      const stream = await response.text();
      expect(stream).toContain('Main finished');
      expect(stream).not.toContain('Which fixture?');
      const [task] = core.listBackgroundTasks();
      const path = `/ag-ui/tasks/${task.id}/interactions`;
      async function pending(kind: string, endpoint = path) {
        return vi.waitFor(async () => {
          const { interactions } = await (await send(endpoint)).json();
          expect(interactions[0]?.request.kind).toBe(kind);
          return interactions[0] as { requestId: string; request: Record<string, unknown> };
        });
      }
      const question = await pending('questions');
      expect((await send(path, {}, false)).status).toBe(401);
      expect(await (await send('/ag-ui/tasks')).json()).toEqual({ tasks: [{ ...task, pending: 1 }] });
      const answer = json({ answer: { answers: [{ id: 'answer', selected: ['Second'] }] } });
      expect((await send(`/ag-ui/tasks/${randomUUID()}/interactions/${question.requestId}/answer`, answer)).status).toBe(404);
      if (mode === 'stop while waiting') {
        const stopped = await send(`/ag-ui/tasks/${task.id}/stop`, { method: 'POST' });
        expect(await stopped.json()).toEqual({ task: { ...task, status: 'stopped' } });
        expect((await send(path)).status).toBe(404);
        expect((await send(`${path}/${question.requestId}/answer`, answer)).status).toBe(404);
        expect(worker.requests).toHaveLength(1);
        return;
      }
      expect((await send(`${path}/${question.requestId}/answer`, answer)).status).toBe(204);
      expect((await send(`${path}/${question.requestId}/answer`, answer)).status).toBe(404);
      const approval = await pending('approval');
      const approvalPath = `${path}/${approval.requestId}`;
      expect(JSON.stringify(approval.request)).not.toContain('Private reviewed note');
      expect((await send(`${approvalPath}/answer`, json({ answer: true }))).status).toBe(400);
      const document = await send(`${approvalPath}/document`, { method: 'POST' });
      expect(document.status).toBe(200);
      expect(JSON.parse(await document.text()).content).toBe(content);
      const receipt = document.headers.get('x-compositor-approval-receipt');
      expect(receipt).toBeTruthy();
      expect((await send(`${approvalPath}/answer`, json({ answer: { approved: true, receipt } }))).status).toBe(204);
      await vi.waitFor(() => expect(core.listBackgroundTasks()[0]?.status).toBe('completed'));
      expect(await readFile(join(cwd, 'reviewed.txt'), 'utf8')).toBe(content);
      const result = await send(`/ag-ui/tasks/${task.id}`);
      expect(result.status).toBe(200);
      expect(result.headers.get('cache-control')).toBe('no-store');
      expect(await result.json()).toEqual({ task: { ...task, status: 'completed', output: 'Worker finished', tokens: expect.any(Number) } });
      expect(await (await send('/ag-ui/tasks')).json()).toEqual({ tasks: [{ ...task, status: 'completed', resumable: true }] });
      expect((await send(`${approvalPath}/document`, { method: 'POST' })).status).toBe(404);
      await vi.waitFor(() => expect(core.getMessages().at(-1)?.content).toBe('Main received the completion'));
      const action = (fields = {}) => json({ threadId: core.sessionId, runId: randomUUID(), messages: [],
        forwardedProps: { compositor: { action: { type: 'task.continue', id: task.id, prompt: 'Follow up', ...fields } } } });
      const unauthorized = await send('/ag-ui', action(), false);
      expect(unauthorized.status).toBe(401);
      expect(await unauthorized.json()).toMatchObject({ code: 'access_required' });
      const invalid = await send('/ag-ui', action({ prompt: ' ', systemPrompt: 'Unexpected' }));
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ code: 'invalid_task_request' });
      const unavailable = await send('/ag-ui', action({ id: randomUUID() }));
      expect(unavailable.status).toBe(404);
      expect(await unavailable.json()).toMatchObject({ code: 'task_checkpoint_unavailable' });
      const followup = await send('/ag-ui', action());
      expect(followup.status).toBe(200);
      const events = (await followup.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
      const next = events.find(event => event.type === 'RUN_FINISHED')?.result?.action as BackgroundTaskSummary;
      expect(next).toEqual({ ...task, id: expect.any(String), planOwnerId: task.id });
      expect(next.id).not.toBe(task.id);
      const nextPath = `/ag-ui/tasks/${next.id}/interactions`;
      const nextQuestion = await pending('questions', nextPath);
      expect(JSON.stringify(nextQuestion.request)).toContain('Continue with which option?');
      expect((await send(`${nextPath}/${nextQuestion.requestId}/answer`, answer)).status).toBe(204);
      await vi.waitFor(() => expect(core.listBackgroundTasks()[0]?.status).toBe('completed'));
      expect(await (await send(`/ag-ui/tasks/${next.id}`)).json()).toMatchObject({ task: {
        output: 'Follow-up finished', planOwnerId: task.id,
      } });
      return;
    }
    const notices: string[] = [];
    core.subscribe(event => {
      if (event.kind === 'catalog' && event.event === 'ui.notification' && event.input.plugin === 'session-manager') {
        notices.push(String(event.input.message));
      }
    });
    expect((await (await send('/ag-ui')).json()).features).toMatchObject({ backgroundTasks: true, backgroundTaskDetails: true, backgroundTaskContinue: true });
    expect(await (await send('/ag-ui/tasks')).json()).toEqual({ tasks: [] });
    expect((await send('/ag-ui/tasks', {}, false)).status).toBe(401);
    expect((await send('/ag-ui/tasks?thread=other')).status).toBe(400);
    expect(await core.invokeCommand('/tasks')).toBe(true);
    expect(notices.at(-1)).toBe('No background tasks in this session.');

    const launched = await core.invokeTool('task', { prompt: 'private worker prompt', description: 'Check the fixture', runInBackground: true });
    expect(launched, launched.error).toMatchObject({ ok: true });
    const task = launched.output as BackgroundTaskSummary;
    const status = `/ag-ui/tasks/${task.id}`;
    const stop = `${status}/stop`;
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1));
    const listed = await send('/ag-ui/tasks');
    expect(listed.headers.get('cache-control')).toBe('no-store');
    expect(await listed.json()).toEqual({ tasks: [{ id: task.id, label: 'Check the fixture', status: 'running' }] });
    const running = await send(status);
    expect(running.status).toBe(200);
    expect(await running.json()).toEqual({ task });
    const checkProblem = async (response: Response, status: number, code: string) => {
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ code, error: expect.any(String) });
    };
    await checkProblem(await send(status, {}, false), 401, 'access_required');
    await checkProblem(await send(status, { headers: { origin: 'http://127.0.0.1:45126' } }), 403, 'invalid_origin');
    await checkProblem(await send(status + '?thread=other'), 400, 'invalid_task_request');
    await checkProblem(await send('/ag-ui/tasks/invalid-id'), 400, 'invalid_task_request');
    await checkProblem(await send(`/ag-ui/tasks/${randomUUID()}`), 404, 'task_not_found');
    const invalidMethod = await send(status, { method: 'POST' });
    expect(invalidMethod.headers.get('allow')).toBe('GET');
    await checkProblem(invalidMethod, 405, 'invalid_method');
    expect((await send(stop, { method: 'POST' }, false)).status).toBe(401);
    expect((await send(stop, { method: 'POST', headers: { origin: 'http://127.0.0.1:45126' } })).status).toBe(403);
    expect((await send(stop)).headers.get('allow')).toBe('POST');
    expect((await send(stop, { method: 'POST', body: '{}' })).status).toBe(400);
    expect((await send(`/ag-ui/tasks/${randomUUID()}/stop`, { method: 'POST' })).status).toBe(404);
    expect(await core.invokeCommand('/tasks')).toBe(true);
    expect(notices.at(-1)).toBe(`Check the fixture · running · ${task.id}`);

    const stopped = await send(stop, { method: 'POST' });
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toEqual({ task: { id: task.id, label: 'Check the fixture', status: 'stopped' } });
    expect(await core.invokeCommand(`/tasks stop ${task.id}`)).toBe(true);
    expect(notices.at(-1)).toBe(`Check the fixture · stopped · ${task.id}`);
    expect(provider.requests).toHaveLength(1);
    core.runtime.setResolver('service.agent.task.control', () => { throw Error('private task service failure'); });
    await checkProblem(await send(status), 503, 'task_unavailable');
  } finally {
    try { await host?.close(); }
    finally { vi.unstubAllGlobals(); await rm(cwd, { recursive: true, force: true }); }
  }
});
