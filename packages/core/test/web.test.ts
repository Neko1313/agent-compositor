import { once } from 'node:events';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { AgentCore } from '../src/loop.js';
import { ScriptedProvider } from '../src/provider.js';
import { createAgentWebInteractions } from '../src/web-interactions.js';
import { createAgentTurnHandler } from '../src/web.js';

const url = 'http://localhost/turn';
const json = { 'content-type': 'application/json' };
const post = (text: string, signal?: AbortSignal) => new Request(url, {
  method: 'POST', headers: json, body: JSON.stringify({ text }), signal,
});
const respond = (event: { turnId: string; requestId: string }, answer: unknown, endpoint = url) => new Request(endpoint, {
  method: 'POST', headers: json,
  body: JSON.stringify({ type: 'interaction.response', turnId: event.turnId, requestId: event.requestId, answer }),
});

async function* events(response: Response) {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) yield JSON.parse(line);
    }
    expect(buffer).toBe('');
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function allEvents(response: Response) {
  const result = [];
  for await (const event of events(response)) result.push(event);
  return result;
}

it('streams a browser-compatible HTTP turn before completion and reuses the host conversation', async () => {
  const provider = new ScriptedProvider([{ text: 'Проверил 🧪', hold: true }, { text: 'Следующий ответ' }]);
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [], controlTools: [], systemPrompt: 'host-only text' });
  const handle = createAgentTurnHandler({ resolveCore: request => {
    if (request.headers.get('authorization') !== 'Bearer test-only') return Response.json({ code: 'denied' }, { status: 401 });
    if (new URL(request.url).pathname !== '/conversation/fixtures') return Response.json({ code: 'missing' }, { status: 404 });
    return core;
  } });
  const server = createServer(async (incoming, outgoing) => {
    const abort = new AbortController();
    outgoing.on('close', () => { if (!outgoing.writableFinished) abort.abort(); });
    const body = Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>;
    const init = { method: incoming.method, headers: new Headers(incoming.headers as Record<string, string>), body, duplex: 'half' as const, signal: abort.signal };
    try {
      const response = await handle(new Request(`http://${incoming.headers.host}${incoming.url}`, init));
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]).on('error', () => outgoing.destroy()).pipe(outgoing);
      else outgoing.end();
    } catch {
      outgoing.destroy();
    }
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Expected a TCP port');
    const endpoint = `http://127.0.0.1:${address.port}/conversation/fixtures`;
    const body = JSON.stringify({ text: 'Проверь фикстуры' });
    const authorized = { method: 'POST', headers: { ...json, authorization: 'Bearer test-only' }, body };
    expect((await fetch(endpoint, { method: 'POST', headers: json, body })).status).toBe(401);
    expect((await fetch(`${endpoint}-missing`, authorized)).status).toBe(404);
    const response = await fetch(endpoint, authorized);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/x-ndjson; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const iterator = events(response);
    const opened = (await iterator.next()).value;
    expect(opened).toEqual({ type: 'turn.start', turnId: expect.any(String) });
    expect((await iterator.next()).value).toEqual({ type: 'assistant.delta', turnId: opened.turnId, delta: 'Проверил 🧪' });
    const busy = await fetch(endpoint, authorized);
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ code: 'conversation_unavailable', error: 'The conversation cannot accept another turn.' });
    expect(core.getState()).toBe('running');
    provider.release();
    expect((await iterator.next()).value).toEqual({ type: 'turn.complete', turnId: opened.turnId, text: 'Проверил 🧪' });
    expect((await iterator.next()).done).toBe(true);
    const next = await fetch(endpoint, { ...authorized, body: JSON.stringify({ text: 'Итог?' }) });
    expect((await allEvents(next)).at(-1)).toMatchObject({ type: 'turn.complete', text: 'Следующий ответ' });
    expect(provider.requests[1].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: 'Проверь фикстуры' }),
      expect.objectContaining({ role: 'assistant', content: 'Проверил 🧪' }),
    ]));
  } finally {
    await core.close();
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
});

it('validates the body and propagates a host denial without admitting a turn', async () => {
  const provider = new ScriptedProvider([]);
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [] });
  const handle = createAgentTurnHandler({ resolveCore: request => request.headers.has('x-deny')
    ? Response.json({ code: 'forbidden', error: 'This conversation belongs to another account.' }, { status: 403 }) : core });
  try {
    const method = await handle(new Request(url));
    expect(method.status).toBe(405);
    expect(method.headers.get('allow')).toBe('POST');
    expect(await method.json()).toMatchObject({ code: 'invalid_method', error: expect.any(String) });
    for (const [init, status, code] of [
      [{ body: '{}' }, 415, 'invalid_content_type'],
      [{ headers: json, body: '{broken' }, 400, 'invalid_json'],
      [{ headers: json }, 400, 'invalid_prompt'],
      [{ headers: json, body: '{"text":2}' }, 400, 'invalid_prompt'],
      [{ headers: json, body: '{"text":" "}' }, 400, 'invalid_prompt'],
      [{ headers: json, body: JSON.stringify({ text: 'é'.repeat(40_000) }) }, 413, 'prompt_too_large'],
      [{ headers: { ...json, 'content-length': '65537' }, body: '{}' }, 413, 'prompt_too_large'],
      [{ headers: { ...json, 'x-deny': '1' }, body: '{}' }, 403, 'forbidden'],
    ] as const) {
      const response = await handle(new Request(url, { method: 'POST', ...init }));
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ code, error: expect.any(String) });
    }
    const unavailable = createAgentTurnHandler({ resolveCore: () => { throw Error('private connection data'); } });
    const failure = await unavailable(post('Try again'));
    expect(failure.status).toBe(500);
    expect(await failure.json()).toEqual({ code: 'turn_unavailable', error: 'The conversation could not start.' });
    expect(provider.requests).toHaveLength(0);
  } finally {
    await core.close();
  }
});

it('shares prompt composition and the host approval path with a tool-enabled HTTP turn', async () => {
  const args = { text: 'private-tool-arguments' };
  const calls: unknown[] = [];
  const approvals: unknown[] = [];
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: 'record_draft', args }] }, { text: 'Permission was denied.' },
    { toolCalls: [{ name: 'record_draft', args }] }, { text: 'The draft was recorded.' },
  ]);
  const core = new AgentCore({ cwd: process.cwd(), provider, controlTools: [], tools: [{
    name: 'record_draft', description: 'Record a draft in the fixture.',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    describe: () => ({ tool: 'record_draft' }),
    async execute(_context, input) {
      calls.push(input);
      return { ok: true, data: 'private-tool-result' };
    },
  }], rules: [{ tool: 'record_draft', decision: 'ask' }], async onApproval(request) {
    approvals.push(request.input);
    return approvals.length === 2;
  } });
  core.host.registerPlugin({ name: 'web-test-instructions', version: '1.0.0', trust: 'trusted' }, {
    'prompt.compose': () => ({ sections: [{ id: 'drafts', text: 'Use the draft tool when requested.' }] }),
  });
  const handle = createAgentTurnHandler({ resolveCore: () => core });
  try {
    const denied = await allEvents(await handle(post('Record this draft')));
    expect(denied.at(-1)).toMatchObject({ type: 'turn.complete', text: 'Permission was denied.' });
    expect(calls).toEqual([]);
    const approved = await allEvents(await handle(post('Record a new draft')));
    expect(approved.at(-1)).toMatchObject({ type: 'turn.complete', text: 'The draft was recorded.' });
    expect(approvals).toEqual([args, args]);
    expect(calls).toEqual([args]);
    expect(provider.requests[0].messages[0]).toMatchObject({ role: 'system', content: 'Use the draft tool when requested.' });
    expect(JSON.stringify([...denied, ...approved])).not.toMatch(/private-tool-|Use the draft tool/);
  } finally {
    await core.close();
  }
});

it('puts a one-time reviewed tool decision on the owned stream and rejects other conversations and stale replies', async () => {
  const interactions = createAgentWebInteractions({ previewApproval: approval =>
    approval.tool === 'record_draft' ? 'Append one note to the test fixture.' : undefined });
  const execute = vi.fn(async () => ({ ok: true as const, data: 'private result' }));
  const toolCall = { toolCalls: [{ name: 'record_draft', args: { text: 'private argument' } }] };
  const provider = new ScriptedProvider([toolCall, { text: 'Recorded' }, toolCall, { text: 'Declined' }]);
  const core = new AgentCore({
    cwd: process.cwd(), provider, controlTools: [], ...interactions.callbacks,
    tools: [{
      name: 'record_draft', description: 'Record a draft in memory.',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      describe: () => ({ tool: 'record_draft' }), execute,
    }],
    rules: [{ tool: 'record_draft', decision: 'ask' }],
  });
  const other = new AgentCore({ cwd: process.cwd(), provider: new ScriptedProvider([]), ...interactions.callbacks });
  const handle = createAgentTurnHandler({
    resolveCore: request => new URL(request.url).pathname === '/other' ? other : core, interactions,
  });
  try {
    const approved = events(await handle(post('Record a note')));
    const started = (await approved.next()).value;
    const pending = (await approved.next()).value;
    expect(pending).toEqual({
      type: 'interaction.request', turnId: started.turnId, requestId: expect.any(String),
      request: { kind: 'approval', tool: 'record_draft', preview: 'Append one note to the test fixture.' },
    });
    expect(execute).not.toHaveBeenCalled();
    expect((await handle(respond(pending, true, 'http://localhost/other'))).status).toBe(409);
    expect((await handle(respond(pending, { allow: true, scope: 'project' }))).status).toBe(400);
    expect((await handle(respond(pending, true))).status).toBe(204);
    expect((await handle(respond(pending, true))).status).toBe(409);
    expect((await approved.next()).value).toEqual({
      type: 'interaction.closed', turnId: pending.turnId, requestId: pending.requestId,
    });
    for await (const event of approved) expect(JSON.stringify(event)).not.toContain('private');
    expect(execute).toHaveBeenCalledTimes(1);

    const declined = events(await handle(post('Record another note')));
    await declined.next();
    const second = (await declined.next()).value;
    expect(second.type).toBe('interaction.request');
    expect(second.requestId).not.toBe(pending.requestId);
    expect((await handle(respond(second, false))).status).toBe(204);
    for await (const _ of declined) { /* consume through turn completion */ }
    expect(execute).toHaveBeenCalledTimes(1);
  } finally {
    await Promise.all([core.close(), other.close()]);
  }
});

it('routes a foreground child questionnaire through the parent web turn and uses shared answer validation', async () => {
  const interactions = createAgentWebInteractions();
  const form = { title: 'Choose the options', questions: [{
    id: 'target', question: 'Where?', options: ['Local', 'Remote'], allowOther: false,
  }, {
    id: 'checks', question: 'Which checks?', options: ['Types', 'Tests'], multi: true,
  }] };
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: 'task', args: { prompt: 'private delegated prompt' } }] },
    { toolCalls: [{ name: 'ask_questions', args: form }] },
    { text: 'Child done' }, { text: 'Parent done' },
  ]);
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [], ...interactions.callbacks });
  const handle = createAgentTurnHandler({ resolveCore: () => core, interactions });
  try {
    const output = events(await handle(post('Delegate')));
    const started = (await output.next()).value;
    const pending = (await output.next()).value;
    expect(pending).toEqual({
      type: 'interaction.request', turnId: started.turnId, requestId: expect.any(String),
      request: { kind: 'questions', ...form },
    });
    const answer = { answers: [{ id: 'target', selected: ['Local'] }, { id: 'checks', selected: ['Types', 'Tests'] }] };
    expect((await handle(respond(pending, { answers: [answer.answers[0]] }))).status).toBe(400);
    expect((await handle(respond(pending, { answers: [
      { id: 'target', selected: [], text: 'Other' }, answer.answers[1],
    ] }))).status).toBe(400);
    expect((await handle(respond(pending, answer))).status).toBe(204);
    let last;
    for await (const event of output) last = event;
    expect(last).toMatchObject({ type: 'turn.complete', text: 'Parent done' });
    expect(JSON.stringify(provider.requests[2].messages)).toContain('"Types","Tests"');
  } finally {
    await core.close();
  }
});

it('drops a pending question when its response body is disconnected and lets the next turn run', async () => {
  const interactions = createAgentWebInteractions();
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: 'ask_user', args: { question: 'Where?' } }] }, { text: 'Next turn' },
  ]);
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [], ...interactions.callbacks });
  const handle = createAgentTurnHandler({ resolveCore: () => core, interactions });
  try {
    const output = events(await handle(post('Ask a question')));
    await output.next();
    const pending = (await output.next()).value;
    expect(pending).toMatchObject({ type: 'interaction.request', request: { kind: 'questions' } });
    await output.return(undefined);
    expect((await handle(respond(pending, { answers: [{ id: 'answer', selected: [], text: 'Too late' }] }))).status).toBe(409);
    await vi.waitFor(() => expect(core.getState()).toBe('interrupted'));
    expect((await allEvents(await handle(post('Continue')))).at(-1)).toMatchObject({ type: 'turn.complete', text: 'Next turn' });
  } finally {
    await core.close();
  }
});

it('accepts multibyte questionnaire answers above the prompt body limit', async () => {
  const interactions = createAgentWebInteractions();
  const questions = Array.from({ length: 8 }, (_, index) => ({ id: `q${index}`, question: `Item ${index}?` }));
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: 'ask_questions', args: { questions } }] }, { text: 'Received all answers' },
  ]);
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [], ...interactions.callbacks });
  const handle = createAgentTurnHandler({ resolveCore: () => core, interactions });
  try {
    expect((await handle(post('界'.repeat(24_000)))).status).toBe(413);
    const output = events(await handle(post('Ask a questionnaire')));
    await output.next();
    const pending = (await output.next()).value;
    expect(pending).toMatchObject({ type: 'interaction.request', request: { kind: 'questions' } });
    const answer = { answers: questions.map(({ id }) => ({ id, selected: [], text: '界'.repeat(4_000) })) };
    expect((await handle(respond(pending, answer))).status).toBe(204);
    let last;
    for await (const event of output) last = event;
    expect(last).toMatchObject({ type: 'turn.complete', text: 'Received all answers' });
  } finally {
    await core.close();
  }
});

it('asks about an attachment during prompt preparation without exposing unrelated reads', async () => {
  const preview = vi.fn(() => 'Read the selected workspace attachment.');
  const interactions = createAgentWebInteractions({ previewApproval: preview });
  const provider = new ScriptedProvider([{ text: 'Attachment processed' }]);
  const core: AgentCore = new AgentCore({
    cwd: process.cwd(), provider, tools: [], ...interactions.callbacks,
    rules: [{ tool: 'read', decision: 'ask' }],
    async preparePrompt(text) {
      await core.authorizeAttachment('package.json');
      return `${text}\nAttachment prepared`;
    },
  });
  const handle = createAgentTurnHandler({ resolveCore: () => core, interactions });
  try {
    const output = events(await handle(post('Review my attachment')));
    const pending = (await output.next()).value;
    expect(pending).toMatchObject({
      type: 'interaction.request', request: { kind: 'approval', tool: 'read', preview: 'Read the selected workspace attachment.' },
    });
    expect(provider.requests).toHaveLength(0);
    await expect(core.authorizeAttachment('README.md')).rejects.toThrow('Attachment permission denied');
    expect(preview).toHaveBeenCalledTimes(1);
    expect((await handle(respond(pending, true))).status).toBe(204);
    let last;
    for await (const event of output) last = event;
    expect(last).toMatchObject({ type: 'turn.complete', text: 'Attachment processed' });
    expect(provider.requests[0].messages.at(-1)?.content).toBe('Review my attachment\nAttachment prepared');
  } finally {
    await core.close();
  }
});

it.each(['body', 'request'] as const)('cancels only the HTTP-owned turn when the client cancels its %s', async kind => {
  const provider = new ScriptedProvider([
    { text: 'held response', hold: true }, { text: 'continued response' }, { text: 'queued response' },
  ]);
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [] });
  const another = new AgentCore({ cwd: process.cwd(), provider: new ScriptedProvider([{ text: 'other result', hold: true }]), tools: [] });
  const handle = createAgentTurnHandler({ resolveCore: request => new URL(request.url).pathname === '/other' ? another : core });
  const controller = new AbortController();
  let settled: Promise<void> | undefined;
  try {
    const response = await handle(post('Hold this turn', controller.signal));
    const reader = response.body!.getReader();
    await reader.read();
    await reader.read();
    const separate = await handle(new Request('http://localhost/other', { method: 'POST', headers: json, body: '{"text":"Separate conversation"}' }));
    const separateReader = separate.body!.getReader();
    await separateReader.read();
    await separateReader.read();

    const pending = core.dispatchInput('Keep this unrelated queued input');
    expect(await pending.admitted).toBe('queued');
    settled = pending.completion;
    if (kind === 'request') {
      controller.abort();
      await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' });
    } else await reader.cancel();
    await vi.waitFor(() => expect(core.getState()).toBe('interrupted'));
    expect(another.getState()).toBe('running');
    expect(provider.requests).toHaveLength(1);
    const continued = await handle(post('Continue from web'));
    expect((await allEvents(continued)).at(-1)).toMatchObject({ type: 'turn.complete', text: 'continued response' });
    await settled;
    await vi.waitFor(() => expect(provider.requests).toHaveLength(3));
    expect(provider.requests.at(-1)?.messages.at(-1)?.content).toBe('Keep this unrelated queued input');
    await vi.waitFor(() => expect(core.getState()).toBe('idle'));
    await separateReader.cancel();
  } finally {
    await Promise.all([core.close(), another.close()]);
    await settled;
  }
});

it('does not let an expired Core handle cancel its successor', async () => {
  const provider = new ScriptedProvider([{ text: 'first' }, { text: 'second', hold: true }]);
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [] });
  try {
    const first = core.tryRunTurn('First')!;
    await first.completion;
    const next = core.tryRunTurn('Second')!;
    await vi.waitFor(() => expect(provider.requests).toHaveLength(2));
    first.cancel();
    expect(provider.requests.at(-1)?.signal.aborted).toBe(false);
    provider.release();
    await next.completion;
    expect(core.getState()).toBe('idle');
  } finally {
    await core.close();
  }
});

it('projects public failure and dropped-turn events without internal details', async () => {
  const provider = new ScriptedProvider([{ finish: 'error', error: 'internal provider secret' }]);
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [], plugins: [{
    manifest: { name: 'fixture', version: '1.0.0', trust: 'trusted' },
    hooks: { 'prompt.submit': event => {
      if (event.text === 'Drop this') return {drop:'internal rule secret'};
      if (event.text === 'Block this') return {block:'\x1b[31mSelect an approved skill.\x1b[0m\u202e'};
    } },
  }] });
  const handle = createAgentTurnHandler({ resolveCore: () => core });
  try {
    const dropped = await allEvents(await handle(post('Drop this')));
    expect(dropped).toEqual([{ type: 'turn.dropped', turnId: expect.any(String) }]);
    const blocked = await allEvents(await handle(post('Block this')));
    expect(blocked).toEqual([{type:'turn.dropped',turnId:expect.any(String),reason:'Select an approved skill.'}]);
    expect(provider.requests).toHaveLength(0);
    const failed = await allEvents(await handle(post('Fail this')));
    expect(failed.map(event => event.type)).toEqual(['turn.start', 'turn.failed']);
    expect(failed.at(-1)).toEqual({ type: 'turn.failed', turnId: failed[0].turnId, error: 'The agent turn failed.' });
    expect(JSON.stringify([dropped, failed])).not.toContain('secret');
  } finally {
    await core.close();
  }
});

it('stops a turn when a client cannot consume output within the pending buffer', async () => {
  const provider = new ScriptedProvider([{ text: 'é'.repeat(300_000), hold: true }]);
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [] });
  const handle = createAgentTurnHandler({ resolveCore: () => core });
  try {
    const response = await handle(post('Produce a very large result'));
    await vi.waitFor(() => expect(provider.requests[0]?.signal.aborted).toBe(true));
    const result = await allEvents(response);
    expect(result[0].type).toBe('turn.start');
    expect(result.at(-1)).toEqual({ type: 'turn.failed', turnId: result[0].turnId, error: 'The queued response exceeded 512 KiB.' });
    expect(result).toHaveLength(2);
  } finally {
    await core.close();
  }
});
