import { expect, it, vi } from 'vitest';
import { backgroundTaskDetailSchema, type BackgroundTaskDetail } from '@agent-compositor/events';
import { BackgroundTasks, summarizeBackgroundTask } from '../src/background-tasks.js';

function gate() {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { waiting, release };
}

it('claims one of four slots synchronously and keeps a stopped worker in its slot until it drains', async () => {
  const workers = new Map<string, AbortSignal>();
  const release = gate();
  const changes = vi.fn();
  const completion = vi.fn();
  const tasks = new BackgroundTasks({ onChange: changes, onComplete: completion });
  const work = vi.fn(async (signal: AbortSignal, id: string) => {
    workers.set(id, signal);
    await release.waiting;
    return { output: 'late result', tokens: 7 };
  });
  const handles = Array.from({ length: 4 }, (_, index) => tasks.start(`Worker ${index}`, work));
  const first = handles[0]!;
  try {
    expect(new Set(handles.map(handle => handle.id)).size).toBe(4);
    expect(backgroundTaskDetailSchema.parse(first)).toEqual(first);
    expect(handles.every(handle => handle.status === 'running')).toBe(true);
    expect(work).not.toHaveBeenCalled();
    expect(tasks.list()).toEqual([...handles].reverse());
    expect(() => tasks.start('Over capacity', work)).toThrow('four background tasks');

    await Promise.resolve();
    expect(work).toHaveBeenCalledTimes(4);
    const firstStop = tasks.stop(first.id);
    const secondStop = tasks.stop(first.id);
    const settled = vi.fn();
    void firstStop.then(settled);
    expect(tasks.status(first.id)).toEqual({ ...first, status: 'stopping' });
    expect(workers.get(first.id)?.aborted).toBe(true);
    expect([...workers.values()].filter(signal => signal.aborted)).toHaveLength(1);
    expect(() => tasks.start('Still no space', work)).toThrow('four background tasks');
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    release.release();
    const stopped = { ...first, status: 'stopped' };
    await expect(firstStop).resolves.toEqual(stopped);
    await expect(secondStop).resolves.toEqual(stopped);
    await expect(tasks.stop(first.id)).resolves.toEqual(stopped);
    expect(changes.mock.calls.map(([entry]) => entry).filter(entry => entry.id === first.id))
      .toEqual([first, { ...first, status: 'stopping' }, stopped]);
    expect(completion.mock.calls.map(([entry]) => entry).filter(entry => entry.id === first.id)).toEqual([stopped]);
    expect(tasks.start('Free slot', work).status).toBe('running');
  } finally {
    release.release();
    await tasks.close();
  }
});

it('publishes bounded copies of safe output and hides error details', async () => {
  const completion = vi.fn();
  const tasks = new BackgroundTasks({
    onChange(task) {
      task.label = 'observer mutation';
      throw Error('observer failed');
    },
    async onComplete(task, ownership) {
      completion(task, ownership);
      throw Error('observer rejected');
    },
  });
  const output = `visible\r\n\tbold\u001b\u202e\ud800\n${'😀'.repeat(2_100)}`;
  const first = tasks.start('   Check \u001b plan\n', async () => ({ output, tokens: 0 }));
  const second = tasks.start('  \u001b', async () => {
    throw Error('Exception with /private/workspace and private worker args');
  });
  const third = tasks.start('Invalid usage', async () => ({ output: '', tokens: Infinity }));
  try {
    await vi.waitFor(() => expect(completion).toHaveBeenCalledTimes(3));
    expect(backgroundTaskDetailSchema.parse(tasks.status(first.id))).toEqual({
      id: first.id, label: 'Check   plan', status: 'completed',
      output: expect.stringMatching(/^visible\n\tbold\n(?:😀)+$/u), tokens: 0,
    });
    expect(tasks.status(second.id)).toEqual({
      id: second.id, label: 'Background task', status: 'failed', error: 'The background task failed.',
    });
    expect(tasks.status(third.id)).toEqual({ ...third, status: 'completed', output: '' });
    expect(tasks.list()).toEqual([tasks.status(third.id)!, tasks.status(second.id)!, tasks.status(first.id)!]
      .map(summarizeBackgroundTask));
    const copied = tasks.status(first.id)!;
    copied.output = 'client mutation';
    expect(tasks.status(first.id)?.output).toBeDefined();
    expect(tasks.status(first.id)?.output).not.toBe(copied.output);
    expect(tasks.status(first.id)?.output?.length).toBeLessThanOrEqual(4_000);
  } finally {
    await tasks.close();
  }
});

it('includes retained worktree metadata when a stopped worker drains', async () => {
  const started = gate(), release = gate();
  const record = vi.fn(async () => {});
  const tasks = new BackgroundTasks({record});
  const worktree = {cwd: '/fixture/worker', branch: 'agent-worker/fixture', status: 'retained'};
  const handle = tasks.start('Isolated work', async (signal, _id, _save, observeWorktree) => {
    observeWorktree({...worktree, status: 'active'});
    started.release();
    await release.waiting;
    expect(signal.aborted).toBe(true);
    observeWorktree(worktree);
    signal.throwIfAborted();
    return {output: 'unreachable'};
  });
  try {
    await started.waiting;
    const stopped = tasks.stop(handle.id);
    expect(tasks.status(handle.id)).toEqual({...handle, status: 'stopping'});
    release.release();
    const detail = await stopped;
    expect(detail).toEqual({...handle, status: 'stopped', worktree});
    expect(record).toHaveBeenLastCalledWith(detail, undefined);
    detail!.worktree!.cwd = '/fixture/mutated';
    expect(tasks.status(handle.id)?.worktree).toEqual(worktree);
  } finally {
    release.release();
    await tasks.close();
  }
});

it('evicts the oldest completion while retaining older admissions that are still active', async () => {
  const firstReleased = gate();
  const activeReleased = gate();
  let settleTask: (task: BackgroundTaskDetail) => void = () => undefined;
  const tasks = new BackgroundTasks({ onComplete: task => settleTask(task) });
  const runOne = (label: string) => {
    const completed = new Promise<BackgroundTaskDetail>(resolve => { settleTask = resolve; });
    const handle = tasks.start(label, async () => ({ output: label }));
    return { handle, completed };
  };
  const oldest = tasks.start('Old admission', async () => {
    await firstReleased.waiting;
    return { output: 'Last result' };
  });
  const active = tasks.start('Keep active', async () => {
    await activeReleased.waiting;
    return { output: 'Released by cleanup' };
  });
  try {
    const ids: string[] = [];
    for (let index = 0; index < 32; index++) {
      const { handle, completed } = runOne(`Result ${index}`);
      ids.push(handle.id);
      await expect(completed).resolves.toMatchObject({ id: handle.id, status: 'completed' });
    }
    const firstNowFinished = new Promise<BackgroundTaskDetail>(resolve => { settleTask = resolve; });
    firstReleased.release();
    await expect(firstNowFinished).resolves.toMatchObject({ id: oldest.id, status: 'completed' });
    expect(tasks.list()).toHaveLength(33);
    expect(tasks.status(ids[0]!)).toBeUndefined();
    expect(tasks.status(ids[1]!)?.status).toBe('completed');
    expect(tasks.status(active.id)?.status).toBe('running');
  } finally {
    firstReleased.release();
    activeReleased.release();
    await tasks.close();
  }
});

it('revokes deliveries and joins old work before reusing a cleared registry', async () => {
  const firstRelease = gate();
  const publishing = gate();
  const observed = gate();
  const delivered = vi.fn();
  const completion = vi.fn();
  const tasks = new BackgroundTasks({
    async onComplete(task, ownership) {
      completion(task);
      observed.release();
      await publishing.waiting;
      if (!ownership.aborted) delivered(task);
    },
  });
  let workerSignal: AbortSignal | undefined;
  const first = tasks.start('Running', async signal => {
    workerSignal = signal;
    await firstRelease.waiting;
    return { output: 'Orphaned result' };
  });
  const second = tasks.start('Completes before clearing', async () => ({ output: 'Already finished' }));
  try {
    await observed.waiting;
    const stopped = tasks.stop(first.id);
    const clearing = tasks.clear();
    expect(tasks.clear()).toBe(clearing);
    expect(workerSignal?.aborted).toBe(true);
    expect(tasks.list()).toEqual([]);
    expect(tasks.status(first.id)).toBeUndefined();
    expect(tasks.status(second.id)).toBeUndefined();
    expect(() => tasks.start('Race the reset', async () => ({ output: '' }))).toThrow('still stopping');

    const cleared = vi.fn();
    void clearing.then(cleared);
    publishing.release();
    await Promise.resolve();
    expect(cleared).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
    firstRelease.release();
    await clearing;
    await expect(stopped).resolves.toBeUndefined();
    expect(completion).toHaveBeenCalledOnce();

    const next = tasks.start('Next session', async () => ({ output: 'Fresh result' }));
    await vi.waitFor(() => expect(delivered).toHaveBeenCalledWith({ ...next, status: 'completed', output: 'Fresh result' }));
    await tasks.close();
    expect(tasks.list()).toEqual([]);
    expect(() => tasks.start('Closed', async () => ({ output: '' }))).toThrow('registry is closed');
  } finally {
    firstRelease.release();
    publishing.release();
    await tasks.close();
  }
});

it('rejects a pre-aborted owner and handles cancellation before the scheduled launch', async () => {
  const owner = new AbortController();
  const work = vi.fn(async () => ({ output: 'Unexpected execution' }));
  const tasks = new BackgroundTasks();
  const handle = tasks.start('No launch', work, owner.signal);
  owner.abort(Error('Private abort reason'));
  try {
    expect(() => tasks.start('Already cancelled', work, owner.signal)).toThrow('cancelled before it started');
    expect(tasks.status(handle.id)?.status).toBe('stopping');
    await expect(tasks.stop(handle.id)).resolves.toEqual({ ...handle, status: 'stopped' });
    expect(work).not.toHaveBeenCalled();
  } finally {
    await tasks.close();
  }
});
