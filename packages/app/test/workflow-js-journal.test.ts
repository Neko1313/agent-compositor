import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, expect, it, vi } from 'vitest';
import {
  acquireWorkflowRunLease, discardWorkflowEffectSnapshot, openWorkflowEffectJournal, snapshotWorkflowEffects, workflowRunLeaseActive,
  type JsonValue, type WorkflowEffectInvocation, type WorkflowEffectJournal, type WorkflowEffectJournalOptions,
} from '../../../plugins/workflows/js-journal.js';

const disposals: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const dispose of disposals.splice(0).reverse()) await dispose();
});

async function fixture() {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-js-journal-'));
  const root = join(stateDir, 'workflows', 'js-effects-v1');
  const workflowId = 'test-script-and-arguments';
  disposals.push(() => rm(stateDir, { recursive: true, force: true }));
  const open = async (signal?: AbortSignal): Promise<WorkflowEffectJournal> => {
    const journal = await openWorkflowEffectJournal({ stateDir, workflowId, signal });
    disposals.push(() => journal.close());
    return journal;
  };
  return { stateDir, root, workflowId, open };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const rootCall: WorkflowEffectInvocation = { ancestry: [], ordinal: 0 };
const lane = (slot: number, ordinal = 0): WorkflowEffectInvocation => ({ ancestry: ['pipeline', 0, slot], ordinal });
const ordered = (order: number, invocation = { ancestry: [] as readonly (string | number)[], ordinal: order - 1 }) => ({ ...invocation, order });

async function backgroundJournal(stateDir: string, runId: string) {
  const journal = await openWorkflowEffectJournal({ stateDir, runId });
  disposals.push(() => journal.close());
  return journal;
}

it('persists each parallel lane at its own coordinate regardless of completion order', async () => {
  const f = await fixture(), journal = await f.open();
  const request = { prompt: 'private prompt', options: { profile: 'local', result: { b: true, a: null } } };
  const first = deferred<{ text: string }>(), second = deferred<{ text: string }>();
  const a = journal.run(lane(0), request, () => first.promise);
  const b = journal.run(lane(1), request, () => second.promise);
  try {
    second.resolve({ text: 'second finished first' });
    expect(await b).toEqual({ value: { text: 'second finished first' }, replayed: false });
  } finally { first.resolve({ text: 'first finished second' }); }
  expect(await a).toEqual({ value: { text: 'first finished second' }, replayed: false });
  await journal.close();

  const resumed = await f.open();
  const execute = vi.fn(async () => ({ text: 'unexpected worker' }));
  const reordered = { options: { result: { a: null, b: true }, profile: 'local' }, prompt: 'private prompt' };
  const replayB = await resumed.run(lane(1), reordered, execute);
  expect(replayB).toEqual({ value: { text: 'second finished first' }, replayed: true });
  replayB.value.text = 'caller mutation';
  expect(await resumed.run(lane(1), request, execute)).toEqual({ value: { text: 'second finished first' }, replayed: true });
  expect(await resumed.run(lane(0), reordered, execute)).toEqual({ value: { text: 'first finished second' }, replayed: true });
  await expect(resumed.run(lane(0), { prompt: 'revised prompt' }, execute)).rejects.toThrow('diverged');
  expect(execute).not.toHaveBeenCalled();
  await resumed.close();

  const [key] = await readdir(f.root);
  const folder = join(f.root, key), files = await readdir(folder);
  expect(files).toHaveLength(2);
  for (const file of files) {
    expect(file).toMatch(/^[0-9a-f]{64}\.json$/);
    const path = join(folder, file);
    expect(await readFile(path, 'utf8')).not.toContain('private prompt');
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
  }
});

it('deduplicates concurrent effects and retries a rejected worker with the same request', async () => {
  const { open } = await fixture(), journal = await open();
  const gate = deferred<string>();
  const execute = vi.fn(() => gate.promise);
  const request = { prompt: 'regular request' };
  const original = journal.run(rootCall, request, execute);
  const duplicate = journal.run(rootCall, request, execute);
  const cancellation = new AbortController();
  const cancelledDuplicate = journal.run(rootCall, request, execute, cancellation.signal);
  try {
    await expect(journal.run(rootCall, { prompt: 'another request' }, execute)).rejects.toThrow('diverged');
    cancellation.abort(new Error('Observer stopped'));
    await expect(cancelledDuplicate).rejects.toThrow('Observer stopped');
    expect(execute).toHaveBeenCalledTimes(1);
  } finally { gate.resolve('only one worker'); }
  expect(await original).toEqual({ value: 'only one worker', replayed: false });
  expect(await duplicate).toEqual({ value: 'only one worker', replayed: true });

  const failed = vi.fn().mockRejectedValueOnce(Error('temporary failure')).mockResolvedValueOnce(null);
  await expect(journal.run(lane(2), request, failed)).rejects.toThrow('temporary failure');
  await expect(journal.run(lane(2), 'different', failed)).rejects.toThrow('diverged');
  expect(await journal.run(lane(2), request, failed)).toEqual({ value: null, replayed: false });
  expect(await journal.run(lane(2), request, failed)).toEqual({ value: null, replayed: true });
  expect(failed).toHaveBeenCalledTimes(2);
});

it('cancels and drains the current lease before another execution can reopen it', async () => {
  const f = await fixture(), host = new AbortController(), journal = await f.open(host.signal);
  const entered = deferred<AbortSignal>(), gate = deferred<string>();
  const work = journal.run(rootCall, 'request', signal => { entered.resolve(signal);return gate.promise; });
  const observed = await entered.promise;
  const outcome = expect(work).rejects.toThrow('Stopped');
  host.abort(Error('Stopped'));
  const closing = journal.close();
  try {
    expect(observed.aborted).toBe(true);
    await expect(f.open()).rejects.toThrow('already owned');
  } finally { gate.resolve('worker returned before closing'); }
  await outcome;
  await closing;
  const reopened = await f.open();
  const execute = vi.fn(async () => 'unexpected worker');
  expect(await reopened.run(rootCall, 'request', execute)).toEqual({ value: 'worker returned before closing', replayed: true });
  expect(execute).not.toHaveBeenCalled();
});

it('refuses another process while owned and fences competing attempts after the owner and reclaimer die', async () => {
  const f = await fixture();
  const module = new URL('../../../plugins/workflows/js-journal.ts', import.meta.url).href;
  const script = `
    import { openWorkflowEffectJournal } from ${JSON.stringify(module)};
    const journal = await openWorkflowEffectJournal({stateDir:process.argv[1],workflowId:process.argv[2]});
    try {
      await journal.run({ancestry:[],ordinal:0},'request',async()=> 'from separate process');
      process.stdout.write('ready\\n');
      await new Promise(done => { process.stdin.once('end',done);process.stdin.resume(); });
    } finally { await journal.close(); }
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script, f.stateDir, f.workflowId], {
    cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'],
  });
  const ended = new Promise<string | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (_code, signal) => resolve(signal));
  });
  const lines = createInterface({ input: child.stdout });
  try {
    expect((await lines[Symbol.asyncIterator]().next()).value).toBe('ready');
    await expect(f.open()).rejects.toThrow('already owned');
    if (process.platform === 'linux') {
      child.kill('SIGKILL');
      expect(await ended).toBe('SIGKILL');
      const [key] = await readdir(f.root);
      const directory = join(f.root, key);
      const owner = JSON.parse(await readFile(join(directory, '.owner.lock'), 'utf8')) as { token: string };
      // A reclaimer crashed after taking the guard and before replacing the owner.
      const guard = createHash('sha256').update(`.owner.lock:${owner.token}`).digest('hex');
      await writeFile(join(directory, `.reclaim-${guard}`), JSON.stringify({ ...owner, token: randomUUID() }));
    } else {
      child.stdin.end();
      expect(await ended).toBeNull();
    }
    const contenders = await Promise.allSettled([f.open(), f.open()]);
    const winners = contenders.filter(result => result.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    const owner = winners[0].value;
    expect(await owner.run(rootCall, 'request', async () => 'unexpected worker'))
      .toEqual({ value: 'from separate process', replayed: true });
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await ended;
  }
});

it('retries a cancelled worker that never returned a successful result', async () => {
  const f = await fixture(), journal = await f.open();
  const entered = deferred<AbortSignal>();
  const cancellation = new AbortController();
  const work = journal.run(rootCall, 'request', signal => {
    entered.resolve(signal);
    return new Promise<string>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }, cancellation.signal);
  await entered.promise;
  const outcome = expect(work).rejects.toThrow('Worker cancelled');
  cancellation.abort(Error('Worker cancelled'));
  await outcome;
  await journal.close();

  const reopened = await f.open();
  const execute = vi.fn(async () => 'fresh execution');
  expect(await reopened.run(rootCall, 'request', execute)).toEqual({ value: 'fresh execution', replayed: false });
  expect(execute).toHaveBeenCalledTimes(1);
});

it('reserves result space before concurrent dispatch and gives back unused space after publication', async () => {
  const f = await fixture();
  await (await f.open()).close();
  const [key] = await readdir(f.root);
  const directory = join(f.root, key);
  const requestHash = createHash('sha256').update('"request"').digest('hex');
  const value = 'x'.repeat(256 * 1024 - 2);
  const record = JSON.stringify({ version: 1, requestHash, value });
  await Promise.all(Array.from({ length: 30 }, (_, ordinal) =>
    writeFile(join(directory, `${createHash('sha256').update(JSON.stringify([[], ordinal])).digest('hex')}.json`), record)));

  const journal = await f.open();
  const pending = deferred<string>();
  const execute = vi.fn(async () => 'second result');
  const first = journal.run(lane(0), 'request', () => pending.promise);
  try {
    await expect(journal.run(lane(1), 'request', execute)).rejects.toThrow('capacity reached');
    expect(execute).not.toHaveBeenCalled();
    expect(await journal.run(rootCall, 'request', execute)).toEqual({ value, replayed: true });
    expect(execute).not.toHaveBeenCalled();
  } finally { pending.resolve('first result'); }
  expect(await first).toEqual({ value: 'first result', replayed: false });
  expect(await journal.run(lane(1), 'request', execute)).toEqual({ value: 'second result', replayed: false });
  expect(execute).toHaveBeenCalledTimes(1);
});

it('bounds project history and rejects malformed files or non-JSON values before replay', async () => {
  const f = await fixture(), journal = await f.open();
  const execute = vi.fn(async () => 'unexpected worker');
  await expect(journal.run(rootCall, { invalid: undefined } as unknown as JsonValue, execute)).rejects.toThrow('plain JSON');
  const trap = vi.fn(() => { throw Error('Proxy must not execute'); });
  await expect(journal.run(rootCall, new Proxy({}, { ownKeys: trap }), execute)).rejects.toThrow('plain JSON');
  expect(trap).not.toHaveBeenCalled();
  await expect(journal.run(rootCall, '界'.repeat(50_000), execute)).rejects.toThrow('byte limit');
  await expect(journal.run({ ancestry: [], ordinal: -1 }, 'valid', execute)).rejects.toThrow('Invalid workflow effect invocation');
  expect(execute).not.toHaveBeenCalled();
  await expect(journal.run(rootCall, 'valid', async () => '界'.repeat(100_000))).rejects.toThrow('byte limit');
  expect(await journal.run(rootCall, 'valid', async () => 'valid result')).toEqual({ value: 'valid result', replayed: false });
  await journal.close();
  const key = createHash('sha256').update(f.workflowId).digest('hex');
  const directory = join(f.root, key), [name] = await readdir(directory);
  await writeFile(join(directory, name), '{corrupt');
  await expect(f.open()).rejects.toThrow('Invalid workflow effect journal record');
  expect(await readdir(directory)).toEqual([name]);
  await Promise.all(Array.from({ length: 63 }, (_, n) => mkdir(join(f.root, String(n).padStart(64, '0')))));
  await expect(openWorkflowEffectJournal({ stateDir: f.stateDir, workflowId: 'another identity' })).rejects.toThrow('journal limit reached');
});

it('replays a background run independently of foreground capacity and identical neighboring runs', async () => {
  const { stateDir, root } = await fixture();
  await mkdir(root, { recursive: true });
  await Promise.all(Array.from({ length: 64 }, (_, index) => mkdir(join(root, index.toString(16).padStart(64, '0')))));
  await expect(openWorkflowEffectJournal({ stateDir, workflowId: 'at capacity' })).rejects.toThrow('journal limit reached');
  await expect(openWorkflowEffectJournal({ stateDir, runId: '../outside-workflow-state' })).rejects.toThrow('Invalid workflow run ID');
  const runId = randomUUID();
  await expect(openWorkflowEffectJournal({ stateDir, runId, workflowId: 'ambiguous identity' } as unknown as WorkflowEffectJournalOptions))
    .rejects.toThrow('exclusive workflow run ID');

  const open = async (id = runId) => {
    const journal = await openWorkflowEffectJournal({ stateDir, runId: id });
    disposals.push(() => journal.close());
    return journal;
  };
  const first = await open();
  expect(await first.run(rootCall, 'same request', async () => ({ count: 1 })))
    .toEqual({ value: { count: 1 }, replayed: false });
  await expect(open()).rejects.toThrow('already owned');
  await first.close();

  const resumed = await open();
  const execute = vi.fn(async () => ({ count: 2 }));
  expect(await resumed.run(rootCall, 'same request', execute)).toEqual({ value: { count: 1 }, replayed: true });
  expect(execute).not.toHaveBeenCalled();
  const otherRun = await open(randomUUID());
  expect(await otherRun.run(rootCall, 'same request', execute)).toEqual({ value: { count: 2 }, replayed: false });
  expect(await readdir(root)).toHaveLength(64);
});

it('pins a completed logical prefix across restart and stores inherited provenance only on matched target effects', async () => {
  const { stateDir } = await fixture(), sourceRunId = randomUUID(), runId = randomUUID();
  const source = await backgroundJournal(stateDir, sourceRunId);
  for (let order = 1; order <= 3; order++) {
    await source.run(ordered(order), { prompt: `worker-${order}` }, async () => ({ fromSource: order }));
  }
  await source.close();
  expect(await snapshotWorkflowEffects({ stateDir, sourceRunId, runId })).toBe(3);
  await rm(join(stateDir, 'workflows', 'js-run-effects-v1', sourceRunId), { recursive: true });
  const execute = vi.fn(async () => ({ fromTarget: true }));
  let target = await backgroundJournal(stateDir, runId);
  expect(await target.run(ordered(1), { prompt: 'worker-1' }, execute))
    .toEqual({ value: { fromSource: 1 }, replayed: true, inherited: true });
  expect(execute).not.toHaveBeenCalled();
  await target.close();

  target = await backgroundJournal(stateDir, runId);
  expect(await target.run(ordered(1), { prompt: 'worker-1' }, execute))
    .toEqual({ value: { fromSource: 1 }, replayed: true, inherited: true });
  expect(await target.run(ordered(2), { prompt: 'edited worker-2' }, execute)).toEqual({ value: { fromTarget: true }, replayed: false });
  expect(await target.run(ordered(3), { prompt: 'worker-3' }, execute)).toEqual({ value: { fromTarget: true }, replayed: false });
  expect(execute).toHaveBeenCalledTimes(2);
  await target.close();
  await expect(discardWorkflowEffectSnapshot({ stateDir, runId })).rejects.toThrow('after execution');
});

it('cannot re-enable inheritance after a target-local cached result from another issuance order', async () => {
  const { stateDir } = await fixture(), sourceRunId = randomUUID(), runId = randomUUID();
  const source = await backgroundJournal(stateDir, sourceRunId);
  for (let order = 1; order <= 3; order++) await source.run(ordered(order), order, async () => `source-${order}`);
  await source.close();
  expect(await snapshotWorkflowEffects({ stateDir, sourceRunId, runId })).toBe(3);

  let target = await backgroundJournal(stateDir, runId);
  expect(await target.run(ordered(1, lane(0, 0)), 'sibling', async () => 'target-sibling'))
    .toEqual({ value: 'target-sibling', replayed: false });
  expect(await target.run(ordered(2), 2, async () => 'fresh-2'))
    .toEqual({ value: 'fresh-2', replayed: false });
  await target.close();

  target = await backgroundJournal(stateDir, runId);
  const execute = vi.fn(async () => 'fresh-3');
  expect(await target.run(ordered(1), 1, execute)).toEqual({ value: 'source-1', replayed: true, inherited: true });
  expect(await target.run(ordered(2), 2, execute)).toEqual({ value: 'fresh-2', replayed: true });
  expect(await target.run(ordered(3), 3, execute)).toEqual({ value: 'fresh-3', replayed: false });
  expect(execute).toHaveBeenCalledOnce();
});

it('invalidates inherited suffixes if a matched result cannot be committed', async () => {
  const { stateDir } = await fixture(), sourceRunId = randomUUID(), runId = randomUUID();
  const source = await backgroundJournal(stateDir, sourceRunId);
  await source.run(ordered(1), 'one', async () => 'prior-one');
  await source.run(ordered(2), 'two', async () => 'prior-two');
  await source.close();
  await snapshotWorkflowEffects({ stateDir, sourceRunId, runId });
  const target = await backgroundJournal(stateDir, runId);
  const coordinate = createHash('sha256').update(JSON.stringify([[], 0])).digest('hex');
  const conflict = join(stateDir, 'workflows', 'js-run-effects-v1', runId, `${coordinate}.json`);
  await writeFile(conflict, 'competing file');
  const execute = vi.fn(async () => 'fresh-two');
  try {
    await expect(target.run(ordered(1), 'one', execute)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(execute).not.toHaveBeenCalled();
  } finally { await unlink(conflict); }
  expect(await target.run(ordered(2), 'two', execute)).toEqual({ value: 'fresh-two', replayed: false });
  expect(execute).toHaveBeenCalledOnce();
});

it.each(['profile', 'schema', 'coordinate'] as const)('requires exact %s compatibility even for identical prompts', async kind => {
  const { stateDir } = await fixture(), sourceRunId = randomUUID(), runId = randomUUID();
  const source = await backgroundJournal(stateDir, sourceRunId);
  const request = { prompt: 'same prompt', profile: 'one', schema: { value: 'number' } };
  const first = ordered(1, lane(0)), second = ordered(2, lane(1));
  await source.run(first, request, async () => 'slot-0');
  await source.run(second, request, async () => 'slot-1');
  await source.close();
  expect(await snapshotWorkflowEffects({ stateDir, sourceRunId, runId })).toBe(2);

  const target = await backgroundJournal(stateDir, runId);
  const changedRequest = kind === 'profile' ? { ...request, profile: 'two' } : kind === 'schema' ? { ...request, schema: { value: 'text' } } : request;
  const firstTarget = kind === 'coordinate' ? ordered(1, lane(1)) : first;
  const secondTarget = kind === 'coordinate' ? ordered(2, lane(0)) : second;
  expect(await target.run(firstTarget, changedRequest, async () => 'new-first')).toEqual({ value: 'new-first', replayed: false });
  expect(await target.run(secondTarget, request, async () => 'new-second')).toEqual({ value: 'new-second', replayed: false });
});

it('truncates candidate traces at an incomplete effect or mixed legacy history while preserving same-run replay', async () => {
  const { stateDir } = await fixture(), sourceRunId = randomUUID(), runId = randomUUID();
  let source = await backgroundJournal(stateDir, sourceRunId);
  await source.run(ordered(1), 'first', async () => 'completed');
  const failure = source.run(ordered(2), 'incomplete', async () => { throw Error('Unfinished'); });
  const completed = source.run(ordered(3), 'completed out of order', async () => 'durable third');
  await expect(failure).rejects.toThrow('Unfinished');
  await completed;
  await source.close();
  expect(await snapshotWorkflowEffects({ stateDir, sourceRunId, runId })).toBe(1);
  source = await backgroundJournal(stateDir, sourceRunId);
  expect(await source.run(ordered(1, ordered(3)), 'completed out of order', async () => 'unexpected'))
    .toEqual({ value: 'durable third', replayed: true });
  await expect(source.run(ordered(1), 'first', async () => 'unexpected')).rejects.toThrow('order must increase');

  const legacyId = randomUUID(), legacyTarget = randomUUID();
  const legacy = await backgroundJournal(stateDir, legacyId);
  await legacy.run(rootCall, 'legacy', async () => 'cannot cross revisions');
  await legacy.close();
  expect(await snapshotWorkflowEffects({ stateDir, sourceRunId: legacyId, runId: legacyTarget })).toBe(0);
  const target = await backgroundJournal(stateDir, legacyTarget);
  expect(await target.run(ordered(1), 'legacy', async () => 'new')).toEqual({ value: 'new', replayed: false });
});

it('rejects active or corrupt source journals and rolls back only unlaunched target pins', async () => {
  const { stateDir } = await fixture(), sourceRunId = randomUUID(), runId = randomUUID();
  const source = await backgroundJournal(stateDir, sourceRunId);
  await source.run(ordered(1), 'valid', async () => 'source');
  await expect(snapshotWorkflowEffects({ stateDir, sourceRunId, runId })).rejects.toThrow('already owned');
  await source.close();
  expect(await snapshotWorkflowEffects({ stateDir, sourceRunId, runId })).toBe(1);
  await discardWorkflowEffectSnapshot({ stateDir, runId });
  const target = await backgroundJournal(stateDir, runId);
  expect(await target.run(ordered(1), 'valid', async () => 'new')).toEqual({ value: 'new', replayed: false });
  await target.close();

  const sourceDir = join(stateDir, 'workflows', 'js-run-effects-v1', sourceRunId);
  const [record] = await readdir(sourceDir);
  await writeFile(join(sourceDir, record), '{invalid-json');
  const afterCorruption = randomUUID();
  await expect(snapshotWorkflowEffects({ stateDir, sourceRunId, runId: afterCorruption }))
    .rejects.toThrow('Invalid workflow effect journal record');
  const next = await backgroundJournal(stateDir, afterCorruption);
  expect(await next.run(ordered(1), 'valid', async () => 'independent')).toEqual({ value: 'independent', replayed: false });
});

it('rejects inherited candidates moved to a different target identity', async () => {
  const { stateDir } = await fixture(), sourceRunId = randomUUID(), runId = randomUUID();
  const source = await backgroundJournal(stateDir, sourceRunId);
  await source.run(ordered(1), 'valid', async () => 'source');
  await source.close();
  await snapshotWorkflowEffects({ stateDir, sourceRunId, runId });
  const otherId = randomUUID();
  const root = join(stateDir, 'workflows', 'js-run-effects-v1');
  const wrongTarget = join(root, otherId);
  await mkdir(wrongTarget);
  const name = 'reuse-candidates.json';
  await writeFile(join(wrongTarget, name), await readFile(join(root, runId, name)));
  await expect(backgroundJournal(stateDir, otherId)).rejects.toThrow('Invalid pinned workflow effect snapshot');
});

it('uses separate fenced metadata ownership and read-only owner inspection', async () => {
  const { stateDir } = await fixture();
  const runId = randomUUID();
  const run = { stateDir, runId };
  const lock = join(stateDir, 'workflows', 'runs', runId + '.js.lock');
  expect(await workflowRunLeaseActive(run)).toBe(false);
  expect(await readdir(stateDir)).toEqual([]);

  const module = new URL('../../../plugins/workflows/js-journal.ts', import.meta.url).href;
  const script = `
    import { acquireWorkflowRunLease, openWorkflowEffectJournal } from ${JSON.stringify(module)};
    const run = { stateDir: process.argv[1], runId: process.argv[2] };
    const release = await acquireWorkflowRunLease(run);
    const journal = await openWorkflowEffectJournal(run);
    try {
      await journal.run({ ancestry: [], ordinal: 0 }, 'metadata lease', async () => 'from separate process');
      process.stdout.write('ready\\n');
      await new Promise(done => { process.stdin.once('end', done); process.stdin.resume(); });
    } finally { await journal.close(); await release(); }
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script, stateDir, runId], {
    cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'],
  });
  const ended = new Promise<string | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (_code, signal) => resolve(signal));
  });
  const lines = createInterface({ input: child.stdout });
  try {
    expect((await lines[Symbol.asyncIterator]().next()).value).toBe('ready');
    expect(await workflowRunLeaseActive(run)).toBe(true);
    await expect(acquireWorkflowRunLease(run)).rejects.toThrow('already owned');
    await expect(openWorkflowEffectJournal(run)).rejects.toThrow('already owned');
    if (process.platform === 'linux') {
      child.kill('SIGKILL');
      expect(await ended).toBe('SIGKILL');
      expect(await readFile(lock, 'utf8')).toContain('token');
    } else {
      child.stdin.end();
      expect(await ended).toBeNull();
    }
    expect(await workflowRunLeaseActive(run)).toBe(false);
    const contenders = await Promise.allSettled([acquireWorkflowRunLease(run), acquireWorkflowRunLease(run)]);
    const winners = contenders.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    try {
      expect(winners).toHaveLength(1);
      expect(await workflowRunLeaseActive(run)).toBe(true);
      const journal = await openWorkflowEffectJournal(run);
      try {
        const execute = vi.fn(async () => 'unexpected result');
        expect(await journal.run(rootCall, 'metadata lease', execute)).toEqual({ value: 'from separate process', replayed: true });
        expect(execute).not.toHaveBeenCalled();
      } finally { await journal.close(); }
    } finally { await Promise.all(winners.map(release => release())); }
    expect(await workflowRunLeaseActive(run)).toBe(false);
    await writeFile(lock, '{malformed');
    expect(await workflowRunLeaseActive(run)).toBe(true);
    await expect(acquireWorkflowRunLease(run)).rejects.toThrow();
    expect(await readFile(lock, 'utf8')).toBe('{malformed');
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await ended;
  }
});
