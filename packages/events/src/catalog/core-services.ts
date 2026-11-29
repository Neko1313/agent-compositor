import { z } from "zod";
import { defineEvent } from "../define.js";

const denyValue = [
  {
    kind: "deny",
    summary: "refuse the call",
    schema: z.object({ deny: z.string() }),
  },
  {
    kind: "value",
    summary: "answer without executing",
    schema: z.object({ value: z.unknown().optional() }),
  },
];
export const serviceWorkspaceReadSnapshot = defineEvent({
  name: 'service.workspace.readSnapshot', since: '0.31.0', version: 1,
  summary: 'Read a bounded UTF-8 snapshot of a workspace file already allowed by read policy. Returns the snapshot privately to the calling extension.',
  input: z.object({ path: z.string().min(1).max(4096), maxBytes: z.number().int().min(1).max(256 * 1024) }),
  responses: [denyValue[0], { kind: 'value', summary: 'The verified UTF-8 text', schema: z.object({ value: z.string() }) }],
  frozen: true,
});
export const servicePermissionInvalidate = defineEvent({
  name:'service.permission.invalidate',since:'0.30.0',version:1,
  summary:'Discard turn-local refusal memory after an explicit review-policy change. Does not grant permission or cancel active approvals.',
  input:z.object({}),responses:[{kind:'value',summary:'Refusal memory discarded',schema:z.object({value:z.boolean()})}],frozen:true,
});
export const servicePermissionReview = defineEvent({
  name: "service.permission.review",
  since: "0.8.0",
  version: 1,
  summary:
    "Optional risk review only after permissions require approval. A reviewer may allow this exact call or return to manual approval; explicit denies cannot be overridden.",
  input: z.object({
    tool: z.string(),
    callId: z.string(),
    input: z.unknown().optional(),
    descriptor: z.unknown().optional(),
    description:z.string().optional(),
    parameters:z.unknown().optional(),
    context:z.unknown().optional(),
  }),
  responses: denyValue,
  frozen: true,
});
export const serviceContextControl = defineEvent({
  name: "service.context.control",
  since: "0.8.0",
  version: 1,
  summary:
    "Snapshot or restore conversation context. Restore is restricted to interactive controls outside model execution.",
  input: z.object({
    action: z.enum(["snapshot", "restore"]),
    beforeTurn: z.boolean().optional(),
    messages: z.array(z.unknown()).optional(),
  }),
  responses: denyValue,
  frozen: true,
});
export const modelUsage = defineEvent({
  name: "model.usage",
  since: "0.8.0",
  version: 1,
  summary:
    "Per-request usage including auxiliary calls. Provider counts are preferred; estimated=true explicitly marks a fallback used for budgeting.",
  input: z.object({
    operationId: z.string().optional(),
    model: z.string().optional(),
    profile: z.string().optional(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    cachedInputTokens: z.number().optional(),
    cacheWriteInputTokens: z.number().optional(),
    estimated: z.boolean().optional(),
  }),
  responses: [],
  frozen: true,
});
export const serviceUsageQuota = defineEvent({
  name: "service.usage.quota",
  since: "0.8.0",
  version: 1,
  summary:
    "Read optional provider-reported account quota; unavailable is explicit, not estimated.",
  input: z.object({}),
  responses: denyValue,
  frozen: true,
});
export const contextRestored = defineEvent({
  name: "context.restored",
  since: "0.8.0",
  version: 1,
  summary:
    "Conversation restored from a checkpoint; resets replay and renderer transcript.",
  input: z.object({ messages: z.array(z.unknown()) }),
  responses: [],
  frozen: true,
});
export const serviceCheckpointControl = defineEvent({
  name: "service.checkpoint.control",
  since: "0.8.0",
  version: 1,
  summary:
    "List, inspect and restore turn checkpoints through a replaceable provider.",
  input: z.object({
    action: z.enum(["list", "restore", "diff"]),
    id: z.string().optional(),
    mode: z.enum(["code", "conversation", "both"]).optional(),
    paths: z.array(z.string()).max(1000).optional(),
  }),
  responses: denyValue,
  frozen: true,
});
export const serviceAgentControl = defineEvent({
  name: "service.agent.control",
  since: "0.8.0",
  version: 1,
  summary:
    "Manage independent persisted agents and optional Git worktrees; messages run asynchronously with separate budgets.",
  input: z.object({
    action: z.enum(["list", "create", "send", "stop", "archive", "merge"]),
    cwd: z.string().min(1).optional(),
    id: z.string().optional(),
    name: z.string().max(100).optional(),
    prompt: z.string().max(100000).optional(),
    worktree: z.boolean().optional(),
    maxSteps: z.number().int().min(1).max(100).optional(),
    maxTokens: z.number().int().min(100).max(1000000).optional(),
  }),
  responses: denyValue,
  frozen: true,
});

export const serviceSandboxRun = defineEvent({
  name: "service.sandbox.run",
  since: "0.8.0",
  version: 1,
  summary:
    "Replaceable isolated code execution. Host-supplied functions are process-local callbacks receiving (args, AbortSignal); never inferred from generated code.",
  input: z.object({
    language: z.string(),
    code: z.string().max(100000),
    inputs: z.record(z.string(), z.unknown()).optional(),
    functions: z.record(z.string(), z.unknown()).optional(),
    timeoutMs: z.number().int().min(100).max(300000).optional(),
    memoryBytes: z.number().int().min(1000000).max(128000000).optional(),
  }),
  responses: denyValue,
  frozen: true,
});

const workflowDependencyName = z.string().regex(/^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9][a-z0-9-]{0,63}$/);
const pluginWorkflowName = z.string().max(193).regex(/^(?:@[a-z0-9-][a-z0-9-._]*\/)?[a-z0-9-][a-z0-9-._]*:[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);
export const readableWorkflowPhase = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 64 && value === value.trim() &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
export const workflowJavaScriptTemplateNameSchema = z.union([workflowDependencyName, pluginWorkflowName]);
export const workflowJavaScriptTemplateScopeSchema = z.enum(['project', 'user', 'plugin']);
export type WorkflowJavaScriptTemplateScope = z.infer<typeof workflowJavaScriptTemplateScopeSchema>;
export function matchesWorkflowJavaScriptTemplateScope({ name, scope }: { name: string; scope?: WorkflowJavaScriptTemplateScope }) {
  return scope === undefined || (scope === 'plugin') === name.includes(':');
}
const workflowDependencyPath = z.string().min(1).max(4096).refine(path =>
  path.trim().length > 0 && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(path));
const namedWorkflowDependency = z.strictObject({ name: workflowJavaScriptTemplateNameSchema, scope: workflowJavaScriptTemplateScopeSchema.optional() })
  .refine(matchesWorkflowJavaScriptTemplateScope);
const fileWorkflowDependency = z.strictObject({ scriptPath: workflowDependencyPath });
const workflowDependencyCode = z.string().min(1).max(64000).refine(code => code.trim().length > 0);
export const resolvedPluginWorkflowSchema = z.strictObject({ canonicalName: pluginWorkflowName, code: workflowDependencyCode });
const sameWorkflowPlugin = (name: string, canonicalName: string) =>
  name.includes(':') && name.split(':', 1)[0] === canonicalName.split(':', 1)[0];
const distinctWorkflowDependencies = (entries: readonly ({ name: string } | { scriptPath: string })[]) => {
  const selectors = entries.map(entry => 'name' in entry ? `name:${entry.name}` : `file:${entry.scriptPath}`);
  return new Set(selectors).size === selectors.length;
};

export const workflowJavaScriptDependencyRequestsSchema = z.array(z.union([namedWorkflowDependency, fileWorkflowDependency]))
  .max(8).refine(distinctWorkflowDependencies, 'JavaScript workflow dependencies must have distinct selectors.');
export const workflowJavaScriptDependenciesSchema = z.array(z.union([
  namedWorkflowDependency.safeExtend({ code: workflowDependencyCode, canonicalName: pluginWorkflowName.optional() })
    .refine(dependency => !dependency.canonicalName || sameWorkflowPlugin(dependency.name, dependency.canonicalName)),
  fileWorkflowDependency.extend({ code: workflowDependencyCode }),
])).max(8).refine(distinctWorkflowDependencies, 'JavaScript workflow dependencies must have distinct selectors.')
  .refine(entries => distinctWorkflowDependencies(entries.map(entry => 'name' in entry
    ? { name: entry.canonicalName ?? entry.name } : entry)), 'Each plugin workflow dependency must be declared once.')
  .refine(entries => Buffer.byteLength(JSON.stringify(entries)) <= 128 * 1024, 'JavaScript workflow dependency sources exceed 128 KiB.');
export type WorkflowJavaScriptDependencyRequest = z.infer<typeof workflowJavaScriptDependencyRequestsSchema>[number];
export type WorkflowJavaScriptDependency = z.infer<typeof workflowJavaScriptDependenciesSchema>[number];
export const workflowTotalTokenBudgetSchema = z.number().int().min(100).max(10_000_000);

const workflowTurnAllowanceSchema = z.strictObject({
  total: workflowTotalTokenBudgetSchema,
  remaining: z.number().int().nonnegative(),
  reserved: z.number().int().nonnegative(),
  spent: z.number().int().nonnegative(),
}).refine(({ total, remaining, reserved, spent }) => total === remaining + reserved + spent);
export const workflowTurnAllowanceResultSchema = z.strictObject({ allowance: z.union([z.null(), workflowTurnAllowanceSchema]) });
export const serviceWorkflowTurnAllowance = defineEvent({
  name: 'service.workflow.turnAllowance', since: '0.34.0', version: 1,
  summary: 'Read the current model turn’s allowance for new background workflows.',
  input: z.strictObject({ turnId: z.string().min(1).max(128) }),
  responses: [denyValue[0], { kind: 'value', summary: 'Remaining allowance and charge totals, or null outside a budgeted turn',
    schema: z.object({ value: workflowTurnAllowanceResultSchema }) }],
  frozen: true,
});

export const workflowJavaScriptTemplateQuerySchema = z.strictObject({
  scope: workflowJavaScriptTemplateScopeSchema.optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export type WorkflowJavaScriptTemplateQuery = z.infer<typeof workflowJavaScriptTemplateQuerySchema>;
const workflowJavaScriptTemplateCatalogSchema = z.strictObject({
  templates: z.array(z.strictObject({
    name: workflowJavaScriptTemplateNameSchema,
    scope: workflowJavaScriptTemplateScopeSchema,
    title: z.string().min(1).max(120).optional(),
    description: z.string().min(1).max(300).optional(),
    whenToUse: z.string().min(1).max(300).optional(),
  })).max(50),
  nextOffset: z.number().int().positive().optional(),
});
export type WorkflowJavaScriptTemplateCatalog = z.infer<typeof workflowJavaScriptTemplateCatalogSchema>;

export const serviceWorkflowJavaScriptTemplates = defineEvent({
  name: 'service.workflow.javascript.templates', since: '0.34.0', version: 1,
  summary: 'Discover saved JavaScript workflows by scoped name and bounded descriptive metadata.',
  input: workflowJavaScriptTemplateQuerySchema,
  responses: [denyValue[0], { kind: 'value', summary: 'A page of template selectors and descriptions',
    schema: z.object({ value: workflowJavaScriptTemplateCatalogSchema }) }],
  frozen: true,
});

export const serviceWorkflowPluginTemplates = defineEvent({
  name: 'service.workflow.pluginTemplates', since: '0.34.0', version: 1,
  summary: 'Read the names or data-only workflow source snapshots of active plugin packages for the workflow module.',
  input: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('list') }),
    z.strictObject({ action: z.literal('read'), name: pluginWorkflowName }),
    z.strictObject({ action: z.literal('resolve'), name: pluginWorkflowName }),
  ]),
  responses: denyValue, frozen: true,
});

export const workflowJavaScriptTemplateActionSchema = z.strictObject({
  type: z.literal('workflow.startTemplate'),
  name: workflowJavaScriptTemplateNameSchema,
  scope: workflowJavaScriptTemplateScopeSchema,
  args: z.json().refine(args => Buffer.byteLength(JSON.stringify(args)) <= 256 * 1024).optional(),
  dependencies: workflowJavaScriptDependencyRequestsSchema.optional(),
  resumeFromRunId: z.uuid().optional(),
  maxTokensTotal: workflowTotalTokenBudgetSchema.optional(),
}).refine(matchesWorkflowJavaScriptTemplateScope);

export const serviceWorkflowJavaScriptRun = defineEvent({
  name: "service.workflow.javascript.run",
  since: "0.19.0",
  version: 1,
  summary:
    "Execute an isolated JavaScript workflow with JSON arguments and process-local agent and progress callbacks. The host supplies and authorizes every effect.",
  input: z.object({
    code: z.string().min(1).max(64000),
    args: z.unknown().optional(),
    dependencies: workflowJavaScriptDependenciesSchema.optional(),
    agent: z.unknown(),
    phase: z.unknown().optional(),
    log: z.unknown().optional(),
    progress: z.unknown().optional(),
    budget: z.object({ total: workflowTotalTokenBudgetSchema, spent: z.unknown() }).optional(),
    maxAgents: z.number().int().min(1).max(500).optional(),
    concurrency: z.number().int().min(1).max(8).optional(),
    timeoutMs: z.number().int().min(100).max(300000).optional(),
  }),
  responses: denyValue,
  frozen: true,
});

export const serviceWorkflowJavaScriptStart = defineEvent({
  name: 'service.workflow.javascript.start',
  since: '0.27.0',
  version: 1,
  summary: 'Admit an approved JavaScript workflow or reviewed revision to the persistent background run registry and return the run ID. service.workflow.run manages its lifecycle.',
  input: z.object({
    code: z.string().min(1).max(64000),
    args: z.unknown().optional(),
    dependencies: workflowJavaScriptDependenciesSchema.optional(),
    title: z.string().max(120).optional(),
    completion: z.enum(['wake', 'notify', 'none']).optional(),
    maxTokensTotal: workflowTotalTokenBudgetSchema.optional(),
    resumeFromRunId: z.uuid().optional(),
    resumeRevision: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  }),
  responses: denyValue,
  frozen: true,
});

export const serviceProjectQuery = defineEvent({
  name: "service.project.query",
  since: "0.8.0",
  version: 1,
  summary:
    "Replaceable project navigation provider: files, text, symbols, definitions and graph relations. Symbolic results include resolution metadata.",
  input: z.object({
    cwd: z.string(),
    action: z.enum([
      "glob",
      "grep",
      "symbols",
      "definition",
      "references",
      "callers",
      "callees",
      "dependencies",
      "status",
      "outline",
      "read_symbol",
      "impact",
    ]),
    pattern: z.string().max(1000).default(""),
    path: z.string().optional(),
    regex: z.boolean().optional(),
    offset:z.number().int().min(0).max(100000).optional(),
    cursor:z.string().max(1500).optional(),
    maxTokens:z.number().int().min(256).max(16000).optional(),
    detail:z.enum(["compact","raw"]).optional(),
    kinds:z.array(z.string()).max(30).optional(),
    depth:z.number().int().min(1).max(4).optional(),
    refresh: z.boolean().optional(),
    limit: z.number().int().min(1).max(1000).optional(),
  }),
  responses: denyValue,
  frozen: true,
});

export const serviceModelStream = defineEvent({
  name: "service.model.stream",
  since: "0.8.0",
  version: 1,
  summary:
    "Shared streaming provider gateway for agent turns, compaction and plugin model calls. Return an AsyncIterable of provider events.",
  input: z.object({ plugin: z.string().optional(), request: z.unknown().optional() }),
  responses: denyValue,
  frozen: true,
});
export const contextPrepared = defineEvent({
  name: "context.prepared",
  since: "0.8.0",
  version: 1,
  summary:
    "Final user content after project context and explicit file references have been expanded.",
  input: z.object({
    text: z.string(),
    images: z
      .array(z.object({ mimeType: z.string(), data: z.string() }))
      .optional(),
  }),
  responses: [],
  frozen: true,
});
export const assistantMetadata = defineEvent({
  name: "assistant.metadata",
  since: "0.8.0",
  version: 1,
  summary:
    "Provider reasoning continuation metadata for faithful session replay.",
  input: z.object({ turnId: z.string(), metadata: z.record(z.string(), z.unknown()) }),
  responses: [],
  frozen: true,
});
export const serviceSessionControl = defineEvent({
  name: "service.session.control",
  since: "0.8.0",
  version: 1,
  summary:
    "List, search, name, fork, archive or resume local sessions. Resume requires an interactive host.",
  input: z.object({
    action: z.enum([
      "list",
      "rename",
      "fork",
      "archive",
      "unarchive",
      "resume",
    ]),
    id: z.string().optional(),
    name: z.string().max(200).optional(),
    search: z.string().optional(),
    includeArchived: z.boolean().optional(),
    signal:z.unknown().optional(),
  }),
  responses: denyValue,
  frozen: true,
});
export const serviceSessionStore = defineEvent({
  ...serviceSessionControl,
  name: "service.session.store",
  summary:
    "Local session storage operations used by interactive session hosts.",
});

/**
 * Core-tool service events. The builtin tools (exec/read/write/edit) emit
 * these through the same chain as the plugin-facing $ API — core operations
 * are interceptable with { deny } / { value } exactly like plugin calls.
 * Shapes are richer than the $ API (cwd, ranges, replaceAll) because these
 * serve the model-facing tools, not the confined plugin surface.
 */
export const serviceShellExec = defineEvent({
  name: "service.shell.exec",
  since: "0.5.0",
  version: 1,
  summary:
    "Core exec tool: run a shell command (session cwd, timeout, env). With background: true it returns immediately with a shell id and keeps running.",
  input: z.object({
    command: z.string(),
    cwd: z.string(),
    timeoutMs: z.number().int().positive(),
    env: z.record(z.string(), z.string()).optional(),
    background: z.boolean().optional(),
  }),
  responses: denyValue,
  frozen: true,
});

export const serviceShellExecOutput = defineEvent({
  name: "service.shell.execOutput",
  since: "0.5.0",
  version: 1,
  summary: "Read a backgrounded shell's buffered output (BashOutput analog).",
  input: z.object({ id: z.string() }),
  responses: denyValue,
  frozen: true,
});

export const serviceShellExecKill = defineEvent({
  name: "service.shell.execKill",
  since: "0.5.0",
  version: 1,
  summary: "Terminate a backgrounded shell by id (KillShell analog).",
  input: z.object({ id: z.string() }),
  responses: denyValue,
  frozen: true,
});

export const subagentReasoningEffortSchema = z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_-]{0,31}$/);
export const subagentDisallowedToolsSchema = z.array(z.string().min(1).max(128).refine(name =>
  name === name.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name), 'Tool names must be readable')).max(64);

export const subagentTypeNameSchema = z.string().min(1).max(256)
  .regex(/^(?:(?:@[a-z0-9-][a-z0-9-._]*\/)?[a-z0-9-][a-z0-9-._]*:(?:[a-z0-9_-][a-z0-9_.-]*:)*)?(?!(?:constructor|prototype)$)(?=[a-z0-9-]{1,64}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
export const subagentTypeRevisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
const subagentProfileSchema = z.string().trim().min(1).max(128).refine(value => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value));
const subagentTokenLimitSchema = z.number().int().positive().max(1000000);
const subagentStepLimitSchema = z.number().int().positive().max(128);

export const subagentDefinitionSchema = z.strictObject({
  description: z.string().trim().min(1).max(240).refine(value => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)).optional(),
  instructions: z.string().trim().min(1).max(16000),
  enabled: z.boolean().optional(),
  profile: subagentProfileSchema.optional(),
  reasoningEffort: subagentReasoningEffortSchema.optional(),
  allowedTools: subagentDisallowedToolsSchema.optional(),
  disallowedTools: subagentDisallowedToolsSchema.optional(),
  maxTokens: subagentTokenLimitSchema.optional(),
  maxSteps: subagentStepLimitSchema.optional(),
  isolation: z.literal('worktree').optional(),
  background: z.boolean().optional(),
  omitClaudeMd: z.boolean().optional(),
  skills: z.array(z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/)).max(32).optional(),
  memory: z.enum(['user', 'project', 'local']).optional(),
  autoCompactWindow: z.number().int().min(256).max(1_000_000).optional(),
  permissionMode: z.enum(['default', 'dontAsk']).optional(),
});
export const subagentTypesSchema = z.record(subagentTypeNameSchema, subagentDefinitionSchema)
  .refine(types => Object.keys(types).length <= 64, 'At most 64 subagent types can be configured');
export type SubagentDefinition = z.infer<typeof subagentDefinitionSchema>;

export const serviceAgentType = defineEvent({
  name: 'service.agent.type', since: '0.33.0', version: 1,
  summary: 'Read the current revision, model defaults, isolation and effective task background default for an enabled subagent type. Instructions and tool policy are private to Core.',
  input: z.object({ agentType: subagentTypeNameSchema }),
  responses: [denyValue[0], { kind: 'value', summary: 'Current name, revision and applicable defaults', schema: z.object({ value: z.object({
    agentType: subagentTypeNameSchema, revision: subagentTypeRevisionSchema,
    profile: subagentProfileSchema.optional(), reasoningEffort: subagentReasoningEffortSchema.optional(),
    isolation: z.literal('worktree').optional(),
    background: z.literal(true).optional(),
  }) }) }],
  frozen: true,
});

export const subagentProgressToolNameSchema = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,127}$/);
const subagentProgressCount = z.number().int().nonnegative();

/** Metadata emitted to an in-process worker progress observer. */
export const subagentProgressSchema = z.strictObject({
  tokens: subagentProgressCount,
  toolCalls: subagentProgressCount,
  currentTool: subagentProgressToolNameSchema.optional(),
  lastTool: z.strictObject({ name: subagentProgressToolNameSchema, ok: z.boolean() }).optional(),
});
export type SubagentProgress = z.infer<typeof subagentProgressSchema>;

export const subagentActivitySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('model'), step: z.number().int().positive() }),
  z.strictObject({ kind: z.literal('tool'), tool: subagentProgressToolNameSchema,
    state: z.enum(['started', 'completed', 'failed', 'denied']) }),
  z.strictObject({ kind: z.literal('input'), request: z.enum(['approval', 'question']),
    state: z.enum(['waiting', 'settled']) }),
]);
export type SubagentActivity = z.infer<typeof subagentActivitySchema>;

export const workflowWorkerAttemptLimit = 4;
export const workflowWorkerActivityLimit = 32;
const workflowWorkerAttemptSchema = z.strictObject({
  attempt: z.number().int().positive(),
  status: z.enum(['running', 'completed', 'failed', 'stopped', 'retried', 'skipped']),
  events: z.array(subagentActivitySchema).max(workflowWorkerActivityLimit),
  dropped: z.number().int().nonnegative(),
});
export const workflowWorkerAttemptsSchema = z.array(workflowWorkerAttemptSchema).max(workflowWorkerAttemptLimit)
  .refine(entries => entries.every((entry, i) => (!i || entry.attempt > entries[i - 1]!.attempt) &&
    (entry.status !== 'running' || i === entries.length - 1)), 'Worker attempts must be ordered and only the latest can be running.');
export type WorkflowWorkerAttempt = z.infer<typeof workflowWorkerAttemptSchema>;

const readableWorktreeText = (value: string) => value === value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
/** Status of the host-owned working directory. It carries no cleanup authority. */
export const subagentWorktreeSchema = z.strictObject({
  cwd: z.string().max(4096).regex(/^(?:\/|[A-Za-z]:[\\/]|\\\\)/).refine(readableWorktreeText),
  branch: z.string().min(1).max(255).refine(readableWorktreeText),
  status: z.enum(['active', 'removed', 'retained']),
});
export type SubagentWorktree = z.infer<typeof subagentWorktreeSchema>;

export const serviceAgentSpawn = defineEvent({
  name: "service.agent.spawn",
  since: "0.5.0",
  version: 1,
  summary:
    "Spawn a subagent with current permissions and plugins, optional named type and revision, request-local reasoning effort and inherited tool restrictions. Host-supported worktree isolation keeps a separate working directory and reports its lease through the optional in-process onWorktree callback. The in-process onProgress callback observes usage and tool metadata, and onActivity observes model steps, tool states and human input states. The optional onTokenBudgetExhausted callback observes a terminal Core token budget failure. Use drainOnAbort for owned attempts that must finish cleanup before cancellation returns. With outputSchema, the result includes validated structuredOutput. Core-resolved.",
  input: z.object({
    prompt: z.string(),
    systemPrompt: z.string().optional(),
    agentId: z.string().optional(),
    agentType: subagentTypeNameSchema.optional(),
    agentTypeRevision: subagentTypeRevisionSchema.optional(),
    detached: z.boolean().optional(),
    maxTokens: subagentTokenLimitSchema.optional(),
    maxSteps: subagentStepLimitSchema.optional(),
    profile: z.string().optional(),
    reasoningEffort: subagentReasoningEffortSchema.optional(),
    disallowedTools: subagentDisallowedToolsSchema.optional(),
    isolation: z.literal('worktree').optional(),
    outputSchema: z.record(z.string(), z.unknown()).optional(),
    onProgress: z.unknown().optional(),
    onActivity: z.unknown().optional(),
    onWorktree: z.unknown().optional(),
    onTokenBudgetExhausted: z.unknown().optional(),
    drainOnAbort: z.boolean().optional(),
    signal: z.unknown().optional(),
  }),
  responses: denyValue,
  frozen: true,
});

export const serviceAgentOpen = defineEvent({
  name:'service.agent.open',since:'0.26.0',version:1,
  summary:'Explicit user control: create a persisted shared-workspace side conversation, or reopen an existing agent by id, and focus its own message editor. The main turn is unaffected.',
  input:z.object({id:z.string().min(1).optional(),prompt:z.string().min(1).max(4000).optional(),name:z.string().min(1).max(100).optional()}),
  responses:denyValue,frozen:true,
});

export const serviceTodoUpdate = defineEvent({
  name: "service.todo.update",
  since: "0.5.0",
  version: 1,
  summary: "Core todo tool: replace (or read) this Core/dispatcher's task list.",
  input: z.object({
    todos: z
      .array(
        z.object({
          content: z.string(),
          status: z.enum(["pending", "in_progress", "completed"]),
        })
      )
      .optional(),
  }),
  responses: denyValue,
  frozen: true,
});

export const serviceFileRead = defineEvent({
  name: "service.file.read",
  since: "0.5.0",
  version: 1,
  summary: "Core read tool: paginated file read with truncation note.",
  input: z.object({
    path: z.string(),
    offset: z.number().int().positive().optional(),
    limit: z.number().int().positive().optional(),
    format: z.enum(['text', 'image', 'notebook', 'notebook-outputs', 'notebook-image']).optional(),
    output: z.number().int().positive().optional(),
  }),
  responses: denyValue,
  frozen: true,
});

export const serviceFileReadText = defineEvent({
  name: "service.file.readText",
  since: "0.5.0",
  version: 1,
  summary: "Internal: raw full-text read (undo pre-image). null when missing.",
  input: z.object({ path: z.string(), maxBytes: z.number().int().min(1).max(2 * 1024 * 1024).optional() }),
  responses: denyValue,
  frozen: true,
});

export const serviceFileWrite = defineEvent({
  name: "service.file.write",
  since: "0.5.0",
  version: 1,
  summary: "Create or overwrite a file. Optional expectedHash checks the current bytes before writing. Null requires an absent destination.",
  input: z.object({ path: z.string(), content: z.string(), expectedHash: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional() }),
  responses: denyValue,
  frozen: true,
});

export const serviceFileEdit = defineEvent({
  name: "service.file.edit",
  since: "0.5.0",
  version: 1,
  summary: "Core edit tool: exact (or whitespace-normalized) text replacement.",
  input: z.object({
    path: z.string(),
    oldText: z.string(),
    newText: z.string(),
    replaceAll: z.boolean(),
    expectedHash:z.string().regex(/^[a-f0-9]{64}$/).optional(),
    range:z.object({start:z.number().int().nonnegative(),end:z.number().int().nonnegative()}).optional(),
    strict:z.boolean().optional(),
  }),
  responses: denyValue,
  frozen: true,
});

export const serviceSkillsLoad = defineEvent({
  name: "service.skills.load",
  since: "0.5.0",
  version: 1,
  summary: "Load a skill by name from the configured registry.",
  input: z.object({ name: z.string() }),
  responses: denyValue,
  frozen: true,
});

export const serviceWorkflowRun = defineEvent({
 name:'service.workflow.run',since:'0.11.0',version:1,
 summary:'Replaceable persistent workflow lifecycle. A start can reuse compatible stages from an earlier run. Host permissions remain in each worker.',
 input:z.object({
  action:z.enum(['start','list','status','pause','resume','retry','stop']),
  id:z.string().optional(),stageId:z.string().optional(),title:z.string().optional(),
  resumeFromRunId:z.string().min(1).max(64).optional(),
  completion:z.enum(['wake','notify','none']).optional(),stages:z.array(z.unknown()).optional(),
  concurrency:z.number().int().min(1).max(8).optional(),maxStages:z.number().int().min(1).max(500).optional(),
  maxTokensTotal:workflowTotalTokenBudgetSchema.optional(),maxTokensPerStage:z.number().int().min(100).max(1000000).optional(),
  stageTimeoutMs:z.number().int().min(1000).max(3600000).optional(),waitMs:z.number().int().min(0).max(30000).optional(),
 }),
 responses:denyValue,frozen:true,
});

export const serviceWorkflowWeb = defineEvent({
  name: 'service.workflow.web', since: '0.34.0', version: 1,
  summary: 'Bind process-local HTTP and AG-UI routes to the active workflow plugin and a host-owned access policy.',
  input: z.strictObject({}), responses: denyValue, frozen: true,
});

/** Explicit user management; model tools retain their normal permission and turn path. */
export const serviceExtensionControl = defineEvent({
  name:'service.extension.control',since:'0.21.0',version:1,
  summary:'Manage plugin installation and activation from user UI independently of model turns. Busy file mutations wait for explicit application at idle.',
  input:z.object({action:z.enum(['list','check-updates','install','update','rollback','enable','disable','remove']),name:z.string().optional(),ref:z.string().optional(),scope:z.enum(['user','project']).optional(),dependencies:z.boolean().optional(),signal:z.unknown().optional()}),
  responses:denyValue,frozen:true,
});
export const serviceMarketplaceControl = defineEvent({
  name:'service.marketplace.control',since:'0.21.0',version:1,
  summary:'List, register, refresh or remove plugin marketplaces from user UI independently of model turns.',
  input:z.object({action:z.enum(['list','add','update','remove']),name:z.string().optional(),source:z.string().optional(),ref:z.string().optional(),scope:z.enum(['user','project']).optional(),signal:z.unknown().optional()}),
  responses:denyValue,frozen:true,
});
