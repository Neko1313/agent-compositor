import { z } from "zod";
import { defineEvent } from "../define.js";

const pluginRef = z.object({
  name: z.string(),
  version: z.string(),
  tier: z.enum(["prepend", "user", "append", "builtin", "core"]),
});

export const sessionNotification = defineEvent({
  name:'session.notification', since:'0.34.0', version:1, frozen:true,
  summary:'An advisory host notification. Observers do not decide or delay the operation being reported.',
  input:z.object({type:z.literal('permission_prompt'),message:z.string().max(500),title:z.string().max(100).optional()}),
  responses:[],
});

export const sessionStart = defineEvent({
  name: "session.start",
  since: "0.1.0",
  version: 1,
  summary: "Once per loaded plugin before the first prompt, and again after that plugin reloads. Carries the session composition (the udev moment: the module sees the device).",
  input: z.object({
    sessionId: z.string(),
    cwd: z.string(),
    plugins: z.array(pluginRef),
    source: z.enum(["startup", "resume", "clear"]).optional(),
    model: z.string().optional(),
    additionalContext: z.array(z.string().max(2048)).max(4).optional(),
    initialUserMessage: z.string().max(10000).optional(),
  }),
  responses: [{ kind: "next", summary: "proceed", schema: z.unknown() }],
  aliases: ["classic.SessionStart"],
  frozen: true,
});

export const sessionDraftAvailable = defineEvent({
  name: 'session.draft.available',
  since: '0.35.0',
  version: 1,
  summary: 'A clear hook supplied an editable draft for the current session.',
  input: z.object({sessionId:z.string()}),
  responses: [],
  frozen: true,
});

export const sessionReload = defineEvent({
  name: "session.reload",
  since: "0.1.0",
  version: 1,
  summary: "Plugin set changed. In-memory plugin state is recreated; reload is a state-recovery point.",
  input: z.object({ plugins: z.array(pluginRef) }),
  responses: [{ kind: "next", summary: "proceed", schema: z.unknown() }],
  frozen: true,
});

export const sessionEnd = defineEvent({
  name: "session.end",
  since: "0.1.0",
  version: 1,
  summary: "Session ends, or /clear, /resume, /branch runs.",
  input: z.object({
    reason: z.enum(["clear", "resume", "logout", "prompt_input_exit", "other"]),
  }),
  responses: [{ kind: "next", summary: "proceed", schema: z.unknown() }],
  aliases: ["classic.SessionEnd"],
  frozen: true,
});

export const sessionCompact = defineEvent({
  name: "session.compact",
  since: "0.1.0",
  version: 1,
  summary: "The conversation is about to be compacted.",
  input: z.object({}),
  responses: [
    { kind: "next", summary: "proceed", schema: z.unknown() },
    { kind: "skip", summary: "skip compaction", schema: z.object({ skip: z.string() }) },
  ],
  frozen: true,
});
