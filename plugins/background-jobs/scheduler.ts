import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { scheduledTasksInput } from '@agent-compositor/events';
import type { HooksApi } from '@agent-compositor/hooks';
import { cronSchedule } from './cron.js';

const lifetime = 30 * 24 * 60 * 60_000;
const limit = 50;
const record = z.strictObject({
  id: z.uuid(), cron: z.string().min(1).max(128), prompt: z.string().min(1).max(3800),
  recurring: z.boolean(), createdAt: z.number().int().safe(), nextAt: z.number().int().safe(),
});
const savedSchedules = z.strictObject({version: z.literal(1), tasks: z.array(record).max(limit)});
type Task = z.infer<typeof record>;

class Scheduler {
  private tasks: Task[] = [];
  private ready = false;
  private timer?: ReturnType<typeof setTimeout>;
  private tail: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(private readonly detached: HooksApi) {
    detached.signal.addEventListener('abort', () => { void this.stop(); }, {once:true});
  }

  private save(tasks: Task[]) {
    return this.detached.storage.set('scheduled-tasks', {version:1,tasks}, 'session');
  }

  private async channel(input: {action:'enqueue';id:string;text:string} | {action:'cancel';id:string}) {
    const reply = await this.detached.emit('service.agent.scheduledPrompt',{plugin:'background-jobs',...input}) as {
      deny?:string; value?:{queued?:boolean;duplicate?:boolean;cancelled?:boolean};
    } | undefined;
    if (reply?.deny || !reply?.value) throw Error(reply?.deny ?? 'Scheduled prompt queue is unavailable.');
    return reply.value;
  }

  private schedule(delay = 0) {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.stopped || !this.tasks.length) return;
    const nearest = Math.min(...this.tasks.map(task => task.nextAt));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run(() => this.deliver()).catch(() => this.schedule(5000));
    }, Math.max(delay, Math.min(60_000, nearest - Date.now())));
    this.timer.unref();
  }

  private run<T>(action: () => Promise<T>): Promise<T> {
    const work = this.tail.then(async () => {
      if (this.stopped) throw Error('Scheduled tasks are closed.');
      if (!this.ready) await this.restore();
      return action();
    });
    this.tail = work.then(() => undefined, () => undefined);
    return work;
  }

  private async restore() {
    const raw = await this.detached.storage.get('scheduled-tasks','session');
    const saved = raw === undefined ? [] : savedSchedules.parse(raw).tasks;
    const now = Date.now();
    const tasks = saved.flatMap(task => {
      if (task.nextAt > now) return [task];
      const nextAt = task.recurring ? cronSchedule(task.cron)(now) : undefined;
      return nextAt !== undefined && nextAt <= task.createdAt + lifetime ? [{...task,nextAt}] : [];
    });
    if (tasks.length !== saved.length || tasks.some((task,index) => task !== saved[index])) await this.save(tasks);
    this.tasks = tasks;
    this.ready = true;
    this.schedule();
  }

  start() { return this.run(async () => {}); }
  get active() { return !this.stopped; }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    return this.tail;
  }

  private async deliver() {
    for (const task of [...this.tasks].sort((a,b) => a.nextAt - b.nextAt)) {
      this.detached.signal.throwIfAborted();
      if (this.stopped) return;
      const now = Date.now();
      if (task.nextAt > now) break;
      if (task.recurring && now > task.createdAt + lifetime) {
        const next = this.tasks.filter(item => item !== task);
        await this.save(next);
        this.tasks = next;
        continue;
      }
      const nextAt = task.recurring ? cronSchedule(task.cron)(now) : undefined;
      const next = this.tasks.flatMap(item => item !== task ? [item] :
        nextAt !== undefined && nextAt <= task.createdAt + lifetime ? [{...item,nextAt}] : []);
      // Persist the occurrence as consumed before delivery. A process crash never replays it.
      await this.save(next);
      if (this.stopped) { this.tasks = next; return; }
      try {
        await this.channel({action:'enqueue',id:task.id,text:
          `Scheduled task ${task.id} (created earlier; use the current permissions):\n${task.prompt}`});
      } catch (error) {
        if (!this.stopped) await this.save(this.tasks);
        throw error;
      }
      this.tasks = next;
    }
    this.schedule();
  }

  manage(raw: unknown, signal: AbortSignal) {
    return this.run(async () => {
      signal.throwIfAborted();
      const input = scheduledTasksInput.parse(raw);
      if (input.action === 'list') return {tasks:structuredClone(this.tasks)};
      if (input.action === 'delete') {
        const next = this.tasks.filter(task => task.id !== input.id);
        const removed = next.length < this.tasks.length;
        if (removed) { await this.save(next); this.tasks = next; this.schedule(); }
        const {cancelled} = await this.channel({action:'cancel',id:input.id});
        return {id:input.id,deleted:removed || cancelled === true};
      }
      if (this.tasks.length >= limit) throw Error('A session may hold at most 50 schedules.');
      const cron = input.cron.trim().split(/\s+/u).join(' ');
      const createdAt = Date.now(), recurring = input.recurring ?? true;
      const nextAt = cronSchedule(cron)(createdAt);
      if (nextAt === undefined || (recurring && nextAt > createdAt + lifetime)) {
        throw Error('No firing time was found within the schedule lifetime.');
      }
      const task = {id:randomUUID(),cron,prompt:input.prompt,recurring,createdAt,nextAt};
      const next = [...this.tasks, task];
      await this.save(next);
      this.tasks = next;
      this.schedule();
      return task;
    });
  }
}

const schedulers = new Map<string, Scheduler>();
function scheduler($: HooksApi) {
  let current = schedulers.get($.session.id);
  if (!current?.active) {
    current = new Scheduler($.background());
    schedulers.set($.session.id, current);
  }
  return current;
}

export function startScheduler($: HooksApi) { return scheduler($).start(); }
export function manageSchedules(input: unknown, $: HooksApi) { return scheduler($).manage(input, $.signal); }
export async function stopScheduler(sessionId: string) {
  const current = schedulers.get(sessionId);
  schedulers.delete(sessionId);
  await current?.stop();
}
export async function stopSchedulers() { await Promise.all([...schedulers.keys()].map(stopScheduler)); }
