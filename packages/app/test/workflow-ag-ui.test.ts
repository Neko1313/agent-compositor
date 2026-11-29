import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { workflowBudgetMessages } from '../../../plugins/workflows/js-budget.js';
import {
  createWorkflowAgUiHandler, type WorkflowWebInteraction, type WorkflowWebRunSource, type WorkflowWebRunSummary,
} from '../../../plugins/workflows/web.js';

const endpoint = 'http://localhost/ag-ui/workflows';
const workflowId = 'bbbbbbbb-1111-4222-8333-bbbbbbbbbbbb';
const requestId = 'cccccccc-1111-4222-8333-cccccccccccc';
const threadId = 'workflow-view';

function fixture(segmentMs = 5_000) {
  const owner = randomUUID();
  const live = new Set<() => void>();
  const run = {
    id: workflowId, title: 'Release review', kind: 'javascript', status: 'running',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    maxTokensTotal: 1_000, tokensCharged: 5, canInteract: true, canControlWorkers: true,
    stages: [{ id: 'check', title: 'Confirm release', prompt: 'Private worker prompt', status: 'running', attempts: 1, canRetry: true }],
    javascript: { logs: [], steps: 1, replayed: 0, ran: 1 },
    program: { code: 'Private program source' },
  } satisfies WorkflowWebRunSource & { program: unknown };
  const summary = { ...run, completed: 0, total: 1 };
  const pending = {
    requestId, agentLabel: 'Confirm release',
    request: { kind: 'approval' as const, tool: 'release_note', preview: 'Publish release note.',
      document: { bytes: 420, sha256: 'a'.repeat(64) }, receipt: 'Private receipt' },
  };
  const list = vi.fn((): readonly WorkflowWebRunSummary[] => [summary]);
  const status = vi.fn((): WorkflowWebRunSource | undefined => run);
  const listInteractions = vi.fn((): readonly WorkflowWebInteraction[] | undefined => [pending]);
  const controlWorker = vi.fn();
  const unsubscribed = vi.fn();
  const subscribe = vi.fn((listener: () => void, _workflowId?: string) => {
    live.add(listener);
    return () => { live.delete(listener); unsubscribed(); };
  });
  const resolveWorkflow = vi.fn((request: Request) => {
    if (request.headers.get('authorization') !== `Bearer ${owner}`) {
      return Response.json({ code: 'login_required', error: 'Login required.' }, { status: 401 });
    }
    return { list, status, listInteractions, subscribe, controlWorker };
  });
  const handle = createWorkflowAgUiHandler({ resolveWorkflow, segmentMs });
  const send = (input: Record<string, unknown> = {}, init: RequestInit = {}) => handle(new Request(endpoint, {
    method: 'POST', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
    body: JSON.stringify({ threadId, runId: 'view-1', messages: [],
      forwardedProps: { compositor: { workflowId } }, ...input }),
    ...init,
  }));
  return { send, handle, list, status, listInteractions, controlWorker, run, summary, resolveWorkflow, subscribe, unsubscribed, live,
    change() { for (const listener of live) listener(); } };
}

type StreamReader = ReadableStreamDefaultReader<Uint8Array>;
async function event(reader: StreamReader) {
  const received = await reader.read();
  expect(received.done).toBe(false);
  const wire = new TextDecoder().decode(received.value);
  expect(wire).toMatch(/^data: .+\n\n$/);
  return JSON.parse(wire.slice(6));
}

it('publishes budget diagnoses in run and worker status while redacting other errors', async () => {
  const f = fixture();
  f.status.mockReturnValue({...f.run, status: 'failed', error: workflowBudgetMessages.run, stages: [
    {...f.run.stages[0]!, status: 'failed', error: workflowBudgetMessages.worker},
    {id: 'internal', prompt: 'Internal operation', status: 'failed', error: 'Private provider details'},
  ]});
  const reader = (await f.send()).body!.getReader();
  try {
    expect(await event(reader)).toMatchObject({type: 'RUN_STARTED'});
    const snapshot = await event(reader);
    expect(snapshot).toMatchObject({type: 'STATE_SNAPSHOT', snapshot: {run: {error: workflowBudgetMessages.run, stages: [
      {error: workflowBudgetMessages.worker}, {error: 'The stage encountered a problem.'},
    ]}}});
    expect(JSON.stringify(snapshot)).not.toContain('Private provider details');
  } finally { await reader.cancel(); }
});

it('bootstraps an authorized workflow view, coalesces progress, and terminates a bounded segment', async () => {
  const f = fixture(650);
  const response = await f.send({ state: { runs: [{ id: 'untrusted' }] } });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(f.resolveWorkflow).toHaveBeenCalledWith(expect.any(Request), { threadId, runId: 'view-1', workflowId });
  const reader = response.body!.getReader();
  try {
    expect(await event(reader)).toEqual({ type: 'RUN_STARTED', threadId, runId: 'view-1', protocolVersion: '1.0' });
    const initial = await event(reader);
    expect(initial).toMatchObject({ type: 'STATE_SNAPSHOT', snapshot: {
      runs: [{ id: workflowId, title: 'Release review', status: 'running', kind: 'javascript', completed: 0, total: 1 }],
      run: { id: workflowId, status: 'running', canInteract: true, canControlWorkers: true,
        stages: [{ id: 'check', title: 'Confirm release', status: 'running', attempts: 1, canRetry: true }] },
      interactions: [{ requestId, agentLabel: 'Confirm release', request: { kind: 'approval', tool: 'release_note',
        preview: 'Publish release note.', document: { bytes: 420, sha256: 'a'.repeat(64) } } }],
    } });
    expect(JSON.stringify(initial)).not.toMatch(/Private|untrusted/);
    f.listInteractions.mockReturnValue([]);
    for (let update = 0; update < 12; update++) f.change();
    expect(await event(reader)).toEqual({ ...initial, snapshot: { ...initial.snapshot, interactions: [] } });
    expect(f.list).toHaveBeenCalledTimes(2);
    f.change();
    expect(await event(reader)).toEqual({ type: 'RUN_FINISHED', threadId, runId: 'view-1', outcome: { type: 'success' } });
    expect((await reader.read()).done).toBe(true);
    expect(f.unsubscribed).toHaveBeenCalledTimes(1);
    expect(f.live.size).toBe(0);
    expect(f.controlWorker).not.toHaveBeenCalled();
  } finally { await reader.cancel(); }
});

it('subscribes to selected worker requests and clears removed selections', async () => {
  const f = fixture();
  f.listInteractions.mockReturnValueOnce([]);
  const reader = (await f.send()).body!.getReader();
  try {
    expect((await event(reader)).type).toBe('RUN_STARTED');
    expect((await event(reader)).snapshot.interactions).toEqual([]);
    expect(f.subscribe).toHaveBeenCalledWith(expect.any(Function), workflowId);
    f.change();
    expect((await event(reader)).snapshot.interactions).toEqual([expect.objectContaining({ requestId })]);
    f.list.mockReturnValue([]);
    f.change();
    expect(await event(reader)).toEqual({ type: 'STATE_SNAPSHOT', snapshot: { runs: [] } });
    expect(f.status).toHaveBeenCalledTimes(2);
    expect(f.listInteractions).toHaveBeenCalledTimes(2);
  } finally { await reader.cancel(); }
  expect(f.unsubscribed).toHaveBeenCalledTimes(1);
});

it('rejects unauthenticated, malformed and non-read-only inputs before subscription', async () => {
  const f = fixture();
  const authHeaders: HeadersInit[] = [
    { 'content-type': 'application/json' },
    { 'content-type': 'application/json', authorization: `Bearer ${randomUUID()}` },
  ];
  for (const headers of authHeaders) {
    const response = await f.send({}, { headers });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ code: 'login_required', error: 'Login required.' });
  }
  expect(f.resolveWorkflow).toHaveBeenCalledTimes(2);
  const cases: [Promise<Response>, number, string][] = [
    [f.handle(new Request(endpoint)), 405, 'method_not_allowed'],
    [f.send({ threadId: '' }), 400, 'invalid_request'],
    [f.send({ forwardedProps: { compositor: { workflowId: 'unknown' } } }), 400, 'invalid_request'],
    [f.send({ messages: [{ id: 'message', role: 'user', content: 'Start workflow' }] }), 400, 'invalid_request'],
    [f.send({ resume: [{ interruptId: requestId, status: 'cancelled' }] }), 400, 'invalid_request'],
    [f.send({ tools: [{ name: 'workflow_run' }] }), 400, 'invalid_request'],
    [f.send({ state: { oversized: '😀'.repeat(5_000) } }), 413, 'body_too_large'],
    [f.send({}, { signal: AbortSignal.abort() }), 408, 'request_aborted'],
  ];
  for (const [result, status, code] of cases) {
    const response = await result;
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ code, error: expect.any(String) });
  }
  expect(f.resolveWorkflow).toHaveBeenCalledTimes(2);
  expect(f.list).not.toHaveBeenCalled();
  expect(f.live.size).toBe(0);
});

it('keeps unauthorized selection from reaching its detail or worker broker and cleans up on request abort', async () => {
  const f = fixture();
  const abort = new AbortController();
  const reader = (await f.send({ forwardedProps: { compositor: { workflowId: randomUUID() } } }, { signal: abort.signal })).body!.getReader();
  expect((await event(reader)).type).toBe('RUN_STARTED');
  expect(await event(reader)).toEqual({ type: 'STATE_SNAPSHOT', snapshot: { runs: [{
    id: workflowId, title: 'Release review', status: 'running', kind: 'javascript', completed: 0, total: 1,
  }] } });
  expect(f.status).not.toHaveBeenCalled();
  expect(f.listInteractions).not.toHaveBeenCalled();
  abort.abort();
  expect((await reader.read()).done).toBe(true);
  expect(f.live.size).toBe(0);
  expect(f.unsubscribed).toHaveBeenCalledTimes(1);
});

it('uses a terminal AG-UI error after the stream has opened and releases the listener', async () => {
  const f = fixture();
  f.list.mockImplementation(() => { throw Error('Private state failure'); });
  const reader = (await f.send()).body!.getReader();
  expect((await event(reader)).type).toBe('RUN_STARTED');
  expect(await event(reader)).toEqual({ type: 'RUN_ERROR', code: 'unavailable', message: 'Unable to read workflow state.' });
  expect((await reader.read()).done).toBe(true);
  expect(f.unsubscribed).toHaveBeenCalledTimes(1);
});

it('releases a subscription that aborts the request before returning, even if cleanup throws', async () => {
  const f = fixture();
  const abort = new AbortController();
  f.subscribe.mockImplementationOnce(() => {
    abort.abort();
    return () => {
      f.unsubscribed();
      throw Error('Broken listener cleanup');
    };
  });
  const reader = (await f.send({}, { signal: abort.signal })).body!.getReader();
  expect((await event(reader)).type).toBe('RUN_STARTED');
  expect((await reader.read()).done).toBe(true);
  expect(f.unsubscribed).toHaveBeenCalledTimes(1);
  expect(f.list).not.toHaveBeenCalled();
});
