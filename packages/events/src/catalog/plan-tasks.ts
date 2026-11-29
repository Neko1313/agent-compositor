import { z } from 'zod';
import { defineEvent } from '../define.js';

const taskId = z.string().regex(/^[1-9]\d*$/).max(16);
const status = z.enum(['pending', 'in_progress', 'completed']);
const fields = {
  subject: z.string().trim().min(1).max(512),
  description: z.string().max(16_000),
  activeForm: z.string().max(512).optional(),
  metadata: z.record(z.string(), z.json()).optional(),
};
export const planTaskSchema = z.strictObject({
  id: taskId, ...fields, status, owner: z.string().max(256).optional(),
  blockedBy: z.array(taskId),
});
export const planTaskCreateSchema = z.strictObject(fields);
export const planTaskGetSchema = z.strictObject({taskId});
export const planTaskListSchema = z.strictObject({});
export const planTaskUpdateSchema = planTaskSchema.omit({id:true,blockedBy:true}).partial().extend({
  taskId, status: z.enum(['pending', 'in_progress', 'completed', 'deleted']).optional(),
  addBlocks: z.array(taskId).optional(), addBlockedBy: z.array(taskId).optional(),
});
export const planTaskOperationSchema = z.discriminatedUnion('action', [
  planTaskCreateSchema.extend({action:z.literal('create')}),
  planTaskGetSchema.extend({action:z.literal('get')}),
  planTaskListSchema.extend({action:z.literal('list')}),
  planTaskUpdateSchema.extend({action:z.literal('update')}),
]);
export type PlanTask = z.infer<typeof planTaskSchema>;
export type PlanTaskSummary = Pick<PlanTask,'id'|'subject'|'status'|'owner'|'blockedBy'>;
export type PlanTaskOperation = z.infer<typeof planTaskOperationSchema>;

export const servicePlanTask = defineEvent({
  name:'service.plan.task', since:'0.35.0', version:1, frozen:true,
  summary:'Create, retrieve, list, or update a task in the current session plan.',
  input:planTaskOperationSchema,
  responses:[
    {kind:'deny',summary:'Task operation rejected.',schema:z.object({deny:z.string()})},
    {kind:'value',summary:'Result of the requested task operation.',schema:z.object({value:z.unknown()})},
  ],
});

function taskReview(name: string, summary: string) {
  return defineEvent({
    name, since:'0.35.0',version:1,frozen:true, summary,
    input:z.object({id:taskId,subject:fields.subject,description:fields.description,
      agentId:z.string().optional(),agentType:z.string().optional(),planOwnerId:z.string().optional()}),
    responses:[
      {kind:'next',summary:'Continue review.',schema:z.unknown()},
      {kind:'deny',summary:'Veto the task mutation.',schema:z.object({deny:z.string()})},
    ],
  });
}
export const planTaskCreatePrepare = taskReview('plan.task.create.prepare','Review a proposed plan task before creation.');
export const planTaskCompletePrepare = taskReview('plan.task.complete.prepare','Review a plan task before marking it complete.');
export const planTasksUpdated = defineEvent({
  name:'plan.tasks.updated', since:'0.35.0', version:1, frozen:true,
  summary:'A session plan changed after its journal commit. Read the current summary from the owning Core.',
  input:z.object({sessionId:z.string()}),
  responses:[],
});
