import * as storage from "./storage.js";
import type { EventDef } from "../define.js";
import * as tools from "./tools.js";
import * as session from "./session.js";
import * as prompts from "./prompts.js";
import * as turnsAgents from "./turns-agents.js";
import * as ui from "./ui.js";
import * as services from "./services.js";
import * as coreServices from "./core-services.js";
import * as coreTurns from "./core-turns.js";
import * as coreContext from "./core-context.js";
import * as customization from "./customization.js";
import { agentEnqueue, backgroundJobs, monitorControl, scheduledPrompt, scheduledTasks, shellCompleted, shellJobs } from './background.js';
import { serviceAgentTaskContinue, serviceAgentTaskControl, serviceAgentTaskStart, taskUpdated } from './background-tasks.js';
import { planTaskCreatePrepare, planTaskCompletePrepare, planTasksUpdated, servicePlanTask } from './plan-tasks.js';

/** The catalog: ordered, versioned, frozen. The single source of truth. */
export const catalog: readonly EventDef[] = [
  ...Object.values(customization),
  shellJobs, shellCompleted, agentEnqueue, backgroundJobs, scheduledPrompt, scheduledTasks, monitorControl,
  // session lifecycle first: composition is known before anything fires
  session.sessionStart,
  session.sessionNotification,
  session.sessionDraftAvailable,
  session.sessionReload,
  session.sessionEnd,
  session.sessionCompact,
  // prompts before tools: a turn starts with a prompt
  prompts.commandInvoke,
  prompts.commandOperation,
  prompts.promptSubmit,
  prompts.promptExpansionPrepare,
  prompts.promptBlocked,
  prompts.promptCompose,
  prompts.skillPrompt,
  // tools
  tools.toolCall,
  tools.toolPrepare,
  tools.toolOperation,
  tools.toolCheck,
  tools.toolDescribe,
  // turns and agents
  turnsAgents.turnStart,
  turnsAgents.turnStep,
  turnsAgents.turnComplete,
  turnsAgents.agentOffer,
  turnsAgents.agentSpawn,
  // core loop events
  coreTurns.promptSteer,
  coreTurns.promptQueued,
  coreTurns.assistantText,
  coreTurns.toolResult,
  coreTurns.toolBatchResult,
  coreTurns.turnStopPrepare,
  coreTurns.toolProgress,
  coreTurns.turnFailed,
  servicePlanTask,
  planTaskCreatePrepare,
  planTaskCompletePrepare,
  planTasksUpdated,
  coreTurns.turnFailureObserve,
  coreTurns.turnInterrupted,
  coreTurns.turnUsage,
  coreTurns.subagentStart,
  coreTurns.subagentStopPrepare,
  coreTurns.subagentComplete,
  coreContext.contextCompacted,
  coreContext.contextCompacting,
  coreContext.contextCompactionPrepare,
  coreContext.contextPressure,
  coreContext.modelCapabilities,
  coreContext.modelSwitchPrepare,
  coreContext.modelSwitchComplete,
  coreContext.agentInstructions,
  coreContext.instructionsLoaded,
  coreContext.agentFinish,
  // interface
  ui.uiConfigure,
  storage.storageRead,
  storage.storageWrite,
  storage.storageConfig,
  ui.projectChanged,
  ui.networkConfigure,
  ui.uiVisibility,
  ui.uiReaction,
  ui.uiRemove,
  ui.agentActivity,
  ui.uiInputTarget,
  ui.uiView,
  ui.agentTool,
  ui.uiSurface,
  ui.uiRender,
  ui.uiPress,
  ui.uiChange,
  ui.uiFocus,
  ui.uiInvalidate,
  // $ API surface: each method is itself an event
  services.serviceFsRead,
  services.serviceFsWrite,
  services.serviceExecRun,
  services.serviceModelComplete,
  services.serviceAuthLogin,
  services.serviceUiAsk,
  services.serviceUiQuestionnaire,
  services.serviceUiNotify,
  services.serviceTelemetryLog,
  // core-tool services (model-facing tools; same interception story as $ API)
  coreServices.serviceSkillsLoad,
  coreServices.serviceProjectQuery,
  coreServices.serviceSandboxRun,
  coreServices.serviceWorkflowJavaScriptRun,
  coreServices.serviceWorkflowJavaScriptStart,
  coreServices.serviceWorkflowJavaScriptTemplates,
  coreServices.serviceWorkflowPluginTemplates,
  coreServices.serviceWorkflowTurnAllowance,
  coreServices.serviceWorkspaceReadSnapshot,
  coreServices.servicePermissionReview,
  coreServices.servicePermissionInvalidate,
  coreServices.serviceContextControl,
  coreServices.modelUsage,
  coreServices.serviceUsageQuota,
  coreServices.contextRestored,
  coreServices.serviceCheckpointControl,
  coreServices.serviceAgentControl,
  coreServices.serviceModelStream,
  coreServices.contextPrepared,
  coreServices.assistantMetadata,
  coreServices.serviceSessionControl,
  coreServices.serviceExtensionControl,
  coreServices.serviceMarketplaceControl,
  coreServices.serviceSessionStore,
  coreServices.serviceShellExec,
  coreServices.serviceShellExecOutput,
  coreServices.serviceShellExecKill,
  coreServices.serviceAgentType,
  coreServices.serviceAgentSpawn,
  serviceAgentTaskStart,
  serviceAgentTaskControl,
  serviceAgentTaskContinue,
  taskUpdated,
  coreServices.serviceAgentOpen,
  coreServices.serviceWorkflowRun,
  coreServices.serviceWorkflowWeb,
  coreServices.serviceTodoUpdate,
  coreServices.serviceFileRead,
  coreServices.serviceFileReadText,
  coreServices.serviceFileWrite,
  coreServices.serviceFileEdit,
];

export { namespaceOf } from "../define.js";
export type { EventDef, ResponseDef } from "../define.js";
export { defineEvent } from "../define.js";

export {
  surfacePlacementSchema,
  type SurfacePlacement,
  uiAppearanceSchema,
  type UiAppearance,
  uiTextViewSchema,
  type UiTextView,
  uiTableSchema,
  type UiTable,
  uiToneSchema,
} from "./ui.js";

export * from "./storage.js";
export * from './background-tasks.js';
export * from './plan-tasks.js';
export { instructionLoadSchema, type InstructionLoad } from "./core-context.js";
export {
  subagentDisallowedToolsSchema, subagentReasoningEffortSchema, subagentProgressSchema,
  subagentProgressToolNameSchema, type SubagentProgress, subagentWorktreeSchema, type SubagentWorktree,
  subagentActivitySchema, type SubagentActivity, workflowWorkerAttemptsSchema, type WorkflowWorkerAttempt,
  workflowWorkerAttemptLimit, workflowWorkerActivityLimit,
  subagentTypeNameSchema, subagentDefinitionSchema, subagentTypesSchema, type SubagentDefinition,
  workflowJavaScriptDependencyRequestsSchema, workflowJavaScriptDependenciesSchema, workflowJavaScriptTemplateActionSchema,
  workflowTotalTokenBudgetSchema, workflowTurnAllowanceResultSchema, workflowJavaScriptTemplateQuerySchema,
  workflowJavaScriptTemplateNameSchema, workflowJavaScriptTemplateScopeSchema, matchesWorkflowJavaScriptTemplateScope,
  resolvedPluginWorkflowSchema,
  readableWorkflowPhase,
  type WorkflowJavaScriptTemplateQuery, type WorkflowJavaScriptTemplateCatalog, type WorkflowJavaScriptTemplateScope,
  type WorkflowJavaScriptDependencyRequest, type WorkflowJavaScriptDependency,
} from "./core-services.js";
