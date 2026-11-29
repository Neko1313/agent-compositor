import { createHash, randomUUID } from 'node:crypto';
import { questionnaireSchema, validateQuestionnaireResult, type Questionnaire } from '@agent-compositor/events';
import type { CoreBackgroundHumanKind, CoreBackgroundHumanOwner, CoreHumanRequestContext, CoreHumanRequestRoot } from './human-requests.js';
import type { AgentCore, AgentCoreOptions } from './loop.js';
import { readToolApprovalReview } from './approval-review.js';
import { workflowApprovalDependencyIdentity, workflowDependencyApprovalDocument } from './workflow-approval.js';

type ApprovalCallback = NonNullable<AgentCoreOptions['onApproval']>;
type QuestionCallback = NonNullable<AgentCoreOptions['onAsk']>;

export type AgentWebInteraction =
  | { kind: 'approval'; tool: string; preview: string; document?: { bytes: number; sha256: string } }
  | ({ kind: 'questions' } & Questionnaire);

export type AgentWebInteractionEvent =
  | { type: 'interaction.request'; turnId: string; requestId: string; request: AgentWebInteraction }
  | { type: 'interaction.closed'; turnId: string; requestId: string };

/** Display identity and request metadata from an authenticated workflow attempt. */
export interface AgentWebBackgroundInteraction {
  readonly requestId: string;
  readonly agentId?: string;
  readonly request: AgentWebInteraction;
}

export interface AgentWebInteractionOptions {
  /** Select the effective call details the client may see. Omit to decline approvals. */
  previewApproval?(request: Parameters<ApprovalCallback>[0]): string | { preview: string; document: string } | undefined;
}

interface ApprovalDocument {
  bytes: Uint8Array;
  receipt?: string;
}

interface PendingInteraction {
  request: AgentWebInteraction;
  agentId?: string;
  document?: ApprovalDocument;
  respond(answer: unknown): boolean;
  close(): void;
}

interface InteractionScope {
  approvalDocuments: boolean;
  approvalDocumentBytes: number;
  pending: Map<string, PendingInteraction>;
}

interface OwnedTurn extends InteractionScope {
  kind: 'turn';
  id: string;
  replyOwner?: object;
  principal?: string;
  publish(event: AgentWebInteractionEvent): void;
}

interface OwnedBackground extends InteractionScope {
  kind: 'background';
  principal: string;
  root: CoreHumanRequestRoot;
  signal: AbortSignal;
  changed(): void;
}

type Owner = OwnedTurn | OwnedBackground;
type ResponseStatus = 'accepted' | 'invalid' | 'missing';
type DocumentResponse = { bytes: Uint8Array<ArrayBuffer>; receipt: string };
type BackgroundListener = () => void | Promise<void>;

const MAX_PENDING_REQUESTS = 16;
const MAX_BACKGROUND_RUNS = 16;
const MAX_PREVIEW_LENGTH = 8_000;
const MAX_DOCUMENT_BYTES = 1024 * 1024;
const MAX_TURN_DOCUMENT_BYTES = 4 * MAX_DOCUMENT_BYTES;

const identifier = (value: unknown): value is string => typeof value === 'string' && value.length <= 256 && !!value.trim();
const backgroundKey = (kind: CoreBackgroundHumanKind, runId: string) => `${kind}:${runId}`;
const backgroundListenerKey = (principal: string, key: string) => JSON.stringify([principal, key]);

function deliverDocument(pending: PendingInteraction | undefined): DocumentResponse | undefined {
  const document = pending?.document;
  if (!document) return;
  document.receipt ??= randomUUID();
  return { bytes: document.bytes.slice(), receipt: document.receipt };
}

function respond(pending: PendingInteraction | undefined, answer: unknown): ResponseStatus {
  if (!pending) return 'missing';
  return pending.respond(answer) ? 'accepted' : 'invalid';
}

function validateApproval(answer: unknown, document?: ApprovalDocument): boolean {
  if (answer === false || (answer === true && !document)) return answer;
  if (document?.receipt && answer && typeof answer === 'object') {
    const keys = Object.keys(answer);
    const decision = answer as { approved?: unknown; receipt?: unknown };
    if (keys.length === 2 && keys.includes('approved') && keys.includes('receipt') &&
      decision.approved === true && decision.receipt === document.receipt) return true;
  }
  throw TypeError('Expected an approval decision.');
}

/** Route existing Core human requests through the HTTP turn that owns the tool call. */
export class AgentWebInteractions {
  private readonly turns = new WeakMap<AgentCore['host'], OwnedTurn>();
  private readonly backgroundRuns = new WeakMap<AgentCore['host'], Map<string, OwnedBackground>>();
  private readonly backgroundTokens = new WeakMap<object, OwnedBackground>();
  private readonly backgroundListeners = new WeakMap<AgentCore['host'], Map<string, Set<BackgroundListener>>>();

  constructor(private readonly options: AgentWebInteractionOptions) {}

  readonly callbacks: {
    onApproval: ApprovalCallback;
    onAsk: QuestionCallback;
    onBackgroundHumanOwner: NonNullable<AgentCoreOptions['onBackgroundHumanOwner']>;
  } = {
    onBackgroundHumanOwner: context => {
      if (context.backgroundHuman || context.host !== context.root.host) return;
      const turn = this.foregroundOwner(context);
      if (turn?.principal !== undefined) return this.backgroundRegistrar(context.root.host, turn.principal, context.root);
    },
    onApproval: async (request, context) => {
      if (!context) return false;
      const scope = this.owner(context);
      if (!scope) return false;
      let workflowDocument: string | undefined;
      let workflowWithDependencies = false;
      let review: ReturnType<typeof readToolApprovalReview>;
      try {
        workflowDocument = workflowDependencyApprovalDocument(request.tool, request.input);
        workflowWithDependencies = workflowApprovalDependencyIdentity(request.tool, request.input) !== undefined;
        review = readToolApprovalReview(request.review);
        if (request.review !== undefined && !review) return false;
      }
      catch { return false; }
      const required = workflowDocument ?? review?.document;
      const selected = this.options.previewApproval?.(request);
      const suppliedPreview = typeof selected === 'string' ? selected : selected?.preview;
      if (typeof suppliedPreview !== 'string' || !suppliedPreview.trim() || suppliedPreview.length > MAX_PREVIEW_LENGTH) return false;
      const preview = workflowDocument === undefined ? review?.summary ?? suppliedPreview
        : workflowWithDependencies
          ? 'Review the resolved JavaScript workflow and its dependencies.'
          : 'Review the resolved JavaScript workflow and its arguments.';
      const interaction: AgentWebInteraction = { kind: 'approval', tool: request.tool, preview };
      if (required === undefined && typeof selected === 'string') {
        return this.request(scope, context, interaction, validateApproval).catch(() => false);
      }
      const document = required ?? (typeof selected === 'string' ? undefined : selected?.document);
      if (!scope.approvalDocuments || typeof document !== 'string') return false;
      if (!document.length || document.length > MAX_DOCUMENT_BYTES) return false;
      const size = Buffer.byteLength(document);
      if (size > MAX_DOCUMENT_BYTES || scope.approvalDocumentBytes + size > MAX_TURN_DOCUMENT_BYTES) return false;
      const bytes = new TextEncoder().encode(document);
      if (new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) !== document) return false;
      scope.approvalDocumentBytes += size;
      const snapshot: ApprovalDocument = { bytes };
      interaction.document = { bytes: size, sha256: createHash('sha256').update(bytes).digest('hex') };
      return this.request(scope, context, interaction, answer => validateApproval(answer, snapshot), snapshot).catch(() => false);
    },
    onAsk: async (request, context) => {
      if (!context) throw Error('There is no active web question channel.');
      const scope = this.owner(context);
      if (!scope) throw Error('There is no active web question channel.');
      const form = questionnaireSchema.parse(request.questions ? { title: request.question, questions: request.questions } : {
        questions: [{
          id: 'answer',
          question: request.question,
          options: request.optionDetails ?? request.options,
          allowOther: request.allowOther,
          multi: request.multi,
        }],
      });
      const result = await this.request(scope, context, { kind: 'questions', ...form },
        answer => validateQuestionnaireResult(form, answer));
      if (request.questions) return result;
      const { selected, text } = result.answers[0];
      const values = [...selected, ...(text ? [text] : [])];
      return request.multi ? values : values[0];
    },
  };

  /** @internal Called only after the HTTP handler reserves a turn. */
  attach(core: AgentCore, id: string, publish: OwnedTurn['publish'], replyOwner?: object, approvalDocuments = false, principal?: string): () => void {
    const turn: OwnedTurn = {
      kind: 'turn', id, replyOwner, principal: replyOwner && identifier(principal) ? principal : undefined,
      approvalDocuments: approvalDocuments && replyOwner !== undefined, approvalDocumentBytes: 0,
      publish, pending: new Map(),
    };
    this.turns.set(core.host, turn);
    return () => {
      if (this.turns.get(core.host) === turn) this.turns.delete(core.host);
      for (const request of turn.pending.values()) request.close();
    };
  }

  /** @internal Called only after the HTTP handler authorizes the conversation. */
  respond(core: AgentCore, turnId: string, requestId: string, answer: unknown, replyOwner?: object): ResponseStatus {
    return respond(this.pending(core, turnId, requestId, replyOwner), answer);
  }

  /** @internal Called only by the authorized native AG-UI document endpoint. */
  approvalDocument(core: AgentCore, turnId: string, requestId: string, replyOwner: object): DocumentResponse | undefined {
    return deliverDocument(this.pending(core, turnId, requestId, replyOwner));
  }

  /** Use only from a host operation that has already authenticated access to this Core. */
  backgroundOwner(core: AgentCore, principal: string): CoreBackgroundHumanOwner {
    return this.backgroundRegistrar(core.host, principal);
  }

  /** Invalidate the authorized run view, including across attempt boundaries. No request data is sent. */
  subscribeBackgroundInteractions(core: AgentCore, principal: string, runId: string, listener: BackgroundListener, kind: CoreBackgroundHumanKind = 'workflow'): () => void {
    const host = core.host;
    const key = backgroundListenerKey(principal, backgroundKey(kind, runId));
    const scopes = this.backgroundListeners.get(host) ?? new Map<string, Set<BackgroundListener>>();
    const listeners = scopes.get(key) ?? new Set<BackgroundListener>();
    const subscribed = () => listener();
    listeners.add(subscribed);
    scopes.set(key, listeners);
    this.backgroundListeners.set(host, scopes);
    return () => {
      if (!listeners.delete(subscribed)) return;
      if (!listeners.size) scopes.delete(key);
      if (!scopes.size) this.backgroundListeners.delete(host);
    };
  }

  /** The host still authorizes the run route before retrieving any request details. */
  backgroundInteractions(core: AgentCore, principal: string, runId: string, kind: CoreBackgroundHumanKind = 'workflow'): readonly AgentWebBackgroundInteraction[] | undefined {
    const scope = this.backgroundRun(core, principal, runId, kind);
    if (!scope) return;
    return Array.from(scope.pending, ([requestId, { request, agentId }]) => ({
      requestId, ...(agentId === undefined ? {} : { agentId }), request: structuredClone(request),
    }));
  }

  countBackgroundInteractions(core: AgentCore, principal: string, runId: string, kind: CoreBackgroundHumanKind = 'workflow'): number | undefined {
    return this.backgroundRun(core, principal, runId, kind)?.pending.size;
  }

  respondToBackgroundInteraction(core: AgentCore, principal: string, runId: string, requestId: string, answer: unknown, kind: CoreBackgroundHumanKind = 'workflow'): ResponseStatus {
    return respond(this.backgroundRun(core, principal, runId, kind)?.pending.get(requestId), answer);
  }

  backgroundApprovalDocument(core: AgentCore, principal: string, runId: string, requestId: string, kind: CoreBackgroundHumanKind = 'workflow'): DocumentResponse | undefined {
    return deliverDocument(this.backgroundRun(core, principal, runId, kind)?.pending.get(requestId));
  }

  private backgroundRegistrar(host: AgentCore['host'], principal: string, root?: CoreHumanRequestRoot): CoreBackgroundHumanOwner {
    return binding => {
      const { runId, generation, root: attemptRoot, signal: attemptSignal, kind = 'workflow' } = binding;
      if (kind !== 'workflow' && kind !== 'task') return;
      const key = backgroundKey(kind, runId);
      if (!identifier(principal) || !identifier(runId) || !Number.isSafeInteger(generation) || generation < 1 ||
        attemptRoot.host !== host || (root && attemptRoot !== root)) return;
      const signal = AbortSignal.any([attemptSignal, attemptRoot.signal]);
      if (signal.aborted) return;
      const runs = this.backgroundRuns.get(host) ?? new Map<string, OwnedBackground>();
      if (runs.size >= MAX_BACKGROUND_RUNS || runs.has(key)) return;
      const notify = () => this.notifyBackgroundListeners(host, principal, key);
      const scope: OwnedBackground = {
        kind: 'background', principal, root: attemptRoot, signal,
        approvalDocuments: true, approvalDocumentBytes: 0, pending: new Map(),
        changed() { if (runs.get(key) === scope) notify(); },
      };
      const token = Object.freeze({});
      const close = () => {
        if (!this.backgroundTokens.delete(token)) return;
        runs.delete(key);
        signal.removeEventListener('abort', close);
        for (const pending of scope.pending.values()) pending.close();
        notify();
      };
      this.backgroundRuns.set(host, runs);
      runs.set(key, scope);
      this.backgroundTokens.set(token, scope);
      signal.addEventListener('abort', close, { once: true });
      notify();
      return { token, close };
    };
  }

  private notifyBackgroundListeners(host: AgentCore['host'], principal: string, key: string) {
    const listeners = this.backgroundListeners.get(host)?.get(backgroundListenerKey(principal, key));
    if (!listeners) return;
    for (const listener of listeners) {
      void Promise.resolve().then(() => {
        if (listeners.has(listener)) return listener();
      }).catch(() => {});
    }
  }

  private backgroundRun(core: AgentCore, principal: string, runId: string, kind: CoreBackgroundHumanKind): OwnedBackground | undefined {
    const scope = this.backgroundRuns.get(core.host)?.get(backgroundKey(kind, runId));
    if (scope?.principal === principal && !scope.signal.aborted) return scope;
  }

  private pending(core: AgentCore, turnId: string, requestId: string, replyOwner?: object): PendingInteraction | undefined {
    const turn = this.turns.get(core.host);
    return turn?.id === turnId && turn.replyOwner === replyOwner ? turn.pending.get(requestId) : undefined;
  }

  private owner(context: CoreHumanRequestContext): Owner | undefined {
    if (context.signal.aborted || context.root.signal.aborted) return;
    if (context.backgroundHuman) {
      const scope = this.backgroundTokens.get(context.backgroundHuman);
      if (scope?.root === context.root && !scope.signal.aborted && scope.pending.size < MAX_PENDING_REQUESTS) return scope;
      return;
    }
    const turn = this.foregroundOwner(context);
    if (turn && turn.pending.size < MAX_PENDING_REQUESTS) return turn;
  }

  private foregroundOwner(context: CoreHumanRequestContext): OwnedTurn | undefined {
    if (context.signal.aborted || context.root.signal.aborted) return;
    const turn = this.turns.get(context.root.host);
    if (!turn) return;
    // The link to the dispatching tool exists only for foreground delegation.
    for (let producer: CoreHumanRequestContext | undefined = context; producer; producer = producer.delegatedFrom) {
      if (producer.host === context.root.host &&
        (producer.origin.invocation?.turnId === turn.id || producer.attachmentTurnId === turn.id)) return turn;
    }
  }

  private request<T>(
    scope: Owner, context: CoreHumanRequestContext, request: AgentWebInteraction, validate: (answer: unknown) => T,
    document?: ApprovalDocument,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const { signal } = context;
      signal.throwIfAborted();
      const requestId = randomUUID();
      const settle = () => {
        if (!scope.pending.delete(requestId)) return false;
        signal.removeEventListener('abort', close);
        if (scope.kind === 'turn') scope.publish({ type: 'interaction.closed', turnId: scope.id, requestId });
        else scope.changed();
        return true;
      };
      const close = () => {
        if (settle()) reject(Error('Human interaction closed.'));
      };
      const agentId = scope.kind === 'background' && identifier(context.origin.agentId) ? context.origin.agentId : undefined;
      scope.pending.set(requestId, {
        request, agentId, document,
        close,
        respond(answer) {
          if (answer === null) {
            close();
            return true;
          }
          let value: T;
          try { value = validate(answer); } catch { return false; }
          if (settle()) resolve(value);
          return true;
        },
      });
      signal.addEventListener('abort', close, { once: true });
      if (scope.kind === 'turn') scope.publish({ type: 'interaction.request', turnId: scope.id, requestId, request });
      else scope.changed();
    });
  }
}

export function createAgentWebInteractions(options: AgentWebInteractionOptions = {}): AgentWebInteractions {
  return new AgentWebInteractions(options);
}
