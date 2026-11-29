import { workflowResult, workflowTemplateSource, type WorkflowEngine } from './engine.js';
import { namedJavaScriptSourceIssue, type WorkflowToolStartInput } from './intake.js';
import type { WorkflowPlan } from './plan.js';
import {
  describeWorkflowJavaScriptTemplate, listWorkflowJavaScriptTemplates, listWorkflowTemplates,
  readWorkflowJavaScriptTemplateSummary, readWorkflowTemplate, saveWorkflowRunTemplate,
  templateInvocationPlan, type PluginWorkflowSources, type WorkflowTemplatePaths,
} from './saved.js';
import {
  createWorkflowAgUiHandler, createWorkflowHttpHandler, WorkflowWebError,
  type WorkflowWebAccess, type WorkflowWebInteraction, type WorkflowWebInteractionDocument,
  type WorkflowWebOperation, type WorkflowWebRunSource, type WorkflowWebTemplateEntry,
} from './web.js';

type Result<T> = T | Promise<T>;

export interface WorkflowWebOwner {
  /** Emit through the same Core and bind the authorized background human owner. */
  control(input: Parameters<WorkflowWebAccess['control']>[0], signal: AbortSignal): Result<{
    value: unknown;
    faults: readonly unknown[];
  }>;
  /** Launch through the Core's user tool path, including ordinary permission checks. */
  startTemplate?(plan: WorkflowPlan, signal: AbortSignal): Result<{ ok: boolean; output?: unknown }>;
  interactions?: {
    list(id: string): readonly WorkflowWebInteraction[] | undefined;
    answer(id: string, requestId: string, answer: unknown): 'accepted' | 'invalid' | 'missing';
    document(id: string, requestId: string): WorkflowWebInteractionDocument | undefined;
    subscribe(id: string, listener: () => void): () => void;
  };
}

export interface WorkflowWebHost {
  /** Authorize the caller, project and requested operation before returning its scoped Core access. */
  resolveOwner(request: Request, target: {
    threadId: string;
    workflowId?: string;
    operation?: WorkflowWebOperation;
  }): Result<WorkflowWebOwner | Response>;
}

export interface WorkflowWebRoutes {
  active(): boolean;
  http(request: Request): Promise<Response>;
  agUi(request: Request): Promise<Response>;
  javaScriptStartIssue?(input: WorkflowToolStartInput, signal: AbortSignal): Promise<ReturnType<typeof namedJavaScriptSourceIssue>>;
}

export interface WorkflowWebCapability {
  bind(host: WorkflowWebHost): WorkflowWebRoutes;
}

function workflowAccess(
  engine: WorkflowEngine, paths: WorkflowTemplatePaths | undefined, owner: WorkflowWebOwner, requestSignal: AbortSignal,
  plugins: PluginWorkflowSources | undefined, namedJavaScriptOnly: () => Result<boolean>,
): WorkflowWebAccess {
  const interactions = owner.interactions;
  const startTemplate = owner.startTemplate?.bind(owner);
  const capabilities = async (run: WorkflowWebRunSource | undefined) => {
    if (!run) return;
    const canRevise = run.kind === 'javascript' && run.status !== 'running' && run.canControl !== false &&
      !(await namedJavaScriptOnly());
    requestSignal.throwIfAborted();
    const canInteract = interactions?.list(run.id) !== undefined;
    return {
      ...run, canInteract, canControlWorkers: canInteract && engine.canControlJavaScriptWorkers(run.id),
      canRevise,
    };
  };
  const load = async (signal = requestSignal) => {
    signal.throwIfAborted();
    await engine.load();
    signal.throwIfAborted();
  };
  return {
    async list(signal) {
      await load(signal);
      return [...engine.runs.values()].map(({ id, title, status, stages, kind }) => ({
        id, title, status, kind, completed: stages.filter(stage => stage.status === 'completed').length, total: stages.length,
      }));
    },
    async status(id, signal) {
      await load(signal);
      const run = engine.runs.get(id);
      return run && capabilities(workflowResult(run, !engine.hasUnverifiedOwner(id)));
    },
    async workerActivity({ id, stageId }, signal) {
      await load(signal);
      const stage = engine.runs.get(id)?.stages.find(item => item.id === stageId);
      return stage && (stage.attemptHistory ?? []);
    },
    async control(input, signal) {
      const reply = await owner.control(input, signal);
      signal.throwIfAborted();
      const result = reply.value as { value?: WorkflowWebRunSource; deny?: string } | undefined;
      if (result?.deny === 'Unknown workflow') return;
      if (result?.deny) throw new WorkflowWebError('conflict');
      if (reply.faults.length || result?.value?.id !== input.id) throw new WorkflowWebError('unavailable');
      return capabilities(result.value);
    },
    ...(interactions && {
      async controlWorker({ id, stageId, action, attempt }, signal) {
        try {
          const run = await engine.controlJavaScriptWorker(id, stageId, action === 'retryWorker' ? 'retry' : 'skip', attempt, signal, () => {
            if (interactions.list(id) === undefined) throw new WorkflowWebError('forbidden');
          });
          return capabilities(workflowResult(run));
        } catch (error) {
          if (error instanceof WorkflowWebError) throw error;
          throw new WorkflowWebError('conflict');
        }
      },
      async listInteractions(id, signal) {
        await load(signal);
        const run = engine.runs.get(id);
        if (!run) return;
        const labels = new Map(run.stages.map(stage => [stage.agentId, stage.title]));
        return interactions.list(id)?.map(entry => ({ ...entry, agentLabel: labels.get(entry.agentId) }));
      },
      answerInteraction: ({ id, requestId, answer }) => interactions.answer(id, requestId, answer),
      interactionDocument: ({ id, requestId }) => interactions.document(id, requestId),
    }),
    ...(paths && {
      async listTemplates(signal = requestSignal) {
        signal.throwIfAborted();
        const [graphs, scripts] = await Promise.all([listWorkflowTemplates(paths), listWorkflowJavaScriptTemplates(paths)]);
        signal.throwIfAborted();
        const templates: WorkflowWebTemplateEntry[] = [...graphs];
        for (const entry of scripts) {
          const summary = await readWorkflowJavaScriptTemplateSummary(paths, entry, signal);
          templates.push({ ...(summary ?? entry), kind: 'javascript' });
        }
        if (plugins) for (const name of await plugins.list(signal)) {
          const source = await plugins.read(name, signal);
          signal.throwIfAborted();
          const summary = source === undefined ? undefined : describeWorkflowJavaScriptTemplate({ name, scope: 'plugin' }, source);
          if (summary) templates.push({ ...summary, kind: 'javascript' });
        }
        return templates;
      },
      ...(startTemplate && {
        async startTemplate({ scope, name, input }, signal) {
          const plan = await readWorkflowTemplate(paths, scope, name);
          signal.throwIfAborted();
          if (!plan) return;
          const result = await startTemplate(templateInvocationPlan(plan, input), signal);
          signal.throwIfAborted();
          if (!result.ok) throw new WorkflowWebError('conflict');
          return capabilities(result.output as WorkflowWebRunSource);
        },
      }),
      async saveTemplate({ id, scope, name }, signal) {
        await load(signal);
        const run = engine.runs.get(id);
        if (!run) return;
        const source = workflowTemplateSource(run);
        if (!source) throw new WorkflowWebError('conflict');
        try { await saveWorkflowRunTemplate(paths, scope, name, source, signal); }
        catch { throw new WorkflowWebError('conflict'); }
        return { scope, name, ...(source.kind === 'javascript' ? { kind: source.kind } : {}) };
      },
    }),
  };
}

export function workflowWebCapability(
  engine: WorkflowEngine, threadId: string, lifetime: AbortSignal, paths?: WorkflowTemplatePaths, plugins?: PluginWorkflowSources,
  namedJavaScriptOnly: () => Result<boolean> = () => false,
): WorkflowWebCapability {
  let refreshPending: Promise<void> | undefined;
  async function refresh(signal: AbortSignal) {
    signal.throwIfAborted();
    refreshPending ??= engine.refresh().finally(() => { refreshPending = undefined; });
    await refreshPending;
    signal.throwIfAborted();
  }
  return Object.freeze<WorkflowWebCapability>({
    bind(host) {
      const http = createWorkflowHttpHandler({
        async resolveWorkflow(request, operation) {
          const workflowId = 'id' in operation ? operation.id : undefined;
          const owner = await host.resolveOwner(request, { threadId, workflowId, operation });
          if (owner instanceof Response) return owner;
          if (operation.action === 'list' || operation.action === 'status' || operation.action === 'workerActivity' ||
            operation.action === 'saveTemplate') await refresh(request.signal);
          return workflowAccess(engine, paths, owner, request.signal, plugins, namedJavaScriptOnly);
        },
      });
      const agUi = createWorkflowAgUiHandler({
        async resolveWorkflow(request, run) {
          if (run.threadId !== threadId) {
            return Response.json({ code: 'thread_not_found', error: 'This conversation is unavailable.' }, {
              status: 404, headers: { 'cache-control': 'no-store' },
            });
          }
          const owner = await host.resolveOwner(request, { threadId, workflowId: run.workflowId });
          if (owner instanceof Response) return owner;
          await refresh(request.signal);
          return {
            ...workflowAccess(engine, paths, owner, request.signal, plugins, namedJavaScriptOnly),
            subscribe(listener, id) {
              request.signal.throwIfAborted();
              const stopInteractions = id && owner.interactions?.subscribe(id, listener);
              const stopEngine = engine.onChange(listener);
              return () => {
                stopEngine();
                if (stopInteractions) stopInteractions();
              };
            },
          };
        },
      });
      const withLifetime = (handler: WorkflowWebRoutes['http']) => async (request: Request) => {
        if (lifetime.aborted) {
          return Response.json({ code: 'unavailable', error: 'Workflow operation is unavailable.' }, {
            status: 503, headers: { 'cache-control': 'no-store' },
          });
        }
        return handler(new Request(request, { signal: AbortSignal.any([request.signal, lifetime]) }));
      };
      return Object.freeze({
        active: () => !lifetime.aborted,
        http: withLifetime(http),
        agUi: withLifetime(agUi),
        async javaScriptStartIssue(input, signal) {
          signal.throwIfAborted();
          lifetime.throwIfAborted();
          const namedOnly = await namedJavaScriptOnly();
          signal.throwIfAborted();
          lifetime.throwIfAborted();
          return namedOnly ? namedJavaScriptSourceIssue(input) : undefined;
        },
      } satisfies WorkflowWebRoutes);
    },
  });
}
