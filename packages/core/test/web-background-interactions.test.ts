import { createHash, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createAgentAgUiHandler } from '../src/ag-ui.js';
import type { CoreHumanRequestContext, CoreHumanRequestRoot } from '../src/human-requests.js';
import { AgentCore } from '../src/loop.js';
import { ScriptedProvider } from '../src/provider.js';
import { createAgentWebInteractions, type AgentWebInteractionEvent } from '../src/web-interactions.js';

function fixture() {
  const core = new AgentCore({ cwd: process.cwd(), provider: new ScriptedProvider([]), tools: [] });
  const rootLifetime = new AbortController();
  const root: CoreHumanRequestRoot = { instance: {}, host: core.host, signal: rootLifetime.signal };
  const foreground: CoreHumanRequestContext = {
    instance: root.instance, host: root.host, origin: { sessionId: core.sessionId, depth: 0 },
    root, invocationOrigin: undefined, attachmentTurnId: 'initial-turn', signal: root.signal,
  };
  const worker = (agentId: string, backgroundHuman: object, signal = root.signal): CoreHumanRequestContext => ({
    instance: {}, host: core.host, origin: { sessionId: 'child', depth: 1, agentId },
    root, invocationOrigin: undefined, signal, backgroundHuman,
  });
  return { core, root, rootLifetime, foreground, worker };
}

const readRequest = { tool: 'read', descriptor: { tool: 'read' } };
const question = { question: 'Continue with the scan?', options: ['Continue', 'Skip'] };

it('routes simultaneous worker interactions after their original foreground chat settles', async () => {
  const { core, root, foreground, worker } = fixture();
  const interactions = createAgentWebInteractions({ previewApproval: () => 'Read report.txt.' });
  const published: AgentWebInteractionEvent[] = [];
  const principal = randomUUID();
  const publish = (event: AgentWebInteractionEvent) => published.push(event);
  const legacyDetach = interactions.attach(core, 'initial-turn', publish);
  expect(interactions.callbacks.onBackgroundHumanOwner(foreground)).toBeUndefined();
  legacyDetach();
  const detach = interactions.attach(core, 'initial-turn', publish, {}, false, principal);
  const register = interactions.callbacks.onBackgroundHumanOwner(foreground)!;
  expect(interactions.callbacks.onBackgroundHumanOwner({ ...foreground, attachmentTurnId: 'unrelated' })).toBeUndefined();
  expect(register({ root: { ...root }, runId: 'workflow', generation: 1, signal: root.signal })).toBeUndefined();
  detach();

  const attempt = register({ root, runId: 'workflow', generation: 1, signal: root.signal })!;
  const task = register({ root, runId: 'workflow', generation: 1, signal: root.signal, kind: 'task' })!;
  try {
    const ask = interactions.callbacks.onAsk(question, worker('first-worker', attempt.token));
    const approve = interactions.callbacks.onApproval(readRequest, worker('second-worker', attempt.token));
    expect(published).toEqual([]);
    const requests = interactions.backgroundInteractions(core, principal, 'workflow');
    expect(requests).toMatchObject([
      { requestId: expect.any(String), agentId: 'first-worker', request: { kind: 'questions' } },
      { requestId: expect.any(String), agentId: 'second-worker', request: { kind: 'approval', tool: 'read', preview: 'Read report.txt.' } },
    ]);
    const [questionRequest, approvalRequest] = requests!;
    const taskApproval = interactions.callbacks.onApproval(readRequest, worker('task-worker', task.token));
    const [taskRequest] = interactions.backgroundInteractions(core, principal, 'workflow', 'task')!;
    expect(interactions.countBackgroundInteractions(core, principal, 'workflow', 'task')).toBe(1);
    expect(interactions.respondToBackgroundInteraction(core, principal, 'workflow', taskRequest.requestId, true)).toBe('missing');
    expect(interactions.respondToBackgroundInteraction(core, principal, 'workflow', approvalRequest.requestId, true, 'task')).toBe('missing');
    expect(interactions.respondToBackgroundInteraction(core, principal, 'workflow', taskRequest.requestId, false, 'task')).toBe('accepted');
    expect(await taskApproval).toBe(false);
    const someoneElse = randomUUID();
    expect(interactions.backgroundInteractions(core, someoneElse, 'workflow')).toBeUndefined();
    expect(interactions.respondToBackgroundInteraction(core, someoneElse, 'workflow', approvalRequest.requestId, true)).toBe('missing');
    expect(interactions.respondToBackgroundInteraction(core, principal, 'not-the-run', approvalRequest.requestId, true)).toBe('missing');
    expect(interactions.respondToBackgroundInteraction(core, principal, 'workflow', randomUUID(), true)).toBe('missing');
    expect(await interactions.callbacks.onApproval(readRequest, worker('forged', {}))).toBe(false);
    expect(await interactions.callbacks.onApproval(readRequest, { ...worker('other-root', attempt.token), root: { ...root } })).toBe(false);

    expect(interactions.respondToBackgroundInteraction(core, principal, 'workflow', approvalRequest.requestId, true)).toBe('accepted');
    expect(await approve).toBe(true);
    expect(interactions.backgroundInteractions(core, principal, 'workflow')?.map(request => request.requestId)).toEqual([questionRequest.requestId]);
    expect(interactions.respondToBackgroundInteraction(core, principal, 'workflow', questionRequest.requestId,
      { answers: [{ id: 'answer', selected: ['Invented option'] }] })).toBe('invalid');
    expect(interactions.respondToBackgroundInteraction(core, principal, 'workflow', questionRequest.requestId,
      { answers: [{ id: 'answer', selected: ['Continue'] }] })).toBe('accepted');
    expect(await ask).toBe('Continue');
    expect(interactions.backgroundInteractions(core, principal, 'workflow')).toEqual([]);
  } finally {
    task.close();
    attempt.close();
    await core.close();
  }
  expect(interactions.backgroundInteractions(core, principal, 'workflow')).toBeUndefined();
});

it('binds private approval documents to a live authenticated attempt and revokes them on pause and close', async () => {
  const { core, root, rootLifetime, worker } = fixture();
  const bytes = Buffer.from('Private report review: café 🧪');
  const interactions = createAgentWebInteractions({ previewApproval: () => ({
    preview: 'Review this operation.', document: bytes.toString('utf8'),
  }) });
  const principal = randomUUID();
  const someoneElse = randomUUID();
  const pause = new AbortController();
  const register = interactions.backgroundOwner(core, principal);
  const first = register({ root, runId: 'workflow', generation: 1, signal: pause.signal })!;
  try {
    expect(interactions.backgroundOwner(core, someoneElse)({ root, runId: 'workflow', generation: 2, signal: root.signal })).toBeUndefined();
    const answer = interactions.callbacks.onApproval(readRequest, worker('first-agent', first.token));
    const [request] = interactions.backgroundInteractions(core, principal, 'workflow')!;
    expect(request.request).toMatchObject({ kind: 'approval', document: {
      bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    } });
    expect(JSON.stringify(request)).not.toContain('Private report');
    expect(interactions.backgroundApprovalDocument(core, someoneElse, 'workflow', request.requestId)).toBeUndefined();
    expect(interactions.respondToBackgroundInteraction(core, principal, 'workflow', request.requestId, true)).toBe('invalid');
    const firstDocument = interactions.backgroundApprovalDocument(core, principal, 'workflow', request.requestId)!;
    expect(Buffer.from(firstDocument.bytes)).toEqual(bytes);
    pause.abort();
    expect(await answer).toBe(false);
    expect(interactions.backgroundApprovalDocument(core, principal, 'workflow', request.requestId)).toBeUndefined();

    const next = register({ root, runId: 'workflow', generation: 2, signal: root.signal })!;
    try {
      const pending = interactions.callbacks.onApproval(readRequest, worker('second-agent', next.token));
      const [nextRequest] = interactions.backgroundInteractions(core, principal, 'workflow')!;
      expect(await interactions.callbacks.onApproval(readRequest, worker('stale-agent', first.token))).toBe(false);
      expect(interactions.respondToBackgroundInteraction(core, principal, 'workflow', request.requestId,
        { approved: true, receipt: firstDocument.receipt })).toBe('missing');
      const nextDocument = interactions.backgroundApprovalDocument(core, principal, 'workflow', nextRequest.requestId)!;
      expect(nextDocument.receipt).not.toBe(firstDocument.receipt);
      expect(interactions.respondToBackgroundInteraction(core, principal, 'workflow', nextRequest.requestId,
        { approved: true, receipt: firstDocument.receipt })).toBe('invalid');
      expect(interactions.respondToBackgroundInteraction(core, principal, 'workflow', nextRequest.requestId,
        { approved: true, receipt: nextDocument.receipt })).toBe('accepted');
      expect(await pending).toBe(true);
      const ask = interactions.callbacks.onAsk(question, worker('closed-agent', next.token)).catch(error => error);
      rootLifetime.abort();
      expect(await ask).toBeInstanceOf(Error);
      expect(interactions.backgroundInteractions(core, principal, 'workflow')).toBeUndefined();
    } finally { next.close(); }
  } finally {
    first.close();
    await core.close();
  }
});

it('notifies only the matching Core, principal and run across attempt changes', async () => {
  const { core, root, worker } = fixture();
  const { core: otherCore } = fixture();
  const interactions = createAgentWebInteractions({ previewApproval: () => 'Read report.txt.' });
  const principal = randomUUID();
  const otherPrincipal = randomUUID();
  const observe = vi.fn();
  const observeOtherPrincipal = vi.fn();
  const observeOtherRun = vi.fn();
  const observeOtherCore = vi.fn();
  const observerFailure = vi.fn(async () => { throw Error('Observer failed.'); });
  const stop = interactions.subscribeBackgroundInteractions(core, principal, 'workflow', observe);
  const subscriptions = [
    stop,
    interactions.subscribeBackgroundInteractions(core, principal, 'workflow', observerFailure),
    interactions.subscribeBackgroundInteractions(core, otherPrincipal, 'workflow', observeOtherPrincipal),
    interactions.subscribeBackgroundInteractions(core, principal, 'another-workflow', observeOtherRun),
    interactions.subscribeBackgroundInteractions(otherCore, principal, 'workflow', observeOtherCore),
  ];
  const pause = new AbortController();
  const register = interactions.backgroundOwner(core, principal);
  const first = register({ root, runId: 'workflow', generation: 1, signal: pause.signal })!;
  try {
    await Promise.resolve();
    expect(observe.mock.calls).toEqual([[]]);
    const answer = interactions.callbacks.onApproval(readRequest, worker('worker', first.token));
    await Promise.resolve();
    expect(observe).toHaveBeenCalledTimes(2);
    const [pending] = interactions.backgroundInteractions(core, principal, 'workflow')!;
    expect(interactions.respondToBackgroundInteraction(core, otherPrincipal, 'workflow', pending.requestId, true)).toBe('missing');
    expect(interactions.respondToBackgroundInteraction(core, principal, 'workflow', pending.requestId, true)).toBe('accepted');
    expect(await answer).toBe(true);
    expect(observe).toHaveBeenCalledTimes(3);
    pause.abort();
    await Promise.resolve();
    expect(observe).toHaveBeenCalledTimes(4);

    const second = register({ root, runId: 'workflow', generation: 2, signal: root.signal })!;
    await Promise.resolve();
    expect(observe).toHaveBeenCalledTimes(5);
    second.close();
    stop();
    await Promise.resolve();
    expect(observe).toHaveBeenCalledTimes(5);
    expect(observerFailure).toHaveBeenCalledTimes(6);
    expect(observeOtherPrincipal).not.toHaveBeenCalled();

    const third = interactions.backgroundOwner(core, otherPrincipal)({ root, runId: 'workflow', generation: 3, signal: root.signal })!;
    await Promise.resolve();
    expect(observeOtherPrincipal.mock.calls).toEqual([[]]);
    third.close();
    await Promise.resolve();
    expect(observeOtherPrincipal).toHaveBeenCalledTimes(2);
    expect(observerFailure).toHaveBeenCalledTimes(6);
    expect(observeOtherRun).not.toHaveBeenCalled();
    expect(observeOtherCore).not.toHaveBeenCalled();
  } finally {
    for (const unsubscribe of subscriptions) unsubscribe();
    first.close();
    await Promise.all([core.close(), otherCore.close()]);
  }
});

it('captures the authenticated native AG-UI principal without requiring its document route', async () => {
  const principal = randomUUID();
  const interactions = createAgentWebInteractions({ previewApproval: () => 'Admit one workflow.' });
  let close: (() => void) | undefined;
  const core = new AgentCore({
    cwd: process.cwd(), ...interactions.callbacks,
    provider: new ScriptedProvider([{ toolCalls: [{ name: 'start_fixture', args: {} }] }, { text: 'Started workflow' }]),
    tools: [{ name: 'start_fixture', description: 'Start fixture workflow.', parameters: { type: 'object' },
      describe: () => ({ tool: 'start_fixture' }), execute: async () => ({ ok: true, data: 'started' }) }],
    rules: [{ tool: 'start_fixture', decision: 'ask' }],
    onApproval(request, context) {
      if (context) {
        const register = interactions.callbacks.onBackgroundHumanOwner(context);
        close = register?.({ root: context.root, runId: 'captured-workflow', generation: 1, signal: context.root.signal })?.close;
      }
      return interactions.callbacks.onApproval(request, context);
    },
  });
  const handler = createAgentAgUiHandler({ resolveCore: () => core, interactions, interruptMode: 'resume',
    resolveApprovalOwner: request => request.headers.get('authorization') === `Bearer ${principal}` ? principal
      : Response.json({ code: 'login_required', error: 'Sign in.' }, { status: 401 }),
  });
  const send = (body: unknown) => handler(new Request('http://localhost/ag-ui', { method: 'POST',
    body: JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${principal}` },
  }));
  try {
    const response = await send({ threadId: core.sessionId, runId: 'initial-run', messages: [
      { id: 'prompt', role: 'user', content: 'Start one workflow.' },
    ] });
    expect(response.status).toBe(200);
    const end = JSON.parse((await response.text()).trim().split('\n\n').at(-1)!.slice('data: '.length));
    expect(end).toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'interrupt', interrupts: [{ id: expect.any(String) }] } });
    expect(interactions.backgroundInteractions(core, principal, 'captured-workflow')).toEqual([]);
    const resumed = await send({ threadId: core.sessionId, runId: 'resumed-run', messages: [], resume: [
      { interruptId: end.outcome.interrupts[0].id, status: 'resolved', payload: true },
    ] });
    expect(resumed.status).toBe(200);
    expect(await resumed.text()).toContain('Started workflow');
    expect(interactions.backgroundInteractions(core, principal, 'captured-workflow')).toEqual([]);
  } finally {
    close?.();
    await core.close();
  }
});
