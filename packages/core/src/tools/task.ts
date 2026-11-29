import type { ToolSpec } from "@agent-compositor/tools";
import {
  backgroundTaskContinueInputSchema, backgroundTaskControlInputSchema, backgroundTaskStartInputSchema,
  retainedTaskWorktreeSchema, type RetainedTaskWorktree, type BackgroundTaskDetail, type BackgroundTaskSummary,
} from '@agent-compositor/events';

/** Claude Code's Task tool: hand a prompt to a fresh subagent (its own
 *  transcript, shared provider/permissions/plugins) and get the final text
 *  back. Execution lives behind service.agent.spawn, which the loop
 *  resolves — so plugins can intercept/deny subagent spawns like any
 *  other service call. */
export interface TaskArgs {
  prompt: string;
  description?: string;
  systemPrompt?: string;
  agentType?: string;
  runInBackground?: boolean;
  resumeFromTaskId?: string;
  isolation?: 'worktree';
}

export const taskTool: ToolSpec<TaskArgs, { output: string; agentId: string; worktree?: RetainedTaskWorktree } | BackgroundTaskSummary> = {
  name: "task",
  description:
    "Spawn a subagent to work on a self-contained prompt in a fresh context. " +
    "Use for exploration, isolated edits, or parallelizable chunks. " +
    "Use isolation: worktree for a separate Git checkout when supported by the host. " +
    "Wait for the subagent's final text unless its role uses background execution or runInBackground is true. Background launches return a task ID immediately. " +
    "Continue with non-overlapping work while it runs. Completion arrives automatically. Use task_control for an explicit status check or to stop a task. " +
    "For a follow-up that needs a completed or stopped worker's saved context, pass its ID in resumeFromTaskId and give only the new instructions. A continued worker gets a new run ID and keeps its plan owner ID.",
  usage: {
    when: 'Delegate an isolated part of the task with enough context for the worker to act independently.',
    avoid: 'Keep dependent work in the foreground. For a background task, wait for actual completion before reporting a result.',
    examples: [{ purpose: 'Inspect tests independently while the main agent keeps working', args: {
      prompt: 'Inspect the parser tests and summarize uncovered input cases. Keep the workspace read-only.',
      description: 'Review parser coverage', runInBackground: true,
    } }],
  },
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "complete, self-contained instructions for the subagent" },
      description: { type: "string", description: "short label for progress display" },
      systemPrompt: { type: "string", description: "optional system prompt override" },
      agentType: { type: "string", description: "Optional configured subagent type ID. The type can require a private Git worktree." },
      isolation: { type: "string", enum: ["worktree"], description: "Run in a private Git worktree at committed HEAD if the host supports it." },
      runInBackground: { type: 'boolean', description: 'Return a session-owned background task ID immediately. A role can also require background execution in an interactive session.' },
      resumeFromTaskId: { type: 'string', description: 'Continue a completed or stopped task with a saved checkpoint in this session. The follow-up runs in the background and inherits the previous role.' },
    },
    required: ["prompt"],
  },
  describe: () => ({ tool: "task" }),
  async execute(ctx, args) {
    if (!args?.prompt || typeof args.prompt !== "string") {
      return { ok: false, error: "task: prompt is required" };
    }
    if (args.runInBackground !== undefined && typeof args.runInBackground !== 'boolean') {
      return { ok: false, error: 'task: runInBackground must be a boolean' };
    }
    if (args.isolation !== undefined && args.isolation !== 'worktree') {
      return { ok: false, error: 'task: isolation must be worktree' };
    }
    let worktree: RetainedTaskWorktree | undefined;
    try {
      const role = !args.runInBackground && args.resumeFromTaskId === undefined && args.agentType !== undefined
        ? await ctx.request<{ agentType: string; revision: string; background?: true }>('service.agent.type', {agentType: args.agentType})
        : undefined;
      if (role && (role.agentType !== args.agentType || typeof role.revision !== 'string')) {
        return { ok: false, error: 'task: invalid subagent type metadata' };
      }
      if (args.runInBackground || role?.background === true || args.resumeFromTaskId !== undefined) {
        let summary: BackgroundTaskSummary;
        if (args.resumeFromTaskId !== undefined) {
          if (args.isolation !== undefined) return { ok: false, error: 'task: start a new task to request worktree isolation' };
          if (args.runInBackground === false || args.agentType !== undefined || args.systemPrompt !== undefined) {
            return { ok: false, error: 'task: a continued task must run in the background with its saved role and system instructions' };
          }
          const input = backgroundTaskContinueInputSchema.safeParse({ id: args.resumeFromTaskId, prompt: args.prompt, description: args.description });
          if (!input.success) return { ok: false, error: 'task: invalid task ID, follow-up prompt or description' };
          summary = await ctx.request<BackgroundTaskSummary>('service.agent.task.continue', input.data);
        } else {
          const input = backgroundTaskStartInputSchema.safeParse({
            prompt: args.prompt, description: args.description, systemPrompt: args.systemPrompt, agentType: args.agentType,
            isolation: args.isolation, agentTypeRevision: role?.revision,
          });
          if (!input.success) return { ok: false, error: 'task: invalid background prompt, description, system prompt or agent type' };
          summary = await ctx.request<BackgroundTaskSummary>('service.agent.task.start', input.data);
        }
        return { ok: true, data: summary, modelText: `${JSON.stringify(summary)}\nBackground task admitted. Its result will arrive on completion.` };
      }
      const spawned = await ctx.request<{ output: string; agentId: string }>("service.agent.spawn", {
        prompt: args.prompt,
        systemPrompt: typeof args.systemPrompt === "string" ? args.systemPrompt : undefined,
        ...(args.agentType !== undefined ? { agentType: args.agentType } : {}),
        ...(role ? { agentTypeRevision: role.revision } : {}),
        ...(args.isolation === 'worktree' ? { isolation: args.isolation } : {}),
        ...(args.isolation === 'worktree' || args.agentType !== undefined ? {
          signal: ctx.signal,
          onWorktree(update: unknown) {
            const retained = retainedTaskWorktreeSchema.safeParse(update);
            if (retained.success) worktree = retained.data;
          },
        } : {}),
      });
      return { ok: true, data: worktree ? {...spawned, worktree} : spawned };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { ok: false, error: worktree ? error + '\nRetained worktree (JSON): ' + JSON.stringify(worktree) : error };
    }
  },
};

export const taskControlTool: ToolSpec<unknown, BackgroundTaskDetail | BackgroundTaskSummary[]> = {
  name: 'task_control',
  description: 'List this session’s background tasks, inspect one task by ID, or stop it and wait for cleanup.',
  mainOnly: true,
  usage: {
    when: 'Inspect an admitted background task when explicitly needed, or stop work on a specific task.',
    avoid: 'Repeated polling duplicates the automatic completion notice.',
    examples: [{ purpose: 'List background task handles in the current session', args: { action: 'list' } }],
  },
  parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: ['list', 'status', 'stop'] },
    id: { type: 'string', description: 'The task ID returned by task. Required for status and stop.' },
  } },
  validate: input => backgroundTaskControlInputSchema.safeParse(input).success ? undefined : 'Choose list, status or stop. Status and stop require a task ID.',
  describe(input) {
    const parsed = backgroundTaskControlInputSchema.parse(input);
    return { tool: 'task_control', readOnly: parsed.action !== 'stop' };
  },
  async execute(ctx, input) {
    try {
      return { ok: true, data: await ctx.request('service.agent.task.control', backgroundTaskControlInputSchema.parse(input)) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
};
