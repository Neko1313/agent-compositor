import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createAgentAgUiHandler, type AgentAgUiHandlerOptions } from '../src/ag-ui.js';
import { AgentCore } from '../src/loop.js';
import { ScriptedProvider } from '../src/provider.js';
import { createAgentWebInteractions } from '../src/web-interactions.js';

const endpoint = 'http://localhost/ag-ui';
const documentPath = '/ag-ui/approval-document';
const threadId = 'owned-thread';
const tool = 'record_note';
const privateInput = 'private prepared notes';
const privateOutput = 'private tool output';
const document = `${privateInput}\n${'Source snapshot.\n'.repeat(700)}`;
const payload = { name: 'save-note' };
const startInput = {
  threadId, runId: 'action', messages: [], tools: [], forwardedProps: { compositor: { action: payload } },
};

function fixture(options: { ask?: boolean; attachDocument?: boolean; interruptTimeoutMs?: number;
  resolve?: AgentAgUiHandlerOptions['resolveUserAction']; } = {}) {
  const interactions = createAgentWebInteractions({ previewApproval: () => options.attachDocument
    ? { preview: 'Review the fixture document.', document } : 'Save one note.' });
  const provider = new ScriptedProvider([{ text: 'Chat still works.' }]);
  const execute = vi.fn(async () => ({ ok: true as const, data: { id: 'saved', secret: privateOutput } }));
  const core = new AgentCore({
    cwd: process.cwd(), provider, controlTools: [], ...interactions.callbacks,
    tools: [{ name: tool, description: 'Save a fixture note.', parameters: { type: 'object' }, describe: () => ({ tool }), execute }],
    rules: [{ tool, decision: options.ask ? 'ask' : 'allow' }],
  });
  const credentials = { owner: randomUUID(), other: randomUUID() };
  const resolveCore = vi.fn(() => core);
  const resolveApprovalOwner = vi.fn((request: Request) => {
    const auth = request.headers.get('authorization');
    if (auth === `Bearer ${credentials.owner}`) return 'owner';
    if (auth === `Bearer ${credentials.other}`) return 'another-owner';
    return Response.json({ code: 'login_required', error: 'Sign in to access this thread.' }, {
      status: 401, headers: { 'cache-control': 'no-store' },
    });
  });
  const resolve = vi.fn((request: Request, threadId: string, action: unknown) => options.resolve
    ? options.resolve(request, threadId, action)
    : JSON.stringify(action) === JSON.stringify(payload)
      ? { tool, args: { text: privateInput }, projectResult: (output: unknown) => ({ id: (output as { id: string }).id }) }
      : Response.json({ code: 'unknown_action', error: 'The selected action is unavailable.' }, {
        status: 404, headers: { 'cache-control': 'no-store' },
      }));
  const config: AgentAgUiHandlerOptions = { resolveCore, resolveApprovalOwner, interactions, interruptMode: 'resume',
    resolveUserAction: resolve, ...(options.attachDocument ? { approvalDocumentPath: documentPath } : {}),
    interruptTimeoutMs: options.interruptTimeoutMs };
  const handler = createAgentAgUiHandler(config);
  function request(input: unknown, actor: keyof typeof credentials | 'anonymous' = 'owner', url = endpoint) {
    return new Request(url, { method: 'POST', body: JSON.stringify(input), headers: {
      'content-type': 'application/json', ...(actor === 'anonymous' ? {} : { authorization: `Bearer ${credentials[actor]}` }),
    } });
  }
  return { config, core, execute, handler, request, provider, resolve, resolveApprovalOwner, resolveCore };
}

function resume(interruptId: string, decision: { status: 'resolved'; payload: unknown } | { status: 'cancelled' }) {
  return { threadId, runId: 'continuation', parentRunId: 'action', messages: [], resume: [{ interruptId, ...decision }] };
}

async function problem(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ code, error: expect.any(String) });
}

async function events(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
  expect(response.headers.get('cache-control')).toBe('no-store');
  const wire = await response.text();
  expect(wire).not.toContain(privateInput);
  expect(wire).not.toContain(privateOutput);
  return wire.trim().split('\n\n').map(frame => {
    expect(frame.startsWith('data: ')).toBe(true);
    return JSON.parse(frame.slice(6));
  });
}

async function openInterrupt(f: ReturnType<typeof fixture>) {
  const [opening, terminal] = await events(await f.handler(f.request(startInput)));
  expect(opening).toEqual({ type: 'RUN_STARTED', threadId, runId: 'action', protocolVersion: '1.0' });
  expect(terminal).toMatchObject({ type: 'RUN_FINISHED', threadId, runId: 'action', outcome: {
    type: 'interrupt', interrupts: [{ id: expect.any(String), reason: 'confirmation' }],
  } });
  return terminal.outcome.interrupts[0].id as string;
}

it('runs only the tool chosen by the authenticated host and emits only its public projection', async () => {
  const f = fixture();
  try {
    const request = f.request(startInput);
    expect(await events(await f.handler(request))).toEqual([
      { type: 'RUN_STARTED', threadId, runId: 'action', protocolVersion: '1.0' },
      { type: 'RUN_FINISHED', threadId, runId: 'action', result: { status: 'completed', action: { id: 'saved' } } },
    ]);
    expect(f.resolve).toHaveBeenCalledExactlyOnceWith(request, threadId, payload);
    expect(f.execute).toHaveBeenCalledExactlyOnceWith(expect.anything(), { text: privateInput });
    expect(f.provider.requests).toEqual([]);
    expect(f.core.getMessages()).not.toContainEqual(expect.objectContaining({ role: 'user' }));
  } finally { await f.core.close(); }
});

it('rejects mixed input, unknown host actions and missing authentication before any tool is selected', async () => {
  const f = fixture();
  try {
    const messages = [{ id: 'user', role: 'user', content: 'Hello' }];
    await problem(await f.handler(f.request({ ...startInput, messages })), 400, 'invalid_user_action');
    await problem(await f.handler(f.request({ ...startInput, resume: [{ interruptId: 'pending', status: 'cancelled' }] })),
      400, 'invalid_user_action');
    await problem(await f.handler(f.request({ ...startInput, tools: [{ name: tool }] })), 400, 'unsupported_run_input');
    await problem(await f.handler(f.request(startInput, 'anonymous')), 401, 'login_required');
    await problem(await createAgentAgUiHandler({ ...f.config, interruptMode: 'custom' })(f.request(startInput)),
      400, 'unsupported_run_input');
    await problem(await createAgentAgUiHandler({ ...f.config, resolveApprovalOwner: undefined })(f.request(startInput)),
      400, 'unsupported_run_input');
    expect(f.resolve).not.toHaveBeenCalled();
    await problem(await f.handler(f.request({ ...startInput, forwardedProps: { compositor: { action: { tool } } } })),
      404, 'unknown_action');
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.provider.requests).toEqual([]);
    const chat = await events(await f.handler(f.request({ threadId, runId: 'chat', messages })));
    expect(chat.at(-1)).toMatchObject({ type: 'RUN_FINISHED', result: { status: 'complete', text: 'Chat still works.' } });
  } finally { await f.core.close(); }
});

it('preserves the action owner and private approval receipt across native resume', async () => {
  const f = fixture({ ask: true, attachDocument: true });
  try {
    const interruptId = await openInterrupt(f);
    expect(f.execute).not.toHaveBeenCalled();
    const lookup = { threadId, runId: 'action', interruptId };
    const documentUrl = new URL(documentPath, endpoint).href;
    await problem(await f.handler(f.request(lookup, 'other', documentUrl)), 404, 'approval_document_unavailable');
    await problem(await f.handler(f.request(lookup, 'anonymous', documentUrl)), 401, 'login_required');
    await problem(await f.handler(f.request({ ...startInput, runId: 'second-action' })), 409, 'conversation_unavailable');
    const chat = { threadId, runId: 'parallel-chat', messages: [{ id: 'prompt', role: 'user', content: 'Hello' }] };
    await problem(await f.handler(f.request(chat)), 409, 'conversation_unavailable');
    await problem(await f.handler(f.request(resume(interruptId, { status: 'resolved', payload: true }), 'other')), 409, 'resume_unavailable');
    await problem(await f.handler(f.request(resume(interruptId, { status: 'resolved', payload: true }))), 400, 'invalid_interaction');
    const snapshot = await f.handler(f.request(lookup, 'owner', documentUrl));
    expect(snapshot.status).toBe(200);
    expect(snapshot.headers.get('cache-control')).toBe('no-store');
    expect(await snapshot.text()).toBe(document);
    const receipt = snapshot.headers.get('x-compositor-approval-receipt');
    expect(receipt).toMatch(/^[a-f0-9-]{36}$/);
    const decision = resume(interruptId, { status: 'resolved', payload: { approved: true, receipt } });
    const continued = await events(await f.handler(f.request(decision)));
    expect(continued).toEqual([
      { type: 'RUN_STARTED', threadId, runId: 'continuation', parentRunId: 'action', protocolVersion: '1.0' },
      { type: 'RUN_FINISHED', threadId, runId: 'continuation', result: { status: 'completed', action: { id: 'saved' } } },
    ]);
    await problem(await f.handler(f.request(decision)), 409, 'resume_unavailable');
    await problem(await f.handler(f.request(lookup, 'owner', documentUrl)), 404, 'approval_document_unavailable');
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(f.provider.requests).toEqual([]);
  } finally { await f.core.close(); }
});

it.each(['deny', 'cancel'] as const)('allows the owner to %s without executing the pending action', async outcome => {
  const f = fixture({ ask: true });
  try {
    const interruptId = await openInterrupt(f);
    const input = outcome === 'deny' ? resume(interruptId, { status: 'resolved', payload: false }) : {
      ...resume(interruptId, { status: 'cancelled' }), forwardedProps: { compositor: { cancelRun: true } },
    };
    await problem(await f.handler(f.request(input, 'other')), 409, 'resume_unavailable');
    const continued = await events(await f.handler(f.request(input)));
    expect(continued.at(-1)).toEqual(outcome === 'deny'
      ? { type: 'RUN_ERROR', code: 'user_action_failed', message: 'The user action could not be completed.' }
      : { type: 'RUN_FINISHED', threadId, runId: 'continuation', outcome: { type: 'cancelled' } });
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.provider.requests).toEqual([]);
  } finally { await f.core.close(); }
});

it('rechecks exclusive admission after an asynchronous host resolver returns', async () => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const f = fixture({ ask: true, async resolve(request) {
    if (request.headers.get('x-hold-resolution')) await blocked;
    return { tool, args: { text: privateInput } };
  } });
  try {
    const asked = f.request({ ...startInput, runId: 'early-request' });
    asked.headers.set('x-hold-resolution', 'yes');
    const early = f.handler(asked);
    await vi.waitFor(() => expect(f.resolve).toHaveBeenCalledTimes(1));
    const interruptId = await openInterrupt(f);
    release();
    await problem(await early, 409, 'conversation_unavailable');
    const completed = await events(await f.handler(f.request(resume(interruptId, { status: 'resolved', payload: true }))));
    expect(completed.at(-1)).toEqual({ type: 'RUN_FINISHED', threadId, runId: 'continuation', result: { status: 'completed' } });
    expect(f.execute).toHaveBeenCalledTimes(1);
  } finally { release(); await f.core.close(); }
});

it('expires the approval and releases the exclusive action without executing', async () => {
  const f = fixture({ ask: true, interruptTimeoutMs: 50 });
  try {
    const interrupt = await openInterrupt(f);
    await vi.waitFor(() => expect(f.core.hasActiveOperations).toBe(false));
    await problem(await f.handler(f.request(resume(interrupt, { status: 'resolved', payload: true }))), 409, 'resume_unavailable');
    expect(f.execute).not.toHaveBeenCalled();
    const chat = { threadId, runId: 'next-chat', messages: [{ id: 'prompt', role: 'user', content: 'Continue with chat' }] };
    expect((await events(await f.handler(f.request(chat)))).at(-1))
      .toMatchObject({ type: 'RUN_FINISHED', result: { status: 'complete', text: 'Chat still works.' } });
  } finally { await f.core.close(); }
});

it('reports a projection failure without including the raw successful tool result', async () => {
  const f = fixture({ resolve: () => ({ tool, args: { text: privateInput },
    projectResult: () => { throw Error(privateOutput); } }) });
  try {
    const completed = await events(await f.handler(f.request(startInput)));
    expect(completed.at(-1)).toEqual({ type: 'RUN_ERROR', code: 'user_action_failed', message: 'The user action could not be completed.' });
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(f.provider.requests).toEqual([]);
  } finally { await f.core.close(); }
});
