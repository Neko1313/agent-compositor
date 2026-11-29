import { z } from "zod";
import { defineEvent } from "../define.js";

const promptHookContext = z.array(z.string().max(2048)).max(4).optional();

export const commandInvoke = defineEvent({
  name: 'command.invoke', since: '0.25.0', version: 1,
  summary: 'An explicitly registered immediate user command. Only its owning plugin handles it; no model prompt or view is implied.',
  input: z.object({plugin:z.string().min(1),name:z.string().min(1),text:z.string(),args:z.string()}),
  responses: [], frozen: true,
});
export const commandOperation = defineEvent({
  name:'command.operation',since:'0.25.0',version:1,
  summary:'An independently owned user command starts or settles, outside the model turn.',
  input:z.object({operationId:z.string(),name:z.string(),plugin:z.string(),phase:z.enum(['started','completed']),ok:z.boolean().optional(),error:z.string().optional()}),
  responses:[],frozen:true,
});

export const promptSubmit = defineEvent({
  name: "prompt.submit",
  since: "0.1.0",
  version: 1,
  summary: "A prompt is submitted. Core turns include their user or agent source. Rewrite text/context via next(), or drop it.",
  input: z.object({
    text: z.string(),
    source: z.enum(["user", "agent"]).optional(),
    turnId: z.string().optional(),
    context: z.array(z.unknown()).optional(),
    additionalContext: promptHookContext,
  }),
  responses: [
    { kind: "next", summary: "pass on, possibly rewritten", schema: z.unknown() },
    { kind: "text", summary: "replace submitted text and optionally keep model-facing hook context", schema: z.object({ text: z.string(), additionalContext: promptHookContext }) },
    { kind: "drop", summary: "drop the prompt", schema: z.object({ drop: z.string() }) },
    { kind: "block", summary: "reject the prompt with a user-facing reason", schema: z.object({ block: z.string() }) },
  ],
  frozen: true,
});

export const promptExpansionPrepare = defineEvent({
  name: 'prompt.expansion.prepare', since: '0.34.0', version: 1,
  summary: 'Review a selected slash command or MCP prompt before expanding it. Continue with bounded model context or drop the submission.',
  input: z.object({
    kind: z.enum(['slash_command', 'mcp_prompt']), name: z.string().min(1), args: z.string(),
    source: z.string(), text: z.string(), additionalContext: promptHookContext,
  }),
  responses: [
    {kind:'next',summary:'continue with optional model context',schema:z.unknown()},
    {kind:'drop',summary:'stop this submission',schema:z.object({drop:z.string()})},
    {kind:'block',summary:'reject the submission with a user-facing reason',schema:z.object({block:z.string()})},
  ],
  frozen: true,
});

export const promptBlocked = defineEvent({
  name:'prompt.blocked', since:'0.34.0', version:1,
  summary:'A prompt was rejected before starting a turn. The host surfaces a bounded plain-text reason.',
  input:z.object({turnId:z.string(),reason:z.string().min(1).max(2048)}),
  responses:[], frozen:true,
});

export const promptCompose = defineEvent({
  name: "prompt.compose",
  since: "0.1.0",
  version: 1,
  summary: "The system prompt is being assembled. Respond with ordered sections.",
  input: z.object({}),
  responses: [
    {
      kind: "sections",
      summary: "sections in send order",
      schema: z.object({
        sections: z.array(z.object({ id: z.string(), text: z.string(), scope: z.string().optional() })),
      }),
    },
  ],
  frozen: true,
});

export const skillPrompt = defineEvent({
  name: "skill.prompt",
  since: "0.1.0",
  version: 1,
  summary: "A skill's text is expanded for the model.",
  input: z.object({
    skill: z.string(),
    text: z.string(),
    source: z.string().optional(),
    pluginName: z.string().optional(),
    path: z.string().optional(),
  }),
  responses: [
    { kind: "next", summary: "keep the text", schema: z.unknown() },
    { kind: "text", summary: "replace the text", schema: z.object({ text: z.string().nullable() }) },
  ],
  frozen: true,
});
