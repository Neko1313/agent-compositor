import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createAgentAgUiHandler, createAgentWebInteractions, type AgentCore, type AgentCoreOptions } from '@agent-compositor/core';
import { backgroundTaskContinueInputSchema, backgroundTaskDetailSchema, backgroundTaskIdSchema, backgroundTaskSummarySchema, workflowJavaScriptTemplateActionSchema } from '@agent-compositor/events';
import type { WorkflowWebCapability, WorkflowWebRoutes } from '../../../plugins/workflows/web-host.js';
import type { BuiltApp } from './build.js';
import { loadWebAssets } from './web-assets.js';
import { readBody } from '../../core/src/web.js';

interface LoopbackServer {
  port: number;
  timeout(request: Request, seconds: number): void;
  stop(closeConnections?: boolean): Promise<void>;
}

declare const Bun: {
  serve(options: {
    hostname: string;
    port: number;
    maxRequestBodySize: number;
    fetch(request: Request, server: LoopbackServer): Response | Promise<Response>;
  }): LoopbackServer;
};

export const defaultAgUiPort = 4718;
const hostname = '127.0.0.1';
const approvalDocumentPath = '/ag-ui/approval-document';
const workflowStreamPath = '/ag-ui/workflows';
const backgroundTasksPath = '/ag-ui/tasks';
const accessTokenFormat = /^[A-Za-z0-9_-]{43}$/;
const assetPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const baseHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };

export interface ConfiguredAgUiHostOptions {
  port?: number;
  signal?: AbortSignal;
  build(onBackgroundHumanOwner: NonNullable<AgentCoreOptions['onBackgroundHumanOwner']>): Promise<BuiltApp>;
}

function problem(status: number, code: string, error: string, headers?: Record<string, string>): Response {
  return Response.json({ code, error }, { status, headers: { ...baseHeaders, ...headers } });
}

function sameOrigin(request: Request, origin: string): boolean {
  const claimed = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  return (claimed === origin || (claimed === null && ['GET', 'HEAD'].includes(request.method))) &&
    (site === null || site === 'same-origin' || site === 'none');
}

function equalToken(candidate: string, expected: Buffer): boolean {
  return accessTokenFormat.test(candidate) && timingSafeEqual(Buffer.from(candidate, 'ascii'), expected);
}

function previewApproval(request: Parameters<NonNullable<AgentCoreOptions['onApproval']>>[0]) {
  if (request.review) return { preview: request.review.summary, document: request.review.document };
  const preview = `Review the arguments for ${request.tool}.`;
  const document = JSON.stringify(request.input ?? request.descriptor, null, 2).replace(/[\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, character =>
    character.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
  return preview.length + document.length < 8_000 ? `${preview}\n${document}` : { preview, document };
}

function history(core: AgentCore) {
  const messages: { id: string; role: 'user' | 'assistant'; content: string }[] = [];
  const source = core.getMessages();
  let remaining = 256 * 1024;
  for (let i = source.length - 1; i >= 0 && messages.length < 100; i--) {
    const { role, content, origin, userRequest } = source[i]!;
    if ((role !== 'user' && role !== 'assistant') || origin === 'harness') continue;
    const text = role === 'user' ? userRequest ?? content : content;
    if (!text) continue;
    const visible = text.slice(0, Math.min(64 * 1024, remaining / 6));
    const message = { id: `history-${i}`, role, content: visible } as const;
    remaining -= Buffer.byteLength(JSON.stringify(message));
    if (remaining < 0) break;
    messages.push(message);
  }
  return messages.reverse();
}

/** Start a single configured conversation through AG-UI on the local machine. */
export async function startConfiguredAgUiHost({ build, port = defaultAgUiPort, signal }: ConfiguredAgUiHostOptions) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw RangeError('The web port must be an integer from 0 to 65535.');
  signal?.throwIfAborted();
  const assets = await loadWebAssets();
  signal?.throwIfAborted();
  const accessKey = Buffer.from(randomBytes(32).toString('base64url'), 'ascii');
  const principal = randomBytes(24).toString('base64url');
  const interactions = createAgentWebInteractions({ previewApproval });
  const app = await build(interactions.callbacks.onBackgroundHumanOwner);
  try {
    signal?.throwIfAborted();
    const core = app.createCore(interactions.callbacks.onApproval, interactions.callbacks.onAsk);
    await core.start();
    signal?.throwIfAborted();
    const deniedThread = () => problem(404, 'thread_not_found', 'This conversation is unavailable.');
    const agUi = createAgentAgUiHandler({
      interactions, interruptMode: 'resume', approvalDocumentPath,
      resolveCore: (_request, threadId) => threadId === core.sessionId ? core : deniedThread(),
      resolveApprovalOwner: () => principal,
      async resolveUserAction(request: Request, _threadId: string, action: unknown) {
        if (action && typeof action === 'object' && 'type' in action && action.type === 'task.continue') {
          const { type, ...input } = action;
          const parsed = backgroundTaskContinueInputSchema.safeParse(input);
          if (!parsed.success) return problem(400, 'invalid_task_request', 'Send a task ID and follow-up instructions.');
          const { id, prompt, description } = parsed.data;
          if (!core.canContinueBackgroundTask(id)) {
            return problem(404, 'task_checkpoint_unavailable', 'This task has no available checkpoint.');
          }
          return {
            tool: 'task', args: { resumeFromTaskId: id, prompt, description },
            projectResult: output => backgroundTaskSummarySchema.parse(output),
          };
        }
        const parsed = workflowJavaScriptTemplateActionSchema.safeParse(action);
        if (!parsed.success) return problem(400, 'invalid_user_action', 'Choose a saved JavaScript template and valid arguments.');
        const routes = await workflowRoutes();
        if (!routes?.active()) {
          return problem(404, 'workflow_unavailable', 'Workflows are unavailable for this project.');
        }
        const { type, ...input } = parsed.data;
        const issue = await routes.javaScriptStartIssue?.(input, request.signal);
        if (issue === 'named_source_required') {
          return problem(422, 'workflow_revision_unavailable', 'This project requires a fresh run from a saved template. Clear the option to reuse a previous run.');
        }
        if (issue === 'named_dependency_required') {
          return problem(422, 'workflow_named_dependency_required', 'This project requires saved template names for workflow dependencies.');
        }
        return {
          tool: 'workflow_run',
          args: { action: 'start', language: 'javascript', completion: 'none', ...input },
          projectResult(output: unknown) {
            const id = output && typeof output === 'object' && 'id' in output ? output.id : undefined;
            if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
              throw Error('The workflow returned no run ID.');
            }
            return { id };
          },
        };
      },
    });
    let workflows: WorkflowWebRoutes | undefined;
    let binding: Promise<WorkflowWebRoutes | undefined> | undefined;
    async function bindWorkflows() {
      const capability = await core.host.emit('service.workflow.web', {}, signal);
      const value = (capability.value as { value?: WorkflowWebCapability } | undefined)?.value;
      if (!capability.faults.length && typeof value?.bind === 'function') {
        const ownedOperation = <T>(work: () => T) => core.withBackgroundHumanOwner(interactions.backgroundOwner(core, principal), work);
        return value.bind({
          resolveOwner(_request, { threadId }) {
            if (threadId !== core.sessionId) return deniedThread();
            return {
              control: (input, operationSignal) => ownedOperation(() => core.host.emit('service.workflow.run', input, operationSignal)),
              startTemplate: (plan, operationSignal) => ownedOperation(() => core.invokeUserTool('workflow_run',
                { ...plan, action: 'start' }, { signal: operationSignal })),
              interactions: {
                list: id => interactions.backgroundInteractions(core, principal, id),
                answer: (id, requestId, answer) => interactions.respondToBackgroundInteraction(core, principal, id, requestId, answer),
                document: (id, requestId) => interactions.backgroundApprovalDocument(core, principal, id, requestId),
                subscribe: (id, listener) => interactions.subscribeBackgroundInteractions(core, principal, id, listener),
              },
            };
          },
        });
      }
    }
    async function workflowRoutes() {
      if (!core.host.hasPlugin('workflows', 'trusted')) return;
      if (workflows?.active()) return workflows;
      binding ??= bindWorkflows().then(routes => workflows = routes).finally(() => { binding = undefined; });
      return binding;
    }
    const server = Bun.serve({
      hostname, port, maxRequestBodySize: 512 * 1024,
      async fetch(request, listener) {
        const origin = new URL(`http://${hostname}:${listener.port}`).origin;
        const url = new URL(request.url);
        if (url.origin !== origin || request.headers.get('host') !== url.host) {
          return problem(403, 'invalid_host', 'Open the loopback address printed by Compositor.');
        }
        const { pathname } = url;
        const workflowHttp = pathname === '/workflows' || pathname.startsWith('/workflows/');
        if (pathname === '/auth' || pathname === '/ag-ui' || pathname.startsWith('/ag-ui/') || workflowHttp) {
          if (!sameOrigin(request, origin)) return problem(403, 'invalid_origin', 'Use the local Compositor page.');
          if (pathname === '/auth') {
            if (request.method !== 'POST') return problem(405, 'invalid_method', 'Use POST to connect.', { allow: 'POST' });
            if (url.search || request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'text/plain' ||
              !equalToken(await request.text(), accessKey)) {
              return problem(401, 'access_required', 'Open the full URL printed by Compositor.');
            }
            return new Response(null, { status: 204, headers: baseHeaders });
          }
          const bearer = request.headers.get('authorization');
          if (!bearer?.startsWith('Bearer ') || !equalToken(bearer.slice(7), accessKey)) {
            return problem(401, 'access_required', 'Open the full URL printed by Compositor.');
          }
          const discover = pathname === '/ag-ui' && request.method === 'GET';
          const workflows = discover || workflowHttp || pathname === workflowStreamPath ? await workflowRoutes() : undefined;
          if (discover) {
            return Response.json({
              protocol: 'ag-ui', protocolVersion: '1.0', interruptMode: 'resume', threadId: core.sessionId,
              features: { configuredProject: true, initialDraft:true, approvalDocuments: true, backgroundTasks: true, backgroundTaskDetails: true,
                backgroundTaskInteractions: true, backgroundTaskContinue: true, planTasks: true, workflowState: !!workflows,
                backgroundJavaScript: !!workflows, workflowInteractions: !!workflows, workflowDependencies: !!workflows,
                workflowDirectStart: !!workflows },
            }, { headers: baseHeaders });
          }
          if (pathname === '/ag-ui/history' && request.method === 'GET') {
            return Response.json({ messages: history(core) }, { headers: baseHeaders });
          }
          if (pathname === '/ag-ui/plan-tasks') {
            if (url.search) return problem(400,'invalid_plan_request','Use the plan endpoint without query parameters.');
            if (request.method !== 'GET') return problem(405,'invalid_method','Use GET to list plan tasks.',{allow:'GET'});
            return Response.json({tasks:core.listPlanTasks()},{headers:baseHeaders});
          }
          if (pathname === '/ag-ui/initial-draft') {
            if (request.method !== 'POST') return problem(405,'invalid_method','Use POST to take the session draft.',{allow:'POST'});
            const text = await core.takeInitialUserMessage();
            return Response.json({text:text??null},{headers:baseHeaders});
          }
          if (pathname === backgroundTasksPath || pathname.startsWith(backgroundTasksPath + '/')) {
            if (url.search) return problem(400, 'invalid_task_request', 'Use the task endpoint without query parameters.');
            if (pathname === backgroundTasksPath) {
              if (request.method !== 'GET') return problem(405, 'invalid_method', 'Use GET to list background tasks.', { allow: 'GET' });
              const tasks = core.listBackgroundTasks().map(task => {
                const pending = interactions.countBackgroundInteractions(core, principal, task.id, 'task');
                return { ...task, ...(pending ? { pending } : {}), ...(core.canContinueBackgroundTask(task.id) ? { resumable: true } : {}) };
              });
              return Response.json({ tasks }, { headers: baseHeaders });
            }
            const [id, action, ...extra] = pathname.slice(backgroundTasksPath.length + 1).split('/');
            if (action === 'interactions') {
              if (!backgroundTaskIdSchema.safeParse(id).success) return problem(400, 'invalid_task_request', 'Use a valid task ID.');
              const missing = () => problem(404, 'interaction_unavailable', 'This task request is unavailable.');
              if (!extra.length) {
                if (request.method !== 'GET') return problem(405, 'invalid_method', 'Use GET to list task requests.', { allow: 'GET' });
                const items = interactions.backgroundInteractions(core, principal, id!, 'task');
                return items ? Response.json({ interactions: items }, { headers: baseHeaders }) : missing();
              }
              const [requestId, operation] = extra;
              if (extra.length !== 2 || (operation !== 'answer' && operation !== 'document')) return missing();
              if (request.method !== 'POST') return problem(405, 'invalid_method', 'Use POST for this task request.', { allow: 'POST' });
              if (!backgroundTaskIdSchema.safeParse(requestId).success) return problem(400, 'invalid_task_request', 'Use a valid request ID.');
              if (operation === 'document') {
                if (request.body) return problem(400, 'invalid_task_request', 'Use an empty request body.');
                const document = interactions.backgroundApprovalDocument(core, principal, id!, requestId!, 'task');
                return document ? new Response(document.bytes, { headers: {
                  ...baseHeaders, 'content-type': 'text/plain; charset=utf-8', 'content-length': String(document.bytes.byteLength),
                  'x-compositor-approval-receipt': document.receipt,
                } }) : missing();
              }
              if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
                return problem(415, 'invalid_media_type', 'Send a JSON answer.');
              }
              const body = await readBody(request, 320 * 1024);
              if (body instanceof Response) return body;
              const { data } = body;
              if (!data || typeof data !== 'object' || !('answer' in data) || Object.keys(data).length !== 1) {
                return problem(400, 'invalid_answer', 'Send only the answer field.');
              }
              if (request.signal.aborted) return problem(408, 'request_aborted', 'The request was cancelled.');
              const result = interactions.respondToBackgroundInteraction(core, principal, id!, requestId!, data.answer, 'task');
              if (result === 'accepted') return new Response(null, { status: 204, headers: baseHeaders });
              return result === 'invalid' ? problem(400, 'invalid_answer', 'The answer does not match this task request.') : missing();
            }
            if ((action !== undefined && action !== 'stop') || extra.length) return problem(404, 'not_found', 'Not found.');
            const stopping = action === 'stop';
            const method = stopping ? 'POST' : 'GET';
            if (request.method !== method) return problem(405, 'invalid_method',
              stopping ? 'Use POST to stop a background task.' : 'Use GET to read a background task.', { allow: method });
            if (!backgroundTaskIdSchema.safeParse(id).success || request.body) {
              return problem(400, 'invalid_task_request', 'Use a task ID and an empty request body.');
            }
            if (stopping) listener.timeout(request, 0);
            const result = await core.host.emit('service.agent.task.control', { action: stopping ? 'stop' : 'status', id }, request.signal)
              .catch(() => undefined);
            if (!result || result.faults.length) return problem(503, 'task_unavailable', 'The background task service is unavailable.');
            const value = result.value as { value?: unknown } | undefined;
            const task = backgroundTaskDetailSchema.safeParse(value?.value);
            if (!task.success || task.data.id !== id) return problem(404, 'task_not_found', 'This background task is unavailable.');
            const { id: taskId, label, status } = task.data;
            const detail = stopping || status === 'running' || status === 'stopping' ? { id: taskId, label, status } : task.data;
            return Response.json({ task: detail }, { headers: baseHeaders });
          }
          if ((workflowHttp || pathname === workflowStreamPath) && !workflows) {
            return problem(404, 'workflow_unavailable', 'Workflows are unavailable for this project.');
          }
          const handler = workflowHttp ? workflows?.http : pathname === workflowStreamPath ? workflows?.agUi
            : pathname === '/ag-ui' || pathname === approvalDocumentPath ? agUi : undefined;
          if (handler) {
            listener.timeout(request, 0);
            return handler(request);
          }
        }
        const asset = assets.get(pathname);
        if (!asset || !['GET', 'HEAD'].includes(request.method)) return problem(404, 'not_found', 'Not found.');
        return new Response(request.method === 'HEAD' ? null : asset.body, { headers: {
          ...baseHeaders, 'content-security-policy': assetPolicy, 'content-type': asset.contentType,
        } });
      },
    });
    let closing: Promise<void> | undefined;
    const onAbort = () => { void close().catch(() => {}); };
    const close = () => closing ??= (async () => {
      signal?.removeEventListener('abort', onAbort);
      try { await server.stop(true); }
      finally { await app.close(signal); }
    })();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      await close();
      signal.throwIfAborted();
    }
    return { url: `http://${hostname}:${server.port}/#${accessKey.toString('ascii')}`, close };
  } catch (error) {
    await app.close(signal);
    throw error;
  }
}
