import { randomUUID } from 'node:crypto';
import type { AgentCore } from './loop.js';
import type { AgentWebInteractionEvent, AgentWebInteractions } from './web-interactions.js';
import { problem, readBody, startAgentTurn, startAgentUserAction, type AgentTurnEncoding, type OwnedAgentTurnEvent } from './web.js';

const MAX_RUN_INPUT_BYTES = 512 * 1024;
const MAX_APPROVAL_DOCUMENT_INPUT_BYTES = 8 * 1024;
const MAX_PROMPT_BYTES = 64 * 1024;
const DEFAULT_INTERRUPT_TIMEOUT_MS = 5 * 60_000;

export interface AgentAgUiHandlerOptions {
  /** Authenticate the caller and resolve only a thread they may write to. */
  resolveCore(request: Request, threadId: string): AgentCore | Response | Promise<AgentCore | Response>;
  /** The same broker used by the Core callbacks and the interaction response endpoint. */
  interactions?: AgentWebInteractions;
  /** Select standard AG-UI interruptions or in-stream Compositor interactions. */
  interruptMode?: 'resume' | 'custom';
  /** Time an interrupted turn can wait in this process for a resuming run. */
  interruptTimeoutMs?: number;
  /** Optional companion POST pathname for documents in native approval interrupts. */
  approvalDocumentPath?: string;
  /** Resolve the authenticated native-turn principal for resume, documents and workflow ownership. */
  resolveApprovalOwner?(request: Request, threadId: string): string | Response | Promise<string | Response>;
  /** Select an owned host tool for an authenticated, native AG-UI action. */
  resolveUserAction?(request: Request, threadId: string, action: unknown): AgentAgUiUserAction | Response | Promise<AgentAgUiUserAction | Response>;
}

export interface AgentAgUiUserAction {
  tool: string;
  args: unknown;
  /** Project the result to data the action caller may see. Omit to return status only. */
  projectResult?(output: unknown): unknown;
}

interface AgUiRun {
  threadId: string;
  runId: string;
  parentRunId?: string;
}

interface AgUiPromptStart extends AgUiRun {
  prompt: string;
}
type AgUiActionStart<Action = unknown> = AgUiRun & { action: Action };
type AgUiStart = AgUiPromptStart | AgUiActionStart<AgentAgUiUserAction>;
interface AgUiResume extends AgUiRun {
  interruptId: string;
  answer: unknown;
  cancel: boolean;
}
interface AgUiApprovalDocument extends Pick<AgUiResume, 'threadId' | 'runId' | 'interruptId'> {
  documentRequest: true;
}
type InteractionRequest = Extract<AgentWebInteractionEvent, { type: 'interaction.request' }>;
type AgUiEncoding = AgentTurnEncoding & {
  opening(): string;
  interrupt(request: InteractionRequest, expiresAt: string): string;
};

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length <= 256 && value.trim().length > 0;
const emptyList = (value: unknown) => value === undefined || (Array.isArray(value) && value.length === 0);

function approvalDocumentInput(value: unknown): AgUiApprovalDocument | Response {
  if (!record(value) || Object.keys(value).length !== 3 ||
    !identifier(value.threadId) || !identifier(value.runId) || !identifier(value.interruptId)) {
    return problem(400, 'invalid_approval_document', 'Send the thread, run and interrupt IDs for the approval document.');
  }
  return { documentRequest: true, threadId: value.threadId, runId: value.runId, interruptId: value.interruptId };
}

function runInput(value: unknown, canResume: boolean, canAct: boolean): AgUiPromptStart | AgUiActionStart | AgUiResume | Response {
  const invalid = () => problem(400, 'invalid_run_input', 'Expected AG-UI run and thread IDs and a final text user message.');
  if (!record(value) || !identifier(value.threadId) || !identifier(value.runId) ||
    (value.parentRunId !== undefined && !identifier(value.parentRunId)) || !Array.isArray(value.messages)) return invalid();
  if (!emptyList(value.tools) || (!canResume && !emptyList(value.resume))) {
    return problem(400, 'unsupported_run_input', 'This endpoint uses host tools and a host-owned conversation.');
  }
  const run: AgUiRun = {
    threadId: value.threadId, runId: value.runId,
    ...(value.parentRunId !== undefined ? { parentRunId: value.parentRunId } : {}),
  };
  const compositor = record(value.forwardedProps) ? value.forwardedProps.compositor : undefined;
  if (record(compositor) && Object.hasOwn(compositor, 'action')) {
    if (!canAct) return problem(400, 'unsupported_run_input', 'This endpoint does not accept direct user actions.');
    if (value.messages.length || !emptyList(value.resume)) {
      return problem(400, 'invalid_user_action', 'Send a user action without messages or an interrupt answer.');
    }
    return { ...run, action: compositor.action };
  }
  if (!emptyList(value.resume)) {
    const entry: unknown = Array.isArray(value.resume) && value.resume.length === 1 ? value.resume[0] : undefined;
    if (!record(entry) || !identifier(entry.interruptId) ||
      (entry.status !== 'resolved' && entry.status !== 'cancelled') ||
      (entry.status === 'resolved' ? entry.payload == null : 'payload' in entry)) {
      return problem(400, 'invalid_resume', 'Send one resolved or cancelled answer for the current AG-UI interrupt.');
    }
    const cancel = record(compositor) && compositor.cancelRun === true;
    if (cancel && entry.status !== 'cancelled') return problem(400, 'invalid_resume', 'Cancel the interrupt to stop the turn.');
    return { ...run, interruptId: entry.interruptId, answer: entry.status === 'cancelled' ? null : entry.payload, cancel };
  }
  const message: unknown = value.messages.at(-1);
  if (!record(message) || !identifier(message.id) || message.role !== 'user') return invalid();
  let prompt = message.content;
  if (Array.isArray(prompt)) {
    if (!prompt.every(part => record(part) && part.type === 'text' && typeof part.text === 'string')) return invalid();
    prompt = prompt.map(part => part.text).join('');
  }
  if (typeof prompt !== 'string' || !prompt.trim()) return invalid();
  if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) return problem(413, 'prompt_too_large', 'The user message exceeds 64 KiB.');
  return { ...run, prompt };
}

function questionResponseSchema(request: Extract<InteractionRequest['request'], { kind: 'questions' }>) {
  const answers = request.questions.map(question => {
    const labels = (question.options ?? []).map(option => typeof option === 'string' ? option : option.label);
    const allowText = labels.length === 0 || question.allowOther !== false;
    const selection = {
      type: 'array',
      items: labels.length ? { enum: labels } : false,
      uniqueItems: true,
      maxItems: question.multi ? labels.length : Math.min(1, labels.length),
    };
    const choose = {
      properties: { selected: { minItems: 1 } },
      ...(!question.multi ? { not: { required: ['text'] } } : {}),
    };
    const write = {
      required: ['text'],
      ...(!question.multi ? { properties: { selected: { maxItems: 0 } } } : {}),
    };
    return {
      type: 'object', required: ['id', 'selected'], additionalProperties: false,
      properties: {
        id: { const: question.id }, selected: selection,
        ...(allowText ? { text: { type: 'string', minLength: 1, maxLength: 4000, pattern: '\\S' } } : {}),
      },
      anyOf: allowText ? [choose, write] : [choose],
    };
  });
  return {
    type: 'object', required: ['answers'], additionalProperties: false,
    properties: { answers: {
      type: 'array', minItems: request.questions.length, maxItems: request.questions.length,
      items: { oneOf: answers },
      allOf: request.questions.map(({ id }) => ({ contains: { properties: { id: { const: id } } } })),
    } },
  };
}

function approvalResponseSchema(request: Extract<InteractionRequest['request'], { kind: 'approval' }>) {
  return request.document ? {
    oneOf: [
      { const: false },
      { type: 'object', required: ['approved', 'receipt'], additionalProperties: false,
        properties: { approved: { const: true }, receipt: { type: 'string', minLength: 1 } } },
    ],
  } : { type: 'boolean' };
}

function agUiEncoding({ threadId, runId, parentRunId }: AgUiRun): AgUiEncoding {
  const messageId = randomUUID();
  let streaming = false;
  const sse = (type: string, fields: Record<string, unknown>) => `data: ${JSON.stringify({ type, ...fields })}\n\n`;
  const start = () => sse('TEXT_MESSAGE_START', { messageId, role: 'assistant' });
  const content = (delta: string) => sse('TEXT_MESSAGE_CONTENT', { messageId, delta });
  const end = () => streaming ? sse('TEXT_MESSAGE_END', { messageId }) : '';
  return {
    contentType: 'text/event-stream; charset=utf-8',
    opening: () => sse('RUN_STARTED', {
      threadId, runId, protocolVersion: '1.0', ...(parentRunId !== undefined ? { parentRunId } : {}),
    }),
    interrupt({ requestId, request }, expiresAt) {
      const approval = request.kind === 'approval';
      return end() + sse('RUN_FINISHED', { threadId, runId, outcome: {
        type: 'interrupt', interrupts: [{
          id: requestId, reason: approval ? 'confirmation' : 'question', expiresAt,
          message: approval ? `Approve ${request.tool}?\n${request.preview}`
            : request.title ?? request.questions.map(question => question.question).join('\n'),
          responseSchema: approval ? approvalResponseSchema(request) : questionResponseSchema(request),
          metadata: { compositor: request },
        }],
      } });
    },
    event(event) {
      switch (event.type) {
        case 'turn.start': return '';
        case 'assistant.delta': {
          if (!event.delta) return '';
          const prefix = streaming ? '' : start();
          streaming = true;
          return prefix + content(event.delta);
        }
        case 'interaction.request':
        case 'tool.progress':
        case 'plan.tasks.updated':
        case 'interaction.closed': return sse('CUSTOM', { name: `compositor.${event.type}`, value: event });
        case 'turn.complete': {
          const message = !streaming && event.text
            ? start() + content(event.text) + sse('TEXT_MESSAGE_END', { messageId })
            : end();
          return message + sse('RUN_FINISHED', { threadId, runId, result: { status: 'complete', text: event.text,
            ...(event.stopReason ? {stopReason:event.stopReason} : {}) } });
        }
        case 'turn.dropped':
          return end() + sse('RUN_ERROR', { message: event.reason ?? 'The host skipped this prompt.', code: 'turn_dropped' });
        case 'turn.interrupted':
          return end() + sse('RUN_FINISHED', { threadId, runId, outcome: { type: 'cancelled' } });
        case 'turn.failed': return end() + sse('RUN_ERROR', { message: event.error, code: 'turn_failed' });
        case 'user_action.complete':
          return sse('RUN_FINISHED', { threadId, runId, result: { status: 'completed', action: event.action } });
        case 'user_action.failed':
          return sse('RUN_ERROR', { message: 'The user action could not be completed.', code: 'user_action_failed' });
      }
    },
  };
}

const unavailableResume = () => problem(409, 'resume_unavailable', 'This AG-UI interruption is no longer available.');
const unavailableDocument = () => problem(404, 'approval_document_unavailable', 'This approval document is no longer available.');

class ResumableTurn {
  private readonly owner = new AbortController();
  private readonly runIds = new Set<string>();
  private readonly replyOwner = {};
  private reader?: ReadableStreamDefaultReader<string>;
  private completion?: Promise<unknown>;
  private action = false;
  private buffer = '';
  private waiting?: { event: InteractionRequest; runId: string; expiresAt: number; timer: NodeJS.Timeout };

  constructor(
    private readonly core: AgentCore, private readonly threadId: string, private readonly timeout: number,
    private readonly interactions: AgentWebInteractions | undefined, private readonly onClose: () => void,
    private readonly approvalOwner: string | undefined, private readonly approvalDocuments: boolean,
  ) {}

  async start(run: AgUiStart, signal: AbortSignal): Promise<Response> {
    // Only this segment's observer owns request cancellation. The internal stream
    // stays connected when that segment ends at an interruption.
    const abort = () => this.close();
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (signal.aborted) abort();
      const options = {
        replyOwner: this.replyOwner, approvalDocuments: this.approvalDocuments, approvalOwner: this.approvalOwner,
        onAdmitted: (handle: { completion: Promise<unknown> }) => { this.completion = handle.completion; },
      };
      this.action = 'action' in run;
      const body = 'action' in run ? await startAgentUserAction(this.core, run.action, this.owner.signal, this.interactions, options)
        : await startAgentTurn(this.core, run.prompt, this.owner.signal, this.interactions, options);
      if (!body.ok || !body.body) {
        this.close();
        return body;
      }
      this.reader = body.body.pipeThrough(new TextDecoderStream()).getReader();
      return this.segment(run, signal);
    } catch (error) {
      this.close();
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  approvalDocument(input: AgUiApprovalDocument, approvalOwner: string | undefined): Response {
    const pending = this.currentWaiting(input, approvalOwner);
    if (!pending || pending.runId !== input.runId || pending.event.request.kind !== 'approval' || !pending.event.request.document) {
      return unavailableDocument();
    }
    const snapshot = this.interactions?.approvalDocument(this.core, pending.event.turnId, input.interruptId, this.replyOwner);
    if (!snapshot) return unavailableDocument();
    return new Response(snapshot.bytes, { headers: {
      'content-type': 'text/plain; charset=utf-8', 'content-length': String(snapshot.bytes.byteLength),
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-compositor-approval-receipt': snapshot.receipt,
    } });
  }

  async resume(run: AgUiResume, signal: AbortSignal, approvalOwner: string | undefined): Promise<Response> {
    const pending = this.currentWaiting(run, approvalOwner);
    if (!pending ||
      (run.parentRunId !== undefined && run.parentRunId !== pending.runId) || this.runIds.has(run.runId)) return unavailableResume();
    if (run.cancel) {
      this.close();
      await this.completion;
      const encoding = agUiEncoding(run);
      return new Response(
        encoding.opening() + encoding.event({ type: 'turn.interrupted', turnId: pending.event.turnId }),
        { headers: this.headers(encoding) },
      );
    }
    const answered = this.interactions?.respond(this.core, pending.event.turnId, run.interruptId, run.answer, this.replyOwner);
    if (answered === 'invalid') return problem(400, 'invalid_interaction', 'The answer does not match the interaction.');
    if (answered !== 'accepted') {
      this.close();
      return unavailableResume();
    }
    this.clearWaiting();
    return this.segment(run, signal);
  }

  private currentWaiting(input: Pick<AgUiResume, 'threadId' | 'interruptId'>, approvalOwner: string | undefined) {
    const pending = this.waiting;
    if (!pending || this.approvalOwner !== approvalOwner || this.threadId !== input.threadId ||
      pending.event.requestId !== input.interruptId) return;
    if (Date.now() >= pending.expiresAt) { this.close(); return; }
    return pending;
  }

  private clearWaiting(): void {
    clearTimeout(this.waiting?.timer);
    this.waiting = undefined;
  }

  private close(): void {
    if (this.owner.signal.aborted) return;
    this.clearWaiting();
    this.owner.abort();
    void this.reader?.cancel().catch(() => {});
    this.onClose();
  }

  private async next(): Promise<OwnedAgentTurnEvent | undefined> {
    while (this.reader) {
      const newline = this.buffer.indexOf('\n');
      if (newline >= 0) {
        const event = JSON.parse(this.buffer.slice(0, newline)) as OwnedAgentTurnEvent;
        this.buffer = this.buffer.slice(newline + 1);
        return event;
      }
      const { done, value } = await this.reader.read();
      if (done) return;
      this.buffer += value;
    }
  }

  private headers(encoding: AgentTurnEncoding): HeadersInit {
    return { 'content-type': encoding.contentType, 'cache-control': 'no-store' };
  }

  private segment(run: AgUiRun, signal: AbortSignal): Response {
    this.runIds.add(run.runId);
    const encoding = agUiEncoding(run);
    const bytes = new TextEncoder();
    let attached = true;
    let detach: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start: controller => {
        const abort = () => {
          detach();
          this.close();
          controller.error(new DOMException('The request was cancelled.', 'AbortError'));
        };
        detach = () => {
          attached = false;
          signal.removeEventListener('abort', abort);
        };
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) { abort(); return; }
        controller.enqueue(bytes.encode(encoding.opening()));
      },
      pull: async controller => {
        const finish = (text: string) => {
          controller.enqueue(bytes.encode(text));
          detach();
          controller.close();
        };
        try {
          while (attached) {
            const event = await this.next();
            if (!attached) return;
            if (!event) throw Error('The underlying turn closed.');
            if (event.type === 'interaction.closed' || event.type === 'turn.start') continue;
            if (event.type === 'interaction.request') {
              const expiresAt = Date.now() + this.timeout;
              this.waiting = {
                event, runId: run.runId, expiresAt, timer: setTimeout(() => this.close(), this.timeout).unref(),
              };
              finish(encoding.interrupt(event, new Date(expiresAt).toISOString()));
              return;
            }
            const text = encoding.event(event);
            if (event.type === 'assistant.delta' || event.type === 'tool.progress' || event.type === 'plan.tasks.updated') {
              if (!text) continue;
              controller.enqueue(bytes.encode(text));
            } else {
              finish(text);
              this.close();
            }
            return;
          }
        } catch {
          if (!attached) return;
          finish(encoding.event(this.action ? { type: 'user_action.failed', turnId: '' }
            : { type: 'turn.failed', turnId: '', error: 'The agent turn failed.' }));
          this.close();
        }
      },
      cancel: () => {
        if (!attached) return;
        detach();
        this.close();
      },
    });
    return new Response(stream, { headers: this.headers(encoding) });
  }
}

/** Adapt a host-owned Core conversation to AG-UI 1.0 HTTP and SSE. */
export function createAgentAgUiHandler({
  resolveCore, interactions, interruptMode = 'custom', interruptTimeoutMs = DEFAULT_INTERRUPT_TIMEOUT_MS,
  approvalDocumentPath, resolveApprovalOwner, resolveUserAction,
}: AgentAgUiHandlerOptions): (request: Request) => Promise<Response> {
  const canResume = interruptMode === 'resume';
  const hasDocuments = approvalDocumentPath !== undefined;
  const resolveOwner = canResume ? resolveApprovalOwner : undefined;
  const actionResolver = resolveOwner ? resolveUserAction : undefined;
  if (canResume && (!Number.isSafeInteger(interruptTimeoutMs) || interruptTimeoutMs < 1 || interruptTimeoutMs > 2_147_483_647)) {
    throw RangeError('AG-UI interrupt timeout must fit in a millisecond timer.');
  }
  if (hasDocuments) {
    if (!canResume || !interactions || !resolveApprovalOwner) {
      throw TypeError('AG-UI approval documents require resume mode, interactions and an authenticated owner resolver.');
    }
    const origin = 'http://localhost';
    const path = new URL(approvalDocumentPath, origin);
    if (!approvalDocumentPath.startsWith('/') || path.origin !== origin || path.pathname !== approvalDocumentPath) {
      throw TypeError('AG-UI approvalDocumentPath must be an absolute pathname.');
    }
  }
  const turns = new WeakMap<AgentCore, ResumableTurn>();
  return async request => {
    const url = hasDocuments ? new URL(request.url) : undefined;
    const documentRequest = url !== undefined && url.pathname === approvalDocumentPath;
    if (request.method !== 'POST') return problem(405, 'invalid_method',
      documentRequest ? 'Use POST to request an approval document.' : 'Use POST to start an AG-UI run.', { allow: 'POST' });
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      return problem(415, 'invalid_content_type', 'Use application/json for the request body.');
    }
    try {
      if (documentRequest && url?.search) return problem(400, 'invalid_approval_document', 'Send document IDs in the JSON body.');
      const body = await readBody(request, documentRequest ? MAX_APPROVAL_DOCUMENT_INPUT_BYTES : MAX_RUN_INPUT_BYTES);
      if (body instanceof Response) return body;
      const run = documentRequest ? approvalDocumentInput(body.data) : runInput(body.data, canResume, actionResolver !== undefined);
      if (run instanceof Response) return run;
      request.signal.throwIfAborted();
      const core = await resolveCore(request, run.threadId);
      if (core instanceof Response) return core;
      request.signal.throwIfAborted();
      const approvalOwner = resolveOwner ? await resolveOwner(request, run.threadId) : undefined;
      if (approvalOwner instanceof Response) return approvalOwner;
      if (resolveOwner && !identifier(approvalOwner)) {
        if (documentRequest) return unavailableDocument();
        if ('interruptId' in run) return unavailableResume();
        return problem(403, 'approval_owner_unavailable', 'The approval owner is unavailable.');
      }
      request.signal.throwIfAborted();
      if ('documentRequest' in run) return turns.get(core)?.approvalDocument(run, approvalOwner) ?? unavailableDocument();
      if ('interruptId' in run) return (await turns.get(core)?.resume(run, request.signal, approvalOwner)) ?? unavailableResume();
      if (!canResume && 'prompt' in run) return await startAgentTurn(core, run.prompt, request.signal, interactions, { encoding: agUiEncoding(run) });
      if (turns.has(core)) return problem(409, 'conversation_unavailable', 'The conversation cannot accept another turn.');
      let start: AgUiStart;
      if ('action' in run) {
        if (!actionResolver) return problem(400, 'unsupported_run_input', 'This endpoint does not accept direct user actions.');
        const action = await actionResolver(request, run.threadId, run.action);
        if (action instanceof Response) return action;
        request.signal.throwIfAborted();
        if (!identifier(action?.tool) || (action.projectResult !== undefined && typeof action.projectResult !== 'function')) {
          throw TypeError('Invalid host action resolution.');
        }
        if (turns.has(core)) return problem(409, 'conversation_unavailable', 'The conversation cannot accept another turn.');
        start = { ...run, action };
      } else start = run;
      const turn = new ResumableTurn(core, run.threadId, interruptTimeoutMs, interactions, () => {
        if (turns.get(core) === turn) turns.delete(core);
      }, approvalOwner, hasDocuments);
      turns.set(core, turn);
      return await turn.start(start, request.signal);
    } catch {
      if (request.signal.aborted) return problem(408, 'request_aborted', 'The request was cancelled.');
      if (documentRequest) return problem(500, 'approval_document_error', 'The approval document could not be retrieved.');
      return problem(500, 'turn_unavailable', 'The conversation could not start.');
    }
  };
}
