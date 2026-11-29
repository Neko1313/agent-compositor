import { expect, it } from "vitest";
import { AgentCore, ScriptedProvider } from "../src/index.js";

function latch() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it("publishes a failure and admits the next turn before draining its observer at close", async () => {
  const order: string[] = [];
  const entered = latch();
  const leave = latch();
  const core = new AgentCore({
    cwd: process.cwd(), tools: [], controlTools: [],
    provider: new ScriptedProvider([
      {finish:"error", error:"Fixture provider limit", errorCode:"rate_limit", text:"Partial reply"},
      {text:"Successful follow-up"},
    ]),
  });
  core.subscribe(event => {
    if (event.kind !== "catalog") return;
    if (event.event === "turn.failed") {
      expect(event.input).not.toHaveProperty("lastAssistantMessage");
      order.push("failure delivered");
    }
    if (event.event === "turn.complete") order.push("follow-up delivered");
  });
  let observed: unknown;
  core.host.registerPlugin({name:"failure-audit", version:"1.0.0", trust:"trusted",
    hookTimeouts:{"turn.failure.observe":3000}}, {
    "turn.failure.observe": async input => {
      observed = input;
      order.push("observer started");
      entered.release();
      await leave.promise;
      order.push("observer completed");
    },
    "session.end": () => { order.push("session ended"); },
  });
  try {
    await core.submit("Fail this turn");
    await entered.promise;
    expect(order).toEqual(["failure delivered", "observer started"]);
    expect(observed).toMatchObject({error:"Fixture provider limit",errorCode:"rate_limit",lastAssistantMessage:"Partial reply"});
    await core.submit("Run another turn");
    expect(order).toEqual(["failure delivered", "observer started", "follow-up delivered"]);
    const closing = core.close();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(order).not.toContain("session ended");
    leave.release();
    await closing;
    expect(order.slice(-2)).toEqual(["observer completed", "session ended"]);
  } finally {
    leave.release();
    await core.close();
  }
});

it("cancels a detached failure observer when session close is aborted", async () => {
  const entered = latch();
  const cancelled = latch();
  const controller = new AbortController();
  const core = new AgentCore({
    cwd: process.cwd(), tools: [], controlTools: [],
    provider: new ScriptedProvider([{finish:"error", error:"Provider failed"}]),
  });
  core.host.registerPlugin({name:"failure-audit",version:"1.0.0",trust:"trusted"}, {
    "turn.failure.observe": async (_input, $) => {
      entered.release();
      await new Promise<void>(resolve => $.signal.addEventListener("abort",()=>resolve(),{once:true}));
      cancelled.release();
    },
  });
  try {
    await core.submit("Fail this turn");
    await entered.promise;
    const closing = core.close(controller.signal);
    controller.abort(Error("Abort this close"));
    await Promise.all([closing.catch(() => {}), cancelled.promise]);
    expect(core.isClosed).toBe(true);
  } finally {
    controller.abort();
    await core.close().catch(() => {});
  }
});
