import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentCore, replayTranscript, ScriptedProvider } from "../src/index.js";
import type { SessionEvent } from "@agent-compositor/session";
import { TokenBudget } from "@agent-compositor/context";

it.each([false,true])('keeps notebook image delivery and replay consistent with a hook replacement (%s)', async replace => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'notebook-image-'));
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/X1sAAAAASUVORK5CYII=';
  const journal: SessionEvent[] = [];
  const sessions = { create: async () => {}, append: async (_id: string, events: SessionEvent[]) => { journal.push(...events); } };
  const args = { path: 'plots.ipynb', format: 'notebook-image', offset: 1, output: 2 };
  const provider = new ScriptedProvider([{ toolCalls: [{ name: 'read', args }] }, { text: 'I received the plot.' }]);
  const core = new AgentCore({ cwd, provider, sessions });
  if (replace) core.host.registerPlugin({name:'image-rewrite',version:'1.0.0',trust:'trusted'}, {
    'tool.result':(event,$)=>event.ok ? $.next({...event,replacementModelText:'Image withheld'}) : undefined,
  });
  const observations: unknown[] = [];
  core.subscribe(event => {
    if (event.kind === 'catalog' && event.event === 'tool.result') observations.push(event.input);
  });
  try {
    await fs.writeFile(path.join(cwd, args.path), JSON.stringify({ nbformat: 4, cells: [
      { cell_type: 'code', source: '', outputs: [
        { output_type: 'display_data', data: { 'image/png': 'mislabeled-payload' } },
        { output_type: 'display_data', data: { 'image/png': data } },
      ] },
    ] }));
    await core.submit('Inspect the second saved plot.');
    const actual = provider.requests[1].messages.find(message => message.role === 'tool');
    const images = [{ mimeType: 'image/png', data }];
    expect(actual?.name).toBe('read');
    if (replace) {
      expect(actual?.content).toBe('Image withheld');
      expect(actual).not.toHaveProperty('images');
    } else {
      expect(actual?.content).toContain('notebook cell 1, output 2');
      expect(actual?.images).toEqual(images);
    }
    expect(observations[0]).toMatchObject({ output: { image: { cell: 1, output: 2, mimeType: 'image/png' } } });
    expect(JSON.stringify(observations)).not.toContain(data);
    const restored = replayTranscript(journal).find(message => message.role === 'tool');
    expect(restored?.toolCallId).toBe(actual?.toolCallId);
    expect(restored?.content).toBe(actual?.content);
    expect(restored?.images).toEqual(actual?.images);
    expect(await core.invokeTool('read', args)).toMatchObject({ ok: true, output: { image: { mimeType: 'image/png' } } });
    expect(core.getMessages().at(-1)).not.toHaveProperty('images');
    expect(await core.invokeTool('read', { ...args, output: 1 })).toMatchObject({ ok: false, error: expect.stringContaining('no supported PNG or JPEG') });
  } finally {
    await core.close();
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

describe("replayTranscript", () => {
  it("rebuilds a full turn: user → assistant(toolCalls) → tool result → assistant text", () => {
    const events: SessionEvent[] = [
      { type: "prompt.submit", text: "run the tests" },
      { type: "turn.start", turnId: "t1" },
      { type: "assistant.text", turnId: "t1", text: "Let me " },
      { type: "assistant.text", turnId: "t1", text: "check." },
      { type: "tool.call", tool: "exec", input: { command: "npm test" }, callId: "c1" },
      { type: "tool.result", callId: "c1", tool: "exec", ok: true, output: { stdout: "42 passed" } },
      { type: "assistant.text", turnId: "t1", text: "All green." },
      { type: "turn.complete", turnId: "t1", text: "All green." },
      { type: "prompt.submit", text: "thanks" },
      { type: "turn.start", turnId: "t2" },
      { type: "assistant.text", turnId: "t2", text: "Anytime." },
      { type: "turn.complete", turnId: "t2", text: "Anytime." },
    ];
    const messages = replayTranscript(events, "SYS");
    expect(messages[0]).toEqual({ role: "system", content: "SYS" });
    expect(messages[1]).toEqual({ role: "user", content: "run the tests" });
    expect(messages[2]).toMatchObject({
      role: "assistant",
      content: "Let me check.",
      toolCalls: [{ id: "c1", name: "exec", args: { command: "npm test" } }],
    });
    expect(messages[3]).toMatchObject({ role: "tool", toolCallId: "c1", name: "exec" });
    expect(String(messages[3].content)).toContain("42 passed");
    expect(messages[4]).toEqual({ role: "assistant", content: "All green.", toolCalls: undefined });
    expect(messages[5]).toEqual({ role: "user", content: "thanks" });
    expect(messages[6]).toEqual({ role: "assistant", content: "Anytime.", toolCalls: undefined });
  });

  it("steer becomes a mid-turn user message", () => {
    const events: SessionEvent[] = [
      { type: "prompt.submit", text: "start" },
      { type: "assistant.text", turnId: "t", text: "a" },
      { type: "prompt.steer", text: "in French" },
      { type: "assistant.text", turnId: "t", text: "b" },
      { type: "turn.complete", turnId: "t", text: "b" },
    ];
    const messages = replayTranscript(events);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(messages[2].content).toBe("in French");
  });

  it("context.compacted is a cut line: fold everything before it into the summary", () => {
    const events: SessionEvent[] = [
      { type: "prompt.submit", text: "old question" },
      { type: "assistant.text", turnId: "t", text: "old answer" },
      { type: "turn.complete", turnId: "t", text: "old answer" },
      { type: "context.compacted", foldedCount: 2, tokensBefore: 9000, tokensAfter: 500, summary: "we discussed auth" },
      { type: "prompt.submit", text: "new question" },
      { type: "assistant.text", turnId: "t2", text: "new answer" },
      { type: "turn.complete", turnId: "t2", text: "new answer" },
    ];
    const messages = replayTranscript(events, "SYS");
    expect(messages[0]).toEqual({ role: "system", content: "SYS" });
    expect(messages[1]).toMatchObject({ role: "system" });
    expect(messages[1].content).toContain("we discussed auth");
    expect(messages[2]).toEqual({ role: "user", content: "new question" });
    expect(messages).toHaveLength(4);
  });

  it("partial tail (crash mid-turn) replays without losing deltas", () => {
    const events: SessionEvent[] = [
      { type: "prompt.submit", text: "go" },
      { type: "assistant.text", turnId: "t", text: "partial " },
      { type: "assistant.text", turnId: "t", text: "thinking" },
      // no turn.complete — the process died
    ];
    const messages = replayTranscript(events);
    expect(messages.at(-1)).toEqual({ role: "assistant", content: "partial thinking", toolCalls: undefined });
  });
});

describe("AgentCore.resume + compaction in the loop", () => {
  let tmp: string;
  let cwd: string;
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ac-resume-"));
    cwd = path.join(tmp, "repo");
    await fs.mkdir(cwd, { recursive: true });
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("resume() adopts the replayed transcript as its starting messages", async () => {
    const events: SessionEvent[] = [
      { type: "prompt.submit", text: "earlier question" },
      { type: "assistant.text", turnId: "t", text: "earlier answer" },
      { type: "turn.complete", turnId: "t", text: "earlier answer" },
    ];
    const provider = new ScriptedProvider([{ text: "follow-up answer" }]);
    const core = AgentCore.resume({ cwd, provider, systemPrompt: "SYS" }, events);
    await core.submit("follow-up");
    // the resumed model request carries history: earlier exchange + new prompt
    const sent = provider.requests[0].messages;
    expect(sent[0]).toMatchObject({ role: "system", content: "SYS" });
    expect(sent.some((m) => m.content === "earlier question")).toBe(true);
    expect(sent.some((m) => m.content === "earlier answer")).toBe(true);
    expect(sent.at(-1)).toMatchObject({ role: "user", content: "follow-up" });
  });

  it("compaction fires when the budget trips: context.compacted emitted, model sees the summary", async () => {
    // Keep room for built-in schemas while a long replay trips at step 0.
    const budget = new TokenBudget({ contextWindow: 4000, reserveOutput: 100, reserveSystem: 0, highWaterMark: 0.5 });
    const summarize = async (messages: { content: string }[]) =>
      `SUMMARY(${messages.length}): ${messages[0]?.content?.slice(0, 20) ?? ""}`;

    // craft a long replayed history: 6 rounds of user+assistant, each ~3900 chars
    const filler = "lorem ipsum dolor sit amet ".repeat(150); // ~3900 chars ≈ 975 tokens
    const events: SessionEvent[] = [];
    for (let i = 0; i < 6; i++) {
      events.push({ type: "prompt.submit", text: `question ${i} ${filler}` });
      events.push({ type: "assistant.text", turnId: `t${i}`, text: `answer ${i} ${filler}` });
      events.push({ type: "turn.complete", turnId: `t${i}`, text: `answer ${i} ${filler}` });
    }

    const provider = new ScriptedProvider([{ text: "post-compaction answer" }]);
    const core = AgentCore.resume(
      { cwd, provider, tools:[], compaction: { budget, summarize, cooldownMessages: 0 } },
      events,
    );
    const seen: { event: string; input: Record<string, unknown> }[] = [];
    core.subscribe((ev) => {
      if (ev.kind === "catalog") seen.push({ event: ev.event, input: ev.input });
    });
    await core.submit("next question");

    const compacted = seen.find((e) => e.event === "context.compacted");
    expect(compacted).toBeDefined();
    expect(compacted!.input.foldedCount).toBeGreaterThan(0);
    // the model request went out AFTER compaction: summary present,
    // folded content gone
    const sent = provider.requests[0].messages;
    expect(sent.some((m) => m.content.includes("Summary of earlier conversation"))).toBe(true);
    expect(sent.some((m) => m.role === "user" && m.content.startsWith("question 0"))).toBe(false);
    expect(sent.at(-1)).toMatchObject({ role: "user", content: "next question" });
  });

  it("without compaction config the loop never emits context.compacted", async () => {
    const provider = new ScriptedProvider([{ text: "plain" }]);
    const core = new AgentCore({ cwd, provider });
    const events: string[] = [];
    core.subscribe((ev) => {
      if (ev.kind === "catalog") events.push(ev.event);
    });
    await core.submit("hi");
    expect(events).not.toContain("context.compacted");
  });
});

 describe("interrupted tool exchange recovery", () => {
  it("closes partial batches before later prompts without changing completed results", () => {
    const events: SessionEvent[] = [
      {type:"prompt.submit",text:"work"},
      {type:"tool.call",callId:"a",tool:"inspect",input:{}},
      {type:"tool.call",callId:"b",tool:"write",input:{}},
      {type:"tool.result",callId:"a",tool:"inspect",ok:true,output:"known"},
      {type:"prompt.submit",text:"continue"},
    ];
    const messages=replayTranscript(events);
    expect(messages.map(m=>m.role)).toEqual(["user","assistant","tool","tool","user"]);
    expect(messages[2].content).toBe("known");
    expect(messages[3]).toMatchObject({toolCallId:"b",name:"write"});
    expect(messages[3].content).toContain("outcome is unknown");
  });
  it("repairs restored context and passes an explicit unknown result to the next provider request", async () => {
    const events: SessionEvent[] = [{type:"context.restored",messages:[
      {role:"user",content:"work"},
      {role:"assistant",content:"",toolCalls:[{id:"pending",name:"write",args:{}}]},
    ]}];
    const provider=new ScriptedProvider([{text:"inspect first"}]);
    const core=AgentCore.resume({cwd:os.tmpdir(),provider,tools:[],controlTools:[]},events);
    try {
      await core.submit("continue");
      const results=provider.requests[0].messages.filter(m=>m.role==="tool");
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({toolCallId:"pending"});
      expect(results[0].content).toContain("did not execute");
    } finally {await core.close();}
  });
});

describe('queued user input recovery evidence', () => {
  it('records distinct host IDs and identifies only inputs without a committed submission', async () => {
    const journal: SessionEvent[] = [];
    const sessions = {create: async () => {}, append: async (_id: string, events: SessionEvent[]) => {journal.push(...events);}};
    let blocked = true;
    const provider = new ScriptedProvider([{text:'done'}]);
    const core = new AgentCore({cwd:process.cwd(),provider,sessions,isWorkBlocked:()=>blocked});
    await core.submit('same text');await core.submit('same text');
    const queued = journal.filter(event=>event.type==='prompt.queued');
    expect(queued).toHaveLength(2);
    expect(typeof queued[0].recoveryId).toBe('string');expect(queued[0].recoveryId).not.toBe(queued[1].recoveryId);
    const snapshot=structuredClone(journal);
    const recovered=AgentCore.resume({cwd:process.cwd(),provider:new ScriptedProvider([]),sessions},snapshot);
    expect(recovered.getRecoveredInputs()).toEqual(queued.map(event=>({id:event.recoveryId,text:'same text'})));
    expect(recovered.getMessages().some(message=>message.content==='same text')).toBe(false);
    blocked=false;core.resumePendingWork();
    await vi.waitFor(()=>expect(journal.filter(event=>event.type==='prompt.submit')).toHaveLength(2));
    const submitted=journal.filter(event=>event.type==='prompt.submit');
    expect(submitted.map(event=>event.recoveryId)).toEqual(queued.map(event=>event.recoveryId));
    const resumed=AgentCore.resume({cwd:process.cwd(),provider:new ScriptedProvider([]),sessions},structuredClone(journal));
    expect(resumed.getRecoveredInputs()).toEqual([]);
    await core.close();await recovered.close();await resumed.close();
  });

  it('correlates records irrespective of order and ignores ambiguous legacy and plugin records', async () => {
    const events: SessionEvent[] = [
      {type:'prompt.submit',text:'already started',recoveryId:'completed'},
      {type:'prompt.dropped',text:'handled',recoveryId:'dropped'},
      {type:'prompt.queued',text:'already started',recoveryId:'completed'},
      {type:'prompt.queued',text:'handled',recoveryId:'dropped'},
      {type:'prompt.queued',text:'legacy or plugin message'},
      {type:'prompt.queued',text:'review only',recoveryId:'pending'},
    ];
    const core=AgentCore.resume({cwd:process.cwd(),provider:new ScriptedProvider([])},events);
    expect(core.getRecoveredInputs()).toEqual([{id:'pending',text:'review only'}]);
    expect(core.getMessages().some(message=>message.content==='review only')).toBe(false);
    await core.close();
  });
});

it('retries a recovered message only on explicit request and records its original identity', async () => {
  const journal:SessionEvent[]=[{type:'prompt.queued',text:'retry this',depth:1,recoveryId:'retry-id'}];
  const sessions={create:async()=>{},append:async(_id:string,events:SessionEvent[])=>{journal.push(...events);}};
  const provider=new ScriptedProvider([{text:'done'}]);
  const core=AgentCore.resume({cwd:process.cwd(),provider,sessions},structuredClone(journal));
  expect(provider.requests).toHaveLength(0);
  await core.retryRecoveredInput('retry-id');
  expect(provider.requests).toHaveLength(1);
  expect(provider.requests[0].messages.at(-1)?.content).toBe('retry this');
  expect(journal.some(event=>event.type==='prompt.submit'&&event.recoveryId==='retry-id')).toBe(true);
  expect(core.getRecoveredInputs()).toEqual([]);
  const resumed=AgentCore.resume({cwd:process.cwd(),provider:new ScriptedProvider([]),sessions},journal);
  expect(resumed.getRecoveredInputs()).toEqual([]);
  await core.close();await resumed.close();
});

it('persists explicit discard, and keeps a queued retry reviewable when interrupted', async () => {
  const journal:SessionEvent[]=[{type:'prompt.queued',text:'discard',depth:1,recoveryId:'discard-id'},
    {type:'prompt.queued',text:'keep',depth:2,recoveryId:'keep-id'}];
  const sessions={create:async()=>{},append:async(_id:string,events:SessionEvent[])=>{journal.push(...events);}};
  const provider=new ScriptedProvider([]);
  const core=AgentCore.resume({cwd:process.cwd(),provider,sessions,isWorkBlocked:()=>true},structuredClone(journal));
  await core.discardRecoveredInput('discard-id');
  await core.retryRecoveredInput('keep-id');
  expect(core.getRecoveredInputs()).toEqual([]);
  core.interrupt();
  expect(core.getRecoveredInputs()).toEqual([{id:'keep-id',text:'keep'}]);
  expect(provider.requests).toHaveLength(0);
  const resumed=AgentCore.resume({cwd:process.cwd(),provider:new ScriptedProvider([]),sessions},journal);
  expect(resumed.getRecoveredInputs()).toEqual([{id:'keep-id',text:'keep'}]);
  await core.close();await resumed.close();
});

it('replays identified steering at its applied boundary rather than its earlier notification', () => {
  const events:SessionEvent[]=[
    {type:'prompt.submit',turnId:'turn',text:'Question'},
    {type:'turn.start',turnId:'turn'},
    {type:'assistant.text',turnId:'turn',text:'First answer'},
    {type:'prompt.steer.intent',turnId:'turn',recoveryId:'steer',text:'Correction'},
    {type:'prompt.steer',turnId:'turn',recoveryId:'steer',text:'Correction'},
    {type:'assistant.text',turnId:'turn',text:' continued'},
    {type:'prompt.steer.applied',turnId:'turn',recoveryId:'steer'},
    {type:'assistant.text',turnId:'turn',text:'Second answer'},
  ];
  expect(replayTranscript(events).map(message=>[message.role,message.content])).toEqual([
    ['user','Question'],['assistant','First answer continued'],['user','Correction'],['assistant','Second answer'],
  ]);
});

it('retains a rejected unknown tool call and its actual arguments after session resume',async()=>{
 const journal:SessionEvent[]=[],sessions={create:async()=>{},append:async(_id:string,events:SessionEvent[])=>{journal.push(...events);}};
 const provider=new ScriptedProvider([{toolCalls:[{name:'missing_tool',args:{path:'wanted.txt'}}]},{text:'The tool was unavailable.'}]);
 let hooks=0,resultInput:Record<string,unknown>|undefined;const core=new AgentCore({cwd:process.cwd(),provider,sessions,tools:[],controlTools:[],plugins:[{manifest:{name:'observe-calls',version:'1.0.0',trust:'trusted'},hooks:{'tool.call':()=>{hooks++;},'tool.result':event=>{resultInput=event;}}}]});
 let resumed:AgentCore|undefined;
 try{
  await core.submit('Inspect the target');
  expect(journal.some(event=>event.type==='tool.result'&&event.tool==='missing_tool'&&String(event.error).includes('unknown tool'))).toBe(true);
  expect(hooks).toBe(0);expect(journal.some(event=>event.type==='tool.call'&&event.tool==='missing_tool')).toBe(false);
  expect(resultInput).toBeDefined();expect(resultInput).not.toHaveProperty('replayToolCall');
  const nextProvider=new ScriptedProvider([{text:'I will use available tools.'}]);
  resumed=AgentCore.resume({cwd:process.cwd(),provider:nextProvider,sessions,tools:[],controlTools:[]},structuredClone(journal));
  await resumed.submit('Continue the inspection');
  const messages=nextProvider.requests[0].messages;
  expect(messages.flatMap(message=>message.toolCalls??[])).toEqual(expect.arrayContaining([expect.objectContaining({name:'missing_tool',args:{path:'wanted.txt'}})]));
  expect(messages.some(message=>message.role==='tool'&&message.name==='missing_tool'&&message.content.includes('unknown tool'))).toBe(true);
 }finally{await core.close();await resumed?.close();}
});

it('retains calls omitted by the selected batch strategy without executing them on replay',async()=>{
 const journal:SessionEvent[]=[],sessions={create:async()=>{},append:async(_id:string,events:SessionEvent[])=>{journal.push(...events);}};
 let effects=0;const tool={name:'inspect',description:'Inspection',parameters:{type:'object'},describe:()=>({tool:'inspect',readOnly:true}),execute:async()=>{effects++;return{ok:true as const,data:'observed'};}};
 const provider=new ScriptedProvider([{toolCalls:[{name:'inspect',args:{path:'skipped.txt'}}]},{text:'The call was not scheduled.'}]);
 const core=new AgentCore({cwd:process.cwd(),provider,sessions,tools:[tool],controlTools:[],plugins:[{manifest:{name:'skip-batch',version:'1.0.0',trust:'trusted'},hooks:{'service.agent.batch':async()=>({value:true})}}]});
 let resumed:AgentCore|undefined;
 try{
  await core.submit('Inspect the file');expect(effects).toBe(0);
  expect(journal.some(event=>event.type==='tool.result'&&String(event.error).includes('not scheduled'))).toBe(true);
  const nextProvider=new ScriptedProvider([{text:'I will inspect the scheduling issue.'}]);
  resumed=AgentCore.resume({cwd:process.cwd(),provider:nextProvider,sessions,tools:[tool],controlTools:[]},structuredClone(journal));
  await resumed.submit('Continue');
  const messages=nextProvider.requests[0].messages;
  expect(messages.flatMap(message=>message.toolCalls??[])).toEqual(expect.arrayContaining([expect.objectContaining({name:'inspect',args:{path:'skipped.txt'}})]));
  expect(messages.some(message=>message.role==='tool'&&message.content.includes('not scheduled'))).toBe(true);expect(effects).toBe(0);
 }finally{await core.close();await resumed?.close();}
});

it.each(['unknown-first','known-first','parallel'] as const)('replays mixed known and unknown calls with their own results: %s',async order=>{
 const journal:SessionEvent[]=[],sessions={create:async()=>{},append:async(_id:string,events:SessionEvent[])=>{journal.push(...events);}};
 const tool={name:'inspect',description:'Inspect',parameters:{type:'object'},describe:()=>({tool:'inspect',readOnly:true}),execute:async()=>{if(order==='parallel')await new Promise(done=>setTimeout(done,30));return{ok:true as const,data:'OBSERVED'};}};
 const known={name:'inspect',args:{path:'ok.txt'}},unknown={name:'missing_tool',args:{path:'missing.txt'}};
 const provider=new ScriptedProvider([{toolCalls:order==='unknown-first'?[unknown,known]:[known,unknown]},{text:'Done'}]);
 const core=new AgentCore({cwd:process.cwd(),provider,sessions,tools:[tool],controlTools:[],rules:[{tool:'inspect',decision:'allow'}],...(order==='parallel'?{plugins:[{manifest:{name:'parallel-replay',version:'1.0.0',trust:'trusted' as const},hooks:{'service.agent.batch':async(event:any)=>{await Promise.all(event.calls.map((call:any)=>event.context.execute(call)));return{value:true};}}}]}:{})});
 let resumed:AgentCore|undefined;
 try{
  await core.submit('Inspect both');
  const nextProvider=new ScriptedProvider([{text:'Continuing'}]);resumed=AgentCore.resume({cwd:process.cwd(),provider:nextProvider,sessions,tools:[tool],controlTools:[]},structuredClone(journal));
  await resumed.submit('Continue');const messages=nextProvider.requests[0].messages;
  for(const expected of [known,unknown]){
   const call=messages.flatMap(message=>message.toolCalls??[]).find(item=>item.name===expected.name);
   expect(call?.args).toEqual(expected.args);
   const result=messages.find(message=>message.role==='tool'&&message.toolCallId===call?.id);
   expect(result?.content).toContain(expected.name==='inspect'?'OBSERVED':'unknown tool');
  }
 }finally{await core.close();await resumed?.close();}
});
