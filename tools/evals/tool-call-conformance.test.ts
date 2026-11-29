import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  AgentCore,
  ScriptedProvider,
  type AgentCoreOptions,
  type ChatMessage,
  type ModelProvider,
  type ScriptedStep,
} from "@agent-compositor/core";
import { OpenAICompatProvider } from "@agent-compositor/provider";
import { SessionStore } from "@agent-compositor/session";
import { localCompletionFetch } from "./local-model.js";

type Backend = "ScriptedProvider" | "OpenAI-compatible SSE";
type Step = Omit<ScriptedStep, "toolCalls"> & {
  toolCalls?: { name: string; args: unknown; argumentsOnWire?: string }[];
  endWithoutFinish?: boolean;
};

const backends: Backend[] = ["ScriptedProvider", "OpenAI-compatible SSE"];
const cores: AgentCore[] = [];
const roots: string[] = [];
const servers: Server[] = [];
const toolName = "record_value";
const model = "fixture";
const invalidArguments = "Expected a single string value.";
const call = (value: string) => ({ name: toolName, args: { value } });

afterEach(async () => {
  try {
    await Promise.all(cores.splice(0).map((core) => core.close()));
  } finally {
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    })));
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function frame(response: ServerResponse, delta: object, finishReason: string | null = null) {
  response.write("data: " + JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] }) + "\r\n\r\n");
}

async function loopback(steps: Step[]) {
  const received: { messages: Record<string, unknown>[] }[] = [];
  const terminal = deferred();
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      const bytes: Buffer[] = [];
      for await (const chunk of request) bytes.push(chunk);
      const body = JSON.parse(Buffer.concat(bytes).toString("utf8"));
      const step = steps[received.length];
      received.push(body);
      if (!step) {
        response.writeHead(500).end("Unexpected completion request");
        return;
      }

      response.writeHead(200, { "content-type": "text/event-stream" });
      const calls = step.toolCalls ?? [];
      const fragments = calls.map(({ name, args, argumentsOnWire }, index) => {
        const raw = argumentsOnWire ?? JSON.stringify(args);
        const middle = Math.ceil(raw.length / 2);
        return {
          first: { index, id: "call_" + received.length + "_" + index, type: "function",
            function: { name: name.slice(0, 4), arguments: raw.slice(0, middle) } },
          last: { index, function: { name: name.slice(4), arguments: raw.slice(middle) } },
        };
      });
      // Begin in reverse index order; complete both only after their first fragments.
      for (const { first } of [...fragments].reverse()) frame(response, { tool_calls: [first] });
      for (const { last } of fragments) frame(response, { tool_calls: [last] });
      if (step.text) frame(response, { content: step.text });
      if (step.hold) await terminal.promise;
      if (!step.endWithoutFinish) {
        frame(response, {}, step.finish ?? (calls.length ? "tool_calls" : "stop"));
        response.write("data: [DONE]\r\n\r\n");
      }
      response.end();
    } catch {
      response.destroy();
    }
  });
  servers.push(server);
  const url = await new Promise<string>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address !== "string") resolve("http://127.0.0.1:" + address.port + "/v1");
      else reject(Error("Loopback fixture did not bind to a TCP port"));
    });
  });
  return {
    provider: new OpenAICompatProvider({
      baseUrl: url, apiKey: "test-only", model, retries: 0, timeoutMs: 3000,
      fetch: localCompletionFetch(url, model),
    }),
    release: terminal.resolve,
    received,
  };
}

async function fixture(backend: Backend, steps: Step[]) {
  const transport = backend === "OpenAI-compatible SSE" ? await loopback(steps) : undefined;
  const provider: ModelProvider = transport?.provider ?? new ScriptedProvider(steps);
  const requests: { messages: ChatMessage[] }[] = [];
  const executed: unknown[] = [];
  const cwd = await mkdtemp(join(tmpdir(), "tool-call-conformance-"));
  roots.push(cwd);
  const sessions = new SessionStore();
  const options: AgentCoreOptions = {
    cwd,
    homeDir: cwd,
    sessions,
    controlTools: [],
    provider: { name: provider.name, complete(request) {
      requests.push({ messages: structuredClone(request.messages) });
      return provider.complete(request);
    } },
    tools: [{
      name: toolName,
      description: "Record a test value",
      parameters: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
        additionalProperties: false,
      },
      validate(args) {
        if (!args || typeof args !== "object" || Array.isArray(args) ||
          Object.keys(args).length !== 1 || !("value" in args) || typeof args.value !== "string")
          return invalidArguments;
      },
      describe: () => ({ tool: toolName }),
      execute: async (_context, args) => {
        executed.push(args);
        return { ok: true, data: args, modelText: JSON.stringify(args) };
      },
    }],
    rules: [{ tool: toolName, decision: "allow" }],
  };
  const core = new AgentCore(options);
  cores.push(core);
  const load = () => sessions.load(core.sessionId, cwd);
  function resume(events: Awaited<ReturnType<typeof load>>["events"]) {
    const resumed = AgentCore.resume({ ...options, sessionId: core.sessionId }, events);
    cores.push(resumed);
    return resumed;
  }
  return {
    core, executed, load, resume, requests, transport,
    release: transport?.release ?? (() => {
      if (provider instanceof ScriptedProvider) provider.release();
    }),
  };
}

function toolTranscript(messages: readonly ChatMessage[]) {
  return {
    calls: messages.flatMap((message) => message.toolCalls ?? []),
    results: messages.filter((message) => message.role === "tool")
      .map(({ toolCallId, content }) => ({ toolCallId, content })),
  };
}

it.each(backends)("%s waits for the terminal, executes validated calls once, and resumes their saved results", async (backend) => {
  const firstValue = "界 and 👩‍💻";
  const secondValue = 'quotes " and backslash \\';
  const calls = [call(firstValue), call(secondValue)];
  const f = await fixture(backend, [
    { text: "Calls prepared.", toolCalls: calls, hold: true },
    { text: "Both results received." },
    { text: "Continued with both results." },
  ]);
  let prepared = false;
  const unsubscribe = f.core.subscribe((event) => {
    if (event.kind === "text" && event.delta === "Calls prepared.") prepared = true;
  });
  const submission = f.core.submit("Record both values");
  try {
    await expect.poll(() => prepared).toBe(true);
    expect(f.executed).toEqual([]);
  } finally {
    unsubscribe();
    f.release();
  }
  await submission;
  expect(f.core.failure).toBeUndefined();
  const expected = calls.map((entry, index) => ({ ...entry, id: "call_1_" + index }));
  const results = calls.map(({ args }, index) => ({
    toolCallId: expected[index].id,
    content: JSON.stringify(args),
  }));
  expect(f.executed).toEqual(calls.map(({ args }) => args));
  expect(f.requests).toHaveLength(2);
  expect(toolTranscript(f.requests[1].messages)).toEqual({ calls: expected, results });

  const { events } = await f.load();
  expect(events.filter(({ type }) => type === "tool.call").map(({ callId }) => callId))
    .toEqual(expected.map(({ id }) => id));
  expect(events.filter(({ type }) => type === "tool.result").map(({ output }) => output))
    .toEqual(calls.map(({ args }) => args));
  await f.core.close();
  const resumed = f.resume(events);
  await resumed.submit("Continue");
  expect(resumed.failure).toBeUndefined();
  expect(f.executed).toEqual(calls.map(({ args }) => args));
  expect(toolTranscript(f.requests[2].messages)).toEqual({ calls: expected, results });
  if (f.transport) {
    const wireCalls = expected.map(({ id, name, args }) => ({
      id, type: "function", function: { name, arguments: JSON.stringify(args) },
    }));
    for (const request of f.transport.received.slice(1)) {
      expect(request.messages.flatMap(({ tool_calls }) => Array.isArray(tool_calls) ? tool_calls : []))
        .toEqual(wireCalls);
      expect(request.messages.filter(({ role }) => role === "tool"))
        .toEqual(results.map(({ toolCallId, content }) => ({ role: "tool", tool_call_id: toolCallId, content })));
    }
  }
});

it.each(backends)("%s discards complete-looking effects in a length response and keeps them out of replay", async (backend) => {
  const f = await fixture(backend, [
    { text: "Unfinished claim.", toolCalls: [call("discard first"), call("discard second")], finish: "length" },
    { toolCalls: [call("accepted after retry")] },
    { text: "Accepted result." },
    { text: "Continued." },
  ]);
  await f.core.submit("Record a value");
  expect(f.core.failure).toBeUndefined();
  expect(f.executed).toEqual([{ value: "accepted after retry" }]);
  expect(f.requests).toHaveLength(3);
  expect(f.requests[1].messages.at(-1)).toMatchObject({ role: "user", origin: "harness" });
  const { events } = await f.load();
  expect(events.filter(({ type }) => type === "tool.call")).toMatchObject([{ input: { value: "accepted after retry" } }]);
  await f.core.close();
  const resumed = f.resume(events);
  await resumed.submit("Continue");
  expect(resumed.failure).toBeUndefined();
  expect(f.executed).toEqual([{ value: "accepted after retry" }]);
  for (const { messages } of [f.requests[1], f.requests[3]]) {
    expect(JSON.stringify(messages)).not.toMatch(/Unfinished claim|discard first|discard second/);
    expect(messages.some(({ content, origin }) => origin === "harness" && content.includes("truncated"))).toBe(true);
  }
});

it("SSE malformed tool JSON reaches validation but produces no effect", async () => {
  const f = await fixture("OpenAI-compatible SSE", [
    { toolCalls: [{ ...call("incomplete"), argumentsOnWire: '{"value":"' }] },
    { toolCalls: [call("corrected")] },
    { text: "Corrected result." },
  ]);
  await f.core.submit("Record a value");
  expect(f.core.failure).toBeUndefined();
  expect(f.executed).toEqual([{ value: "corrected" }]);
  expect(f.requests[1].messages.at(-1)).toMatchObject({ role: "tool", content: invalidArguments });
  const { events } = await f.load();
  expect(events.filter(({ type }) => type === "tool.result")).toMatchObject([
    { ok: false, error: invalidArguments },
    { ok: true, output: { value: "corrected" } },
  ]);
});

it("SSE ending without a finish commits no calls and reports the transport failure", async () => {
  const f = await fixture("OpenAI-compatible SSE", [
    { toolCalls: [call("complete JSON without a terminal")], endWithoutFinish: true },
  ]);
  await f.core.submit("Record a value");
  expect(f.core.failure).toMatch(/ended before completion/);
  expect(f.requests).toHaveLength(1);
  expect(f.executed).toEqual([]);
  const { events } = await f.load();
  expect(events.some(({ type }) => type === "tool.call" || type === "tool.result")).toBe(false);
});
