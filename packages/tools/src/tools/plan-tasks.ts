import {
  planTaskCreateSchema, planTaskGetSchema, planTaskListSchema, planTaskUpdateSchema,
} from '@agent-compositor/events';
import type { z } from 'zod';
import type { ToolSpec } from '../types.js';

const text = {type:'string'};
const metadata = {type:'object',additionalProperties:true};
const ids = {type:'array',items:text};
const taskFields = {subject:text,description:text,activeForm:text,metadata};

function planTool(
  action: 'create'|'get'|'list'|'update',
  description: string,
  schema: z.ZodType,
  properties: Record<string, unknown>,
  required: string[],
): ToolSpec {
  const name = `task_${action}`;
  return {
    name,description,
    parameters:{type:'object',properties,required,additionalProperties:false},
    describe:()=>({tool:name,readOnly:action==='get'||action==='list'}),
    async execute(ctx, args) {
      const parsed = schema.safeParse(args);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return {ok:false,error:`${name}: ${issue.path.join('.') || 'arguments'}: ${issue.message}`};
      }
      try {
        return {ok:true,data:await ctx.request('service.plan.task',{...(parsed.data as object),action})};
      } catch (error) {
        return {ok:false,error:error instanceof Error ? error.message : String(error)};
      }
    },
  };
}

export const planTaskTools = [
  planTool('create','Create a pending task with a clear outcome. Check task_list first to avoid duplicates. This records work without starting a worker.',
    planTaskCreateSchema,taskFields,['subject','description']),
  planTool('get','Get a task by ID, including its requirements and dependencies.',
    planTaskGetSchema,{taskId:text},['taskId']),
  planTool('list','List plan tasks in ID order and show outstanding blockers. Use task_get for a full description.',
    planTaskListSchema,{},[]),
  planTool('update','Update a task by ID. Set dependencies with addBlocks and addBlockedBy. Check blockers before starting, and mark completed only after verifying the result.',
    planTaskUpdateSchema,{taskId:text,...taskFields,owner:text,status:{type:'string',enum:['pending','in_progress','completed','deleted']},
      addBlocks:ids, addBlockedBy:ids},['taskId']),
];
