import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import {
  subagentDisallowedToolsSchema, subagentReasoningEffortSchema, subagentTypeNameSchema, subagentWorktreeSchema,
  workflowJavaScriptDependenciesSchema, type SubagentActivity, type SubagentProgress, type SubagentWorktree, type WorkflowJavaScriptDependency,
} from '@agent-compositor/events';
import type { ToolContext } from '@agent-compositor/tools';
import { openWorkflowEffectJournal } from './js-journal.js';
import type { WorkflowJavaScriptBudget, WorkflowJavaScriptOptions, WorkflowJavaScriptProgressEntry, WorkflowJson } from './js-runtime.js';
import { maxWorkflowWorkerTokens, readableWorkflowPhase } from './plan.js';
import { WorkflowTokenBudgetError, workflowBudgetScope, type WorkflowBudgetScope } from './js-budget.js';
import { prepareWorkflowJavaScriptSource, workflowJavaScriptProfileSchema } from '@agent-compositor/loader/workflow-source';

const MAX_AGENTS = 64;
const MAX_CONCURRENT = 4;
const MAX_TOKENS_PER_AGENT = 12_000;
const MAX_TOKENS = 120_000;
const TIMEOUT_MS = 300_000;
const MAX_MANUAL_WORKER_RETRIES = 2;
const MAX_LOG_ENTRIES = 100;
const MAX_LOG_LENGTH = 2000;
export const workflowJavaScriptLimits = {
  maxAgents: MAX_AGENTS, concurrency: MAX_CONCURRENT, maxTokensPerAgent: MAX_TOKENS_PER_AGENT,
  maxTokens: MAX_TOKENS, timeoutMs: TIMEOUT_MS,
} as const;
const jsonObject = z.record(z.string(), z.json());
const agentOptions = z.strictObject({
  label: z.string().trim().min(1).max(120).optional(),
  profile: workflowJavaScriptProfileSchema.optional(),
  effort: subagentReasoningEffortSchema.optional(),
  maxTokens: z.number().int().min(100).max(maxWorkflowWorkerTokens).optional(),
  disallowedTools: subagentDisallowedToolsSchema.optional(),
  isolation: z.literal('worktree').optional(),
  agentType: subagentTypeNameSchema.optional(),
  key: z.string().min(1).max(128).optional(),
  schema: jsonObject.optional(),
});
const workerTypePreview = z.object({
  agentType: subagentTypeNameSchema,
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  profile: z.string().min(1).max(128).optional(),
  reasoningEffort: subagentReasoningEffortSchema.optional(),
  isolation: z.literal('worktree').optional(),
});

type WorkflowHost = Pick<ToolContext, 'cwd' | 'stateDir' | 'reportProgress'> & {
  signal?: AbortSignal;
  request<T = unknown>(service: string, payload: unknown, signal?: AbortSignal): Promise<T>;
};
export interface JavaScriptWorkflowInput {
  code: string;
  args?: unknown;
  dependencies?: readonly WorkflowJavaScriptDependency[];
  replayKey?: string;
}

export type WorkflowWorkerAction = 'retry' | 'skip';
export interface WorkflowWorkerControl {
  readonly canRetry: boolean;
  request(action: WorkflowWorkerAction): boolean;
}

export type WorkflowJavaScriptAgentEvent = {
  id: string;
  agentId: string;
  prompt: string;
  label?: string;
  profile?: string;
  reasoningEffort?: string;
  isolation?: 'worktree';
  agentType?: string;
  phase?: string;
} & (
  { status: 'running'; attempt: object; control?: WorkflowWorkerControl } |
  { status: 'completed'; result: WorkflowJson; replayed: boolean; inherited?: true; tokens?: number } |
  { status: 'failed'; error: string; budgetScope?: WorkflowBudgetScope }
);

interface ExecutionOptions {
  runId?: string;
  onAgent?(event: WorkflowJavaScriptAgentEvent): void | Promise<void>;
  enableWorkerControls?: boolean;
  onWorkerActivity?(id: string, attempt: object, event: SubagentActivity): void;
  onWorkerProgress?(id: string, progress: SubagentProgress): void;
  onWorkerWorktree?(id: string, worktree: SubagentWorktree): void;
  onProgress?(entries: readonly WorkflowJavaScriptProgressEntry[]): void | Promise<void>;
  budget?: WorkflowJavaScriptBudget & {
    reserve(maximum: number): Promise<number>;
    settle(reserved: number, tokens: number): Promise<void>;
  };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function validateWorkflowJavaScriptSource(code: string, dependencies: readonly WorkflowJavaScriptDependency[] = []) {
  const { metadata } = prepareWorkflowJavaScriptSource(code);
  for (const dependency of dependencies) prepareWorkflowJavaScriptSource(dependency.code);
  return metadata;
}

export function workflowJavaScriptArgs(input: unknown): WorkflowJson {
  const args = z.json().parse(input === undefined ? null : input);
  if (Buffer.byteLength(JSON.stringify(args)) > 256 * 1024) throw Error('JavaScript workflow args exceed 256 KiB.');
  return args;
}

/** Bind the isolated language service to the normal permission-gated agent host. */
export async function executeWorkflowJavaScript(ctx: WorkflowHost, input: JavaScriptWorkflowInput, options: ExecutionOptions = {}) {
  const args = workflowJavaScriptArgs(input.args);
  const dependencies = workflowJavaScriptDependenciesSchema.parse(input.dependencies ?? []);
  const { metadata } = prepareWorkflowJavaScriptSource(input.code);
  if (input.replayKey !== undefined && (typeof input.replayKey !== 'string' ||
    !input.replayKey.trim() || input.replayKey.length > 128)) {
    throw Error('JavaScript workflow replayKey must be a non-empty string of at most 128 characters.');
  }
  const runId = options.runId;
  const background = runId !== undefined;
  const workflowId = runId ?? sha256(JSON.stringify([
    'javascript-v1', ctx.cwd, input.code, args, input.replayKey ?? null,
    ...(dependencies.length ? [dependencies] : []),
  ]));
  const controller = new AbortController();
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = AbortSignal.any([controller.signal, timeout, ...(ctx.signal ? [ctx.signal] : [])]);
  signal.throwIfAborted();
  const journal = await openWorkflowEffectJournal({
    stateDir: ctx.stateDir ?? join(ctx.cwd, '.agent-compositor'), ...(background ? { runId } : { workflowId }), signal,
  });
  const logs: string[] = [];
  const foregroundWorktrees = new Map<string, SubagentWorktree>();
  const phases = new Set<string>();
  let progressWrites = Promise.resolve();
  let pendingAdmissions = Promise.resolve();
  let steps = 0, ran = 0, replayed = 0, inherited = 0, active = 0, remaining = MAX_TOKENS;
  let settledWorkers = 0;
  const declaredPhases = new Set(metadata?.phases?.map(phase => phase.title));
  const reportForeground = (message: string) => {
    if (background || signal.aborted || !ctx.reportProgress) return;
    try { ctx.reportProgress({progress: settledWorkers, message}); }
    catch { /* A client observing progress cannot alter workflow execution. */ }
  };
  const ownedBudget = options.budget;
  const budget: WorkflowJavaScriptBudget = ownedBudget ?? { total: MAX_TOKENS, spent: () => MAX_TOKENS - remaining };
  const reportAgent = async (event: WorkflowJavaScriptAgentEvent) => {
    if (!background) {
      if (event.status !== 'running') settledWorkers++;
      const status = event.status === 'running' ? 'Worker started'
        : event.status === 'failed' ? 'Worker failed' : event.replayed ? 'Worker result reused' : 'Worker completed';
      reportForeground([event.phase, event.label, status].filter(Boolean).join(' · '));
    }
    try { await options.onAgent?.(event); }
    catch (error) {
      // A state write failure must not look like a worker result to the script.
      controller.abort(error);
      throw error;
    }
  };
  const progress = (entries: readonly WorkflowJavaScriptProgressEntry[]) => {
    signal.throwIfAborted();
    const accepted: WorkflowJavaScriptProgressEntry[] = [];
    let invalid: Error | undefined;
    for (const entry of entries) {
      if (entry.type === 'phase') {
        if (phases.has(entry.title)) continue;
        if (phases.size >= 64 || !readableWorkflowPhase(entry.title)) {
          invalid = Error('Invalid JavaScript workflow phase or phase limit reached.');
          break;
        }
        phases.add(entry.title);
        accepted.push(entry);
      } else {
        if (logs.length >= MAX_LOG_ENTRIES) {
          invalid = Error('JavaScript workflow log limit reached.');
          break;
        }
        const message = entry.message.slice(0, MAX_LOG_LENGTH);
        logs.push(message);
        accepted.push({ type: 'log', message });
      }
    }
    progressWrites = progressWrites.then(async () => {
      if (!background) for (const entry of accepted) {
        if (entry.type === 'log') reportForeground(entry.message);
        else if (!declaredPhases.has(entry.title)) reportForeground(entry.title);
      }
      if (accepted.length) await options.onProgress?.(accepted);
      if (invalid) throw invalid;
    }).catch(error => {
      controller.abort(error);
      throw error;
    });
    // Older runtime providers may call log without awaiting the returned write.
    void progressWrites.catch(() => {});
    return progressWrites;
  };
  const agent: WorkflowJavaScriptOptions['agent'] = async (prompt, requestedOptions, caller, invocation, phase) => {
    await progressWrites;
    signal.throwIfAborted();
    const message = z.string().trim().min(1).max(16000).parse(prompt);
    const { disallowedTools: toolNames, maxTokens = MAX_TOKENS_PER_AGENT, ...effectOptions } = agentOptions.parse(requestedOptions);
    const disallowedTools = toolNames?.length ? [...new Set(toolNames)].sort() : undefined;
    const order = ++steps;
    if (order > MAX_AGENTS) throw Error('JavaScript workflow agent limit reached.');
    const effect = { prompt: message, ...effectOptions,
      ...(maxTokens !== MAX_TOKENS_PER_AGENT ? {maxTokens} : {}), ...(disallowedTools ? { disallowedTools } : {}) };
    const invocationHash = sha256(JSON.stringify(invocation));
    const activity: Omit<WorkflowJavaScriptAgentEvent, 'status'> = {
      id: `js-${invocationHash.slice(0, 24)}`,
      agentId: `jsw-${workflowId.slice(0, 12)}-${invocationHash.slice(0, 12)}`,
      prompt: message, label: effectOptions.label,
      ...(effectOptions.profile ? { profile: effectOptions.profile } : {}),
      ...(effectOptions.effort ? { reasoningEffort: effectOptions.effort } : {}),
      ...(effectOptions.isolation ? { isolation: effectOptions.isolation } : {}),
      ...(effectOptions.agentType ? { agentType: effectOptions.agentType } : {}),
      ...(phase !== undefined && phases.has(phase) ? { phase } : {}),
    };
    const invocationSignal = AbortSignal.any([signal, caller]);
    let chargedTokens: number | undefined;
    let agentTypeRevision: string | undefined;
    const execute = async (effectSignal: AbortSignal) => {
      if (active >= MAX_CONCURRENT) throw Error('JavaScript workflow concurrency limit reached.');
      active++;
      try {
        for (let retry = 0; ; retry++) {
          effectSignal.throwIfAborted();
          const attempt = {};
          const cancellation = options.enableWorkerControls ? new AbortController() : undefined;
          const attemptSignal = cancellation ? AbortSignal.any([effectSignal, cancellation.signal]) : effectSignal;
          let observing = true;
          let action: WorkflowWorkerAction | undefined;
          let reserved = 0;
          let used = 0;
          let budgetExhausted = false;
          const canRetry = retry < MAX_MANUAL_WORKER_RETRIES;
          const control: WorkflowWorkerControl | undefined = cancellation && {
            canRetry,
            request(next) {
              if (!observing || attemptSignal.aborted || (next === 'retry' && !canRetry)) return false;
              action = next;
              cancellation.abort();
              return true;
            },
          };
          try {
            await reportAgent({ ...activity, status: 'running', attempt, ...(control ? { control } : {}) });
            attemptSignal.throwIfAborted();
            const limit = Math.min(remaining, maxTokens);
            const allowance = ownedBudget ? await ownedBudget.reserve(limit) : limit;
            if (!Number.isSafeInteger(allowance) || allowance < 100 || allowance > limit) {
              throw new WorkflowTokenBudgetError('run');
            }
            reserved = allowance;
            if (!ownedBudget) remaining -= allowance;
            attemptSignal.throwIfAborted();
            used = allowance;
            const { output, structuredOutput, tokens } = await ctx.request<{
              output: string; structuredOutput?: unknown; tokens?: number;
            }>('service.agent.spawn', {
              prompt: message,
              agentId: activity.agentId,
              ...(background ? { detached: true } : {}),
              ...(control ? { drainOnAbort: true } : {}),
              ...(effectOptions.profile ? { profile: effectOptions.profile } : {}),
              ...(effectOptions.effort ? { reasoningEffort: effectOptions.effort } : {}),
              ...(effectOptions.agentType ? { agentType: effectOptions.agentType, agentTypeRevision } : {}),
              ...(disallowedTools ? { disallowedTools } : {}),
              ...(activity.isolation ? {
                isolation: activity.isolation,
                onWorktree(worktree: SubagentWorktree) {
                  if (!observing) return;
                  if (background) options.onWorkerWorktree?.(activity.id, worktree);
                  else {
                    const parsed = subagentWorktreeSchema.safeParse(worktree).data;
                    if (parsed) foregroundWorktrees.set(parsed.cwd, parsed);
                  }
                },
              } : {}),
              ...(effectOptions.schema ? { outputSchema: effectOptions.schema } : {}),
              onTokenBudgetExhausted() { if (observing && !attemptSignal.aborted) budgetExhausted = true; },
              ...(options.onWorkerActivity ? { onActivity(event: SubagentActivity) {
                if (observing && !attemptSignal.aborted) options.onWorkerActivity?.(activity.id, attempt, event);
              } } : {}),
              ...(options.onWorkerProgress ? { onProgress(progress: SubagentProgress) {
                if (observing && !attemptSignal.aborted) options.onWorkerProgress?.(activity.id, progress);
              } } : {}),
              maxTokens: allowance, maxSteps: 16, signal: attemptSignal,
            }, attemptSignal);
            observing = false;
            attemptSignal.throwIfAborted();
            if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0 && tokens <= allowance) used = tokens;
            const value = effectOptions.schema ? jsonObject.parse(structuredOutput) : output;
            if ((!effectOptions.schema && typeof value !== 'string') ||
              Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value)) > 64 * 1024) {
              throw Error('JavaScript workflow agent output exceeds 64 KiB or is invalid.');
            }
            return value;
          } catch (error) {
            if (action === 'skip') return null;
            effectSignal.throwIfAborted();
            if (action !== 'retry') throw budgetExhausted ? new WorkflowTokenBudgetError('worker') : error;
          } finally {
            observing = false;
            chargedTokens = (chargedTokens ?? 0) + used;
            if (used < reserved) {
              if (ownedBudget) await ownedBudget.settle(reserved, used);
              else remaining += reserved - used;
            }
          }
        }
      } finally {
        active--;
      }
    };
    // Record journal effects in guest issuance order, even when role lookup waits.
    const admission = pendingAdmissions.then(async () => {
      invocationSignal.throwIfAborted();
      if (effectOptions.agentType) {
        const role = workerTypePreview.parse(await ctx.request('service.agent.type', {
          agentType: effectOptions.agentType,
        }, invocationSignal));
        if (role.agentType !== effectOptions.agentType) throw Error('The host returned a different worker type.');
        agentTypeRevision = role.revision;
        if (!activity.profile && role.profile) activity.profile = role.profile;
        if (!activity.reasoningEffort && role.reasoningEffort) activity.reasoningEffort = role.reasoningEffort;
        if (!activity.isolation && role.isolation) activity.isolation = role.isolation;
      }
      const request = agentTypeRevision ? { ...effect, agentTypeRevision } : effect;
      return { result: journal.run(background ? { ...invocation, order } : invocation, request, execute, invocationSignal) };
    });
    pendingAdmissions = admission.then(() => {}, () => {});
    const result = await admission.then(entry => entry.result).catch(async error => {
      if (!invocationSignal.aborted) {
        const message = error instanceof Error ? error.message : String(error);
        const budgetScope = workflowBudgetScope(error);
        await reportAgent({ ...activity, status: 'failed', error: message.slice(0, 2000), ...(budgetScope ? {budgetScope} : {}) });
      }
      throw error;
    });
    invocationSignal.throwIfAborted();
    await reportAgent({ ...activity, status: 'completed', result: result.value,
      replayed: result.replayed, inherited: result.inherited, tokens: chargedTokens });
    if (result.replayed) replayed++;
    else ran++;
    if (result.inherited) inherited++;
    return result.value;
  };
  try {
    const result = await ctx.request('service.workflow.javascript.run', {
      code: input.code, args, ...(dependencies.length ? { dependencies } : {}), agent, progress,
      phase: (title: string) => progress([{ type: 'phase', title }]),
      log(message: string) {
        if (logs.length >= MAX_LOG_ENTRIES) throw Error('JavaScript workflow log limit reached.');
        return progress([{ type: 'log', message }]);
      },
      budget: { total: budget.total, spent: () => budget.spent() },
      maxAgents: MAX_AGENTS, concurrency: MAX_CONCURRENT, timeoutMs: TIMEOUT_MS,
    }, signal);
    await progressWrites;
    signal.throwIfAborted();
    if (result === undefined) throw Error('JavaScript workflow runtime did not return a result.');
    const output = z.json().parse(result);
    if (Buffer.byteLength(JSON.stringify(output)) > 256 * 1024) throw Error('JavaScript workflow output exceeds 256 KiB.');
    return {
      output, steps, replayed, ran, logs,
      ...(metadata ? { metadata } : {}),
      ...(phases.size ? { phases: [...phases] } : {}),
      ...(inherited ? { inherited } : {}),
      ...(foregroundWorktrees.size ? { worktrees: [...foregroundWorktrees.values()] } : {}),
    };
  } catch (error) {
    const budgetScope = workflowBudgetScope(error);
    if (budgetScope) throw new WorkflowTokenBudgetError(budgetScope);
    throw error;
  } finally {
    controller.abort();
    await journal.close();
  }
}
