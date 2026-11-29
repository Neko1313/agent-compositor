import { z } from "zod";
import { defineEvent } from "../define.js";

export const promptSteer = defineEvent({
  name: "prompt.steer",
  since: "0.5.0",
  version: 1,
  summary: "A steering message is injected into the running turn (codex Tab semantics).",
  input: z.object({ turnId: z.string(), text: z.string() }),
  responses: [{ kind: "next", summary: "proceed", schema: z.unknown() }],
  frozen: true,
});

export const promptQueued = defineEvent({
  name: "prompt.queued",
  since: "0.5.0",
  version: 1,
  summary: "A prompt arrived while the agent was busy; it will start when the turn ends.",
  input: z.object({ text: z.string(), depth: z.number().int() }),
  responses: [{ kind: "next", summary: "proceed", schema: z.unknown() }],
  frozen: true,
});

export const assistantText = defineEvent({
  name: "assistant.text",
  since: "0.5.0",
  version: 1,
  summary: "One streamed assistant text delta. Renderers usually subscribe() instead; the chain event exists for plugins that log or rewrite.",
  input: z.object({ turnId: z.string(), text: z.string() }),
  responses: [
    { kind: "next", summary: "pass on", schema: z.unknown() },
    { kind: "text", summary: "rewrite the delta", schema: z.object({ text: z.string() }) },
  ],
  frozen: true,
});

export const toolProgressSchema = z.object({
  turnId: z.string(), callId: z.string(), tool: z.string(),
  progress: z.number().finite().nonnegative(),
  total: z.number().finite().nonnegative().optional(),
  message: z.string().max(240).optional(),
});
export type ToolProgressEvent = z.infer<typeof toolProgressSchema>;
export const toolProgress = defineEvent({
  name: 'tool.progress',
  since: '0.34.0',
  version: 1,
  summary: 'Transient progress of an active model tool call, delivered to Core subscribers.',
  input: toolProgressSchema,
  responses: [],
  frozen: true,
});

export const toolResult = defineEvent({
  name: "tool.result",
  since: "0.5.0",
  version: 1,
  summary: "A tool call resolved (ok or error). Errors are values — the turn continues.",
  input: z.object({
    callId: z.string(),
    operationId: z.string().optional(),
    tool: z.string(),
    ok: z.boolean(),
    input: z.unknown().optional(),
    output: z.unknown().optional(),
    error: z.string().optional(),
    denied: z.boolean().optional(),
    modelText:z.string().optional(),
    additionalContext: z.array(z.string().max(2048)).max(4).optional(),
    replacementModelText: z.string().optional(),
  }),
  responses: [{ kind: "next", summary: "proceed", schema: z.unknown() }],
  frozen: true,
});

export const toolBatchResult = defineEvent({
  name: 'tool.batch.result',
  since: '0.35.0',
  version: 1,
  summary: 'Observe a completed model tool batch before the next model request, with calls in model order.',
  input: z.object({
    turnId: z.string(),
    calls: z.array(z.object({
      callId: z.string(),
      tool: z.string(),
      input: z.unknown(),
      output: z.string().optional(),
    })),
    additionalContext: z.array(z.string().max(2048)).max(4).optional(),
    stopReason: z.string().min(1).max(2048).optional(),
  }),
  responses: [{ kind: 'next', summary: 'Pass on calls and optional model context.', schema: z.unknown() }],
  frozen: true,
});

const stopFeedback = {
  turnId: z.string(),
  text: z.string().optional(),
  active: z.boolean(),
  blockingReason: z.string().min(1).max(2048).optional(),
  additionalContext: z.array(z.string().max(2048)).max(4).optional(),
};

export const turnStopPrepare = defineEvent({
  name: 'turn.stop.prepare',
  since: '0.35.0',
  version: 1,
  summary: 'Observe a proposed final answer and optionally request a bounded continuation.',
  input: z.object(stopFeedback),
  responses: [{kind: 'next', summary:'Pass on stop feedback.', schema:z.unknown()}],
  frozen: true,
});

export const subagentStopPrepare = defineEvent({
  name: 'subagent.stop.prepare',
  since: '0.35.0',
  version: 1,
  summary: 'Review a proposed delegated result from the parent session before the worker finishes.',
  input: z.object({...stopFeedback,agentId:z.string(),agentType:z.string()}),
  responses: [{kind:'next',summary:'Pass on worker stop feedback.',schema:z.unknown()}],
  frozen: true,
});

const turnFailureInput = z.object({ turnId: z.string(), error: z.string(), errorCode: z.string().optional(),
  lastAssistantMessage: z.string().optional() });

export const turnFailed = defineEvent({
  name: "turn.failed",
  since: "0.5.0",
  version: 1,
  summary: "A turn ended in an error (model failure, stream error). Fail-operational: the session stays alive.",
  input: turnFailureInput,
  responses: [{ kind: "next", summary: "proceed", schema: z.unknown() }],
  frozen: true,
});

export const turnFailureObserve = defineEvent({
  name: "turn.failure.observe",
  since: "0.35.0",
  version: 1,
  summary: "Observe a reported turn failure independently of client delivery and subsequent turns. Graceful session close drains pending observers.",
  input: turnFailureInput,
  responses: [],
  frozen: true,
});

export const turnInterrupted = defineEvent({
  name: "turn.interrupted",
  since: "0.5.0",
  version: 1,
  summary: "The user interrupted the turn. In-flight model stream and tools were aborted best-effort.",
  input: z.object({ turnId: z.string() }),
  responses: [{ kind: "next", summary: "proceed", schema: z.unknown() }],
  frozen: true,
});

export const turnUsage = defineEvent({
  name: "turn.usage",
  since: "0.5.0",
  version: 1,
  summary: "Token usage of a turn, cumulative across its model steps. Fires before turn.complete/failed so cost plugins can tally.",
  input: z.object({
    turnId: z.string(),
    inputTokens: z.number(),
    outputTokens: z.number(),
  }),
  responses: [{ kind: "next", summary: "proceed", schema: z.unknown() }],
  frozen: true,
});

export const subagentStart = defineEvent({
  name: "subagent.start",
  since: "0.5.0",
  version: 1,
  summary: "A subagent started on a prompt. Hooks can add bounded context for that worker.",
  input: z.object({
    agentId: z.string(),
    prompt: z.string(),
    depth: z.number().int(),
    agentType: z.string().optional(),
    additionalContext: z.array(z.string().max(2048)).max(4).optional(),
  }),
  responses: [{ kind: "next", summary: "proceed", schema: z.unknown() }],
  frozen: true,
});

export const subagentComplete = defineEvent({
  name: "subagent.complete",
  since: "0.5.0",
  version: 1,
  summary: "A subagent finished: ok with its final text, or failed with an error value (fail-operational).",
  input: z.object({
    agentId: z.string(),
    ok: z.boolean(),
    agentType: z.string().optional(),
    output: z.string().optional(),
    error: z.string().optional(),
    stopHooksHandled: z.boolean().optional(),
  }),
  responses: [{ kind: "next", summary: "proceed", schema: z.unknown() }],
  frozen: true,
});
