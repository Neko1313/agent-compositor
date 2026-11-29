import { z } from 'zod';
import { defineEvent } from '../define.js';
import { subagentTypeNameSchema, subagentTypeRevisionSchema, subagentWorktreeSchema } from './core-services.js';

export const backgroundTaskIdSchema = z.uuid();
export const retainedTaskWorktreeSchema = subagentWorktreeSchema.extend({status: z.literal('retained')});
export type RetainedTaskWorktree = z.infer<typeof retainedTaskWorktreeSchema>;
export const backgroundTaskSummarySchema = z.strictObject({
  id: backgroundTaskIdSchema,
  planOwnerId: backgroundTaskIdSchema.optional(),
  label: z.string().min(1).max(120).refine(label => label === label.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(label)),
  status: z.enum(['running', 'stopping', 'completed', 'failed', 'stopped']),
});
export const backgroundTaskDetailSchema = backgroundTaskSummarySchema.extend({
  output: z.string().max(4_000).optional(),
  error: z.string().max(240).optional(),
  tokens: z.number().int().nonnegative().optional(),
  worktree: retainedTaskWorktreeSchema.optional(),
});
export type BackgroundTaskSummary = z.infer<typeof backgroundTaskSummarySchema>;
export type BackgroundTaskDetail = z.infer<typeof backgroundTaskDetailSchema>;

export const backgroundTaskStartInputSchema = z.strictObject({
  prompt: z.string().min(1).max(32_000).refine(prompt => !!prompt.trim()),
  description: z.string().max(120).optional(),
  systemPrompt: z.string().max(16_000).optional(),
  agentType: subagentTypeNameSchema.optional(),
  agentTypeRevision: subagentTypeRevisionSchema.optional(),
  isolation: z.literal('worktree').optional(),
});
export const backgroundTaskControlInputSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('status'), id: backgroundTaskIdSchema }),
  z.strictObject({ action: z.literal('stop'), id: backgroundTaskIdSchema }),
]);
export type BackgroundTaskStartInput = z.infer<typeof backgroundTaskStartInputSchema>;
export type BackgroundTaskControlInput = z.infer<typeof backgroundTaskControlInputSchema>;

export const backgroundTaskContinueInputSchema = backgroundTaskStartInputSchema.pick({ prompt: true, description: true }).extend({
  id: backgroundTaskIdSchema,
});
export type BackgroundTaskContinueInput = z.infer<typeof backgroundTaskContinueInputSchema>;

export const serviceAgentTaskStart = defineEvent({
  name: 'service.agent.task.start', since: '0.33.0', version: 1, frozen: true,
  summary: 'Admit a session-owned background task and return its handle without waiting for the worker.',
  input: backgroundTaskStartInputSchema,
  responses: [
    { kind: 'deny', summary: 'Task unavailable or rejected by policy', schema: z.object({ deny: z.string() }) },
    { kind: 'value', summary: 'Handle for the admitted task', schema: z.object({ value: backgroundTaskSummarySchema }) },
  ],
});

export const serviceAgentTaskControl = defineEvent({
  name: 'service.agent.task.control', since: '0.33.0', version: 1, frozen: true,
  summary: 'List background tasks owned by this session, retrieve one result, or stop one task and drain its work.',
  input: backgroundTaskControlInputSchema,
  responses: [
    { kind: 'deny', summary: 'Task or action unavailable', schema: z.object({ deny: z.string() }) },
    { kind: 'value', summary: 'Task summaries, or the selected task and its settled result',
      schema: z.object({ value: z.union([z.array(backgroundTaskSummarySchema).max(36), backgroundTaskDetailSchema]) }) },
  ],
});

export const serviceAgentTaskContinue = defineEvent({
  name: 'service.agent.task.continue', since: '0.34.0', version: 1, frozen: true,
  summary: 'Admit a new background task from an available checkpoint in this session.',
  input: backgroundTaskContinueInputSchema,
  responses: [
    { kind: 'deny', summary: 'Task context unavailable or launch rejected by policy', schema: z.object({ deny: z.string() }) },
    { kind: 'value', summary: 'Handle for the newly admitted task', schema: z.object({ value: backgroundTaskSummarySchema }) },
  ],
});

export const taskUpdated = defineEvent({
  name: 'task.updated', since: '0.33.0', version: 1, frozen: true,
  summary: 'Session-local background task metadata changed. Retrieve any worker output through the separately scoped status operation.',
  input: backgroundTaskSummarySchema,
  responses: [],
});
