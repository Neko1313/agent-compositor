import { createHash, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  createWorkflowHttpHandler, type WorkflowWebAccess,
} from '../../../plugins/workflows/web.js';

const runId = 'bbbbbbbb-1111-4222-8333-bbbbbbbbbbbb';
const approvalId = 'cccccccc-1111-4222-8333-cccccccccccc';
const questionId = 'dddddddd-1111-4222-8333-dddddddddddd';
const otherId = 'eeeeeeee-1111-4222-8333-eeeeeeeeeeee';
const base = `http://localhost/workflows/${runId}/interactions`;

async function problem(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ code, error: expect.any(String) });
}

function fixture() {
  const token = randomUUID();
  const revoked = randomUUID();
  const receipt = randomUUID();
  const bytes = new TextEncoder().encode('Long private document · δοκιμή\n'.repeat(1800));
  const metadata = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const question = { id: 'scope', question: 'Choose an input', options: ['Tests', 'Docs'] };
  const approval = { kind: 'approval' as const, tool: 'write_note', preview: 'Write a note.', document: metadata };
  const approvalWithPrivateData = { ...approval, document: { ...metadata, bytesOnDisk: bytes }, receipt };
  const questionWithPrivateData = { ...question, hidden: 'secret' };
  const listInteractions = vi.fn<NonNullable<WorkflowWebAccess['listInteractions']>>(() => [
    { requestId: approvalId, agentLabel: 'Note worker', request: approvalWithPrivateData },
    { requestId: questionId, agentLabel: 'Scope worker', request: { kind: 'questions', title: 'Scope', questions: [questionWithPrivateData] } },
  ]);
  const answerInteraction = vi.fn<NonNullable<WorkflowWebAccess['answerInteraction']>>(({ requestId, answer }) =>
    requestId !== approvalId ? 'missing' : answer === false ? 'accepted' : 'invalid');
  const interactionDocument = vi.fn<NonNullable<WorkflowWebAccess['interactionDocument']>>(({ requestId }) =>
    requestId === approvalId ? { bytes, receipt } : undefined);
  const access: WorkflowWebAccess = {
    list: () => [], status: () => undefined, control: () => undefined,
    listInteractions, answerInteraction, interactionDocument,
  };
  const authorize = vi.fn((request: Request) => {
    if (request.headers.get('authorization') === `Bearer ${token}`) return access;
    return Response.json({ code: 'login_required', error: 'Login required.' }, { status: 401 });
  });
  const handle = createWorkflowHttpHandler({ resolveWorkflow: authorize });
  const send = (path = '', method = 'GET', body?: unknown, owner: string | null = token, signal?: AbortSignal) => handle(new Request(base + path, {
    method, signal, headers: {
      ...(owner ? { authorization: `Bearer ${owner}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { handle, send, token, revoked, receipt, bytes, metadata, question, approval, authorize, listInteractions, answerInteraction, interactionDocument };
}

it('lists only projected workflow requests for the authorized run', async () => {
  const f = fixture();
  const response = await f.send();
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ interactions: [
    { requestId: approvalId, agentLabel: 'Note worker', request: f.approval },
    { requestId: questionId, agentLabel: 'Scope worker', request: { kind: 'questions', title: 'Scope', questions: [f.question] } },
  ] });
  expect(f.authorize).toHaveBeenCalledWith(expect.any(Request), { action: 'listInteractions', id: runId });
  expect(f.listInteractions).toHaveBeenCalledWith(runId, expect.any(AbortSignal));
  f.listInteractions.mockReturnValueOnce([]);
  expect(await (await f.send()).json()).toEqual({ interactions: [] });
  f.listInteractions.mockReturnValueOnce(undefined);
  await problem(await f.send(), 404, 'interaction_unavailable');
});

it('authorizes answers and documents per request and rejects stale and invalid operations', async () => {
  const f = fixture();
  const answerPath = `/${approvalId}/answer`;
  const documentPath = `/${approvalId}/document`;
  for (const owner of [null, f.revoked]) {
    for (const response of [await f.send('', 'GET', undefined, owner), await f.send(documentPath, 'POST', undefined, owner), await f.send(answerPath, 'POST', { answer: false }, owner)]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ code: 'login_required', error: 'Login required.' });
    }
  }
  expect(f.answerInteraction).not.toHaveBeenCalled();
  expect(f.interactionDocument).not.toHaveBeenCalled();

  const document = await f.send(documentPath, 'POST');
  expect(document.status).toBe(200);
  expect(document.headers.get('cache-control')).toBe('no-store');
  expect(document.headers.get('x-content-type-options')).toBe('nosniff');
  expect(document.headers.get('x-compositor-approval-receipt')).toBe(f.receipt);
  expect(document.headers.get('content-type')).toBe('text/plain; charset=utf-8');
  expect(new Uint8Array(await document.arrayBuffer())).toEqual(f.bytes);
  await problem(await f.send(`/${otherId}/document`, 'POST'), 404, 'interaction_unavailable');

  await problem(await f.send(answerPath, 'POST', { answer: true }), 400, 'invalid_answer');
  const accepted = await f.send(answerPath, 'POST', { answer: false });
  expect(accepted.status).toBe(204);
  expect(accepted.headers.get('cache-control')).toBe('no-store');
  expect(await accepted.text()).toBe('');
  expect(f.answerInteraction).toHaveBeenCalledWith({ id: runId, requestId: approvalId, answer: false }, expect.any(AbortSignal));
  await problem(await f.send(`/${otherId}/answer`, 'POST', { answer: false }), 404, 'interaction_unavailable');
});

it('rejects malformed interaction routes before authorization and supports bounded multibyte answers', async () => {
  const f = fixture();
  const path = `/${approvalId}/answer`;
  await problem(await f.send(path), 405, 'method_not_allowed');
  await problem(await f.send('/not-an-id/answer', 'POST', { answer: false }), 400, 'invalid_request');
  await problem(await f.send(path, 'POST'), 415, 'unsupported_media_type');
  await problem(await f.send(path, 'POST', {}), 400, 'invalid_request');
  await problem(await f.send(path, 'POST', { answer: false, requestId: otherId }), 400, 'invalid_request');
  await problem(await f.send(`/${approvalId}/document`, 'POST', {}), 400, 'invalid_request');
  await problem(await f.send(path, 'POST', { answer: '😀'.repeat(90_000) }), 413, 'answer_too_large');
  await problem(await f.send('', 'GET', undefined, f.token, AbortSignal.abort()), 408, 'request_aborted');
  expect(f.authorize).not.toHaveBeenCalled();

  const answer = { answers: Array.from({ length: 8 }, (_, i) => ({ id: `q${i}`, selected: [], text: '界'.repeat(4000) })) };
  f.answerInteraction.mockReturnValueOnce('accepted');
  expect((await f.send(path, 'POST', { answer })).status).toBe(204);
  expect(f.answerInteraction).toHaveBeenCalledWith({ id: runId, requestId: approvalId, answer }, expect.any(AbortSignal));

  const legacy = createWorkflowHttpHandler({ resolveWorkflow: () => ({ list: () => [], status: () => undefined, control: () => undefined }) });
  await problem(await legacy(new Request(base)), 503, 'unavailable');
});
