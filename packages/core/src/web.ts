import type { AgentCore, CoreUserToolResult, LoopEvent } from './loop.js';
import type { AgentWebInteractionEvent, AgentWebInteractions } from './web-interactions.js';
import { toolProgressSchema, type ToolProgressEvent } from '@agent-compositor/events';

const MAX_PROMPT_BYTES = 64 * 1024;
const MAX_INTERACTION_BODY_BYTES = 320 * 1024;
const MAX_PENDING_BYTES = 512 * 1024;

export type AgentTurnEvent =
  | { type: 'turn.start'; turnId: string }
  | { type: 'turn.interrupted'; turnId: string }
  | { type: 'turn.dropped'; turnId: string; reason?: string }
  | { type: 'assistant.delta'; turnId: string; delta: string }
  | { type: 'turn.complete'; turnId: string; text: string; stopReason?: string }
  | { type: 'turn.failed'; turnId: string; error: string }
  | { type: 'plan.tasks.updated'; turnId: string }
  | ({ type: 'tool.progress' } & ToolProgressEvent)
  | AgentWebInteractionEvent;

/** @internal Includes the terminal results used by native AG-UI actions. */
export type OwnedAgentTurnEvent = AgentTurnEvent
  | { type: 'user_action.complete'; turnId: string; action?: unknown }
  | { type: 'user_action.failed'; turnId: string };

export interface AgentTurnHandlerOptions {
  /** Resolve and authorize the conversation using request metadata, leaving the body unread. */
  resolveCore(request: Request): AgentCore | Response | Promise<AgentCore | Response>;
  /** The same broker whose callbacks are installed on the resolved Core. */
  interactions?: AgentWebInteractions;
}

/** @internal Wire format for a host-owned turn stream. */
export interface AgentTurnEncoding {
  readonly contentType: string;
  opening?(): string;
  event(event: OwnedAgentTurnEvent): string;
}

const ndjson: AgentTurnEncoding = {
  contentType: 'application/x-ndjson; charset=utf-8',
  event: event => `${JSON.stringify(event)}\n`,
};

export function problem(status: number, code: string, error: string, headers?: Record<string, string>): Response {
  return Response.json({ code, error }, { status, headers: { 'cache-control': 'no-store', ...headers } });
}

function oversizedBody(limit: number): Response {
  const code = limit === MAX_PROMPT_BYTES ? 'prompt_too_large' : 'body_too_large';
  return problem(413, code, `The request body exceeds ${limit / 1024} KiB.`);
}

export async function readBody(request: Request, limit: number): Promise<{ data: unknown; bytes: number } | Response> {
  if (Number(request.headers.get('content-length')) > limit) return oversizedBody(limit);
  const reader = request.body?.getReader();
  if (!reader) return problem(400, 'invalid_prompt', 'Expected a non-empty text field.');
  const cancel = () => { void reader.cancel().catch(() => {}); };
  request.signal.addEventListener('abort', cancel, { once: true });
  try {
    request.signal.throwIfAborted();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let body = '';
    while (true) {
      const { value, done } = await reader.read();
      request.signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) return oversizedBody(limit);
      body += decoder.decode(value, { stream: true });
    }
    return { data: JSON.parse(body + decoder.decode()), bytes };
  } catch {
    if (request.signal.aborted) return problem(408, 'request_aborted', 'The request was cancelled.');
    return problem(400, 'invalid_json', 'Expected a valid UTF-8 JSON request body.');
  } finally {
    request.signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

function respondToInteraction(
  core: AgentCore, interactions: AgentWebInteractions | undefined,
  data: { type: unknown },
): Response {
  if (!interactions || !('turnId' in data) || typeof data.turnId !== 'string' ||
    !('requestId' in data) || typeof data.requestId !== 'string' || !('answer' in data)) {
    return problem(400, 'invalid_interaction', 'Expected a turn ID, request ID and an answer.');
  }
  switch (interactions.respond(core, data.turnId, data.requestId, data.answer)) {
    case 'missing':
      return problem(409, 'interaction_unavailable', 'This interaction is no longer available.');
    case 'invalid':
      return problem(400, 'invalid_interaction', 'The answer does not match the interaction.');
    case 'accepted':
      return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  }
}

function publicEvent(event: LoopEvent, turnId: string): AgentTurnEvent | undefined {
  if (event.kind === 'text') {
    if (event.turnId === turnId) return { type: 'assistant.delta', turnId, delta: event.delta };
    return;
  }

  // A plan mutation can come from a host action outside the streamed turn.
  if (event.event === 'plan.tasks.updated') return {type:'plan.tasks.updated',turnId};
  if (event.input.turnId !== turnId) return;
  switch (event.event) {
    case 'turn.start': return { type: 'turn.start', turnId };
    case 'prompt.blocked': return { type: 'turn.dropped', turnId, reason: String(event.input.reason) };
    case 'tool.progress': {
      const parsed = toolProgressSchema.safeParse(event.input);
      if (parsed.success) return { type: 'tool.progress', ...parsed.data };
      return;
    }
    case 'turn.complete': return { type: 'turn.complete', turnId, text: String(event.input.text ?? ''),
      ...(typeof event.input.stopReason === 'string' ? {stopReason:event.input.stopReason} : {}) };
    case 'turn.interrupted': return { type: 'turn.interrupted', turnId };
    case 'turn.failed': return { type: 'turn.failed', turnId, error: 'The agent turn failed.' };
  }
}

/** Adapt a host-owned Core to a POST JSON → NDJSON turn endpoint. */
export function createAgentTurnHandler({ resolveCore, interactions }: AgentTurnHandlerOptions): (request: Request) => Promise<Response> {
  return async request => {
    if (request.method !== 'POST') return problem(405, 'invalid_method', 'Use POST to start a turn.', { allow: 'POST' });
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      return problem(415, 'invalid_content_type', 'Use application/json for the request body.');
    }

    try {
      request.signal.throwIfAborted();
      const core = await resolveCore(request);
      if (core instanceof Response) return core;
      const body = await readBody(request, interactions ? MAX_INTERACTION_BODY_BYTES : MAX_PROMPT_BYTES);
      if (body instanceof Response) return body;
      request.signal.throwIfAborted();
      const { data } = body;
      if (data && typeof data === 'object' && 'type' in data && data.type === 'interaction.response') {
        return respondToInteraction(core, interactions, data);
      }
      if (body.bytes > MAX_PROMPT_BYTES) return oversizedBody(MAX_PROMPT_BYTES);
      if (!data || typeof data !== 'object' || !('text' in data) || typeof data.text !== 'string' || !data.text.trim()) {
        return problem(400, 'invalid_prompt', 'Expected a non-empty text field.');
      }
      const prompt = data.text;
      return await startAgentTurn(core, prompt, request.signal, interactions);
    } catch {
      if (request.signal.aborted) return problem(408, 'request_aborted', 'The request was cancelled.');
      return problem(500, 'turn_unavailable', 'The conversation could not start.');
    }
  };
}

interface OwnedHandle<Outcome> {
  turnId: string;
  completion: Promise<Outcome>;
  cancel(): void;
}

interface StartAgentTurnOptions {
  encoding?: AgentTurnEncoding;
  replyOwner?: object;
  onAdmitted?(handle: OwnedHandle<unknown>): void;
  approvalDocuments?: boolean;
  approvalOwner?: string;
}

/** @internal Shared admission, ownership and cancellation for turn transports. */
export async function startAgentTurn(
  core: AgentCore, prompt: string, signal: AbortSignal, interactions?: AgentWebInteractions, options: StartAgentTurnOptions = {},
): Promise<Response> {
  await core.start();
  signal.throwIfAborted();
  if (core.hasImmediateCommand(prompt)) return problem(400, 'invalid_prompt', 'Submit a conversation turn to this endpoint.');
  return streamTurn(core, signal, interactions, options, {
    admit: () => core.tryRunTurn(prompt),
    observe: publicEvent,
    complete: (turnId, _outcome, terminal) => terminal ?? { type: 'turn.dropped', turnId },
    fail: (turnId, error = 'The agent turn failed.') => ({ type: 'turn.failed', turnId, error }),
  });
}

/** @internal Admit a trusted host's selected tool in the request's owned human channel. */
export async function startAgentUserAction(
  core: AgentCore, action: { tool: string; args: unknown; projectResult?(output: unknown): unknown },
  signal: AbortSignal, interactions: AgentWebInteractions | undefined, options: StartAgentTurnOptions,
): Promise<Response> {
  await core.start();
  signal.throwIfAborted();
  const fail = (turnId: string): OwnedAgentTurnEvent => ({ type: 'user_action.failed', turnId });
  return streamTurn<CoreUserToolResult>(core, signal, interactions, options, {
    admit: () => core.tryRunUserTool(action.tool, action.args), fail,
    complete(turnId, outcome) {
      if (!outcome.ok) return fail(turnId);
      const projected = action.projectResult?.(outcome.output);
      return { type: 'user_action.complete', turnId, ...(projected === undefined ? {} : { action: projected }) };
    },
  });
}

interface TurnStream<Outcome> {
  admit(): OwnedHandle<Outcome> | undefined;
  observe?(event: LoopEvent, turnId: string): AgentTurnEvent | undefined;
  complete(turnId: string, outcome: Outcome, terminal: OwnedAgentTurnEvent | undefined): OwnedAgentTurnEvent;
  fail(turnId: string, error?: string): OwnedAgentTurnEvent;
}

function streamTurn<Outcome>(
  core: AgentCore, signal: AbortSignal, interactions: AgentWebInteractions | undefined,
  { encoding = ndjson, replyOwner, onAdmitted, approvalDocuments, approvalOwner }: StartAgentTurnOptions,
  source: TurnStream<Outcome>,
): Response {
  const encoder = new TextEncoder();
  let turn: OwnedHandle<Outcome> | undefined;
  let terminal: OwnedAgentTurnEvent | undefined;
  let stop = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      let releaseInteractions: (() => void) | undefined;
      const encode = (event: OwnedAgentTurnEvent) => encoder.encode(encoding.event(event));
      const release = () => {
        if (!open) return false;
        open = false;
        unsubscribe?.();
        signal.removeEventListener('abort', abort);
        releaseInteractions?.();
        return true;
      };
      stop = () => { if (release()) turn?.cancel(); };
      const abort = () => {
        if (!open) return;
        stop();
        controller.error(new DOMException('The request was cancelled.', 'AbortError'));
      };
      const finish = (data: Uint8Array, cancelTurn = false) => {
        if (!release()) return;
        if (cancelTurn) turn?.cancel();
        controller.enqueue(data);
        controller.close();
      };
      const publish = (event: AgentTurnEvent) => {
        if (!open || terminal) return;
        if (event.type === 'turn.complete' || event.type === 'turn.interrupted' ||
          event.type === 'turn.failed' || event.type === 'turn.dropped') {
          terminal = event;
          return;
        }
        const data = event.type === 'assistant.delta' && event.delta.length > MAX_PENDING_BYTES ? undefined : encode(event);
        if (data?.byteLength === 0) return;
        if (data && data.byteLength <= (controller.desiredSize ?? 0)) controller.enqueue(data);
        else finish(encode(source.fail(event.turnId, 'The queued response exceeded 512 KiB.')), true);
      };
      const unsubscribe = source.observe && core.subscribe(event => {
        if (!open || terminal || !turn) return;
        const result = source.observe?.(event, turn.turnId);
        if (result) publish(result);
      });
      try {
        turn = source.admit();
      } catch (error) {
        release();
        throw error;
      }
      if (!turn) {
        release();
        controller.close();
        return;
      }
      const turnId = turn.turnId;
      onAdmitted?.(turn);
      const opening = encoding.opening?.();
      if (opening) controller.enqueue(encoder.encode(opening));
      releaseInteractions = interactions?.attach(core, turnId, publish, replyOwner, approvalDocuments, approvalOwner);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      void turn.completion.then(outcome => {
        if (!open) return;
        try {
          const event = source.complete(turnId, outcome, terminal);
          const data = event.type === 'turn.complete' && event.text.length > MAX_PENDING_BYTES ? undefined : encode(event);
          if (data && data.byteLength <= (controller.desiredSize ?? 0)) finish(data);
          else finish(encode(source.fail(turnId, 'The queued response exceeded 512 KiB.')));
        } catch {
          finish(encode(source.fail(turnId)));
        }
      }, () => finish(encode(source.fail(turnId))));
    },
    cancel() { stop(); },
  }, new ByteLengthQueuingStrategy({ highWaterMark: MAX_PENDING_BYTES }));

  if (!turn) return problem(409, 'conversation_unavailable', 'The conversation cannot accept another turn.');
  return new Response(stream, {
    headers: { 'content-type': encoding.contentType, 'cache-control': 'no-store' },
  });
}
