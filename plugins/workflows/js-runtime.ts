import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import {
  DefaultIntrinsics,
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSSyncVariant,
} from 'quickjs-emscripten-core';
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import {
  subagentDisallowedToolsSchema, subagentReasoningEffortSchema, subagentTypeNameSchema,
  workflowJavaScriptDependenciesSchema, workflowTotalTokenBudgetSchema, type WorkflowJavaScriptDependency,
} from '@agent-compositor/events';
import { maxWorkflowWorkerTokens, readableWorkflowPhase } from './plan.js';
import { WorkflowTokenBudgetError } from './js-budget.js';
import { prepareWorkflowJavaScriptSource, workflowJavaScriptProfileSchema } from '@agent-compositor/loader/workflow-source';

export type WorkflowJson = null | boolean | number | string | WorkflowJson[] | { [key: string]: WorkflowJson };
export type WorkflowJavaScriptAgentOptions = {
  label?: string;
  profile?: string;
  effort?: string;
  disallowedTools?: string[];
  isolation?: 'worktree';
  agentType?: string;
  maxTokens?: number;
  key?: string;
  schema?: Record<string, WorkflowJson>;
};
export interface WorkflowJavaScriptInvocation {
  ancestry: readonly (string | number)[];
  ordinal: number;
}
export type WorkflowJavaScriptProgressEntry = { type: 'phase'; title: string } | { type: 'log'; message: string };
export interface WorkflowJavaScriptBudget {
  total: number;
  spent(): number;
}

export interface WorkflowJavaScriptOptions {
  code: string;
  args?: WorkflowJson;
  dependencies?: readonly WorkflowJavaScriptDependency[];
  agent(prompt: string, options: WorkflowJavaScriptAgentOptions, signal: AbortSignal,
    invocation: WorkflowJavaScriptInvocation, phase?: string): WorkflowJson | Promise<WorkflowJson>;
  phase?(title: string): void | Promise<void>;
  log?(message: string): void | Promise<void>;
  progress?(entries: readonly WorkflowJavaScriptProgressEntry[]): void | Promise<void>;
  budget?: WorkflowJavaScriptBudget;
  signal?: AbortSignal;
  timeoutMs?: number;
  cpuMs?: number;
  maxAgents?: number;
  concurrency?: number;
}

const MAX_PROMPT = 16000;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_AGENT_OPTIONS = 16 * 1024;
const MAX_PHASES = 64;
const MAX_CHILD_WORKFLOWS = 64;
const GUEST_MEMORY_BYTES = 32 * 1024 * 1024;
const WASM_PAGE_BYTES = 64 * 1024;
const WASM_MEMORY_BYTES = 48 * 1024 * 1024;
const GUEST_STACK_BYTES = 512 * 1024;
const MAX_SCOPE_DEPTH = 16;
const effectKey = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

type AgentEffect = {
  context: QuickJSContext;
  promise: QuickJSDeferredPromise;
  prompt: string;
  options: WorkflowJavaScriptAgentOptions;
  invocation: WorkflowJavaScriptInvocation;
};

type PreparedSource = ReturnType<typeof prepareWorkflowJavaScriptSource>;
type RegisteredDependency = PreparedSource & { hash: string; title: string };
type ChildWorkflow = {
  context: QuickJSContext;
  promise: QuickJSDeferredPromise;
  dependency: RegisteredDependency;
  input: string | undefined;
  prefix: string[];
};
type Realm = { context: QuickJSContext; handles: QuickJSHandle[];
  budgetErrors: { handle: QuickJSHandle; error: WorkflowTokenBudgetError }[] };

class WorkflowJavaScriptLimit extends Error {}
class WorkflowBridgeError extends Error {}
const cpuExceeded = () => new WorkflowJavaScriptLimit('Workflow JavaScript CPU limit exceeded.');
const timedOut = () => new WorkflowJavaScriptLimit('Workflow JavaScript timed out.');

let modulePromise: ReturnType<typeof newQuickJSWASMModuleFromVariant> | undefined;
function loadModule(isolated: boolean) {
  // Node and Bun expose the CommonJS default with different wrapper shapes.
  const imported = variant as unknown as QuickJSSyncVariant | { default: QuickJSSyncVariant };
  const loader = 'default' in imported ? imported.default : imported;
  if (isolated) {
    // Give a dependency-enabled run one physically bounded WASM heap. The
    // extra pages hold the WASM stack and allocator overhead.
    const wasmMemory = new WebAssembly.Memory({ initial: 256, maximum: WASM_MEMORY_BYTES / WASM_PAGE_BYTES });
    return newQuickJSWASMModuleFromVariant(newVariant(loader, { wasmMemory }));
  }
  modulePromise ??= newQuickJSWASMModuleFromVariant(loader).catch(error => {
    modulePromise = undefined;
    throw error;
  });
  return modulePromise;
}

async function beforeAbort<T>(signal: AbortSignal, work: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return work(); }), cancelled]);
  }
  finally { signal.removeEventListener('abort', abort); }
}

function option(value: number, upper: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > upper) {
    throw Error(`${label} must be an integer from 1 to ${upper}.`);
  }
  return value;
}

/** Marshal host values from own data properties before invoking JSON.stringify. */
function hostJson(value: WorkflowJson): string {
  let size = 0;
  const ancestors = new Set<object>();
  const invalid = () => { throw Error('Workflow bridge values must be bounded JSON data.'); };
  const charge = (length: number) => {
    size += length;
    if (size > MAX_JSON_BYTES) invalid();
  };
  const visit = (input: unknown, depth: number): WorkflowJson => {
    if (depth > 32) return invalid();
    charge(1);
    if (input === null || typeof input === 'boolean') return input;
    if (typeof input === 'number' && Number.isFinite(input)) return input;
    if (typeof input === 'string') {
      charge(input.length);
      return input;
    }
    if (!input || typeof input !== 'object' || types.isProxy(input) || ancestors.has(input)) return invalid();
    const array = Array.isArray(input);
    const prototype = Object.getPrototypeOf(input);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return invalid();
    if (array && input.length > MAX_JSON_BYTES) return invalid();
    ancestors.add(input);
    const fields = Object.getOwnPropertyDescriptors(input);
    const keys = Reflect.ownKeys(fields);
    const property = (key: string) => {
      const field = Object.hasOwn(fields, key) ? fields[key] : undefined;
      if (!field?.enumerable || !Object.hasOwn(field, 'value')) return invalid();
      return visit(field.value, depth + 1);
    };
    const result = array
      ? keys.length === input.length + 1 ? Array.from({ length: input.length }, (_, i) => property(String(i))) : invalid()
      : Object.fromEntries(keys.map(key => {
        if (typeof key !== 'string') return invalid();
        charge(key.length);
        return [key, property(key)];
      }));
    ancestors.delete(input);
    return result;
  };
  const json = JSON.stringify(visit(value, 0));
  if (Buffer.byteLength(json) > MAX_JSON_BYTES) return invalid();
  return json;
}

function guestString(vm: QuickJSContext, handle: QuickJSHandle | undefined, max: number, label: string): string {
  if (!handle || vm.typeof(handle) !== 'string') throw Error(`${label} must be text.`);
  const text = vm.getString(handle);
  if (text.length > max) throw Error(`${label} exceeds ${max} characters.`);
  return text;
}

function workflowPhase(value: unknown): string {
  const title = typeof value === 'string' ? value.trim() : value;
  if (!readableWorkflowPhase(title)) {
    throw new WorkflowBridgeError('Workflow phase must be a readable title of 1 to 64 characters.');
  }
  return title;
}

function readAgentOptions(vm: QuickJSContext, handle: QuickJSHandle | undefined) {
  const parsed: unknown = JSON.parse(guestString(vm, handle, MAX_AGENT_OPTIONS, 'Agent options'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('Agent options must be an object.');
  if (Object.hasOwn(parsed, 'profile') && Object.hasOwn(parsed, 'model')) {
    throw new WorkflowBridgeError('Specify profile or model for an agent.');
  }
  const options: WorkflowJavaScriptAgentOptions & { phase?: string } = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key === 'phase') {
      options.phase = workflowPhase(value);
      continue;
    }
    if (key === 'profile' || key === 'model') {
      options.profile = workflowJavaScriptProfileSchema.parse(value);
      continue;
    }
    if (key === 'agentType') {
      options.agentType = subagentTypeNameSchema.parse(value);
      continue;
    }
    if (key === 'isolation') {
      if (value !== 'worktree') throw Error('Agent isolation must be worktree.');
      options.isolation = value;
      continue;
    }
    if (key === 'schema') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Agent schema must be a JSON object.');
      options.schema = value;
      continue;
    }
    if (key === 'effort') {
      options.effort = subagentReasoningEffortSchema.parse(value);
      continue;
    }
    if (key === 'maxTokens') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 100 || value > maxWorkflowWorkerTokens) {
        throw Error('Agent maxTokens must be an integer between 100 and 120000.');
      }
      options.maxTokens = value;
      continue;
    }
    if (key === 'disallowedTools') {
      const names = [...new Set(subagentDisallowedToolsSchema.parse(value))].sort();
      if (names.length) options.disallowedTools = names;
      continue;
    }
    if (key !== 'label' && key !== 'key') {
      throw Error('Agent options accept agentType, label, phase, profile, model, effort, maxTokens, disallowedTools, isolation, key and schema.');
    }
    if (typeof value !== 'string' || !value || value.length > 120 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) {
      throw Error('Agent options must be readable strings of 1 to 120 characters.');
    }
    if (key === 'key' && !effectKey.test(value)) throw Error('Invalid agent effect key.');
    options[key] = value;
  }
  return options;
}

function readAncestry(vm: QuickJSContext, handle: QuickJSHandle | undefined): readonly (string | number)[] {
  const value: unknown = JSON.parse(guestString(vm, handle, 2048, 'Agent scope'));
  if (!Array.isArray(value) || value.length > MAX_SCOPE_DEPTH * 3 || value.some(part =>
    typeof part !== 'string' && (!Number.isSafeInteger(part) || part < 0 || part > 10000))) throw Error('Invalid agent scope.');
  return value;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function registerDependencies(dependencies: readonly WorkflowJavaScriptDependency[]): Map<string, RegisteredDependency> {
  const bindings = workflowJavaScriptDependenciesSchema.safeParse(dependencies);
  if (!bindings.success) throw Error('Invalid workflow JavaScript dependencies.');
  return new Map(bindings.data.map(dependency => {
    const prepared = prepareWorkflowJavaScriptSource(dependency.code);
    const named = 'name' in dependency;
    const selector = named ? `name:${dependency.name}` : `file:${dependency.scriptPath}`;
    const title = named ? dependency.name : dependency.scriptPath.split(/[\\/]/).at(-1)?.trim() || 'script';
    const canonical = named ? dependency.canonicalName : undefined;
    const identity = canonical ? `name:${canonical}` : selector;
    const scope = canonical ? 'plugin' : named ? dependency.scope ?? null : null;
    return [selector, { ...prepared, hash: digest(JSON.stringify([identity, scope, dependency.code])), title }];
  }));
}

function readDependencySelector(context: QuickJSContext, handle: QuickJSHandle | undefined): string {
  const value: unknown = JSON.parse(guestString(context, handle, 8192, 'Workflow dependency selector'));
  if (typeof value === 'string') return `name:${value}`;
  if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1 &&
    'scriptPath' in value && typeof value.scriptPath === 'string') return `file:${value.scriptPath}`;
  throw new WorkflowBridgeError('Expected an approved workflow name or a scriptPath selector.');
}

// This bootstrap executes before the script. Bridge functions exist only in the
// closures it returns, never on the guest global object.
const BOOTSTRAP = String.raw`(function(send, write, selectPhase, sendWorkflow, maxAgents, maxAgentOptions, maxWorkflows, totalTokens, readSpent) {
  "use strict";
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const isArray = Array.isArray;
  const isFiniteNumber = Number.isFinite;
  const descriptors = Object.getOwnPropertyDescriptors;
  const prototype = Object.getPrototypeOf;
  const plainObject = Object.prototype;
  const plainArray = Array.prototype;
  const own = Object.hasOwn;
  const ownKeys = Reflect.ownKeys;
  const decide = Object.defineProperty;
  const freeze = Object.freeze;
  const allSettled = Promise.allSettled.bind(Promise);
  const then = Promise.prototype.then;
  const finallyPromise = Promise.prototype.finally;
  const apply = Reflect.apply;
  const string = String;
  const GuestError = Error;
  let agentAttempts = 0;
  let logAttempts = 0;
  let workflowAttempts = 0;
  let unusedWorkflows = 0;
  function log(message) {
    if (++logAttempts > 1000) throw new GuestError("Workflow log limit exceeded.");
    write(message);
  }
  function phase(title) { selectPhase(title); }
  async function decodeEffect(promise) { return parse(await promise); }
  const arrayIterator = Array.prototype[Symbol.iterator];
  const push = Array.prototype.push;
  function append(target, value) { apply(push, target, [value]); }
  async function join(pending) {
    decide(pending, Symbol.iterator, { value: arrayIterator });
    const settled = await allSettled(pending);
    const results = [];
    for (let i = 0; i < settled.length; i++) {
      const slot = settled[i];
      append(results, slot.status === "fulfilled" ? slot.value : null);
    }
    return results;
  }

  function encode(value, max) {
    let used = 0;
    const seen = [];
    function charge(size) {
      used += size;
      if (used > max) throw new GuestError("Workflow bridge JSON exceeds the size limit.");
    }
    function copy(input, depth) {
      charge(1);
      if (input === null || typeof input === "boolean") return input;
      if (typeof input === "string") { charge(input.length); return input; }
      if (typeof input === "number" && isFiniteNumber(input)) return input;
      if (typeof input !== "object" || !input || depth > 32) throw new GuestError("Expected JSON data.");
      for (let i = 0; i < seen.length; i++) if (seen[i] === input) throw new GuestError("Expected acyclic JSON data.");
      seen[seen.length] = input;
      const array = isArray(input);
      const proto = prototype(input);
      if (array ? proto !== plainArray : proto !== plainObject && proto !== null) throw new GuestError("Expected plain JSON data.");
      if (array && input.length > max) throw new GuestError("Workflow bridge JSON exceeds the size limit.");
      const fields = descriptors(input);
      const keys = ownKeys(fields);
      const result = array ? [] : {__proto__: null};
      // Prevent a guest-modified Array.prototype.toJSON from running at the bridge.
      if (array) decide(result, "toJSON", {value: undefined});
      if (array && keys.length !== input.length + 1) throw new GuestError("Expected a dense JSON array.");
      const count = array ? input.length : keys.length;
      for (let i = 0; i < count; i++) {
        const key = array ? string(i) : keys[i];
        if (typeof key !== "string" || !own(fields, key)) throw new GuestError("Expected JSON data properties.");
        charge(key.length);
        const field = fields[key];
        if (!field.enumerable || !own(field, "value")) throw new GuestError("Expected JSON data properties.");
        decide(result, key, { value: copy(field.value, depth + 1), enumerable: true });
      }
      seen.length--;
      return result;
    }
    return stringify(copy(value, 0));
  }

  const asyncFunction = prototype(async function() {});
  const compile = asyncFunction.constructor;
  const functionTypes = [
    prototype(function() {}), asyncFunction, prototype(function*() {}), prototype(async function*() {})
  ];
  for (let i = 0; i < functionTypes.length; i++) {
    decide(functionTypes[i], "constructor", { value: undefined, writable: false, configurable: false });
  }
  const noDynamicCode = { value: undefined, writable: false, configurable: false };
  decide(globalThis, "eval", noDynamicCode);
  decide(globalThis, "Function", noDynamicCode);
  decide(globalThis, "phase", { value: phase });
  const spent = readSpent ? () => readSpent() : () => 0;
  const max = Math.max;
  decide(globalThis, "budget", { value: freeze({ __proto__: null, total: totalTokens, spent,
    remaining: totalTokens === null ? () => Infinity : () => max(0, totalTokens - spent()),
  }) });
  decide(Math, "random", { value() { throw new GuestError("Use an explicit workflow arg for random data."); } });
  function scope(ancestry, depth) {
    let nextLane = 0;
    let nextWorkflow = 0;
    const scopeId = encode(ancestry, 2048);
    function child(kind, group, index) {
      if (depth >= 16) throw new GuestError("Workflow scope exceeds 16 levels.");
      const path = [];
      for (let i = 0; i < ancestry.length; i++) append(path, ancestry[i]);
      append(path, kind);
      append(path, group);
      append(path, index);
      return scope(path, depth + 1);
    }
    return freeze({
      agent(prompt, options = {}) {
        // Bound crossings in the guest too. A loop repeatedly calling a host
        // function can keep re-entering the interpreter before it polls.
        if (++agentAttempts > maxAgents) throw new GuestError("Workflow agent limit exceeded.");
        return decodeEffect(send(prompt, encode(options, maxAgentOptions), scopeId));
      },
      workflow(selector, args) {
        if (!sendWorkflow) throw new GuestError("Nested workflow calls are limited to one level.");
        if (++workflowAttempts > maxWorkflows) throw new GuestError("Workflow invocation limit exceeded.");
        const id = encode(selector, 8192);
        const input = args === undefined ? undefined : encode(args, 262144);
        const ordinal = nextWorkflow++;
        unusedWorkflows++;
        let pending;
        async function start() { return decodeEffect(sendWorkflow(id, input, scopeId, ordinal)); }
        function observe() {
          if (!pending) {
            unusedWorkflows--;
            pending = start();
          }
          return pending;
        }
        return freeze({__proto__: null,
          then(resolve, reject) { return apply(then, observe(), [resolve, reject]); },
          catch(reject) { return apply(then, observe(), [undefined, reject]); },
          finally(settle) { return apply(finallyPromise, observe(), [settle]); }
        });
      },
      async parallel(thunks) {
        if (!isArray(thunks) || thunks.length > 500) throw new GuestError("parallel expects up to 500 thunks.");
        const group = nextLane++;
        const pending = [];
        for (let i = 0; i < thunks.length; i++) {
          if (typeof thunks[i] !== "function") throw new GuestError("parallel expects thunks.");
        }
        for (let i = 0; i < thunks.length; i++) {
          append(pending, (async () => apply(thunks[i], undefined, [child("parallel", group, i)]))());
        }
        return join(pending);
      },
      async pipeline(items, ...stages) {
        if (!isArray(items) || items.length > 500 || stages.length > 500) throw new GuestError("pipeline expects bounded items and stage functions.");
        const group = nextLane++;
        for (let step = 0; step < stages.length; step++) {
          if (typeof stages[step] !== "function") throw new GuestError("pipeline expects stage functions.");
        }
        const pending = [];
        for (let i = 0; i < items.length; i++) {
          const scoped = child("pipeline", group, i);
          const item = items[i];
          append(pending, (async () => {
            let result = item;
            for (let step = 0; step < stages.length; step++) {
              if (result === null) break;
              result = await apply(stages[step], undefined, [result, item, i, scoped]);
            }
            return result;
          })());
        }
        return join(pending);
      }
    });
  }

  return function makeProgram(source) {
    const program = compile("args", "agent", "parallel", "pipeline", "log", '"use strict";\n' + source + "\n");
    return async function(input) {
      const root = scope([], 0);
      decide(globalThis, "workflow", { value: root.workflow });
      const result = await program(input === undefined ? undefined : parse(input), root.agent, root.parallel, root.pipeline, log);
      if (unusedWorkflows) return "unawaited";
      return encode(result === undefined ? null : result, 262144);
    };
  };
})`;

export async function runWorkflowJavaScript({
  code, args, dependencies = [], agent, phase, log, progress, budget,
  signal: callerSignal, timeoutMs = 600000, cpuMs = 1000, maxAgents = 100, concurrency = 8,
}: WorkflowJavaScriptOptions): Promise<WorkflowJson> {
  const prepared = prepareWorkflowJavaScriptSource(code);
  option(timeoutMs, 3600000, 'Workflow JavaScript timeoutMs');
  option(cpuMs, 10000, 'Workflow JavaScript cpuMs');
  option(maxAgents, 500, 'Workflow JavaScript maxAgents');
  option(concurrency, 8, 'Workflow JavaScript concurrency');
  const totalTokens = budget === undefined ? null : workflowTotalTokenBudgetSchema.parse(budget.total);
  if (budget !== undefined && typeof budget.spent !== 'function') throw Error('Workflow budget requires a synchronous spent callback.');
  callerSignal?.throwIfAborted();
  const bindings = registerDependencies(dependencies);
  const input = args === undefined ? undefined : hostJson(args);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, ...(callerSignal ? [callerSignal] : [])]);
  const deadline = performance.now() + timeoutMs;
  const timeout = setTimeout(() => controller.abort(timedOut()), timeoutMs);
  let spent = 0;
  let entered = 0;
  let cpuLimited = false;
  const boundary = () => {
    signal.throwIfAborted();
    if (performance.now() >= deadline) throw timedOut();
    if (cpuLimited || spent >= cpuMs) throw cpuExceeded();
  };
  const execute = <T>(work: () => T): T => {
    boundary();
    entered = performance.now();
    try { return work(); }
    finally { spent += performance.now() - entered; entered = 0; }
  };

  let ownedRuntime: QuickJSRuntime | undefined;
  const realms = new Map<QuickJSContext, Realm>();
  const releaseRealm = (realm: Realm) => {
    for (const handle of realm.handles.reverse()) if (handle.alive) handle.dispose();
    realm.context.dispose();
    realms.delete(realm.context);
  };
  const effects = new Set<AgentEffect>();
  const queue: Array<{ effect: AgentEffect; phase?: string }> = [];
  const children = new Set<ChildWorkflow>();
  const childQueue: ChildWorkflow[] = [];
  const activeChildren = new Map<ChildWorkflow, Realm & { result: QuickJSHandle }>();
  const tasks = new Set<Promise<void>>();
  const counters = new Map<string, number>();
  const keys = new Set<string>();
  const phases = new Set<string>();
  const pendingProgress: WorkflowJavaScriptProgressEntry[] = [];
  let granted = 0;
  let logs = 0;
  let logText = 0;
  let closed = false;
  let wake: () => void = () => {};
  let fault: Error | undefined;
  const abort = () => wake();
  signal.addEventListener('abort', abort);
  try {
    const module = await beforeAbort(signal, () => loadModule(bindings.size > 0));
    boundary();
    const runtime = ownedRuntime = module.newRuntime();
    runtime.setMemoryLimit(GUEST_MEMORY_BYTES);
    runtime.setMaxStackSize(GUEST_STACK_BYTES);
    runtime.setInterruptHandler(() => {
      cpuLimited ||= entered > 0 && spent + performance.now() - entered >= cpuMs;
      return cpuLimited || signal.aborted || performance.now() >= deadline;
    });
    const announcePhase = (title: string) => {
      if (!phases.has(title)) {
        if (phases.size >= MAX_PHASES) throw new WorkflowBridgeError('Workflow phase limit exceeded.');
        phases.add(title);
        if (progress || phase) pendingProgress.push({ type: 'phase', title });
      }
    };
    const unwrap = (result: ReturnType<QuickJSContext['evalCode']>, message: string) => {
      if (result.error) {
        result.error.dispose();
        boundary();
        throw Error(message);
      }
      return result.value;
    };
    const startRealm = ({ body, metadata }: PreparedSource, input: string | undefined, prefix: string[] = [], fixedPhase?: string) => {
      // All realms share the runtime's heap, deadline and worker scheduler.
      const context = execute(() => runtime.newContext({ intrinsics: { ...DefaultIntrinsics, Date: false, Proxy: false } }));
      const realm: Realm = { context, handles: [], budgetErrors: [] };
      realms.set(context, realm);
      let currentPhase: string | undefined;
      const phaseProfiles = new Map(metadata?.phases?.map(({ title, profile }) => [title, profile]));
      const keep = (handle: QuickJSHandle) => { realm.handles.push(handle); return handle; };
      const wrap = (handler: (...values: QuickJSHandle[]) => QuickJSHandle | void) =>
        (...values: QuickJSHandle[]) => {
          try { return handler(...values); }
          catch (error) {
            const message = error instanceof WorkflowBridgeError ? error.message : 'Invalid workflow bridge call or effect limit exceeded.';
            return { error: context.newError(message) };
          }
        };
      const send = keep(context.newFunction('workflowAgent', wrap((promptHandle, optionsHandle, scopeHandle) => {
        boundary();
        if (granted >= maxAgents) throw Error('Agent effect limit exceeded.');
        const prompt = guestString(context, promptHandle, MAX_PROMPT, 'Agent prompt');
        if (!prompt.trim()) throw Error('Agent prompt cannot be empty.');
        const { phase: explicitPhase, ...options } = readAgentOptions(context, optionsHandle);
        const scope = [...prefix, ...readAncestry(context, scopeHandle)];
        const { key } = options;
        const ancestry = key === undefined ? scope : [...scope, 'key', key];
        const id = JSON.stringify(ancestry);
        if (key !== undefined && keys.has(id)) throw Error('Agent effect key was used twice.');
        const selectedPhase = explicitPhase ?? currentPhase;
        if (options.profile === undefined && selectedPhase !== undefined) {
          const profile = phaseProfiles.get(selectedPhase);
          if (profile !== undefined) options.profile = profile;
        }
        if (fixedPhase === undefined && explicitPhase !== undefined) announcePhase(explicitPhase);
        const ordinal = key === undefined ? counters.get(id) ?? 0 : 0;
        if (key !== undefined) {
          keys.add(id);
        } else {
          counters.set(id, ordinal + 1);
        }
        granted++;
        const promise = context.newPromise();
        const effect = { context, promise, prompt, options, invocation: { ancestry, ordinal } };
        effects.add(effect);
        queue.push({ effect, phase: fixedPhase ?? selectedPhase });
        return promise.handle;
      })));
      const write = keep(context.newFunction('workflowLog', wrap(message => {
        if (++logs > 1000) throw Error('Workflow log limit exceeded.');
        const text = guestString(context, message, 4096, 'Workflow log');
        const tagged = fixedPhase === undefined ? text : `[${fixedPhase}] ${text}`.slice(0, 4096);
        logText += tagged.length;
        if (logText > MAX_JSON_BYTES) throw Error('Workflow log text limit exceeded.');
        if (progress || log) pendingProgress.push({ type: 'log', message: tagged });
      })));
      const selectPhase = keep(context.newFunction('workflowPhase', wrap(titleHandle => {
        boundary();
        const title = workflowPhase(guestString(context, titleHandle, MAX_JSON_BYTES, 'Workflow phase'));
        if (fixedPhase === undefined) announcePhase(title);
        currentPhase = title;
      })));
      const sendWorkflow = fixedPhase === undefined ? keep(context.newFunction('workflowChild', wrap((selector, args, lane, ordinal) => {
        boundary();
        const dependency = bindings.get(readDependencySelector(context, selector));
        if (!dependency) throw new WorkflowBridgeError('Workflow dependency is not approved.');
        const ancestry = readAncestry(context, lane);
        const invocation = context.getNumber(ordinal);
        if (!Number.isSafeInteger(invocation) || invocation < 0 || invocation >= MAX_CHILD_WORKFLOWS) throw Error('Invalid workflow ordinal.');
        const input = context.typeof(args) === 'undefined' ? undefined : guestString(context, args, MAX_JSON_BYTES, 'Workflow arguments');
        if (input !== undefined && Buffer.byteLength(input) > MAX_JSON_BYTES) throw Error('Workflow arguments exceed the JSON size limit.');
        const promise = context.newPromise();
        const child = { context, promise, dependency, input, prefix: ['workflow', digest(JSON.stringify([ancestry, invocation, dependency.hash]))] };
        children.add(child);
        childQueue.push(child);
        return promise.handle;
      }))) : context.undefined;
      const create = keep(execute(() => unwrap(context.evalCode(BOOTSTRAP, 'workflow-bootstrap.js', { type: 'global' }),
        'Could not initialize the workflow JavaScript runtime.')));
      const effectLimit = keep(context.newNumber(maxAgents));
      const optionsLimit = keep(context.newNumber(MAX_AGENT_OPTIONS));
      const workflowLimit = keep(context.newNumber(MAX_CHILD_WORKFLOWS));
      const budgetTotal = totalTokens === null ? context.null : keep(context.newNumber(totalTokens));
      const readSpent = budget === undefined ? context.undefined : keep(context.newFunction('workflowTokensSpent', wrap(() => {
        boundary();
        const tokens = budget.spent();
        if (!Number.isSafeInteger(tokens) || tokens < 0) throw new WorkflowBridgeError('Workflow budget requires a nonnegative token count.');
        return context.newNumber(tokens);
      })));
      const makeProgram = keep(execute(() => unwrap(context.callFunction(create, context.undefined,
        send, write, selectPhase, sendWorkflow, effectLimit, optionsLimit, workflowLimit, budgetTotal, readSpent),
      'Could not initialize the workflow JavaScript bridge.')));
      const source = keep(context.newString(body));
      const runner = keep(execute(() => unwrap(context.callFunction(makeProgram, context.undefined, source), 'Invalid workflow JavaScript.')));
      const arg = input === undefined ? context.undefined : keep(context.newString(input));
      const result = keep(execute(() => unwrap(context.callFunction(runner, context.undefined, arg), 'Could not start workflow JavaScript.')));
      return Object.assign(realm, { result });
    };
    for (const phase of prepared.metadata?.phases ?? []) announcePhase(phase.title);
    const root = startRealm(prepared, input);
    const checkSharedMemory = () => {
      if (!bindings.size) return;
      // This WASM build's allocator can undercount separate allocations.
      execute(() => {
        const usage = runtime.computeMemoryUsage();
        try {
          const handle = root.context.getProp(usage, 'memory_used_size');
          try {
            const bytes = root.context.getNumber(handle);
            if (!Number.isFinite(bytes) || bytes < 1 || bytes > GUEST_MEMORY_BYTES) {
              throw new WorkflowJavaScriptLimit('Workflow JavaScript memory limit exceeded.');
            }
          } finally { handle.dispose(); }
        } finally { usage.dispose(); }
      });
    };

    const reject = ({ context, promise }: AgentEffect | ChildWorkflow, message: string, budgetError?: WorkflowTokenBudgetError) => {
      const error = context.newError(budgetError?.message ?? message);
      try {
        if (budgetError) {
          const realm = realms.get(context)!;
          const handle = error.dup();
          realm.handles.push(handle);
          realm.budgetErrors.push({handle, error: budgetError});
        }
        promise.reject(error);
      }
      finally { error.dispose(); }
    };
    const budgetFailure = (realm: Realm, rejection: QuickJSHandle) =>
      realm.budgetErrors.find(entry => realm.context.eq(entry.handle, rejection))?.error;
    const resolve = ({ context, promise }: AgentEffect | ChildWorkflow, serialized: string) => {
      const handle = context.newString(serialized);
      try { promise.resolve(handle); }
      finally { handle.dispose(); }
    };
    const dispatch = ({ effect, phase }: (typeof queue)[number]) => {
      let task: Promise<void>;
      task = Promise.resolve()
        .then(() => {
          signal.throwIfAborted();
          const invocation = [effect.prompt, effect.options, signal, effect.invocation] as const;
          return phase === undefined ? agent(...invocation) : agent(...invocation, phase);
        })
        .then(value => {
          if (closed || signal.aborted) return;
          const serialized = hostJson(value);
          execute(() => resolve(effect, serialized));
        })
        .catch(error => {
          if (closed || signal.aborted) return;
          try { execute(() => reject(effect, 'Workflow agent failed.', error instanceof WorkflowTokenBudgetError ? error : undefined)); }
          catch (error) { fault = error instanceof Error ? error : Error('Workflow JavaScript failed.'); }
        })
        .finally(() => {
          tasks.delete(task);
          effects.delete(effect);
          if (!closed) effect.promise.dispose();
          wake();
        });
      tasks.add(task);
    };
    const publishProgress = async () => {
      const entries = pendingProgress.splice(0);
      if (progress) {
        await beforeAbort(signal, () => progress(entries));
        return;
      }
      for (const entry of entries) {
        if (entry.type === 'phase' && phase) await beforeAbort(signal, () => phase(entry.title));
        if (entry.type === 'log' && log) await beforeAbort(signal, () => log(entry.message));
        boundary();
      }
    };
    const childPhaseCounts = new Map<string, number>();
    const startChild = (child: ChildWorkflow) => {
      const base = `Workflow: ${child.dependency.title}`;
      let sequence = childPhaseCounts.get(base) ?? 0;
      let title: string;
      do {
        const suffix = ++sequence > 1 ? ` #${sequence}` : '';
        title = `${base.slice(0, 64 - suffix.length).replace(/[\uD800-\uDBFF]$/u, '').trimEnd()}${suffix}`;
      } while (phases.has(title));
      childPhaseCounts.set(base, sequence);
      announcePhase(title);
      activeChildren.set(child, startRealm(child.dependency, child.input, child.prefix, title));
    };
    const readResult = (context: QuickJSContext, result: QuickJSHandle) => {
      const json = guestString(context, result, MAX_JSON_BYTES, 'Workflow result');
      if (json === 'unawaited') throw Error('Workflow JavaScript returned with unawaited work.');
      if (Buffer.byteLength(json) > MAX_JSON_BYTES) throw Error('Workflow result exceeds the JSON size limit.');
      return json;
    };
    const settleChild = () => {
      for (const [child, realm] of activeChildren) {
        const state = realm.context.getPromiseState(realm.result);
        if (state.type === 'pending') continue;
        try {
          if ([...effects].some(effect => effect.context === realm.context)) {
            throw Error('Workflow JavaScript returned with unawaited work.');
          }
          if (state.type === 'rejected') execute(() => reject(child, 'Workflow dependency failed.', budgetFailure(realm, state.error)));
          else execute(() => resolve(child, readResult(realm.context, state.value)));
        } finally {
          if (state.type === 'rejected') state.error.dispose();
          else state.value.dispose();
        }
        children.delete(child);
        activeChildren.delete(child);
        child.promise.dispose();
        releaseRealm(realm);
        return true;
      }
      return false;
    };

    for (;;) {
      boundary();
      if (fault) throw fault;
      checkSharedMemory();
      if (pendingProgress.length) await publishProgress();
      boundary();
      const state = root.context.getPromiseState(root.result);
      if (state.type === 'rejected') {
        try {
          boundary();
          throw budgetFailure(root, state.error) ?? Error('Workflow JavaScript rejected or returned invalid JSON data.');
        } finally { state.error.dispose(); }
      }
      if (state.type === 'fulfilled') {
        try {
          if (effects.size || children.size || runtime.hasPendingJob()) throw Error('Workflow JavaScript returned with unawaited work.');
          return JSON.parse(readResult(root.context, state.value)) as WorkflowJson;
        } finally { state.value.dispose(); }
      }
      // Let the program finish any runnable continuations before starting an
      // effect. A script may already have returned with the effect unawaited.
      if (runtime.hasPendingJob()) {
        const jobs = execute(() => runtime.executePendingJobs(1));
        if (jobs.error) {
          jobs.error.dispose();
          boundary();
          throw Error('Workflow JavaScript could not execute its pending job.');
        }
        await yieldToHost();
        continue;
      }
      if (settleChild()) continue;
      const child = childQueue.shift();
      if (child) {
        startChild(child);
        continue;
      }
      while (queue.length && tasks.size < concurrency) dispatch(queue.shift()!);
      if (!tasks.size) throw Error('Workflow JavaScript is waiting for a promise with no pending work.');
      await new Promise<void>(resolve => { wake = resolve; });
      wake = () => {};
    }
  } finally {
    closed = true;
    controller.abort(Error('Workflow JavaScript run ended.'));
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
    for (const effect of effects) effect.promise.dispose();
    for (const child of children) child.promise.dispose();
    try { for (const realm of realms.values()) releaseRealm(realm); }
    finally { ownedRuntime?.dispose(); }
  }
}
