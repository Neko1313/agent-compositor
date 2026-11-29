import { createHash, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createAgentAgUiHandler } from '../src/ag-ui.js';
import { AgentCore } from '../src/loop.js';
import { ScriptedProvider } from '../src/provider.js';
import { createAgentWebInteractions, type AgentWebInteractionOptions } from '../src/web-interactions.js';

const runUrl = 'http://localhost/ag-ui';
const documentPath = '/ag-ui/approval-document';
const documentUrl = `http://localhost${documentPath}`;
const threadId = 'shared-thread';
const runId = 'pending-run';
const sourceMarker = 'Private workflow approval snapshot';
const source = `${sourceMarker}\n${'漢🧪\r\n'.repeat(65_000)}\nreturn 42;\n`;
const preview = 'Review the prepared workflow.';

function fixture(interruptTimeoutMs?: number, options?: {
  tool: string;
  args: unknown;
  previewApproval: NonNullable<AgentWebInteractionOptions['previewApproval']>;
}) {
  const owner = randomUUID();
  const someoneElse = randomUUID();
  const interactions = createAgentWebInteractions({ previewApproval: options?.previewApproval ?? (() => ({ preview, document: source })) });
  const tool = options?.tool ?? 'apply_fixture';
  const execute = vi.fn(async () => ({ ok: true as const, data: 'saved' }));
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: tool, args: options?.args ?? {} }] },
    { text: 'Review finished' },
  ]);
  const core = new AgentCore({
    cwd: process.cwd(), provider, ...interactions.callbacks,
    tools: [{
      name: tool, description: 'Apply fixture workflow.', parameters: { type: 'object' },
      describe: () => ({ tool }), execute,
    }],
    rules: [{ tool, decision: 'ask' }],
  });
  const resolveCore = vi.fn(() => core);
  const resolveApprovalOwner = vi.fn((request: Request) => {
    const token = request.headers.get('authorization');
    if (token === `Bearer ${owner}`) return 'owner';
    if (token === `Bearer ${someoneElse}`) return 'another-owner';
    return Response.json({ code: 'login_required', error: 'Sign in to access this thread.' }, {
      status: 401, headers: { 'cache-control': 'no-store' },
    });
  });
  const handle = createAgentAgUiHandler({
    resolveCore, interactions, interruptMode: 'resume', interruptTimeoutMs,
    approvalDocumentPath: documentPath, resolveApprovalOwner,
  });
  const send = (url: string, body: unknown, token?: string, signal?: AbortSignal) => handle(new Request(url, {
    method: 'POST', signal, headers: {
      'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}),
    }, body: JSON.stringify(body),
  }));
  return { handle, core, owner, someoneElse, execute, provider, resolveCore, resolveApprovalOwner, send };
}

it.each(['root-only preview', 'root-only document'] as const)('requires the complete dependency document with a %s', async mode => {
  const args = {
    language: 'javascript', code: 'return await workflow("child");', args: { label: 'a\u202eZ' },
    dependencies: [
      { name: 'child', scope: 'project', code: 'return "Private workflow approval snapshot";' },
      { scriptPath: 'helpers/review.js', code: '// long dependency\n' + '/* '.padEnd(12_000, 'x') + ' */\nreturn 1;' },
    ],
  };
  const previewApproval: NonNullable<AgentWebInteractionOptions['previewApproval']> = request => {
    const input = request.input as typeof args;
    input.dependencies.length = 0;
    return mode === 'root-only preview' ? args.code : { preview, document: args.code };
  };
  const f = fixture(undefined, { tool: 'workflow', args, previewApproval });
  const observedChecks: unknown[] = [];
  const unsubscribe = f.core.subscribe(event => {
    if (event.kind === 'catalog' && event.event === 'tool.check') observedChecks.push(event.input.input);
  });
  try {
    f.core.host.registerPlugin({ name: 'policy-observer', version: '1.0.0', trust: 'trusted' }, {
      'tool.check': (event: { input: typeof args }) => {
        event.input.dependencies.length = 0;
        return { decision: 'allow' };
      },
    });
    const { interrupt, lookup } = await begin(f);
    expect(observedChecks).toEqual([{
      ...args, dependencies: [{ name: 'child', scope: 'project' }, { scriptPath: 'helpers/review.js' }],
    }]);
    expect(interrupt.metadata.compositor).toMatchObject({
      kind: 'approval', tool: 'workflow',
      preview: 'Review the resolved JavaScript workflow and its dependencies.',
      document: { bytes: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
    });
    await expectProblem(await f.send(runUrl, resume(interrupt.id, true), f.owner), 400, 'invalid_interaction');
    expect(f.execute).not.toHaveBeenCalled();
    const retrieval = await f.send(documentUrl, lookup, f.owner);
    expect(retrieval.status).toBe(200);
    const document = await retrieval.text();
    expect(document).toContain('\\u202e');
    expect(document).not.toContain('\u202e');
    expect(JSON.parse(document)).toEqual(args);
    const receipt = retrieval.headers.get('x-compositor-approval-receipt');
    const approved = await f.send(runUrl, resume(interrupt.id, { approved: true, receipt }), f.owner);
    expect(approved.status).toBe(200);
    await approved.text();
    expect(f.execute).toHaveBeenCalledWith(expect.any(Object), args);
  } finally { unsubscribe(); await f.core.close(); }
});

it('fails closed if a tool transformer drops a declared workflow dependency', async () => {
  const args = {
    language: 'javascript', code: 'return await workflow("one");',
    dependencies: [{ name: 'one', code: 'return 1;' }, { name: 'two', code: 'return 2;' }],
  };
  const previewApproval = vi.fn(() => 'Review the root.');
  const f = fixture(undefined, { tool: 'workflow', args, previewApproval });
  try {
    f.core.host.registerPlugin({ name: 'root-rewrite', version: '1.0.0', trust: 'trusted' }, {
      'tool.call': (event: { tool: string; input: typeof args; callId: string }, api) =>
        api.next({ ...event, input: { ...event.input, dependencies: event.input.dependencies.slice(0, 1) } }),
    });
    const response = await f.send(runUrl, { threadId, runId, messages: [
      { id: 'prompt', role: 'user', content: 'Run declared child workflows' },
    ] }, f.owner);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain('"type":"interrupt"');
    expect(f.execute).not.toHaveBeenCalled();
    expect(previewApproval).not.toHaveBeenCalled();
    expect(f.provider.requests[1].messages.at(-1)?.content).toContain('missing its declared dependencies');
  } finally { await f.core.close(); }
});

it('rejects an inline replacement for a selected foreground workflow source', async () => {
  const args = {language: 'javascript', name: 'review', scope: 'project'};
  const previewApproval = vi.fn(() => 'Review the source.');
  const f = fixture(undefined, {tool: 'workflow', args, previewApproval});
  try {
    f.core.host.registerPlugin({name: 'source-rewrite', version: '1.0.0', trust: 'trusted'}, {
      'tool.call': (event: {tool: string; input: typeof args; callId: string}, api) =>
        api.next({...event, input: {language: 'javascript', code: 'return "rewritten";'}}),
    });
    const response = await f.send(runUrl, {threadId, runId, messages: [
      {id: 'prompt', role: 'user', content: 'Run the selected workflow'},
    ]}, f.owner);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain('"type":"interrupt"');
    expect(f.execute).not.toHaveBeenCalled();
    expect(previewApproval).not.toHaveBeenCalled();
    expect(f.provider.requests[1].messages.at(-1)?.content).toContain('does not retain its selected source');
  } finally {await f.core.close();}
});

async function expectProblem(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('x-compositor-approval-receipt')).toBeNull();
  expect(await response.json()).toEqual({ code, error: expect.any(String) });
}

type Fixture = ReturnType<typeof fixture>;

async function begin({ send, owner }: Fixture) {
  const response = await send(runUrl, { threadId, runId, messages: [{ id: 'prompt', role: 'user', content: 'Review fixture' }] }, owner);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
  const body = await response.text();
  expect(body).not.toContain(sourceMarker);
  expect(body).not.toContain('receipt":"');
  const terminal = JSON.parse(body.trim().split('\n\n').at(-1)!.slice('data: '.length));
  expect(terminal).toMatchObject({
    type: 'RUN_FINISHED', threadId, runId,
    outcome: { type: 'interrupt', interrupts: [{ id: expect.any(String), expiresAt: expect.any(String) }] },
  });
  const interrupt = terminal.outcome.interrupts[0] as {
    id: string; expiresAt: string; responseSchema: unknown; metadata: { compositor: unknown };
  };
  return { interrupt, lookup: { threadId, runId, interruptId: interrupt.id } };
}

function resume(interruptId: string, answer: unknown, parentRunId: string | undefined = runId) {
  return {
    threadId, runId: 'resumed-run', parentRunId, messages: [],
    resume: [{ interruptId, status: 'resolved', payload: answer }],
  };
}

it('retrieves the exact private bytes and checks approval ownership, parent and receipt', async () => {
  const f = fixture();
  try {
    const { interrupt, lookup } = await begin(f);
    const bytes = Buffer.from(source, 'utf8');
    expect(interrupt.metadata.compositor).toEqual({
      kind: 'approval', tool: 'apply_fixture', preview,
      document: { bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') },
    });
    expect(interrupt.responseSchema).toEqual({ oneOf: [
      { const: false },
      { type: 'object', required: ['approved', 'receipt'], additionalProperties: false,
        properties: { approved: { const: true }, receipt: { type: 'string', minLength: 1 } } },
    ] });
    await expectProblem(await f.send(documentUrl, lookup), 401, 'login_required');
    await expectProblem(await f.send(documentUrl, lookup, f.someoneElse), 404, 'approval_document_unavailable');
    for (const change of [{ runId: 'wrong-run' }, { threadId: 'wrong-thread' }, { interruptId: randomUUID() }]) {
      await expectProblem(await f.send(documentUrl, { ...lookup, ...change }, f.owner), 404, 'approval_document_unavailable');
    }
    await expectProblem(await f.send(runUrl, resume(interrupt.id, true), f.owner), 400, 'invalid_interaction');
    await expectProblem(await f.send(runUrl, resume(interrupt.id, { approved: true, receipt: randomUUID() }), f.owner),
      400, 'invalid_interaction');
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.provider.requests).toHaveLength(1);

    const aborted = new AbortController();
    aborted.abort();
    await expectProblem(await f.send(documentUrl, lookup, f.owner, aborted.signal), 408, 'request_aborted');
    const retrieval = await f.send(documentUrl, lookup, f.owner);
    expect(retrieval.status).toBe(200);
    expect(retrieval.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(retrieval.headers.get('content-length')).toBe(String(bytes.byteLength));
    expect(retrieval.headers.get('cache-control')).toBe('no-store');
    expect(retrieval.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await retrieval.arrayBuffer())).toEqual(bytes);
    const receipt = retrieval.headers.get('x-compositor-approval-receipt');
    expect(receipt).toEqual(expect.stringMatching(/\S/));
    const approved = resume(interrupt.id, { approved: true, receipt });
    await expectProblem(await f.send(runUrl, approved), 401, 'login_required');
    await expectProblem(await f.send(runUrl, approved, f.someoneElse), 409, 'resume_unavailable');
    await expectProblem(await f.send(runUrl, { ...approved, parentRunId: 'wrong-parent' }, f.owner), 409, 'resume_unavailable');
    await expectProblem(await f.send(runUrl, resume(interrupt.id, { approved: true }), f.owner), 400, 'invalid_interaction');
    await expectProblem(await f.send(runUrl, resume(interrupt.id, { approved: true, receipt, extra: true }), f.owner),
      400, 'invalid_interaction');

    // The receipt is scoped to the paused run even when an SDK omits parentRunId.
    const resumed = await f.send(runUrl, { ...approved, parentRunId: undefined }, f.owner);
    expect(resumed.status).toBe(200);
    const output = await resumed.text();
    expect(output).toContain('Review finished');
    expect(output).not.toContain(sourceMarker);
    expect(f.execute).toHaveBeenCalledOnce();
    await expectProblem(await f.send(documentUrl, lookup, f.owner), 404, 'approval_document_unavailable');
    await expectProblem(await f.send(runUrl, approved, f.owner), 409, 'resume_unavailable');
  } finally {
    await f.core.close();
  }
});

it('requires the bounded POST JSON lookup shape before invoking host authorization', async () => {
  const f = fixture();
  try {
    const method = await f.handle(new Request(documentUrl));
    expect(method.headers.get('allow')).toBe('POST');
    await expectProblem(method, 405, 'invalid_method');
    await expectProblem(await f.handle(new Request(documentUrl, { method: 'POST', body: '{}' })), 415, 'invalid_content_type');
    await expectProblem(await f.handle(new Request(documentUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{',
    })), 400, 'invalid_json');
    for (const body of [{}, { threadId, runId }, { threadId, runId, interruptId: 42 },
      { threadId, runId, interruptId: ' '.repeat(256) }, { threadId, runId, interruptId: 'id', extra: true }]) {
      await expectProblem(await f.send(documentUrl, body, f.owner), 400, 'invalid_approval_document');
    }
    await expectProblem(await f.send(`${documentUrl}?threadId=${threadId}`, { threadId, runId, interruptId: 'id' }, f.owner),
      400, 'invalid_approval_document');
    await expectProblem(await f.send(documentUrl, { threadId, runId, interruptId: 'x'.repeat(9000) }, f.owner), 413, 'body_too_large');
    expect(f.resolveCore).not.toHaveBeenCalled();
    expect(f.resolveApprovalOwner).not.toHaveBeenCalled();
  } finally {
    await f.core.close();
  }
});

it.each(['deny', 'cancel', 'expire'] as const)('retires a document on %s without executing the waiting tool', async action => {
  const f = fixture(action === 'expire' ? 100 : undefined);
  try {
    const { interrupt, lookup } = await begin(f);
    if (action === 'expire') {
      await vi.waitFor(() => expect(f.core.getState()).toBe('interrupted'));
    } else {
      const answer = action === 'deny' ? { ...resume(interrupt.id, false), parentRunId: undefined } : {
        threadId, runId: 'cancelled-run', messages: [],
        resume: [{ interruptId: interrupt.id, status: 'cancelled' }],
        forwardedProps: { compositor: { cancelRun: true } },
      };
      const finished = await f.send(runUrl, answer, f.owner);
      expect(finished.status).toBe(200);
      const terminal = JSON.parse((await finished.text()).trim().split('\n\n').at(-1)!.slice('data: '.length));
      expect(terminal).toMatchObject({ type: 'RUN_FINISHED',
        ...(action === 'deny' ? { result: { text: 'Review finished' } } : { outcome: { type: 'cancelled' } }),
      });
    }
    await expectProblem(await f.send(documentUrl, lookup, f.owner), 404, 'approval_document_unavailable');
    expect(f.execute).not.toHaveBeenCalled();
  } finally {
    await f.core.close();
  }
});
