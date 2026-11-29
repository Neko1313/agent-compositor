import { z } from 'zod';
import { AsyncLocalStorage } from 'node:async_hooks';
import { planTaskSchema, type PlanTask, type PlanTaskOperation, type PlanTaskSummary } from '@agent-compositor/events';
import type { SessionEvent } from '@agent-compositor/session';

export const planTaskJournalEvent = 'plan.task.changed';
const deltaSchema = z.object({
  nextId:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  put:z.array(planTaskSchema).default([]),
  remove:z.string().optional(),
  clear:z.literal(true).optional(),
});
type Delta = z.input<typeof deltaSchema>;
export type PlanTaskActor = {agentId:string;agentType:string;planOwnerId?:string};
type Review = (event:'create'|'complete',task:PlanTask,actor?:PlanTaskActor,signal?:AbortSignal)=>Promise<string|undefined>;
type Mutation = Extract<PlanTaskOperation,{action:'create'|'update'}>;

/** A session plan. Serializing mutations keeps review and durable graph updates atomic. */
export class PlanTasks {
  private tasks = new Map<string,PlanTask>();
  private nextId = 1;
  private pending: Promise<unknown> = Promise.resolve();
  private readonly reviewScope = new AsyncLocalStorage<{active:boolean}>();

  constructor(
    private readonly record: (delta:Delta)=>Promise<void>,
    private readonly review:Review,
    private readonly changed:()=>void,
  ) {}

  restore(events: readonly SessionEvent[]) {
    for (const event of events) {
      if (event.type !== planTaskJournalEvent) continue;
      const parsed = deltaSchema.safeParse(event);
      if (parsed.success) this.apply(parsed.data);
    }
  }

  private apply(delta: Delta) {
    if (delta.clear) this.tasks.clear();
    if (delta.remove) this.tasks.delete(delta.remove);
    for (const task of delta.put ?? []) this.tasks.set(task.id, task);
    this.nextId = Math.max(this.nextId,delta.nextId);
  }

  private async save(delta:Delta, signal?:AbortSignal) {
    signal?.throwIfAborted();
    await this.record(delta);
    this.apply(delta);
    this.changed();
  }

  private serialize<T>(work:()=>Promise<T>) {
    const result = this.pending.then(work);
    this.pending = result.catch(()=>{});
    return result;
  }

  clear() {
    return this.serialize(async ()=>{
      if (this.tasks.size) await this.save({nextId:this.nextId,clear:true});
    });
  }

  async drain() { await this.pending; }

  list(): PlanTaskSummary[] {
    return [...this.tasks.values()].filter(task=>!task.metadata?._internal).map(task=>({
      id:task.id,subject:task.subject,status:task.status,owner:task.owner,
      blockedBy:task.blockedBy.filter(id=>this.tasks.get(id)?.status !== 'completed'),
    }));
  }

  assignments(owner:string) {
    const items: {id:string;status:'pending'|'in_progress';blocked:boolean}[] = [];
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.owner !== owner || task.status === 'completed' || task.metadata?._internal) continue;
      count++;
      if (items.length < 12) items.push({id:task.id,status:task.status,
        blocked:task.blockedBy.some(id=>this.tasks.get(id)?.status!=='completed')});
    }
    return {items,omitted:count-items.length};
  }

  run(input:PlanTaskOperation, signal?:AbortSignal, actor?:PlanTaskActor):unknown {
    signal?.throwIfAborted();
    if (input.action === 'list') return {tasks:this.list()};
    if (input.action === 'get') {
      const task = this.tasks.get(input.taskId);
      return {task:task ? {...structuredClone(task),
        blocks:[...this.tasks.values()].filter(other=>other.blockedBy.includes(task.id)).map(other=>other.id),
      } : null};
    }
    if (this.reviewScope.getStore()?.active) throw Error('A plan task review cannot mutate the plan.');
    return this.serialize(()=>this.mutate(input,signal,actor));
  }

  private async check(event:'create'|'complete',task:PlanTask,signal?:AbortSignal,actor?:PlanTaskActor) {
    const scope = {active:true};
    try { return await this.reviewScope.run(scope,()=>this.review(event,task,actor,signal)); }
    finally { scope.active = false; }
  }

  private async mutate(input:Mutation, signal?:AbortSignal, actor?:PlanTaskActor) {
    signal?.throwIfAborted();
    if (input.action === 'create') {
      if (this.nextId === Number.MAX_SAFE_INTEGER) throw Error('Plan task identifiers are exhausted.');
      const {action:_, ...fields} = input;
      const task:PlanTask = {...fields,id:String(this.nextId),status:'pending',blockedBy:[]};
      const denied = await this.check('create',task,signal,actor);
      if (denied !== undefined) throw Error(denied);
      await this.save({nextId:this.nextId+1,put:[task]},signal);
      return {task:{id:task.id,subject:task.subject}};
    }

    const {taskId,action:_,status,metadata,addBlocks,addBlockedBy,...fields} = input;
    const task = this.tasks.get(taskId);
    if (!task) return {success:false,taskId,updatedFields:[],error:'Task not found'};
    if (status === 'deleted') {
      const put = [...this.tasks.values()].filter(other=>other.blockedBy.includes(taskId))
        .map(other=>({...other,blockedBy:other.blockedBy.filter(id=>id!==taskId)}));
      await this.save({nextId:this.nextId,put,remove:taskId},signal);
      return {success:true,taskId,updatedFields:['deleted'],statusChange:{from:task.status,to:status}};
    }

    const replacement = {...task};
    const updatedFields: string[] = [];
    for (const field of ['subject','description','activeForm','owner'] as const) {
      const value = fields[field];
      if (value === undefined || value === task[field]) continue;
      replacement[field] = value;
      updatedFields.push(field);
    }
    if (actor && status === 'in_progress' && fields.owner === undefined && !task.owner) {
      replacement.owner = actor.planOwnerId ?? actor.agentId;
      updatedFields.push('owner');
    }
    if (metadata !== undefined) {
      replacement.metadata = Object.fromEntries(Object.entries({...task.metadata,...metadata}).filter(([,value])=>value!==null));
      updatedFields.push('metadata');
    }
    const statusChange = status && status !== task.status ? {from:task.status,to:status} : undefined;
    if (statusChange) {
      replacement.status = statusChange.to;
      updatedFields.push('status');
    }
    const changed = new Map([[taskId,replacement]]);
    for (const id of addBlocks ?? []) {
      if (this.addDependency(changed,taskId,id) && !updatedFields.includes('blocks')) updatedFields.push('blocks');
    }
    for (const id of addBlockedBy ?? []) {
      if (this.addDependency(changed,id,taskId) && !updatedFields.includes('blockedBy')) updatedFields.push('blockedBy');
    }
    if (statusChange?.to === 'completed') {
      const denied = await this.check('complete',task,signal,actor);
      if (denied !== undefined) return {success:false,taskId,updatedFields:[],error:denied};
    }
    if (updatedFields.length) await this.save({nextId:this.nextId,put:[...changed.values()]},signal);
    return {success:true,taskId,updatedFields,...(statusChange ? {statusChange} : {})};
  }

  private addDependency(changed:Map<string,PlanTask>, blocker:string, dependent:string) {
    const get = (id:string) => changed.get(id) ?? this.tasks.get(id);
    const target = get(dependent);
    if (!target || !get(blocker)) throw Error('Dependency refers to an unknown task.');
    if (target.blockedBy.includes(blocker)) return false;
    const seen = new Set<string>();
    const stack = [blocker];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === dependent) throw Error('Task dependencies must not form a cycle.');
      if (seen.has(id)) continue;
      seen.add(id);
      for (const upstream of get(id)?.blockedBy ?? []) stack.push(upstream);
    }
    changed.set(dependent,{...target,blockedBy:[...target.blockedBy,blocker]});
    return true;
  }
}
