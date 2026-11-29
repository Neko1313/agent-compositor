import { randomUUID } from 'node:crypto';
import { backgroundTaskDetailSchema, retainedTaskWorktreeSchema,
  type BackgroundTaskDetail, type BackgroundTaskSummary, type RetainedTaskWorktree } from '@agent-compositor/events';
import type { SessionEvent } from '@agent-compositor/session';
import { boundedTaskCheckpoint, readTaskCheckpoint } from './background-task-checkpoint.js';

const activeLimit = 4;
const settledLimit = 32;
const labelLimit = 120;
const outputLimit = 4_000;
const failureMessage = 'The background task failed.';
const interruptedMessage = 'The previous session ended before this task finished.';
export const backgroundTaskJournalEvent = 'task.lifecycle';
export const backgroundTaskClearEvent = 'task.history.clear';
export const backgroundTaskProgressEvent = 'task.progress';

type SaveProgress = (checkpoint: string | undefined) => Promise<void>;
type Worker = (signal: AbortSignal, id: string, saveProgress: SaveProgress, observeWorktree: (update: unknown) => void) =>
  Promise<{ output: string; tokens?: number; checkpoint?: string }>;
type Observer = (task: BackgroundTaskDetail, ownership: AbortSignal) => void | Promise<void>;

interface BackgroundTaskEntry {
  detail: BackgroundTaskDetail;
  controller: AbortController;
  ownership: AbortSignal;
  completion: Promise<BackgroundTaskDetail | undefined>;
  admission?: Promise<boolean>;
  visible: boolean;
  settling?: boolean;
  checkpoint?: string;
}

export function summarizeBackgroundTask({ id, label, status, planOwnerId }: BackgroundTaskDetail): BackgroundTaskSummary {
  return { id, label, status, ...(planOwnerId ? {planOwnerId} : {}) };
}

function copyDetail(task: BackgroundTaskDetail): BackgroundTaskDetail {
  return {...task, ...(task.worktree ? {worktree: {...task.worktree}} : {})};
}

function active(task: BackgroundTaskDetail): boolean {
  return task.status === 'running' || task.status === 'stopping';
}

function readableLabel(label: string): string {
  return label.slice(0, labelLimit).replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ' ').trim() || 'Background task';
}

function readableOutput(output: string): string {
  return output.slice(0, outputLimit).replace(/\r\n?/g, '\n')
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, character => character === '\n' || character === '\t' ? character : '');
}

export class BackgroundTasks {
  private readonly entries = new Map<string, BackgroundTaskEntry>();
  private readonly settledIds: string[] = [];
  private ownership = new AbortController();
  private draining?: Promise<void>;
  private closing?: Promise<void>;

  constructor(private readonly observers: {
    record?: (task: BackgroundTaskDetail, checkpoint?: string) => Promise<void>;
    recordProgress?: (id: string, checkpoint: string | undefined) => Promise<void>;
    onChange?: Observer;
    onComplete?: Observer;
  } = {}) {}

  start(label: string, work: Worker, signal?: AbortSignal, admissionSignal?: AbortSignal, planOwnerId?: string): BackgroundTaskSummary {
    if (this.closing) throw new Error('The background task registry is closed.');
    if (this.draining) throw new Error('Previous background tasks are still stopping.');
    if (signal?.aborted || admissionSignal?.aborted) throw new Error('The background task was cancelled before it started.');
    if (planOwnerId && this.isPlanOwnerActive(planOwnerId)) throw new Error('This plan owner already has an active background run.');
    if ([...this.entries.values()].filter(entry => active(entry.detail)).length >= activeLimit) {
      throw new Error('At most four background tasks can run at once.');
    }

    const id = randomUUID();
    const detail: BackgroundTaskDetail = { id, label: readableLabel(label), status: 'running', ...(planOwnerId ? {planOwnerId} : {}) };
    const record = this.observers.record;
    const entry: BackgroundTaskEntry = {
      detail,
      controller: new AbortController(),
      ownership: this.ownership.signal,
      visible: !record,
      completion: Promise.resolve().then(async () => {
        if (entry.admission && !await entry.admission) {
          removeAbortListener();
          return;
        }
        return this.run(entry, work, removeAbortListener);
      }),
    };
    const onAbort = () => this.requestStop(entry);
    const removeAbortListener = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
    this.entries.set(id, entry);
    if (record) {
      admissionSignal?.addEventListener('abort', onAbort, { once: true });
      entry.admission = Promise.resolve().then(async () => {
        try {
          if (!this.owns(entry)) return false;
          if (admissionSignal?.aborted) { this.entries.delete(id); return false; }
          await record({ ...detail });
        } catch {
          if (this.owns(entry)) this.entries.delete(id);
          return false;
        } finally {
          admissionSignal?.removeEventListener('abort', onAbort);
        }
        if (!this.owns(entry)) return false;
        entry.visible = true;
        this.notify(this.observers.onChange, entry);
        return true;
      });
    } else this.notify(this.observers.onChange, entry);
    return summarizeBackgroundTask(detail);
  }

  async admitted(id: string): Promise<boolean> {
    const entry = this.entries.get(id);
    return entry !== undefined && (await entry.admission) !== false && this.owns(entry);
  }

  list(): BackgroundTaskSummary[] {
    return [...this.entries.values()].reverse().filter(entry => entry.visible).map(entry => summarizeBackgroundTask(entry.detail));
  }

  status(id: string): BackgroundTaskDetail | undefined {
    const entry = this.entries.get(id);
    return entry?.visible ? copyDetail(entry.detail) : undefined;
  }

  isPlanOwnerActive(planOwnerId: string): boolean {
    for (const {detail} of this.entries.values()) {
      if ((detail.planOwnerId ?? detail.id) === planOwnerId && active(detail)) return true;
    }
    return false;
  }

  checkpoint(id: string): string | undefined {
    const entry = this.entries.get(id);
    return entry?.detail.status === 'completed' || entry?.detail.status === 'stopped' ? entry.checkpoint : undefined;
  }

  async stop(id: string): Promise<BackgroundTaskDetail | undefined> {
    const entry = this.entries.get(id);
    if (!entry?.visible) return undefined;
    if (!active(entry.detail)) return copyDetail(entry.detail);
    this.requestStop(entry);
    const result = await entry.completion;
    return result && !entry.ownership.aborted ? copyDetail(result) : undefined;
  }

  clear(): Promise<void> {
    if (this.draining) return this.draining;
    const entries = [...this.entries.values()];
    const previousOwnership = this.ownership;
    this.ownership = new AbortController();
    this.entries.clear();
    this.settledIds.length = 0;
    this.draining = Promise.all(entries.map(entry => entry.completion)).then(() => { this.draining = undefined; });
    previousOwnership.abort();
    for (const entry of entries) if (active(entry.detail)) entry.controller.abort();
    return this.draining;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const entries = [...this.entries.values()];
    this.closing = Promise.all(entries.map(entry => entry.completion)).then(() => this.clear());
    for (const entry of entries) this.requestStop(entry);
    return this.closing;
  }

  restore(events: readonly SessionEvent[], sessionId: string): void {
    const history = new Map<string, BackgroundTaskDetail>();
    const checkpoints = new Map<string, string>();
    const settled: string[] = [];
    const retain = (id: string) => {
      settled.push(id);
      if (settled.length > settledLimit) {
        const oldest = settled.shift()!;
        history.delete(oldest);
        checkpoints.delete(oldest);
      }
    };
    for (const event of events) {
      if (event.ownerSessionId !== sessionId) continue;
      if (event.type === backgroundTaskClearEvent) { history.clear(); checkpoints.clear(); settled.length = 0; }
      if (event.type === backgroundTaskProgressEvent && typeof event.taskId === 'string' && history.get(event.taskId)?.status === 'running') {
        if (event.checkpoint === null) checkpoints.delete(event.taskId);
        else if (boundedTaskCheckpoint(event.checkpoint)) checkpoints.set(event.taskId, event.checkpoint);
      }
      if (event.type !== backgroundTaskJournalEvent) continue;
      const parsed = backgroundTaskDetailSchema.safeParse(event.task);
      if (!parsed.success) continue;
      const task = parsed.data;
      const prior = history.get(task.id);
      if (task.status === 'running' && !prior) history.set(task.id, summarizeBackgroundTask(task));
      else if (!active(task) && prior?.status === 'running') {
        const summary = { ...summarizeBackgroundTask(prior), status: task.status };
        const detail: BackgroundTaskDetail = task.status === 'completed'
          ? { ...summary, output: readableOutput(task.output ?? ''), ...(task.tokens === undefined ? {} : { tokens: task.tokens }) }
          : task.status === 'failed' ? { ...summary, error: failureMessage } : summary;
        if (task.worktree) detail.worktree = task.worktree;
        history.set(task.id, detail);
        if (task.status !== 'stopped') checkpoints.delete(task.id);
        if (task.status === 'completed' && boundedTaskCheckpoint(event.checkpoint)) checkpoints.set(task.id, event.checkpoint);
        retain(task.id);
      }
    }
    for (const [id, task] of history) {
      if (task.status === 'running') {
        history.set(id, { ...task, status: 'stopped', error: interruptedMessage });
        retain(id);
      }
    }
    this.settledIds.push(...settled);
    for (const [id, detail] of history) {
      const checkpoint = checkpoints.get(id);
      this.entries.set(id, { detail, controller: new AbortController(), ownership: this.ownership.signal,
        completion: Promise.resolve(detail), checkpoint: readTaskCheckpoint(checkpoint) ? checkpoint : undefined, visible: true });
    }
  }

  private owns(entry: BackgroundTaskEntry): boolean {
    return !entry.ownership.aborted && this.entries.get(entry.detail.id) === entry;
  }

  private requestStop(entry: BackgroundTaskEntry): void {
    if (!this.owns(entry) || entry.detail.status !== 'running' || entry.settling) return;
    entry.detail = { ...entry.detail, status: 'stopping' };
    entry.controller.abort();
    this.notify(this.observers.onChange, entry);
  }

  private async run(entry: BackgroundTaskEntry, work: Worker, removeAbortListener: () => void): Promise<BackgroundTaskDetail | undefined> {
    const signal = entry.controller.signal;
    let result: Pick<BackgroundTaskDetail, 'status' | 'output' | 'error' | 'tokens'> = { status: 'stopped' };
    let checkpoint: string | undefined;
    let worktree: RetainedTaskWorktree | undefined;
    try {
      if (!signal.aborted) {
        const { output, tokens, checkpoint: saved } = await work(signal, entry.detail.id, async next => {
          if (!this.owns(entry) || entry.checkpoint === next) return;
          await this.observers.recordProgress?.(entry.detail.id, next);
          if (this.owns(entry)) entry.checkpoint = next;
        }, update => {
          const retained = retainedTaskWorktreeSchema.safeParse(update);
          if (retained.success) worktree = retained.data;
        });
        if (!signal.aborted) {
          result = { status: 'completed', output: readableOutput(output) };
          checkpoint = saved;
          if (tokens !== undefined && Number.isSafeInteger(tokens) && tokens >= 0) result.tokens = tokens;
        }
      }
    } catch {
      if (!signal.aborted) result = { status: 'failed', error: failureMessage };
    } finally {
      removeAbortListener();
    }

    if (!this.owns(entry)) return undefined;
    const detail = { ...entry.detail, ...result, ...(worktree ? {worktree} : {}) };
    if (this.observers.record) {
      entry.settling = true;
      try { await this.observers.record(copyDetail(detail), checkpoint); }
      catch {
        if (this.owns(entry)) this.entries.delete(entry.detail.id);
        return;
      }
      if (!this.owns(entry)) return;
    }
    entry.detail = detail;
    if (detail.status !== 'stopped') entry.checkpoint = checkpoint;
    this.settledIds.push(entry.detail.id);
    if (this.settledIds.length > settledLimit) this.entries.delete(this.settledIds.shift()!);
    this.notify(this.observers.onChange, entry);
    this.notify(this.observers.onComplete, entry);
    return entry.detail;
  }

  private notify(observer: Observer | undefined, entry: BackgroundTaskEntry): void {
    if (!observer || !entry.visible || !this.owns(entry)) return;
    try {
      // Worker settlement does not depend on delivery. An asynchronous observer can recheck ownership before publishing.
      void Promise.resolve(observer(copyDetail(entry.detail), entry.ownership)).catch(() => undefined);
    } catch {
      // An observer failure cannot strand a task or skip cleanup.
    }
  }
}
