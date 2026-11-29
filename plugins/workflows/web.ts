import { z } from 'zod';
import {
  questionnaireSchema, subagentProgressSchema, subagentTypeNameSchema, subagentWorktreeSchema, workflowWorkerAttemptsSchema,
  type Questionnaire, type WorkflowJavaScriptTemplateCatalog, type WorkflowWorkerAttempt,
} from '@agent-compositor/events';
import type { Run } from './engine.js';
import { identifier } from './plan.js';
import { publicWorkflowBudgetMessage } from './js-budget.js';
import { isWorkflowTemplateName, type WorkflowTemplateEntry } from './saved.js';

export interface WorkflowWebRunSummary {
  id: string;
  title: string;
  status: Run['status'];
  kind?: Run['kind'];
  completed: number;
  total: number;
}

export type WorkflowWebRunSource = Pick<Run,
  'id' | 'title' | 'status' | 'stages' | 'maxTokensTotal' | 'tokensCharged' |
  'createdAt' | 'updatedAt' | 'error' | 'resumedFromRunId' | 'reusedStages' | 'kind' | 'javascript'
> & { canSaveTemplate?: boolean; canControl?: boolean; canRevise?: boolean; canInteract?: boolean; canControlWorkers?: boolean };

export type WorkflowWebTemplateEntry = WorkflowJavaScriptTemplateCatalog['templates'][number] & { kind?: 'javascript' };

export interface WorkflowWebInteraction {
  requestId: string;
  agentId?: string;
  agentLabel?: string;
  request: { kind: 'approval'; tool: string; preview: string; document?: { bytes: number; sha256: string } }
    | ({ kind: 'questions' } & Questionnaire);
}

export interface WorkflowWebInteractionDocument {
  bytes: Uint8Array<ArrayBuffer>;
  receipt: string;
}

interface InteractionReference { id: string; requestId: string }
interface InteractionAnswer extends InteractionReference { answer: unknown }

type WorkflowControl = {
  action: 'pause' | 'resume' | 'stop';
  id: string;
} | {
  action: 'retry';
  id: string;
  stageId: string;
};

type WorkflowWorkerControl = {
  action: 'retryWorker' | 'skipWorker';
  id: string;
  stageId: string;
  attempt: number;
};

interface WorkerReference { id: string; stageId: string }

interface TemplateStart extends WorkflowTemplateEntry {
  input?: string;
}

interface TemplateSave extends WorkflowTemplateEntry {
  id: string;
}

export type WorkflowWebOperation =
  | { action: 'list' | 'listTemplates' }
  | { action: 'status'; id: string }
  | { action: 'listInteractions'; id: string }
  | ({ action: 'answerInteraction' } & InteractionAnswer)
  | ({ action: 'interactionDocument' } & InteractionReference)
  | WorkflowControl
  | WorkflowWorkerControl
  | ({ action: 'workerActivity' } & WorkerReference)
  | ({ action: 'startTemplate' } & TemplateStart)
  | ({ action: 'saveTemplate' } & TemplateSave);

type Result<T> = T | Promise<T>;

export interface WorkflowWebAccess {
  list(signal?: AbortSignal): Result<readonly WorkflowWebRunSummary[]>;
  status(id: string, signal?: AbortSignal): Result<WorkflowWebRunSource | undefined>;
  control(operation: WorkflowControl, signal: AbortSignal): Result<WorkflowWebRunSource | undefined>;
  /** Recheck live worker and attempt ownership atomically when applying the action. */
  controlWorker?(operation: WorkflowWorkerControl, signal: AbortSignal): Result<WorkflowWebRunSource | undefined>;
  workerActivity?(reference: WorkerReference, signal: AbortSignal): Result<readonly WorkflowWorkerAttempt[] | undefined>;
  listTemplates?(signal?: AbortSignal): Result<readonly WorkflowWebTemplateEntry[]>;
  /** Starts a saved stage graph. JavaScript starts go through chat tool approval. */
  startTemplate?(operation: TemplateStart, signal: AbortSignal): Result<WorkflowWebRunSource | undefined>;
  /** Save the authorized run's stored source and return its scoped template name. */
  saveTemplate?(operation: TemplateSave, signal: AbortSignal): Result<WorkflowWebTemplateEntry | undefined>;
  /** Resolve pending requests in the caller's authorized workflow run. */
  listInteractions?(id: string, signal: AbortSignal): Result<readonly WorkflowWebInteraction[] | undefined>;
  answerInteraction?(operation: InteractionAnswer, signal: AbortSignal): Result<'accepted' | 'invalid' | 'missing'>;
  interactionDocument?(operation: InteractionReference, signal: AbortSignal): Result<WorkflowWebInteractionDocument | undefined>;
}

export interface WorkflowHttpHandlerOptions {
  basePath?: string;
  /** Check caller, origin, project and operation, then return access only to that scope. */
  resolveWorkflow(request: Request, operation: WorkflowWebOperation): Result<WorkflowWebAccess | Response>;
}

type WorkflowViewAccess = Pick<WorkflowWebAccess, 'listInteractions' | 'saveTemplate' | 'controlWorker'>;
type WorkflowStateAccess = WorkflowViewAccess & Pick<WorkflowWebAccess, 'list' | 'status'> & {
  /** Observe run changes in the workspace and pending interactions in the selected authorized run. */
  subscribe(listener: () => void, workflowId: string | undefined): () => void;
};
interface WorkflowStateRun {
  threadId: string;
  runId: string;
  workflowId?: string;
}

export interface WorkflowAgUiHandlerOptions {
  path?: string;
  segmentMs?: number;
  /** Authorize the request for this thread and scope all returned reads to the caller. */
  resolveWorkflow(request: Request, run: WorkflowStateRun): Result<WorkflowStateAccess | Response>;
}

const problems = {
  invalid_request: [400, 'Invalid workflow request.'],
  unsupported_media_type: [415, 'Use application/json for the request body.'],
  body_too_large: [413, 'Workflow request exceeds 16 KiB.'],
  answer_too_large: [413, 'Workflow answer exceeds 320 KiB.'],
  method_not_allowed: [405, 'Unsupported workflow method.'],
  not_found: [404, 'Workflow or template was not found.'],
  interaction_unavailable: [404, 'This workflow request is unavailable.'],
  invalid_answer: [400, 'The answer does not match the workflow request.'],
  forbidden: [403, 'Workflow operation is forbidden.'],
  request_aborted: [408, 'Workflow request was cancelled.'],
  conflict: [409, 'Workflow operation conflicts with the current state.'],
  unavailable: [503, 'Workflow operation is unavailable.'],
  internal_error: [500, 'Unable to complete the workflow request.'],
} as const;

type ProblemCode = keyof typeof problems;
export class WorkflowWebError extends Error {
  constructor(readonly code: 'forbidden' | 'not_found' | 'conflict' | 'unavailable') {
    super(problems[code][1]);
  }
}

function problem(code: ProblemCode, headers?: Record<string, string>): Response {
  const [status, error] = problems[code];
  return Response.json({ code, error }, { status, headers: { 'cache-control': 'no-store', ...headers } });
}

function success(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

const runId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const templateScope = z.enum(['project', 'user']);
const templateName = z.string().refine(isWorkflowTemplateName);
const startBody = z.strictObject({ scope: templateScope, input: z.string().max(2000).optional() });
const saveBody = z.strictObject({ scope: templateScope, name: templateName });
const retryBody = z.strictObject({ stageId: z.string().refine(identifier) });
const workerControlBody = z.strictObject({ attempt: z.number().int().min(1).max(128) });
const interactionAnswerBody = z.strictObject({ answer: z.unknown() });
const agUiId = z.string().max(256).refine(value => !!value.trim());
const workflowStateInput = z.object({
  threadId: agUiId, runId: agUiId, messages: z.array(z.unknown()).length(0),
  tools: z.array(z.unknown()).length(0).optional(),
  resume: z.array(z.unknown()).length(0).optional(),
  forwardedProps: z.object({
    compositor: z.object({ workflowId: z.string().regex(runId).optional() }).optional(),
  }).optional(),
});
const maxBodyBytes = 16 * 1024;
const maxAnswerBytes = 320 * 1024;
const maxDocumentBytes = 1024 * 1024;
const approvalPayload = z.object({
  kind: z.literal('approval'), tool: z.string().min(1).max(256), preview: z.string().min(1).max(8_000),
  document: z.object({ bytes: z.number().int().min(1).max(maxDocumentBytes), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
});

async function json<T>(request: Request, schema: z.ZodType<T>, maxBytes = maxBodyBytes): Promise<T | Response> {
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return problem('unsupported_media_type');
  }
  const exceeded = () => problem(maxBytes === maxAnswerBytes ? 'answer_too_large' : 'body_too_large');
  if (Number(request.headers.get('content-length')) > maxBytes) return exceeded();
  const reader = request.body?.getReader();
  if (!reader) return problem('invalid_request');

  const cancel = () => { void reader.cancel().catch(() => {}); };
  request.signal.addEventListener('abort', cancel, { once: true });
  try {
    request.signal.throwIfAborted();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0;
    let text = '';
    while (true) {
      const { value, done } = await reader.read();
      request.signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) return exceeded();
      text += decoder.decode(value, { stream: true });
    }
    const result = schema.safeParse(JSON.parse(text + decoder.decode()));
    return result.success ? result.data : problem('invalid_request');
  } catch {
    return problem(request.signal.aborted ? 'request_aborted' : 'invalid_request');
  } finally {
    request.signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

async function operation(request: Request, basePath: string): Promise<WorkflowWebOperation | Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path !== basePath && !path.startsWith(basePath + '/')) return problem('not_found');
  if (url.search) return problem('invalid_request');

  const parts = path === basePath ? [] : path.slice(basePath.length + 1).split('/');
  const [id, action, operationName] = parts;
  const method = (expected: 'GET' | 'POST') =>
    request.method === expected ? undefined : problem('method_not_allowed', { allow: expected });

  if (parts.length === 0) return method('GET') ?? { action: 'list' };
  if (id === 'templates') {
    if (parts.length === 1) return method('GET') ?? { action: 'listTemplates' };
    if (parts.length !== 3 || operationName !== 'start') return problem('not_found');
    if (!isWorkflowTemplateName(action)) return problem('invalid_request');
    const rejected = method('POST');
    if (rejected) return rejected;
    const body = await json(request, startBody);
    return body instanceof Response ? body : { action: 'startTemplate', name: action, ...body };
  }

  if (!runId.test(id)) return problem('invalid_request');
  if (parts.length === 1) return method('GET') ?? { action: 'status', id };
  if (action === 'interactions') {
    if (parts.length === 2) return method('GET') ?? { action: 'listInteractions', id };
    const requestId = operationName;
    const operationMode = parts[3];
    if (parts.length !== 4 || (operationMode !== 'answer' && operationMode !== 'document')) return problem('not_found');
    if (!runId.test(requestId)) return problem('invalid_request');
    const rejected = method('POST');
    if (rejected) return rejected;
    if (operationMode === 'document') return request.body ? problem('invalid_request') : { action: 'interactionDocument', id, requestId };
    const body = await json(request, interactionAnswerBody, maxAnswerBytes);
    return body instanceof Response ? body : { action: 'answerInteraction', id, requestId, ...body };
  }
  if (action === 'workers') {
    const command = parts[3];
    if (parts.length !== 4 || (command !== 'retry' && command !== 'skip' && command !== 'activity')) return problem('not_found');
    const stageId = operationName;
    if (!identifier(stageId)) return problem('invalid_request');
    if (command === 'activity') return method('GET') ?? { action: 'workerActivity', id, stageId };
    const rejected = method('POST');
    if (rejected) return rejected;
    const body = await json(request, workerControlBody);
    return body instanceof Response ? body : { action: command === 'retry' ? 'retryWorker' : 'skipWorker', id, stageId, ...body };
  }
  if (parts.length !== 2) return problem('not_found');
  switch (action) {
    case 'pause':
    case 'resume':
    case 'stop':
      return method('POST') ?? (request.body ? problem('invalid_request') : { action, id });
    case 'retry': {
      const rejected = method('POST');
      if (rejected) return rejected;
      const body = await json(request, retryBody);
      return body instanceof Response ? body : { action, id, ...body };
    }
    case 'save-template': {
      const rejected = method('POST');
      if (rejected) return rejected;
      const body = await json(request, saveBody);
      return body instanceof Response ? body : { action: 'saveTemplate', id, ...body };
    }
    default:
      return problem('not_found');
  }
}

function runSummary({ id, title, status, kind, completed, total }: WorkflowWebRunSummary): WorkflowWebRunSummary {
  return { id, title, status, ...(kind === 'javascript' ? { kind } : {}), completed, total };
}

function canControlWorkers(run: WorkflowWebRunSource, access: WorkflowViewAccess) {
  return run.kind === 'javascript' && run.status === 'running' && run.canControl !== false &&
    run.canControlWorkers === true && !!access.controlWorker;
}

function runDetail(run: WorkflowWebRunSource, access: WorkflowViewAccess) {
  const javascript = run.kind === 'javascript' ? run.javascript : undefined;
  const workerControl = canControlWorkers(run, access);
  return {
    ...runSummary({ ...run, completed: run.stages.filter(stage => stage.status === 'completed').length, total: run.stages.length }),
    tokensCharged: run.tokensCharged,
    maxTokensTotal: run.maxTokensTotal,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    error: run.error ? run.kind === 'javascript'
      ? publicWorkflowBudgetMessage(run.error) ?? 'The JavaScript run could not finish. Review its workers and log before resuming.'
      : 'The workflow encountered a problem. Inspect its stage statuses.' : undefined,
    resumedFromRunId: run.resumedFromRunId,
    reusedStages: run.reusedStages,
    canSaveTemplate: typeof run.canSaveTemplate === 'boolean' ? run.canSaveTemplate && !!access.saveTemplate
      : run.kind === 'javascript' ? false : undefined,
    canControl: run.canControl === false ? false : undefined,
    canRevise: run.kind === 'javascript' && run.status !== 'running' && run.canControl !== false && run.canRevise === true
      ? true : undefined,
    canInteract: run.canInteract === true && access.listInteractions ? true : undefined,
    canControlWorkers: workerControl ? true : undefined,
    javascript: javascript ? {
      output: javascript.output, logs: javascript.logs, steps: javascript.steps, replayed: javascript.replayed, ran: javascript.ran,
      inherited: javascript.inherited, phases: javascript.phases, metadata: javascript.metadata,
    } : undefined,
    stages: run.stages.map(({ id, title, phase, profile, reasoningEffort, agentType, isolation, worktrees, status, dependsOn, attempts, startedAt, finishedAt,
      tokens, activity, activityVersion, progress, output, error, reusedFromRunId, workerAction, canRetry }) => ({
      id, title, phase, status: status ?? 'pending', dependsOn: dependsOn ?? [],
      profile: typeof profile === 'string' ? profile : undefined,
      reasoningEffort: typeof reasoningEffort === 'string' ? reasoningEffort : undefined,
      agentType: subagentTypeNameSchema.safeParse(agentType).data,
      isolation: isolation === 'worktree' ? isolation : undefined,
      worktrees: isolation === 'worktree' ? z.array(subagentWorktreeSchema).safeParse(worktrees).data : undefined,
      attempts: attempts ?? 0, startedAt, finishedAt, tokens, activity, output,
      activityVersion: typeof activityVersion === 'string' && /^[1-9]\d{0,15}:(?:running|completed|failed|stopped|retried|skipped):\d{1,16}$/.test(activityVersion)
        ? activityVersion : undefined,
      progress: subagentProgressSchema.safeParse(progress).data,
      workerAction: run.kind === 'javascript' && (workerAction === 'retry' || workerAction === 'skip') ? workerAction : undefined,
      canRetry: workerControl && status === 'running' && typeof canRetry === 'boolean' ? canRetry : undefined,
      error: error ? (run.kind === 'javascript' ? publicWorkflowBudgetMessage(error) : undefined) ?? 'The stage encountered a problem.' : undefined,
      reusedFromRunId,
    })),
  };
}

function templateEntry({ name, scope, kind, title, description, whenToUse }: WorkflowWebTemplateEntry): WorkflowWebTemplateEntry {
  if (kind !== 'javascript') return { name, scope };
  return { name, scope, kind,
    ...(typeof title === 'string' && title ? { title: title.slice(0, 120) } : {}),
    ...(typeof description === 'string' && description ? { description: description.slice(0, 300) } : {}),
    ...(typeof whenToUse === 'string' && whenToUse ? { whenToUse: whenToUse.slice(0, 300) } : {}),
  };
}

function runResponse(run: WorkflowWebRunSource | undefined, access: WorkflowWebAccess, status = 200) {
  return run ? success({ run: runDetail(run, access) }, status) : problem('not_found');
}

function webInteraction({ requestId, agentId, agentLabel, request }: WorkflowWebInteraction): WorkflowWebInteraction {
  const reference = { requestId, agentId, agentLabel };
  if (request.kind === 'questions') return { ...reference, request: { kind: 'questions', ...questionnaireSchema.parse(request) } };
  return { ...reference, request: approvalPayload.parse(request) };
}

function workflowDocument(document: WorkflowWebInteractionDocument | undefined) {
  if (!document) return problem('interaction_unavailable');
  const { bytes, receipt } = document;
  if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > maxDocumentBytes || !/^[A-Za-z0-9_-]{1,256}$/.test(receipt)) {
    throw Error('Invalid workflow approval document.');
  }
  return new Response(bytes, { headers: {
    'content-type': 'text/plain; charset=utf-8', 'content-length': String(bytes.length),
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-compositor-approval-receipt': receipt,
  } });
}

/** Expose workflow operations through the already-authorized host, without a generic service bridge. */
export function createWorkflowHttpHandler({ basePath = '/workflows', resolveWorkflow }: WorkflowHttpHandlerOptions) {
  if (!/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(basePath)) throw TypeError('Invalid workflow HTTP base path.');
  return async (request: Request): Promise<Response> => {
    try {
      request.signal.throwIfAborted();
      const selected = await operation(request, basePath);
      if (selected instanceof Response) return selected;
      request.signal.throwIfAborted();
      const access = await resolveWorkflow(request, selected);
      if (access instanceof Response) return access;
      request.signal.throwIfAborted();

      switch (selected.action) {
        case 'list':
          return success({ runs: (await access.list()).map(runSummary) });
        case 'status':
          return runResponse(await access.status(selected.id), access);
        case 'workerActivity': {
          if (!access.workerActivity) return problem('unavailable');
          const attempts = await access.workerActivity({ id: selected.id, stageId: selected.stageId }, request.signal);
          request.signal.throwIfAborted();
          if (attempts === undefined) return problem('not_found');
          const result = workflowWorkerAttemptsSchema.safeParse(attempts);
          return result.success ? success({ attempts: result.data }) : problem('unavailable');
        }
        case 'listInteractions': {
          if (!access.listInteractions) return problem('unavailable');
          const interactions = await access.listInteractions(selected.id, request.signal);
          request.signal.throwIfAborted();
          return interactions ? success({ interactions: interactions.map(webInteraction) }) : problem('interaction_unavailable');
        }
        case 'answerInteraction': {
          if (!access.answerInteraction) return problem('unavailable');
          const { id, requestId, answer } = selected;
          const result = await access.answerInteraction({ id, requestId, answer }, request.signal);
          if (result === 'invalid') return problem('invalid_answer');
          if (result === 'missing') return problem('interaction_unavailable');
          return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
        }
        case 'interactionDocument': {
          if (!access.interactionDocument) return problem('unavailable');
          const { id, requestId } = selected;
          const document = await access.interactionDocument({ id, requestId }, request.signal);
          request.signal.throwIfAborted();
          return workflowDocument(document);
        }
        case 'pause':
        case 'resume':
        case 'stop':
        case 'retry':
          return runResponse(await access.control(selected, request.signal), access);
        case 'retryWorker':
        case 'skipWorker': {
          if (!access.controlWorker) return problem('unavailable');
          const run = await access.status(selected.id, request.signal);
          request.signal.throwIfAborted();
          if (!run || run.id !== selected.id) return problem('not_found');
          if (!canControlWorkers(run, access)) return problem('conflict');
          const updated = await access.controlWorker(selected, request.signal);
          return runResponse(updated?.id === selected.id ? updated : undefined, access);
        }
        case 'listTemplates':
          return access.listTemplates
            ? success({ templates: (await access.listTemplates(request.signal)).map(templateEntry) })
            : problem('unavailable');
        case 'startTemplate':
          return access.startTemplate
            ? runResponse(await access.startTemplate({ name: selected.name, scope: selected.scope, input: selected.input }, request.signal), access, 201)
            : problem('unavailable');
        case 'saveTemplate': {
          if (!access.saveTemplate) return problem('unavailable');
          const result = await access.saveTemplate({ id: selected.id, name: selected.name, scope: selected.scope }, request.signal);
          return result ? success({ template: templateEntry(result) }, 201) : problem('not_found');
        }
      }
    } catch (error) {
      if (request.signal.aborted) return problem('request_aborted');
      return problem(error instanceof WorkflowWebError ? error.code : 'internal_error');
    }
  };
}

async function workflowState(access: WorkflowStateAccess, workflowId: string | undefined, signal: AbortSignal) {
  const runs = (await access.list(signal)).map(runSummary);
  if (!workflowId || !runs.some(run => run.id === workflowId)) return { runs };
  signal.throwIfAborted();
  const selected = await access.status(workflowId, signal);
  if (selected?.id !== workflowId) return { runs };
  signal.throwIfAborted();
  const interactions = selected.canInteract && await access.listInteractions?.(workflowId, signal);
  return { runs, run: runDetail(selected, access), interactions: interactions ? interactions.map(webInteraction) : undefined };
}

function workflowStateStream(request: Request, access: WorkflowStateAccess, run: WorkflowStateRun, segmentMs: number) {
  const { threadId, runId, workflowId } = run;
  const encoder = new TextEncoder();
  const reads = new AbortController();
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let unsubscribe: (() => void) | undefined;
  let expires: ReturnType<typeof setTimeout> | undefined;
  let coalesce: ReturnType<typeof setTimeout> | undefined;
  let dirty = true;
  let reading = false;
  let closed = false;
  let last: string | undefined;
  const push = (event: string) => controller.enqueue(encoder.encode(`data: ${event}\n\n`));
  const release = () => {
    const stop = unsubscribe;
    unsubscribe = undefined;
    try { stop?.(); } catch { /* The stream still needs to close. */ }
  };
  const cleanup = () => {
    if (closed) return false;
    closed = true;
    clearTimeout(expires);
    clearTimeout(coalesce);
    request.signal.removeEventListener('abort', disconnect);
    reads.abort();
    release();
    return true;
  };
  const finish = (event?: Record<string, unknown>) => {
    if (!cleanup()) return;
    if (event) push(JSON.stringify(event));
    controller.close();
  };
  const disconnect = () => finish();
  const fail = () => finish({ type: 'RUN_ERROR', code: 'unavailable', message: 'Unable to read workflow state.' });
  const schedule = () => {
    if (closed || reading || coalesce !== undefined || (controller.desiredSize ?? 0) <= 0) return;
    coalesce = setTimeout(() => {
      coalesce = undefined;
      void publish();
    }, 25);
  };
  const changed = () => {
    dirty = true;
    schedule();
  };
  async function publish() {
    if (closed || reading || !dirty) return;
    reading = true;
    dirty = false;
    try {
      const state = await workflowState(access, workflowId, reads.signal);
      if (closed) return;
      const event = JSON.stringify({ type: 'STATE_SNAPSHOT', snapshot: state });
      if (event !== last) {
        last = event;
        push(event);
      }
    } catch {
      fail();
    } finally {
      reading = false;
      if (dirty) schedule();
    }
  }

  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      controller = stream;
      push(JSON.stringify({ type: 'RUN_STARTED', threadId, runId, protocolVersion: '1.0' }));
      request.signal.addEventListener('abort', disconnect, { once: true });
      if (request.signal.aborted) { disconnect(); return; }
      try {
        unsubscribe = access.subscribe(changed, workflowId);
      } catch {
        fail();
        return;
      }
      if (closed) { release(); return; }
      expires = setTimeout(() => {
        if (last === undefined) fail();
        else finish({ type: 'RUN_FINISHED', threadId, runId, outcome: { type: 'success' } });
      }, segmentMs);
      void publish();
    },
    pull() { if (dirty) schedule(); },
    cancel() { cleanup(); },
  });
  return new Response(body, { headers: {
    'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
  } });
}

/** Read-only AG-UI runs for a workflow view whose lifetime is independent of chat. */
export function createWorkflowAgUiHandler({
  path = '/ag-ui/workflows', segmentMs = 30_000, resolveWorkflow,
}: WorkflowAgUiHandlerOptions) {
  if (!/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(path)) throw TypeError('Invalid AG-UI workflow path.');
  if (!Number.isSafeInteger(segmentMs) || segmentMs < 1 || segmentMs > 60_000) throw RangeError('Invalid workflow stream duration.');
  return async (request: Request): Promise<Response> => {
    try {
      request.signal.throwIfAborted();
      const url = new URL(request.url);
      if (url.pathname !== path) return problem('not_found');
      if (url.search) return problem('invalid_request');
      if (request.method !== 'POST') return problem('method_not_allowed', { allow: 'POST' });
      const input = await json(request, workflowStateInput);
      if (input instanceof Response) return input;
      request.signal.throwIfAborted();
      const { threadId, runId, forwardedProps } = input;
      const run = { threadId, runId, workflowId: forwardedProps?.compositor?.workflowId };
      const access = await resolveWorkflow(request, run);
      if (access instanceof Response) return access;
      request.signal.throwIfAborted();
      return workflowStateStream(request, access, run, segmentMs);
    } catch (error) {
      if (request.signal.aborted) return problem('request_aborted');
      return problem(error instanceof WorkflowWebError ? error.code : 'internal_error');
    }
  };
}
