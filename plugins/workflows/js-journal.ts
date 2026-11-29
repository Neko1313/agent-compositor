import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, readFile, readlink, realpath, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { types } from 'node:util';

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface WorkflowEffectInvocation {
  ancestry: readonly (string | number)[];
  ordinal: number;
  /** One-based order in which the host admitted this effect. */
  order?: number;
}

export type WorkflowEffectJournalOptions = {
  /** Host-owned project state directory. */
  stateDir: string;
  signal?: AbortSignal;
} & (
  /** Stable identity for an identical foreground script invocation. */
  { workflowId: string; runId?: never } |
  /** Durable background run owned by the workflow engine. */
  { runId: string; workflowId?: never }
);

interface WorkflowRunIdentity {
  stateDir: string;
  runId: string;
}

export interface WorkflowEffectJournal {
  run<T extends JsonValue>(
    invocation: WorkflowEffectInvocation,
    request: JsonValue,
    execute: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<{ value: T; replayed: boolean; inherited?: true }>;
  /** Cancel and drain workers before making this identity available to another process. */
  close(): Promise<void>;
}

const maxJournals = 64;
const maxEffects = 500;
const maxJournalBytes = 8 * 1024 * 1024;
const maxEffectBytes = 256 * 1024;
const maxRecordBytes = maxEffectBytes + 256;
const maxSnapshotBytes = maxJournalBytes + maxEffects * 80 + 256;
const maxRequestBytes = 128 * 1024;
const maxReclaimDepth = 8;
const sha = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const effectTemporary = /^\.effect-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp$/;
const journalDigest = /^[0-9a-f]{64}\.json$/;
const snapshotFile = 'reuse-candidates.json';
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;
const firstTrace = hash('javascript-workflow-effect-trace-v2');
const advanceTrace = (previous: string, coordinate: string, requestHash: string) => hash(previous + coordinate + requestHash);

interface EffectRecord {
  requestHash: string;
  value: string;
}

interface OrderedEffectRecord extends EffectRecord {
  order: number;
  trace: string;
  inherited?: true;
}

type CompletedEffect = EffectRecord | OrderedEffectRecord;
const isOrdered = (effect: CompletedEffect): effect is OrderedEffectRecord => 'order' in effect;
const validOrder = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= maxEffects;

function parseJson(contents: string, invalid: string): unknown {
  try { return JSON.parse(contents); }
  catch (cause) { throw Error(invalid, { cause }); }
}

function readEffectRecord(raw: unknown): CompletedEffect {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid workflow effect journal record');
  const { version, requestHash, value, order, trace, inherited } = raw as Record<string, unknown>;
  if (typeof requestHash !== 'string' || !sha.test(requestHash) || (version !== 1 && version !== 2)) {
    throw Error('Invalid workflow effect journal record');
  }
  const effect = { requestHash, value: canonicalJson(value, maxEffectBytes) };
  if (version === 1) return effect;
  if (!validOrder(order) || typeof trace !== 'string' || !sha.test(trace) || (inherited !== undefined && inherited !== true)) {
    throw Error('Invalid workflow effect journal trace');
  }
  return { ...effect, order, trace, ...(inherited ? { inherited } : {}) };
}

function effectRecordJson(effect: CompletedEffect): string {
  const data = isOrdered(effect)
    ? `"version":2,"order":${effect.order},"trace":"${effect.trace}"${effect.inherited ? ',"inherited":true' : ''}`
    : '"version":1';
  return `{${data},"requestHash":"${effect.requestHash}","value":${effect.value}}`;
}

function matchesCandidate(effect: CompletedEffect, candidate: OrderedEffectRecord | undefined): boolean {
  return !!candidate && isOrdered(effect) && effect.inherited === true &&
    effect.order === candidate.order && effect.trace === candidate.trace &&
    effect.requestHash === candidate.requestHash && effect.value === candidate.value;
}

function canonicalJson(value: unknown, maximumBytes: number): string {
  let length = 0;
  let nodes = 0;
  const pieces: string[] = [];
  const append = (piece: string) => {
    length += Buffer.byteLength(piece);
    if (length > maximumBytes) throw Error('Workflow effect JSON exceeds its byte limit');
    pieces.push(piece);
  };
  const string = (item: string) => {
    if (item.length > maximumBytes) throw Error('Workflow effect JSON exceeds its byte limit');
    append(JSON.stringify(item));
  };
  const item = (entry: unknown, depth: number) => {
    if (++nodes > 50_000 || depth > 64) throw Error('Workflow effect JSON is too complex');
    if (typeof entry === 'string') return string(entry);
    if (entry === null || typeof entry === 'boolean' || (typeof entry === 'number' && Number.isFinite(entry))) {
      return append(JSON.stringify(entry));
    }
    if (typeof entry !== 'object' || entry === null || types.isProxy(entry)) {
      throw Error('Workflow effect requires plain JSON values');
    }
    const array = Array.isArray(entry);
    const prototype = Object.getPrototypeOf(entry);
    if (array ? prototype !== Array.prototype : prototype !== null && prototype !== Object.prototype) {
      throw Error('Workflow effect requires plain JSON values');
    }
    const keys = Object.keys(entry);
    if (keys.length > 50_000 || (array && keys.length !== entry.length) || Object.getOwnPropertySymbols(entry).length) {
      throw Error('Workflow effect requires bounded JSON arrays and objects');
    }
    if (!array) keys.sort();
    append(array ? '[' : '{');
    for (const [index, key] of keys.entries()) {
      const descriptor = Object.getOwnPropertyDescriptor(entry, key);
      if (!descriptor || !('value' in descriptor) || (array && key !== String(index))) {
        throw Error('Workflow effect requires plain JSON values');
      }
      if (index) append(',');
      if (!array) {
        string(key);
        append(':');
      }
      item(descriptor.value, depth + 1);
    }
    append(array ? ']' : '}');
  };
  item(value, 0);
  return pieces.join('');
}

function effectKey({ ancestry, ordinal }: WorkflowEffectInvocation) {
  const natural = (value: number) => Number.isSafeInteger(value) && value >= 0;
  if (!Array.isArray(ancestry) || ancestry.length > 64 || !natural(ordinal) || ancestry.some(part =>
    typeof part === 'string' ? part.length < 1 || part.length > 256 : !natural(part))) {
    throw Error('Invalid workflow effect invocation');
  }
  return hash(canonicalJson([ancestry, ordinal], maxRequestBytes));
}

interface ProcessDomain { boot: string; namespace: string }
interface LeaseOwner { pid: number; token: string; domain?: ProcessDomain }

async function processDomain(): Promise<ProcessDomain | undefined> {
  if (process.platform !== 'linux') return;
  try {
    const [bootId, link] = await Promise.all([
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'), readlink('/proc/self/ns/pid'),
    ]);
    const boot = bootId.trim(), namespace = /^pid:\[([0-9]+)\]$/.exec(link)?.[1];
    if (uuid.test(boot) && namespace) return { boot, namespace };
  } catch { /* An unverifiable PID must never authorize taking over a lease. */ }
}

async function readBounded(file: string, limit: number): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw Error('Invalid workflow effect journal file');
    const buffer = Buffer.alloc(info.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total !== info.size) throw Error('Workflow effect journal file changed while reading');
    return textDecoder.decode(buffer.subarray(0, total));
  } finally { await handle.close(); }
}

/** Publish a complete private record once. A competing writer can never overwrite it. */
async function publish(directory: string, file: string, content: string, durable = false) {
  const temp = join(directory, `.${durable ? 'effect' : 'lease'}-${randomUUID()}.tmp`);
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(content, 'utf8');
      if (durable) await handle.sync();
    } finally { await handle.close(); }
    await link(temp, file);
  } finally { await unlink(temp).catch(() => {}); }
}

async function readLease(file: string): Promise<LeaseOwner> {
  const owner = JSON.parse(await readBounded(file, 1024)) as Partial<LeaseOwner> | null;
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid! < 1 || owner.pid! > 0x7fff_ffff ||
    typeof owner.token !== 'string' || !uuid.test(owner.token)) {
    throw Error('Workflow effect lease is unreadable');
  }
  return owner as LeaseOwner;
}

function ownerIsDead(owner: LeaseOwner, domain: ProcessDomain | undefined) {
  if (!domain || domain.boot !== owner.domain?.boot || domain.namespace !== owner.domain?.namespace) return false;
  try { process.kill(owner.pid, 0);return false; }
  catch (error) { return errno(error) === 'ESRCH'; }
}

class LeaseBusy extends Error {
  constructor() { super('Workflow effect journal is already owned by another execution'); }
}

async function takeLease(
  directory: string, name: string, domain: ProcessDomain | undefined, depth = 0,
): Promise<() => Promise<void>> {
  const file = join(directory, name);
  const owner = { pid: process.pid, token: randomUUID(), domain };
  const contents = JSON.stringify(owner);
  const claim = () => publish(directory, file, contents);
  const release = async () => {
    if ((await readLease(file)).token !== owner.token) throw Error('Workflow effect lease owner changed');
    await unlink(file);
  };
  try { await claim();return release; }
  catch (error) { if (errno(error) !== 'EEXIST') throw error; }

  const old = await readLease(file).catch(error => {
    if (errno(error) === 'ENOENT') throw new LeaseBusy();
    throw error;
  });
  if (!ownerIsDead(old, domain) || depth >= maxReclaimDepth) throw new LeaseBusy();

  // Serialize reclaimers for this dead owner. A late contender must never
  // unlink a new process's replacement lease based on an earlier PID read.
  // Reclaimers are leases too so a crash during recovery is recoverable.
  const reclaim = `.reclaim-${hash(`${name}:${old.token}`)}`;
  const releaseReclaim = await takeLease(directory, reclaim, domain, depth + 1);
  try {
    const current = await readLease(file).catch(error => {
      if (errno(error) !== 'ENOENT') throw error;
      return undefined;
    });
    if (current && (current.token !== old.token || !ownerIsDead(current, domain))) throw new LeaseBusy();
    if (current) await unlink(file);
    try { await claim();return release; }
    catch (error) {
      if (errno(error) === 'EEXIST') throw new LeaseBusy();
      throw error;
    }
  } finally { await releaseReclaim().catch(() => {}); }
}

async function ensureDirectory(path: string): Promise<void> {
  await mkdir(path, { mode: 0o700 }).catch(error => {
    if (errno(error) !== 'EEXIST') throw error;
  });
  if (!(await lstat(path)).isDirectory()) throw Error('Invalid workflow effect journal directory');
}

function validStateDirectory(stateDir: string) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) throw Error('Workflow storage requires a state directory');
  return resolve(stateDir);
}

function validRunId(runId: string) {
  if (typeof runId !== 'string' || !uuid.test(runId)) throw Error('Invalid workflow run ID');
  return runId;
}

function foregroundKey(workflowId: string | undefined) {
  if (typeof workflowId !== 'string' || !workflowId.trim() || workflowId.length > 512) {
    throw Error('Foreground workflow effect journal requires a workflow identity');
  }
  return hash(workflowId);
}

async function ensureWorkflowDirectory(stateDir: string) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const directory = join(await realpath(stateDir), 'workflows');
  await ensureDirectory(directory);
  return directory;
}

/** Serialize admissions and metadata changes separately from the run's effect writer. */
export async function acquireWorkflowRunLease({ stateDir, runId, signal }: WorkflowRunIdentity & { signal?: AbortSignal }) {
  const state = validStateDirectory(stateDir);
  const name = `${validRunId(runId)}.js.lock`;
  signal?.throwIfAborted();
  const root = join(await ensureWorkflowDirectory(state), 'runs');
  await ensureDirectory(root);
  const domain = await processDomain();
  signal?.throwIfAborted();
  const release = await takeLease(root, name, domain);
  try {
    signal?.throwIfAborted();
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}

/** A read-only probe. Unverifiable ownership blocks interruption recovery. */
export async function workflowRunLeaseActive({ stateDir, runId }: WorkflowRunIdentity) {
  const state = validStateDirectory(stateDir);
  const name = `${validRunId(runId)}.js.lock`;
  try {
    const owner = await readLease(join(state, 'workflows', 'runs', name));
    return !ownerIsDead(owner, await processDomain());
  } catch (error) {
    return errno(error) !== 'ENOENT';
  }
}

async function foregroundJournalDirectory(root: string, key: string, domain?: ProcessDomain, signal?: AbortSignal) {
  const directory = join(root, key);
  try {
    if (!(await lstat(directory)).isDirectory()) throw Error('Invalid workflow effect journal directory');
    return directory;
  } catch (error) { if (errno(error) !== 'ENOENT') throw error; }

  const deadline = Date.now() + 1000;
  let release: (() => Promise<void>) | undefined;
  while (!release) {
    signal?.throwIfAborted();
    try { release = await takeLease(root, '.catalog.lock', domain); }
    catch (error) {
      if (!(error instanceof LeaseBusy) || Date.now() >= deadline) throw error;
      await delay(10, undefined, { signal });
    }
  }
  try {
    const names = await readdir(root);
    if (!names.includes(key) && names.filter(name => sha.test(name)).length >= maxJournals) {
      throw Error('Project workflow effect journal limit reached');
    }
    await ensureDirectory(directory);
    return directory;
  } finally { await release(); }
}

async function readCandidates(directory: string, runId: string) {
  let contents: string;
  try { contents = await readBounded(join(directory, snapshotFile), maxSnapshotBytes); }
  catch (error) { if (errno(error) === 'ENOENT') return new Map<string, OrderedEffectRecord>(); throw error; }
  const invalid = 'Invalid pinned workflow effect snapshot';
  const raw = parseJson(contents, invalid) as { version?: unknown; runId?: unknown; sourceRunId?: unknown; records?: unknown } | null;
  if (!raw || raw.version !== 1 || raw.runId !== runId || typeof raw.sourceRunId !== 'string' || !uuid.test(raw.sourceRunId) ||
      raw.sourceRunId === runId || !Array.isArray(raw.records) || raw.records.length > maxEffects) throw Error(invalid);
  const result = new Map<string, OrderedEffectRecord>();
  let trace = firstTrace;
  for (const candidate of raw.records) {
    if (!Array.isArray(candidate) || candidate.length !== 2 || typeof candidate[0] !== 'string' ||
        !sha.test(candidate[0]) || result.has(candidate[0])) throw Error(invalid);
    const [key, data] = candidate;
    const record = readEffectRecord(data);
    if (!isOrdered(record) || record.order !== result.size + 1 || record.trace !== advanceTrace(trace, key, record.requestHash)) {
      throw Error(invalid);
    }
    result.set(key, record);
    trace = record.trace;
  }
  return result;
}

async function readCompleted(
  directory: string, names: readonly string[], candidates: ReadonlyMap<string, OrderedEffectRecord>, signal?: AbortSignal,
) {
  const records = new Map<string, CompletedEffect>();
  const files = names.filter(name => journalDigest.test(name));
  if (files.length > maxEffects) throw Error('Workflow effect journal exceeds its entry limit');
  let bytes = 0;
  for (const file of files) {
    signal?.throwIfAborted();
    const stored = await readBounded(join(directory, file), maxRecordBytes);
    bytes += Buffer.byteLength(stored);
    if (bytes > maxJournalBytes) throw Error('Workflow effect journal exceeds its byte limit');
    const record = readEffectRecord(parseJson(stored, 'Invalid workflow effect journal record'));
    const key = file.slice(0, -5);
    if (isOrdered(record) && record.inherited && !matchesCandidate(record, candidates.get(key))) {
      throw Error('Inherited workflow result has no matching pinned source');
    }
    records.set(key, record);
  }
  return { records, bytes };
}

function verifiedPrefix(records: ReadonlyMap<string, CompletedEffect>) {
  const ordered = new Map<number, [string, OrderedEffectRecord] | null>();
  for (const [key, record] of records) {
    if (isOrdered(record)) ordered.set(record.order, ordered.has(record.order) ? null : [key, record]);
  }
  const prefix: [string, OrderedEffectRecord][] = [];
  let trace = firstTrace;
  for (let order = 1; order <= ordered.size; order++) {
    const match = ordered.get(order);
    if (!match || match[1].trace !== advanceTrace(trace, match[0], match[1].requestHash)) break;
    prefix.push(match);
    trace = match[1].trace;
  }
  return prefix;
}

/** Freeze reusable evidence while the caller holds both runs' metadata leases. */
export async function snapshotWorkflowEffects({ stateDir, sourceRunId, runId, signal }: WorkflowRunIdentity & {
  sourceRunId: string; signal?: AbortSignal;
}): Promise<number> {
  const state = validStateDirectory(stateDir);
  const sourceId = validRunId(sourceRunId), targetId = validRunId(runId);
  if (sourceId === targetId) throw Error('Workflow reuse requires a different source run');
  signal?.throwIfAborted();
  const root = join(await ensureWorkflowDirectory(state), 'js-run-effects-v1');
  await ensureDirectory(root);
  const source = join(root, sourceId), target = join(root, targetId);
  await ensureDirectory(source);
  await ensureDirectory(target);
  const domain = await processDomain();
  signal?.throwIfAborted();
  const releaseSource = await takeLease(source, '.owner.lock', domain);
  try {
    const releaseTarget = await takeLease(target, '.owner.lock', domain);
    try {
      if ((await readdir(target)).some(name => journalDigest.test(name))) throw Error('Workflow target already has results');
      const candidates = await readCandidates(source, sourceId);
      const { records } = await readCompleted(source, await readdir(source), candidates, signal);
      const prefix = verifiedPrefix(records);
      const entries = prefix.map(([key, record]) => `["${key}",${effectRecordJson(record)}]`).join(',');
      const contents = `{"version":1,"runId":"${targetId}","sourceRunId":"${sourceId}","records":[${entries}]}\n`;
      if (Buffer.byteLength(contents) > maxSnapshotBytes) throw Error('Workflow effect snapshot exceeds its byte limit');
      signal?.throwIfAborted();
      await publish(target, join(target, snapshotFile), contents, true);
      return prefix.length;
    } finally { await releaseTarget(); }
  } finally { await releaseSource(); }
}

/** Roll back an unlaunched target's private candidate pin under its metadata lease. */
export async function discardWorkflowEffectSnapshot({ stateDir, runId }: WorkflowRunIdentity): Promise<void> {
  const directory = join(validStateDirectory(stateDir), 'workflows', 'js-run-effects-v1', validRunId(runId));
  try { if (!(await lstat(directory)).isDirectory()) throw Error('Invalid workflow effect journal directory'); }
  catch (error) { if (errno(error) === 'ENOENT') return; throw error; }
  const release = await takeLease(directory, '.owner.lock', await processDomain());
  try {
    if ((await readdir(directory)).some(name => journalDigest.test(name))) throw Error('Cannot discard workflow reuse evidence after execution');
    await unlink(join(directory, snapshotFile)).catch(error => { if (errno(error) !== 'ENOENT') throw error; });
  } finally { await release(); }
}

async function waitForEffect(work: Promise<CompletedEffect>, signal: AbortSignal): Promise<CompletedEffect> {
  signal.throwIfAborted();
  let abort: () => void = () => {};
  const stopped = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([work, stopped]); }
  finally { signal.removeEventListener('abort', abort); }
}

class EffectJournal implements WorkflowEffectJournal {
  private readonly lifetime = new AbortController();
  private completed = new Map<string, CompletedEffect>();
  private candidates = new Map<string, OrderedEffectRecord>();
  private readonly requests = new Map<string, string>();
  private readonly running = new Map<string, Promise<CompletedEffect>>();
  private bytes = 0;
  private reservedBytes = 0;
  private lastOrder = 0;
  private trace: string | undefined = firstTrace;
  private importing = true;
  private closing?: Promise<void>;

  constructor(
    private readonly directory: string,
    private readonly release: () => Promise<void>,
    private readonly hostSignal?: AbortSignal,
    private readonly runId?: string,
  ) {}

  async load() {
    const names = await readdir(this.directory);
    if (this.runId) this.candidates = await readCandidates(this.directory, this.runId);
    const { records, bytes } = await readCompleted(this.directory, names, this.candidates, this.hostSignal);
    this.completed = records;
    this.bytes = bytes;
    for (const [key, record] of records) this.requests.set(key, record.requestHash);
    // No other valid owner can be writing in this directory while we hold the lease.
    for (const name of names.filter(name => effectTemporary.test(name))) {
      await unlink(join(this.directory, name)).catch(() => {});
    }
  }

  private recordTrace(order: number | undefined, key: string, requestHash: string) {
    if (!this.runId) return;
    if (order === undefined) { this.trace = undefined; return; }
    if (!validOrder(order) || order <= this.lastOrder) throw Error('Workflow effect order must increase');
    if (order !== this.lastOrder + 1) this.trace = undefined;
    this.lastOrder = order;
    if (this.trace === undefined) return;
    this.trace = advanceTrace(this.trace, key, requestHash);
    return { order, trace: this.trace };
  }

  async run<T extends JsonValue>(
    invocation: WorkflowEffectInvocation, request: JsonValue,
    execute: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal,
  ): Promise<{ value: T; replayed: boolean; inherited?: true }> {
    const execution = AbortSignal.any([this.lifetime.signal, ...[this.hostSignal, signal].filter(s => s !== undefined)]);
    // Enroll attempts synchronously in host issuance order, independent of completion order.
    let key: string, requestHash: string, trace: { order: number; trace: string } | undefined;
    try {
      execution.throwIfAborted();
      key = effectKey(invocation);
      requestHash = hash(canonicalJson(request, maxRequestBytes));
      const previous = this.requests.get(key);
      if (previous && previous !== requestHash) throw Error('Workflow effect request diverged from its recorded invocation');
      trace = this.recordTrace(invocation.order, key, requestHash);
    } catch (error) {
      this.importing = false;
      throw error;
    }
    const cached = this.completed.get(key);
    const pending = this.running.get(key);
    const prior = this.importing ? this.candidates.get(key) : undefined;
    const candidate = prior && trace && prior.order === trace.order && prior.trace === trace.trace &&
      prior.requestHash === requestHash ? prior : undefined;
    // A fresh target effect can change the provenance of all following work.
    if (!candidate || (cached && !matchesCandidate(cached, candidate)) || pending) this.importing = false;
    const result = (record: CompletedEffect, replayed: boolean) => ({
      value: JSON.parse(record.value) as T, replayed,
      ...(isOrdered(record) && record.inherited ? { inherited: true as const } : {}),
    });
    if (cached !== undefined) return result(cached, true);
    if (pending) {
      const record = await waitForEffect(pending, execution);
      execution.throwIfAborted();
      return result(record, true);
    }
    const reservation = trace ? maxRecordBytes : maxEffectBytes + 128;
    if ((!this.requests.has(key) && this.requests.size >= maxEffects) ||
        this.bytes + this.reservedBytes + reservation > maxJournalBytes) {
      this.importing = false;
      throw Error('Workflow effect journal capacity reached');
    }
    this.requests.set(key, requestHash);
    this.reservedBytes += reservation;
    const work = Promise.resolve().then(async () => {
      try {
        execution.throwIfAborted();
        const value = candidate ? candidate.value : canonicalJson(await execute(execution), maxEffectBytes);
        const record: CompletedEffect = trace
          ? { requestHash, value, ...trace, ...(candidate ? { inherited: true } : {}) }
          : { requestHash, value };
        const content = effectRecordJson(record) + '\n';
        await publish(this.directory, join(this.directory, `${key}.json`), content, true);
        this.bytes += Buffer.byteLength(content);
        this.completed.set(key, record);
        return record;
      } finally {
        this.reservedBytes -= reservation;
        this.running.delete(key);
      }
    });
    this.running.set(key, work);
    try {
      const record = await work;
      execution.throwIfAborted();
      return result(record, candidate !== undefined);
    } catch (error) {
      this.importing = false;
      throw error;
    }
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      this.lifetime.abort();
      await Promise.allSettled(this.running.values());
      await this.release();
    })();
    return this.closing;
  }
}

export async function openWorkflowEffectJournal({ stateDir, workflowId, runId, signal }: WorkflowEffectJournalOptions): Promise<WorkflowEffectJournal> {
  const state = validStateDirectory(stateDir);
  const background = runId !== undefined;
  if (background && workflowId !== undefined) throw Error('Background workflow effect journal requires an exclusive workflow run ID');
  const key = background ? validRunId(runId) : foregroundKey(workflowId);
  signal?.throwIfAborted();
  const parent = await ensureWorkflowDirectory(state);
  const root = join(parent, background ? 'js-run-effects-v1' : 'js-effects-v1');
  await ensureDirectory(root);
  const domain = await processDomain();
  const directory = background ? join(root, key) : await foregroundJournalDirectory(root, key, domain, signal);
  if (background) await ensureDirectory(directory);
  signal?.throwIfAborted();
  const release = await takeLease(directory, '.owner.lock', domain);
  const journal = new EffectJournal(directory, release, signal, runId);
  try {
    await journal.load();
    signal?.throwIfAborted();
    return journal;
  } catch (error) {
    await journal.close();
    throw error;
  }
}
