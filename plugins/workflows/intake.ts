import { resolveNestedWorkflows } from './nested.js';
import { workflowDefaults, workflowStageSnapshot, type WorkflowPlan, type WorkflowStagePlan } from './plan.js';
import { compileWorkflowScript } from './script.js';
import type { WorkflowStartInput } from './engine.js';
import {
  workflowJavaScriptDependenciesSchema, workflowJavaScriptDependencyRequestsSchema, type WorkflowJavaScriptDependency,
  type WorkflowJavaScriptDependencyRequest, workflowTotalTokenBudgetSchema,
  workflowJavaScriptTemplateNameSchema, workflowJavaScriptTemplateScopeSchema,
  matchesWorkflowJavaScriptTemplateScope, type WorkflowJavaScriptTemplateScope,
} from '@agent-compositor/events';
import { z } from 'zod';
import { validateWorkflowJavaScriptSource, workflowJavaScriptArgs } from './js-workflow.js';

export function hasNestedWorkflows(stages: unknown): stages is WorkflowStagePlan[] {
  return Array.isArray(stages) && stages.some(stage => stage?.workflow !== undefined);
}

export type WorkflowToolStartInput = Partial<WorkflowStartInput> & {
  action?: string;
  script?: unknown;
  args?: unknown;
  language?: unknown;
  code?: unknown;
  name?: unknown;
  scope?: unknown;
  scriptPath?: unknown;
  sourceKind?: unknown;
  resumeRevision?: unknown;
  dependencies?: unknown;
};

export function namedJavaScriptSourceIssue(input: WorkflowToolStartInput): 'named_source_required' | 'named_dependency_required' | undefined {
  const { name, code, scriptPath, sourceKind, resumeFromRunId, resumeRevision, dependencies } = input;
  if (typeof name !== 'string' || code !== undefined || scriptPath !== undefined || sourceKind !== undefined ||
      resumeFromRunId !== undefined || resumeRevision !== undefined) {
    return 'named_source_required';
  }
  if (Array.isArray(dependencies) && dependencies.some(item => item && typeof item === 'object' && 'scriptPath' in item)) {
    return 'named_dependency_required';
  }
}

export function enforceNamedJavaScriptSource(input: WorkflowToolStartInput): void {
  switch (namedJavaScriptSourceIssue(input)) {
    case 'named_source_required':
      throw Error('This project starts JavaScript workflows by saved name only. Discover names with workflow_run templates.');
    case 'named_dependency_required':
      throw Error('This project selects JavaScript workflow dependencies by saved name only.');
  }
}

const javaScriptStart = z.strictObject({
  action: z.literal('start'),
  language: z.literal('javascript'),
  code: z.string().min(1).max(64000).optional(),
  name: workflowJavaScriptTemplateNameSchema.optional(),
  scope: workflowJavaScriptTemplateScopeSchema.optional(),
  scriptPath: z.string().min(1).max(4096).optional(),
  sourceKind: z.enum(['named', 'file']).optional(),
  sourceName: workflowJavaScriptTemplateNameSchema.optional(),
  resumeFromRunId: z.uuid().optional(),
  resumeRevision: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  args: z.unknown().optional(),
  title: z.string().max(120).optional(),
  completion: z.enum(['wake', 'notify', 'none']).optional(),
  maxTokensTotal: workflowTotalTokenBudgetSchema.optional(),
});

function javaScriptStartRequest<Dependency>(input: WorkflowToolStartInput | undefined, dependencies: z.ZodType<Dependency>) {
  if (!input || [input.language, input.code, input.name, input.scope, input.scriptPath, input.sourceKind, input.resumeRevision, input.dependencies]
    .every(value => value === undefined)) return;
  const { dependencies: declared, ...root } = input;
  const parsed = javaScriptStart.safeParse(root);
  if (!parsed.success) {
    throw Error('Use action "start", language "javascript", and one source: code, name, or scriptPath.');
  }
  const { code, name, scope, scriptPath, sourceKind, args, resumeFromRunId, resumeRevision } = parsed.data;
  if ([code, name, scriptPath].filter(value => value !== undefined).length !== 1 ||
      (scope && (!name || !matchesWorkflowJavaScriptTemplateScope({ name, scope }))) || (sourceKind && !code)) {
    throw Error('Supply one JavaScript workflow source. Scope is available with name.');
  }
  if (resumeRevision !== undefined && resumeFromRunId === undefined) throw Error('Specify a source workflow run ID for revision.');
  return { ...parsed.data, ...(args === undefined ? {} : { args: workflowJavaScriptArgs(args) }),
    ...(declared === undefined ? {} : { dependencies: dependencies.parse(declared) }) };
}

export function javaScriptStartArguments(input: WorkflowToolStartInput | undefined) {
  const javascript = javaScriptStartRequest(input, workflowJavaScriptDependenciesSchema);
  if (!javascript) return;
  if (javascript.code === undefined) throw Error('Prepare the JavaScript workflow source before approval.');
  if (javascript.resumeFromRunId && !javascript.resumeRevision) throw Error('Review the source run before starting a JavaScript workflow revision.');
  return { ...javascript, code: javascript.code };
}

export interface WorkflowSourceReader {
  readNamed?(name: string, scope?: WorkflowJavaScriptTemplateScope): Promise<string | undefined>;
  resolvePlugin?(name: string): Promise<{ canonicalName: string; code: string } | undefined>;
  readPath?(path: string): Promise<string>;
  readResumeRevision?(id: string): Promise<string>;
}

async function resolveJavaScriptDependencies(
  references: readonly WorkflowJavaScriptDependencyRequest[], signal: AbortSignal, source?: WorkflowSourceReader,
): Promise<WorkflowJavaScriptDependency[]> {
  const resolved: WorkflowJavaScriptDependency[] = [];
  for (const selector of references) {
    signal.throwIfAborted();
    let code: string | undefined;
    if ('name' in selector) {
      if (selector.name.includes(':') && source?.resolvePlugin) {
        const snapshot = await source.resolvePlugin(selector.name);
        signal.throwIfAborted();
        if (snapshot) {
          resolved.push({ ...selector, ...snapshot });
          continue;
        }
      }
      if (!source?.readNamed) throw Error('Named JavaScript workflow storage is unavailable.');
      code = await source.readNamed(selector.name, selector.scope);
      if (code === undefined) throw Error(`JavaScript workflow dependency does not exist: ${selector.name}.`);
    } else {
      if (!source?.readPath) throw Error('Reading a workspace JavaScript workflow is unavailable.');
      code = await source.readPath(selector.scriptPath);
      if (code === undefined) throw Error('The workspace JavaScript workflow dependency is unavailable.');
    }
    signal.throwIfAborted();
    resolved.push({ ...selector, code });
  }
  const snapshot = workflowJavaScriptDependenciesSchema.parse(resolved);
  for (const { code } of snapshot) {
    validateWorkflowJavaScriptSource(code);
    signal.throwIfAborted();
  }
  return snapshot;
}

const foregroundJavaScriptRequest = z.strictObject({
  language: z.literal('javascript'),
  code: z.string().min(1).max(64_000).optional(),
  name: workflowJavaScriptTemplateNameSchema.optional(),
  scope: workflowJavaScriptTemplateScopeSchema.optional(),
  scriptPath: z.string().min(1).max(4096).optional(),
  args: z.unknown().optional(),
  replayKey: z.string().min(1).max(128).optional(),
  dependencies: workflowJavaScriptDependencyRequestsSchema.optional(),
});

async function readJavaScriptSource(
  {code, name, scope, scriptPath}: {code?: string; name?: string; scope?: WorkflowJavaScriptTemplateScope; scriptPath?: string},
  source?: WorkflowSourceReader,
): Promise<string> {
  if (code !== undefined) return code;
  if (name !== undefined) {
    if (!source?.readNamed) throw Error('Named JavaScript workflow storage is unavailable.');
    const reviewed = await source.readNamed(name, scope);
    if (reviewed === undefined) throw Error(`JavaScript workflow does not exist: ${name}.`);
    return reviewed;
  }
  if (scriptPath !== undefined && source?.readPath) return source.readPath(scriptPath);
  throw Error('Reading a workspace JavaScript workflow is unavailable.');
}

export async function prepareForegroundWorkflowReview(input: unknown, signal: AbortSignal, source?: WorkflowSourceReader) {
  if (!input || typeof input !== 'object') return;
  const raw = input as Record<string, unknown>;
  if ([raw.dependencies, raw.name, raw.scope, raw.scriptPath].every(value => value === undefined)) return;
  signal.throwIfAborted();
  const { dependencies, ...root } = foregroundJavaScriptRequest.parse(input);
  const {code, name, scriptPath, scope} = root;
  if ([code, name, scriptPath].filter(value => value !== undefined).length !== 1 ||
      (scope && (!name || !matchesWorkflowJavaScriptTemplateScope({name, scope})))) {
    throw Error('Supply one JavaScript workflow source. Scope is available with name.');
  }
  const reviewed = await readJavaScriptSource(root, source);
  signal.throwIfAborted();
  validateWorkflowJavaScriptSource(reviewed);
  signal.throwIfAborted();
  const args = root.args === undefined ? undefined : workflowJavaScriptArgs(root.args);
  return { ...root, code: reviewed, ...(args === undefined ? {} : { args }),
    ...(dependencies === undefined ? {} : {dependencies: await resolveJavaScriptDependencies(dependencies, signal, source)}) };
}

export function foregroundWorkflowDependencies(input: { language?: unknown; dependencies?: unknown }) {
  if (input.dependencies === undefined) return;
  if (input.language !== 'javascript') throw Error('Workflow dependencies require JavaScript.');
  return workflowJavaScriptDependenciesSchema.parse(input.dependencies);
}

/** The tool pipeline reviews and executes the same flattened graph. */
export async function prepareWorkflowReview(
  input: WorkflowToolStartInput,
  settings: () => Promise<Partial<WorkflowStartInput> | undefined>,
  readTemplate: ((name: string) => Promise<WorkflowPlan | undefined>) | undefined,
  signal: AbortSignal,
  source?: WorkflowSourceReader,
) {
  const javascript = javaScriptStartRequest(input, workflowJavaScriptDependencyRequestsSchema);
  if (javascript) {
    signal.throwIfAborted();
    const { name, scope, scriptPath, title, code, dependencies, resumeRevision: _previousRevision, ...start } = javascript;
    const reviewed = await readJavaScriptSource({code, name, scope, scriptPath}, source);
    signal.throwIfAborted();
    const metadata = validateWorkflowJavaScriptSource(reviewed);
    signal.throwIfAborted();
    let resumeRevision: string | undefined;
    if (start.resumeFromRunId) {
      if (!source?.readResumeRevision) throw Error('Reviewing the JavaScript source run is unavailable.');
      resumeRevision = await source.readResumeRevision(start.resumeFromRunId);
      signal.throwIfAborted();
    }
    const configuredBudget = start.maxTokensTotal === undefined ? (await settings())?.maxTokensTotal : undefined;
    const maxTokensTotal = workflowTotalTokenBudgetSchema.optional().parse(start.maxTokensTotal ?? configuredBudget);
    signal.throwIfAborted();
    if (code !== undefined && !metadata && resumeRevision === undefined && dependencies === undefined && configuredBudget === undefined) return;
    const sourceKind = code === undefined ? (name === undefined ? 'file' as const : 'named' as const) : start.sourceKind;
    return { ...start, code: reviewed, ...(sourceKind ? { sourceKind } : {}),
      ...(name?.includes(':') ? { sourceName: name } : {}),
      title: title ?? metadata?.title ?? metadata?.name ?? name?.slice(0, 120),
      ...(maxTokensTotal === undefined ? {} : { maxTokensTotal }),
      ...(dependencies === undefined ? {} : { dependencies: await resolveJavaScriptDependencies(dependencies, signal, source) }),
      ...(resumeRevision ? { resumeRevision } : {}) };
  }
  if (input.args !== undefined && (input.action !== 'start' || input.script === undefined)) {
    throw Error('Workflow args require a script for a start action');
  }
  if (input.action !== 'start') return;
  if (input.script !== undefined && input.stages !== undefined) throw Error('Supply script without stages when starting a workflow');
  const scriptOptions = input.args === undefined ? undefined : { ...await settings(), ...input };
  const maxStages = scriptOptions ? scriptOptions.maxStages ?? workflowDefaults.maxStages : input.maxStages;
  const stages = input.script === undefined ? input.stages : compileWorkflowScript(input.script, maxStages, input.args);
  if (!stages || (input.args === undefined && !hasNestedWorkflows(stages))) return;

  const options = scriptOptions ?? { ...await settings(), ...input };
  const prepared = await prepareNestedWorkflow({
    action: 'start' as const, stages,
    title: (options.title ?? workflowDefaults.title).slice(0, 120),
    concurrency: options.concurrency ?? workflowDefaults.concurrency,
    maxStages: options.maxStages ?? workflowDefaults.maxStages,
    maxTokensPerStage: options.maxTokensPerStage ?? workflowDefaults.maxTokensPerStage,
    maxTokensTotal: options.maxTokensTotal ?? workflowDefaults.maxTokensTotal,
    stageTimeoutMs: options.stageTimeoutMs ?? workflowDefaults.stageTimeoutMs,
    completion: options.completion ?? workflowDefaults.completion,
    resumeFromRunId: input.resumeFromRunId,
  }, readTemplate, signal);
  prepared.stages = workflowStageSnapshot(prepared.stages);
  return prepared;
}

export async function prepareNestedWorkflow<T extends WorkflowPlan>(
  input: T,
  readTemplate: ((name: string) => Promise<WorkflowPlan | undefined>) | undefined,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  if (!hasNestedWorkflows(input.stages)) return input;
  if (!readTemplate) throw Error('Named workflow templates are unavailable');
  const stages = await resolveNestedWorkflows(input.stages, readTemplate, { maxStages: input.maxStages, signal });
  signal?.throwIfAborted();
  return { ...input, stages };
}
