import {z} from 'zod';
import {defineEvent} from '../define.js';
const value=[{kind:'value',summary:'Operation result',schema:z.object({value:z.unknown().optional()})},{kind:'deny',summary:'Operation refused',schema:z.object({deny:z.string()})}];
export const shellJobs=defineEvent({name:'service.shell.jobs',since:'0.20.0',version:1,frozen:true,summary:'Inspect this session’s host-owned background shells without reading command output. An optional id selects one job.',input:z.object({id:z.string().optional()}),responses:value});
export const shellCompleted=defineEvent({name:'shell.completed',since:'0.20.0',version:1,frozen:true,summary:'A host background shell closed. Metadata only: no command, environment or process output. Emitted once per process after output streams close.',input:z.object({id:z.string(),cwd:z.string(),done:z.literal(true),exitCode:z.number(),reason:z.enum(['exited','cancelled','timed-out']),startedAt:z.number(),endedAt:z.number(),durationMs:z.number()}),responses:[{kind:'next',summary:'Observe completion',schema:z.unknown()}]});
export const agentEnqueue=defineEvent({name:'service.agent.enqueue',since:'0.20.0',version:1,frozen:true,summary:'Queue a deduplicated plugin-owned agent follow-up without waiting for a model response. Runs after the current turn, pauses after interrupt, and is revoked when the plugin unloads.',input:z.object({plugin:z.string().min(1),key:z.string().min(1).max(200),text:z.string().min(1).max(4096)}),responses:value});
export const backgroundJobs=defineEvent({name:'service.background.jobs',since:'0.20.0',version:1,frozen:true,summary:'Optional background-jobs plugin subscription management. Starting, reading output and cancelling shells remain guarded exec/exec_output/exec_kill operations.',input:z.object({action:z.enum(['list','status','subscribe','unsubscribe']),id:z.string().optional(),mode:z.enum(['wake','notify']).optional(),limit:z.number().int().min(1).max(128).optional()}),responses:value});
export const scheduledPrompt=defineEvent({name:'service.agent.scheduledPrompt',since:'0.34.0',version:1,frozen:true,summary:'Enqueue or cancel a single pending scheduled prompt for an active trusted plugin. Interactive turns take priority.',input:z.discriminatedUnion('action',[
  z.object({action:z.literal('enqueue'),plugin:z.string().min(1),id:z.uuid(),text:z.string().min(1).max(4096)}),
  z.object({action:z.literal('cancel'),plugin:z.string().min(1),id:z.uuid()}),
]),responses:value});
export const scheduledTasksInput=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('list')}),
  z.strictObject({action:z.literal('create'),cron:z.string().min(1).max(128),prompt:z.string().trim().min(1).max(3800),recurring:z.boolean().optional()}),
  z.strictObject({action:z.literal('delete'),id:z.uuid()}),
]);
export const scheduledTasks=defineEvent({name:'service.scheduled.tasks',since:'0.34.0',version:1,frozen:true,summary:'Create, list or delete session-scoped scheduled agent prompts through the background-jobs plugin.',input:scheduledTasksInput,responses:value});

export const monitorControlInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), limit: z.number().int().min(1).max(64).optional() }),
  z.strictObject({ action: z.enum(['status', 'stop']), id: z.uuid() }),
]);
export const monitorSummarySchema = z.strictObject({
  id: z.uuid(),
  plugin: z.string().min(1),
  name: z.string().min(1).max(64),
  description: z.string().min(1).max(160),
  status: z.enum(['starting', 'running', 'stopping', 'stopped', 'exited', 'failed']),
  startedAt: z.number().int().optional(),
  endedAt: z.number().int().optional(),
  exitCode: z.number().int().optional(),
});
export const monitorListSchema = z.strictObject({
  monitors: z.array(monitorSummarySchema).max(64),
  total: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export const monitorControl = defineEvent({
  name: 'service.monitor.control', since: '0.34.0', version: 1, frozen: true,
  summary: 'List, inspect or stop monitors owned by the current session. Results contain process metadata.',
  input: monitorControlInput,
  responses: [
    { kind: 'value', summary: 'Owned monitor metadata', schema: z.object({ value: z.union([monitorSummarySchema, monitorListSchema]) }) },
    value[1],
  ],
});
