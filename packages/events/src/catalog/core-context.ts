import { z } from "zod";
import { defineEvent } from "../define.js";

const modelSwitch = z.object({
  fromModel:z.string(), toModel:z.string(), requestedModel:z.string(),
  fromProfile:z.string(), toProfile:z.string(), source:z.enum(['command','picker']),
});

export const modelSwitchPrepare = defineEvent({
  name:'model.switch.prepare', since:'0.34.0', version:1, frozen:true,
  summary:'Review an explicit change of the active model or provider profile before committing it.',
  input:modelSwitch.extend({approvalReason:z.string().max(2048).optional()}),
  responses:[
    {kind:'next',summary:'continue with optional confirmation request',schema:z.unknown()},
    {kind:'deny',summary:'reject the model selection',schema:z.object({deny:z.string()})},
  ],
});

export const modelSwitchComplete = defineEvent({
  name:'model.switch.complete', since:'0.34.0', version:1, frozen:true,
  summary:'A model route has changed. Attach bounded context to the next foreground request for this route.',
  input:modelSwitch.extend({revision:z.number().int().nonnegative(),additionalContext:z.array(z.string().max(2048)).max(4).optional()}),
  responses:[{kind:'next',summary:'continue with optional model context',schema:z.unknown()}],
});

export const compactionTrigger = z.enum(["manual", "auto"]);
export const compactionFocus = z.string().trim().min(1).max(4096);
const compactionPreparation = z.object({
  sessionId: z.string(),
  trigger: compactionTrigger,
  focus: compactionFocus.optional(),
  notes: z.array(z.string().trim().min(1).max(2048)).max(4).optional(),
});
export const contextCompactionPrepare = defineEvent({
  name: "context.compaction.prepare",
  since: "0.34.0",
  version: 1,
  summary: "Before default compaction, supply bounded summary focus notes or decline the fold.",
  input: compactionPreparation,
  responses: [
    {kind: "next", summary: "continue with optional focus notes", schema: compactionPreparation},
    {kind: "deny", summary: "decline the fold", schema: z.object({deny: z.string()})},
  ],
  frozen: true,
});

export const instructionLoadSchema = z.object({
  path: z.string().min(1),
  memoryType: z.enum(["User", "Project", "Local", "Managed"]),
  reason: z.enum(["session_start", "nested_traversal", "path_glob_match", "include"]),
  globs: z.array(z.string()).optional(),
  triggerPath: z.string().optional(),
  parentPath: z.string().optional(),
});
export type InstructionLoad = z.infer<typeof instructionLoadSchema>;

export const instructionsLoaded = defineEvent({
  name: "instructions.loaded",
  since: "0.34.0",
  version: 1,
  summary: "Observe project instruction sources admitted to the model context.",
  input: instructionLoadSchema,
  responses: [],
  frozen: true,
});

/**
 * Context pressure events: emitted when the live transcript is compacted
 * to fit the token budget. Renderers can show a subtle "context folded"
 * marker; resume replay treats it as a cut line.
 */
export const contextCompacted = defineEvent({
  name: "context.compacted",
  since: "0.5.0",
  version: 1,
  summary:
    "The transcript was compacted: the middle was folded into a summary, system prompt and recent tail kept verbatim.",
  input: z.object({
    foldedCount: z.number().int(),
    tokensBefore: z.number().int(),
    tokensAfter: z.number().int(),
    summary: z.string(),
    messages: z.array(z.unknown()).optional(),
    trigger: compactionTrigger.optional(),
  }),
  responses: [{ kind: "next", summary: "proceed", schema: z.unknown() }],
  frozen: true,
});

export const contextCompacting = defineEvent({
  name: "context.compacting",
  since: "0.9.0",
  version: 1,
  summary: "Before context compaction, allowing observers to save state.",
  input: z.object({ sessionId: z.string(), trigger: compactionTrigger.optional() }),
  responses: [],
  frozen: true,
});

export const contextPressure = defineEvent({
  name: 'context.pressure', since: '0.11.0', version: 1,
  summary: 'Current request context budget, model limit source and estimated occupancy.',
  input: z.object({used:z.number(),usable:z.number(),reserve:z.number(),pressure:z.number(),contextWindow:z.number(),source:z.string(),model:z.string().optional()}),
  responses: [], frozen:true,
});
export const modelCapabilities = defineEvent({
  name:'service.model.capabilities',since:'0.11.0',version:1,
  summary:'Resolve effective context/output limits for the selected model. Replaceable by provider plugins.',
  input:z.object({signal:z.unknown().optional(),profile:z.string().optional()}),
  responses:[{kind:'value',summary:'Effective limits and provenance',schema:z.unknown()},{kind:'deny',summary:'Resolution denied',schema:z.object({deny:z.string()})}], frozen:true,
});
export const agentInstructions = defineEvent({
  name:'service.agent.instructions',since:'0.11.0',version:1,
  summary:'Resolve replaceable base agent behavior and tool guidance before a turn.',
  input:z.object({toolNames:z.array(z.string()).optional()}), responses:[{kind:'value',summary:'Instruction text',schema:z.object({value:z.string()})}],frozen:true,
});
export const agentFinish = defineEvent({
  name:'service.agent.finish',since:'0.11.0',version:1,
  summary:'Evaluate a proposed final answer; return complete or a concrete continuation instruction.',
  input:z.object({text:z.string(),steps:z.number(),tools:z.array(z.object({name:z.string(),args:z.unknown().optional(),ok:z.boolean(),output:z.unknown().optional(),denied:z.boolean().optional()}))}),
  responses:[{kind:'value',summary:'Completion decision',schema:z.unknown()}],frozen:true,
});
