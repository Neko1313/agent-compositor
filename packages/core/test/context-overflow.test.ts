import { afterEach, expect, it } from "vitest";
import { TokenBudget } from "@agent-compositor/context";
import {
  AgentCore, ProviderError, ScriptedProvider,
  type AgentTurnContext, type ModelProvider, type ScriptedStep,
} from "../src/index.js";

const cores: AgentCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
});

const overflow: ScriptedStep = {
  finish: "error", error: "Input rejected", errorCode: "context_overflow",
};
const done: ScriptedStep = { text: "Completed." };

it.each([false, true])("honors preparation veto with required compaction set to %s", async required => {
  const provider = new ScriptedProvider([required ? overflow : done]);
  const core = new AgentCore({
    cwd: process.cwd(), provider, tools: [], controlTools: [],
    compaction: {
      budget: new TokenBudget({contextWindow: 8192, highWaterMark: required ? 0.95 : 0.001}),
      cooldownMessages: 0,
      summarize: async () => { throw Error("Should not reach the summarizer"); },
    },
  });
  cores.push(core);
  const seen: string[] = [];
  core.host.registerPlugin({name: "fold-veto", version: "1.0.0", trust: "trusted"}, {
    "context.compaction.prepare": ({trigger}) => {
      seen.push(trigger);
      return {deny: "Declined fold fixture"};
    },
  });
  await core.submit("Keep this user request in the transcript while testing the compaction gate.");
  expect(seen).toEqual(["auto"]);
  expect(provider.requests).toHaveLength(1);
  if (required) expect(core.failure).toContain("Declined fold fixture");
  else expect(core.failure).toBeUndefined();
});

function fixture(provider: ModelProvider) {
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [] });
  cores.push(core);
  let compactions = 0;
  core.host.registerPlugin({ name: "compaction-fixture", version: "1.0.0", trust: "trusted" }, {
    "service.context.compact": async ({ context }) => {
      const turn = context as AgentTurnContext;
      const latest = [...turn.messages()].reverse().find(message => message.role === "user");
      compactions++;
      await turn.replace([
        { role: "system", content: "Compacted fixture history." },
        ...(latest ? [latest] : []),
      ]);
      return { value: true };
    },
  });
  return { core, compactions: () => compactions };
}

it.each([overflow, { finish: "error", error: "Context window exceeded" } as const])(
  "compacts and retries a classified or legacy input overflow",
  async rejected => {
    const provider = new ScriptedProvider([rejected, done]);
    const f = fixture(provider);
    await f.core.submit("Inspect this task");
    expect(f.core.failure).toBeUndefined();
    expect(f.compactions()).toBe(1);
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1].messages.map(message => message.content)).toContain("Inspect this task");
  },
);

it("uses a typed thrown overflow and does not compact a typed transport size failure", async () => {
  const fallback = new ScriptedProvider([done]);
  let requests = 0;
  const f = fixture({
    name: "typed-fixture",
    async *complete(request) {
      if (++requests === 1) throw new ProviderError("Input rejected", "context_overflow");
      yield* fallback.complete(request);
    },
  });
  await f.core.submit("Inspect this task");
  expect(f.core.failure).toBeUndefined();
  expect(f.compactions()).toBe(1);
  expect(requests).toBe(2);

  const size = new ScriptedProvider([
    { finish: "error", error: "Context length exceeded", errorCode: "request_too_large" },
    done,
  ]);
  const rejected = fixture(size);
  await rejected.core.submit("Inspect this request");
  expect(rejected.core.failure).toContain("Context length exceeded");
  expect(rejected.compactions()).toBe(0);
  expect(size.requests).toHaveLength(1);
});

it("stops repeated rapid refills and permits an explicit compaction to reset the guard", async () => {
  const provider = new ScriptedProvider([
    overflow, done, overflow, done, overflow, done, overflow, overflow, done,
  ]);
  const f = fixture(provider);
  for (const text of ["First task", "Second task", "Third task"]) {
    await f.core.submit(text);
    expect(f.core.failure).toBeUndefined();
  }
  await f.core.submit("Fourth task");
  expect(f.core.failure).toContain("three times in a row");
  expect(f.compactions()).toBe(3);
  expect(provider.requests).toHaveLength(7);
  expect(f.core.getMessages()).toContainEqual(expect.objectContaining({
    role: "user", content: "Fourth task",
  }));

  await f.core.compactNow("manual recovery");
  await f.core.submit("Fifth task");
  expect(f.core.failure).toBeUndefined();
  expect(f.compactions()).toBe(5);
  expect(provider.requests).toHaveLength(9);
});
