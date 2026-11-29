import type { SessionEvent } from '@agent-compositor/session';
import { expect, it, vi } from 'vitest';
import { AgentCore, ScriptedProvider, type ModelProvider } from '../src/index.js';
import type { BackgroundTaskSummary } from '@agent-compositor/events';

const action = (core:AgentCore, service:string, input:Record<string,unknown>) =>
  core.host.emit(service,input).then(result=>result.value);
const outputs = (provider:ScriptedProvider) => provider.requests.flatMap(request=>{
  const message = request.messages.at(-1);
  if (message?.role !== 'tool') return [];
  return [message.content.startsWith('{') ? JSON.parse(message.content) : message.content];
});

it.each(['foreground','background'] as const)('shares the durable owning plan with a %s worker and keeps its role limits',async mode=>{
  const journal: SessionEvent[] = [];
  const reviewed: any[] = [];
  const provider = new ScriptedProvider([
    {toolCalls:[{name:'task_get',args:{taskId:'1'}}]},
    {toolCalls:[{name:'task_update',args:{taskId:'1',status:'in_progress'}}]},
    {toolCalls:[{name:'task_update',args:{taskId:'1',status:'completed'}}]},
    {toolCalls:[{name:'task_create',args:{subject:'Restricted creation',description:''}}]},
    {text:'Worker finished.'},
  ]);
  const core = new AgentCore({
    cwd:process.cwd(),provider,
    sessions:{async create(){},async append(_id,events){journal.push(...events);}},
    subagentTypes:{reviewer:{instructions:'Verify the current plan item.',allowedTools:['task_get','task_update']}},
  });
  const independent = new AgentCore({cwd:process.cwd(),provider:new ScriptedProvider([])});
  let restored: AgentCore | undefined;
  const seen: unknown[] = [];
  core.subscribe(event=>{
    if (event.kind==='catalog' && event.event==='plan.tasks.updated')
      seen.push({sessionId:event.input.sessionId,tasks:core.listPlanTasks()});
  });
  // Register the review on the owning Core only. Worker-side plugin setup
  // cannot bypass a policy that belongs to the session's plan.
  core.host.registerPlugin({name:'plan-review',version:'1.0.0',trust:'trusted'},{
    'plan.task.complete.prepare':input=>{
      reviewed.push(input);
      return {deny:'Owning session requires another check'};
    },
  });
  try {
    await core.invokeTool('task_create',{subject:'Verify outcome',description:'Run the baseline checks'});
    if (mode==='foreground') {
      expect(await action(core,'service.agent.spawn',{prompt:'Review plan task 1',agentId:'foreground-reviewer',agentType:'reviewer'}))
        .toMatchObject({value:{agentId:'foreground-reviewer',output:'Worker finished.'}});
    } else {
      const admission = await action(core,'service.agent.task.start',{prompt:'Review plan task 1',agentType:'reviewer'});
      expect(admission).toMatchObject({value:{status:'running'}});
      await vi.waitFor(()=>expect(core.listBackgroundTasks()[0]?.status).toBe('completed'));
    }
    const [lookup,claim,denial,unavailable] = outputs(provider);
    expect(lookup.task).toMatchObject({id:'1',subject:'Verify outcome',description:'Run the baseline checks'});
    expect(claim).toMatchObject({success:true,updatedFields:expect.arrayContaining(['status','owner'])});
    expect(denial).toMatchObject({success:false,error:'Owning session requires another check'});
    expect(JSON.stringify(unavailable)).toMatch(/task_create|unavailable|unknown tool/i);
    const list = core.listPlanTasks();
    const id = mode==='foreground' ? 'foreground-reviewer' : expect.any(String);
    expect(list).toMatchObject([{id:'1',status:'in_progress',owner:id}]);
    expect(reviewed).toEqual([{id:'1',subject:'Verify outcome',description:'Run the baseline checks',
      agentId:list[0].owner,agentType:'reviewer'}]);
    expect(seen).toEqual([
      {sessionId:core.sessionId,tasks:[{id:'1',subject:'Verify outcome',status:'pending',owner:undefined,blockedBy:[]}]},
      {sessionId:core.sessionId,tasks:list},
    ]);
    expect(independent.listPlanTasks()).toEqual([]);
    expect(provider.requests[0].tools.map(tool=>tool.name)).toEqual(['task_get','task_update']);
    expect(JSON.stringify(provider.requests[0].messages)).toContain('Your plan owner ID');
    restored = AgentCore.resume({cwd:process.cwd(),sessionId:core.sessionId,provider:new ScriptedProvider([])},journal);
    expect(restored.listPlanTasks()).toEqual(list);
  } finally {
    await Promise.all([core.close(),independent.close(),restored?.close()]);
  }
});

it('revokes a detached worker\'s access across clear before an old mutation can enter the new plan',async ()=>{
  const provider = new ScriptedProvider([
    {toolCalls:[{name:'task_create',args:{subject:'Old worker task',description:''}}],hold:true},
    {text:'Old worker finished.'},
  ]);
  const core = new AgentCore({cwd:process.cwd(),provider});
  let worker: Promise<unknown> | undefined;
  try {
    await core.invokeTool('task_create',{subject:'Previous plan task',description:''});
    worker = action(core,'service.agent.spawn',{prompt:'Hold the old worker',detached:true});
    await vi.waitFor(()=>expect(provider.requests).toHaveLength(1));
    core.clear();
    expect(await core.invokeTool('task_create',{subject:'New plan task',description:''}))
      .toMatchObject({ok:true,output:{task:{id:'2'}}});
    provider.release();
    expect(await worker).toMatchObject({value:{output:'Old worker finished.'}});
    expect(JSON.stringify(outputs(provider))).toContain('The session plan is unavailable.');
    expect(core.listPlanTasks()).toMatchObject([{id:'2',subject:'New plan task'}]);
  } finally {
    provider.release();
    await core.close();
    await worker?.catch(()=>{});
  }
});

it('gives nested workers the owning plan and only their own owner ID',async ()=>{
  const provider = new ScriptedProvider([
    {toolCalls:[{name:'task',args:{prompt:'Claim task 1'}}]},
    {toolCalls:[{name:'task_update',args:{taskId:'1',status:'in_progress'}}]},
    {text:'Inner worker claimed the task.'},
    {text:'Outer worker finished.'},
  ]);
  const core = new AgentCore({cwd:process.cwd(),provider});
  try {
    await core.invokeTool('task_create',{subject:'Shared item',description:''});
    expect(await action(core,'service.agent.spawn',{prompt:'Delegate task 1',agentId:'outer-worker-id'}))
      .toMatchObject({value:{output:'Outer worker finished.'}});
    const owner = core.listPlanTasks()[0].owner;
    expect(owner).toEqual(expect.any(String));
    expect(owner).not.toBe('outer-worker-id');
    const instructions = provider.requests[1].messages.filter(message=>message.role==='system')
      .map(message=>message.content).join('\n');
    expect(instructions).toContain(`Your plan owner ID is "${owner}"`);
    expect(instructions).not.toContain('outer-worker-id');
  } finally { await core.close(); }
});

it('keeps one plan owner across background continuations and session replay',async ()=>{
  const journal: SessionEvent[] = [];
  const reviewed: unknown[] = [];
  const observed: string[] = [];
  let release!:()=>void;
  const hold = new Promise<void>(resolve=>{release=resolve;});
  const provider: ModelProvider = {name:'plan-continuation-fixture',async *complete({messages}){
    const prompt = messages.filter(message=>message.role==='user').at(-1)?.content;
    const latest = messages.at(-1);
    if (prompt?.startsWith('Worker ') && latest?.role==='user') {
      observed.push(messages.filter(message=>message.role==='system').map(message=>message.content).join('\n'));
      if (prompt==='Worker finishes') await hold;
      const taskId = prompt==='Worker first' ? '1' : '2';
      yield {type:'tool_call',name:'task_update',id:'update-'+taskId,args:prompt==='Worker finishes'
        ? {taskId:'1',status:'completed'} : {taskId,status:'in_progress'}};
      yield {type:'finish',reason:'tool_calls'};
      return;
    }
    yield {type:'text_delta',text:'Worker step settled.'};
    yield {type:'finish',reason:'stop'};
  }};
  const options = {cwd:process.cwd(),provider,sessionId:'plan-continuation',sessions:{
    async create(){},
    async append(_id:string,events:SessionEvent[]){journal.push(...events);},
  }};
  const first = new AgentCore(options);
  let reopened:AgentCore|undefined;
  let final:AgentCore|undefined;
  const launch = async (core:AgentCore,args:Record<string,unknown>)=>{
    const result = await core.invokeTool('task',args);
    expect(result,result.error).toMatchObject({ok:true});
    return result.output as BackgroundTaskSummary;
  };
  const finish = (core:AgentCore,id:string) =>
    vi.waitFor(()=>expect(core.listBackgroundTasks().find(task=>task.id===id)?.status).toBe('completed'));
  try {
    for (const subject of ['First assigned item','Next assigned item'])
      await first.invokeTool('task_create',{subject,description:''});
    const original = await launch(first,{prompt:'Worker first',runInBackground:true});
    await finish(first,original.id);
    expect(first.listPlanTasks()[0]).toMatchObject({owner:original.id,status:'in_progress'});
    await first.close();

    reopened = AgentCore.resume(options,journal);
    reopened.host.registerPlugin({name:'continued-review',version:'1.0.0',trust:'trusted'},{
      'plan.task.complete.prepare':input=>{reviewed.push(input);},
    });
    const next = await launch(reopened,{prompt:'Worker finishes',resumeFromTaskId:original.id});
    expect(next.id).not.toBe(original.id);
    expect(next.planOwnerId).toBe(original.id);
    const duplicate = await action(reopened,'service.agent.task.continue',{id:original.id,prompt:'Duplicate continuation'});
    expect(duplicate).toEqual({deny:'This plan owner already has an active background run.'});
    expect(reopened.canContinueBackgroundTask(original.id)).toBe(false);
    release();
    await finish(reopened,next.id);
    expect(reopened.listPlanTasks()[0]).toMatchObject({owner:original.id,status:'completed'});
    expect(reviewed).toEqual([expect.objectContaining({id:'1',agentId:next.id,planOwnerId:original.id})]);
    await reopened.close();

    final = AgentCore.resume(options,journal);
    expect(final.listBackgroundTasks().find(task=>task.id===next.id)?.planOwnerId).toBe(original.id);
    const third = await launch(final,{prompt:'Worker claims next',resumeFromTaskId:next.id});
    expect(third.id).not.toBe(next.id);
    expect(third.planOwnerId).toBe(original.id);
    await finish(final,third.id);
    expect(final.listPlanTasks()[1]).toMatchObject({owner:original.id,status:'in_progress'});
    expect(observed).toHaveLength(3);
    expect(observed.every(instructions=>instructions.includes(`Your plan owner ID is "${original.id}"`))).toBe(true);
  } finally {
    release();
    await Promise.all([first.close(),reopened?.close(),final?.close()]);
  }
});

it.each(['allowed','denied'] as const)('refreshes open assignment IDs at the next worker step with task_get %s',async access=>{
  const snapshots: (string | undefined)[] = [];
  const journal: SessionEvent[] = [];
  const gates = Array.from({length:2},()=>{
    let release!:()=>void;
    const promise = new Promise<void>(resolve=>{release=resolve;});
    return {promise,release};
  });
  const provider: ModelProvider = {name:'live-plan-assignment-fixture',async *complete({messages}){
    if (messages.some(message=>message.role==='user'&&message.content==='Wait for assignments')) {
      const step = snapshots.length;
      snapshots.push(messages.find(message=>message.role==='system'&&message.content.startsWith('Current session plan assignments:'))?.content);
      if (step < gates.length) {
        await gates[step].promise;
        yield {type:'tool_call',name:'task_update',id:'boundary-'+step,args:{taskId:'2'}};
        yield {type:'finish',reason:'tool_calls'};
        return;
      }
    }
    yield {type:'text_delta',text:'Worker finished.'};
    yield {type:'finish',reason:'stop'};
  }};
  const core = new AgentCore({cwd:process.cwd(),provider,
    rules:access==='denied'?[{tool:'task_get',decision:'deny'}]:[],
    sessions:{async create(){},async append(_id,events){journal.push(...events);}},
  });
  try {
    await core.invokeTool('task_create',{subject:'Private assigned title',description:'Private assigned details'});
    await core.invokeTool('task_create',{subject:'Another worker is blocked',description:'Other private details'});
    const worker = await core.invokeTool('task',{prompt:'Wait for assignments',runInBackground:true});
    expect(worker).toMatchObject({ok:true});
    const {id} = worker.output as BackgroundTaskSummary;
    await vi.waitFor(()=>expect(snapshots).toHaveLength(1));
    expect(snapshots[0]).toBeUndefined();
    const update = (args:Record<string,unknown>) => action(core,'service.plan.task',{action:'update',...args});
    expect(await update({taskId:'2',owner:'other-worker'})).toMatchObject({value:{success:true}});
    expect(await update({taskId:'1',owner:id,addBlockedBy:['2']})).toMatchObject({value:{success:true}});
    gates[0].release();
    await vi.waitFor(()=>expect(snapshots).toHaveLength(2));
    if (access==='allowed') {
      expect(snapshots[1]).toContain('{"items":[{"id":"1","status":"pending","blocked":true}],"omitted":0}');
      expect(snapshots[1]).not.toContain('Private assigned');
      expect(snapshots[1]).not.toContain('"id":"2"');
    } else expect(snapshots[1]).toBeUndefined();
    expect(await update({taskId:'1',owner:'other-worker'})).toMatchObject({value:{success:true}});
    gates[1].release();
    await vi.waitFor(()=>expect(core.listBackgroundTasks().find(task=>task.id===id)?.status).toBe('completed'));
    if (access==='allowed') expect(snapshots[2]).toContain('You have no open plan assignments.');
    else expect(snapshots[2]).toBeUndefined();
    expect(JSON.stringify(journal)).not.toContain('Current session plan assignments:');
  } finally {
    gates.forEach(gate=>gate.release());
    await core.close();
  }
});
