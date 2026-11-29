import { afterEach, expect, it } from "vitest";
import type { SessionEvent } from "@agent-compositor/session";
import { AgentCore, ScriptedProvider, replayTranscript, type AgentCoreOptions, type ChatMessage } from "../src/index.js";

const cores: AgentCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
});

const batchLimit = 200_000;
const largeBatch = {
  first: { body: "x".repeat(40_000) },
  largest: { body: "界".repeat(35_000) },
  middle: { body: "Ж".repeat(35_000) },
};

function fixture(
  outputs: Record<string, { body: string }>,
  { rejectProjection, resumedJournal }: { rejectProjection?: boolean; resumedJournal?: SessionEvent[] } = {},
) {
  const journal: SessionEvent[] = [...(resumedJournal ?? [])];
  let projectionAttempts = 0;
  const tools = Object.entries(outputs).map(([name, data]) => ({
    name,
    description: "Return a scripted text result",
    parameters: { type: "object" },
    describe: () => ({ tool: name, readOnly: true }),
    execute: async () => ({ ok: true as const, data }),
  }));
  const provider = new ScriptedProvider([
    { toolCalls: tools.map(({ name }) => ({ name, args: {} })) },
    { text: "Results inspected." },
  ]);
  const options: AgentCoreOptions = {
    cwd: process.cwd(),
    provider,
    tools,
    rules: tools.map(({ name: tool }) => ({ tool, decision: "allow" })),
    sessions: {
      create: async () => {},
      append: async (_id, events) => {
        if (events.some((event) => event.type === "tool.batch.projected")) {
          projectionAttempts++;
          if (rejectProjection) throw Error("Projection journal unavailable");
        }
        journal.push(...events);
      },
    },
  };
  const core = resumedJournal ? AgentCore.resume(options, resumedJournal) : new AgentCore(options);
  cores.push(core);
  return { core, provider, journal, projectionAttempts: () => projectionAttempts };
}

function toolTexts(messages: readonly ChatMessage[]) {
  return messages.filter(({ role }) => role === "tool")
    .map(({ name, toolCallId, content }) => ({ name, toolCallId, content }));
}

it("shortens the largest text first, preserves raw results, and replays the exact model text", async () => {
  const before = Object.values(largeBatch).map((output) => JSON.stringify(output));
  expect(Buffer.byteLength(before.join(""))).toBeGreaterThan(batchLimit);
  expect(before.every((content) => Buffer.byteLength(content) < 128 * 1024)).toBe(true);
  const f = fixture(largeBatch);

  await f.core.submit("Inspect the three scripted results");
  expect(f.core.failure).toBeUndefined();
  expect(f.provider.requests).toHaveLength(2);
  const sent = toolTexts(f.provider.requests[1].messages);
  expect(sent.map(({ name }) => name)).toEqual(["first", "largest", "middle"]);
  const [first, largest, middle] = sent;
  expect(first.content).toBe(before[0]);
  expect(Buffer.byteLength(largest.content)).toBeLessThan(Buffer.byteLength(before[1]));
  expect(middle.content).toBe(before[2]);
  expect(Buffer.byteLength(sent.map(({ content }) => content).join(""))).toBeLessThanOrEqual(batchLimit);
  expect(f.journal.filter(({ type }) => type === "tool.batch.projected")).toMatchObject([{
    batchId: expect.any(String),
    replacements: [{ callId: largest.toolCallId, content: largest.content }],
  }]);
  const raw = f.journal.filter(({ type }) => type === "tool.result");
  expect(Object.fromEntries(raw.map(({ tool, output }) => [tool, output]))).toEqual(largeBatch);

  const events: SessionEvent[] = JSON.parse(JSON.stringify(f.journal));
  expect(toolTexts(replayTranscript(events))).toEqual(sent);
  const provider = new ScriptedProvider([{ text: "Continued." }]);
  const resumed = AgentCore.resume({ cwd: process.cwd(), provider }, events);
  cores.push(resumed);
  await resumed.submit("Continue from the recorded results");
  expect(resumed.failure).toBeUndefined();
  expect(toolTexts(provider.requests[0].messages)).toEqual(sent);
});

it("preserves exact model text for a batch within the limit", async () => {
  const outputs = {
    first: { body: "alpha\nbeta" },
    second: { body: "Ж".repeat(500) },
    third: { body: "🎉" },
  };
  const f = fixture(outputs);

  await f.core.submit("Inspect the small results");
  expect(f.core.failure).toBeUndefined();
  const sent = toolTexts(f.provider.requests[1].messages);
  expect(sent.map(({ content }) => content)).toEqual(
    Object.values(outputs).map((value) => JSON.stringify(value)),
  );
  expect(f.projectionAttempts()).toBe(0);
  expect(toolTexts(replayTranscript(f.journal))).toEqual(sent);
});

it("scopes each projection to its batch when a resumed provider reuses call IDs", async () => {
  const original = fixture(largeBatch);
  await original.core.submit("Inspect the original results");
  const firstTexts = toolTexts(original.provider.requests[1].messages);

  // A fresh provider instance generates the same call IDs after a restart.
  const resumed = fixture(
    { ...largeBatch, largest: { body: "猫".repeat(35_000) } },
    { resumedJournal: JSON.parse(JSON.stringify(original.journal)) },
  );
  await resumed.core.submit("Inspect the updated results");
  expect(resumed.core.failure).toBeUndefined();
  const sent = toolTexts(resumed.provider.requests[1].messages);
  const secondTexts = sent.slice(firstTexts.length);
  expect(sent.slice(0, firstTexts.length)).toEqual(firstTexts);
  expect(secondTexts.map(({ toolCallId }) => toolCallId)).toEqual(
    firstTexts.map(({ toolCallId }) => toolCallId),
  );
  expect(secondTexts[1].content).not.toBe(firstTexts[1].content);
  expect(resumed.journal.filter(({ type }) => type === "tool.batch.projected")).toHaveLength(2);
  expect(toolTexts(replayTranscript(resumed.journal))).toEqual(sent);
});

it("stops before the next model request if the batch projection cannot be journaled", async () => {
  const f = fixture(largeBatch, { rejectProjection: true });
  await f.core.submit("Inspect the three scripted results");
  expect(f.projectionAttempts()).toBe(1);
  expect(f.core.failure).toContain("Projection journal unavailable");
  expect(f.provider.requests).toHaveLength(1);
  expect(f.journal.filter(({ type }) => type === "tool.result")).toHaveLength(3);
});
