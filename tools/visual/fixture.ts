import {btwProvider} from './btw-sample.js';
import {authorReply} from "./author-sample.js";
import {workspaceReply} from "./workspaces-sample.js";
import {uxTool,uxReply} from "./ux-sample.js";
import {historyReply} from "./history-sample.js";
import {questionsSample,questionsReply} from "./questions-sample.js";
import {markdownSample} from "./markdown-sample.js";
import {backgroundProvider} from './background-sample.js';
import {performanceProvider,profilePerformanceFixture} from './performance-sample.js';
import { buildApp } from "../../packages/app/src/build.js";
import { runTui } from "../../packages/app/src/tui.js";
import { ScriptedProvider, type ModelProvider } from "../../packages/core/src/provider.js";

function withMcpProgress(fallback: ModelProvider): ModelProvider {
  if (!process.env.VISUAL_MCP_PROGRESS) return fallback;
  return {
    name: fallback.name,
    async *complete(request) {
      const text = request.messages.findLast(message => message.role === 'user')?.content;
      if (text !== 'Inspect live MCP progress' && text !== 'Interrupt live MCP progress') {
        yield* fallback.complete(request);
      } else if (request.messages.at(-1)?.role === 'user') {
        yield { type: 'tool_call', id: 'mcp-progress-fixture', name: 'mcp_call',
          args: { action: 'call', server: 'local', tool: text.startsWith('Interrupt') ? 'hold' : 'read' } };
        yield { type: 'finish', reason: 'tool_calls' };
      } else {
        yield { type: 'text_delta', text: 'The local fixture finished.' };
        yield { type: 'finish', reason: 'stop' };
      }
    },
  };
}
const proofProvider={name:"harness-proof",async *complete(req:any){
  const prompt=req.messages.filter((m:any)=>m.role==='user').at(-1)?.content??'';
  if (prompt.startsWith('/workflow Inspect the repository fixtures\n\n')) {
    if (!prompt.includes('The user selected a dynamic workflow for this turn.')) throw Error('Workflow launch guidance is missing');
    if (req.messages.at(-1)?.role === 'user') {
      yield { type: 'tool_call' as const, id: 'workflow-proof', name: 'workflow_run', args: {
        action: 'start', title: 'Repository audit proof', concurrency: 2, stages: [
          { id: 'discover', title: 'Discover work', phase: 'Inspect', prompt: 'PROOF_DISCOVER', expand: true },
          { id: 'verify', title: 'Verify combined result', phase: 'Verify', prompt: 'PROOF_VERIFY', dependsOn: ['discover'] },
        ],
      } };
      yield { type: 'finish' as const, reason: 'tool_calls' as const };
      return;
    }
    yield { type: 'text_delta' as const, text: 'Workflow started · /workflows [workflow running]' };
  }
  else if(prompt.startsWith('PROOF_DISCOVER'))yield{type:'text_delta' as const,text:JSON.stringify([{id:'a',title:'Inspect source',prompt:'PROOF_WORKER_A'},{id:'b',title:'Inspect tests',prompt:'PROOF_WORKER_B'}])};
  else if(prompt.startsWith('PROOF_WORKER')){const{access}=await import('node:fs/promises');while(true){req.signal.throwIfAborted();if(await access(process.argv[2]+'/proof-release.txt').then(()=>true,()=>false))break;await new Promise(r=>setTimeout(r,50));}yield{type:'text_delta' as const,text:'Worker evidence verified'};}
  else yield{type:'text_delta' as const,text:prompt.startsWith('Automated workflow completion')?'Workflow completion delivered to main agent':prompt.startsWith('PROOF_VERIFY')?'Combined verification complete':'Main session remains responsive'};
  yield{type:'finish' as const,reason:'stop' as const};
}};
const recoveryProvider={name:'recovery-proof',async *complete(req:any){
  const text=req.messages.filter((message:any)=>message.role==='user').at(-1)?.content;
  if(text==='HOLD_FOR_RECOVERY'){
    yield {type:'text_delta' as const,text:'RECOVERY_HOLDING'};
    await new Promise<void>(resolve=>req.signal.addEventListener('abort',()=>resolve(),{once:true}));
  } else yield {type:'text_delta' as const,text:'RECOVERY_RETRIED'};
  yield {type:'finish' as const,reason:'stop' as const};
}};
const marketplaceScript = new ScriptedProvider([{text:'AGENT_BUSY: the model is still working.',hold:true},{toolCalls:[{name:'ask_user',args:{question:'AGENT_QUESTION: choose when to continue',options:['Continue','Cancel']}}]},{text:'AGENT_DONE: question answered.'}]);
const marketplaceProvider = {name:'marketplace-proof',async *complete(req:any){
  const latest = req.messages.filter((message:any)=>message.role==='user').at(-1);
  if(JSON.stringify(latest?.content).includes('CANCEL_PENDING_CHECK')) {
    yield {type:'text_delta' as const,text:'CANCEL_SHOULD_NOT_RUN'};
    yield {type:'finish' as const,reason:'stop' as const};
  } else if(JSON.stringify(latest?.content).includes('BARRIER_PENDING_CHECK')) {
    yield {type:'text_delta' as const,text:'BARRIER_COMPLETED_CHECK'};
    yield {type:'finish' as const,reason:'stop' as const};
  } else yield* marketplaceScript.complete(req);
}};
const advisorProvider = {name:'advisor-proof',async *complete(request: import('@agent-compositor/core').CompletionRequest) {
  const messages = request.messages;
  const last = messages.at(-1);
  if (request.profile === 'default') {
    const {access} = await import('node:fs/promises');
    while (!await access(process.env.VISUAL_OUTPUT + '/advisor-release').then(()=>true,()=>false)) {
      request.signal.throwIfAborted();
      await new Promise(resolve=>setTimeout(resolve, 30));
    }
    yield {type:'text_delta' as const,text:'Check the contract against the evidence'};
  } else if (last?.role === 'tool' && last.content.includes('Check the contract against the evidence')) {
    yield {type:'text_delta' as const,text:'Advisor guidance verified'};
  } else if (request.tools.some(tool=>tool.name==='advisor')) {
    yield {type:'tool_call' as const,id:'advisor-proof',name:'advisor',args:{}};
    yield {type:'finish' as const,reason:'tool_calls' as const};
    return;
  } else yield {type:'text_delta' as const,text:'Working without the advisor'};
  yield {type:'finish' as const,reason:'stop' as const};
}};
if(process.env.VISUAL_PERFORMANCE)profilePerformanceFixture();
const standardProvider = withMcpProgress(new ScriptedProvider([
    { text: "I will update the project task list.", toolCalls: [{ name: "todo", args: { todos: [
      { content: "Inspect project", status: "completed" },
      { content: "Build interactive UI", status: "in_progress" },
      { content: "Verify drag and persistence", status: "pending" },
    ] } }], usage: { inputTokens: 1200, outputTokens: 140 } },
    { text: "## Todos updated\nThe interface is ready for **visual verification**.\n\nOpen `/todos` to see the task list." },
    { toolCalls: [{ name: "task", args: { prompt: "Inspect task status" } }] },
    { toolCalls: [{ name: "ask_user", args: { question: "Choose report detail", options: ["Compact", "Detailed"] } }] },
    { text: "Child inspection completed with the selected detail." },
    { text: "Delegation complete." },
    { toolCalls: [{name:"write",args:{path:"review-demo.txt",content:"A reviewable change\nWritten by the agent\n"}}] },
    { text: "Review change prepared." },
    { text: "Independent agent response" },
]));
const app = await buildApp({
  pluginDirs: [...(process.env.VISUAL_ONBOARDING?[]:[new URL('../../plugins',import.meta.url).pathname]),...(process.env.VISUAL_PLUGIN_DIR?[process.env.VISUAL_PLUGIN_DIR]:[]),...(process.env.VISUAL_HARNESS?[new URL('./harness-plugin',import.meta.url).pathname]:[])],
  ...(process.env.VISUAL_CERT_PLUGIN?{sessionId:'visual-certification'}:{}),
  ...(process.env.VISUAL_RECOVERY?{sessionId:'visual-recovery',resumeSessionId:'visual-recovery',resumeIfPresent:true}:{}),
  cwd: process.argv[2], env: { HOME: process.env.VISUAL_WORKSPACES?process.env.HOME:process.argv[2], XDG_CONFIG_HOME: `${process.argv[2]}/xdg` },
  provider: process.env.VISUAL_ADVISOR?advisorProvider:process.env.VISUAL_RECOVERY?recoveryProvider:process.env.VISUAL_ONBOARDING?undefined:process.env.VISUAL_CERT_PLUGIN==='resources'?new ScriptedProvider([{text:'RESOURCE_AGENT_WORKING',hold:true}]):process.env.VISUAL_CERT_PLUGIN==='btw'?btwProvider:process.env.VISUAL_CERT_PLUGIN==='auto-approve'?new ScriptedProvider([{text:'CONTROL_AGENT_WORKING',hold:true},{text:'CONTROL_AGENT_DONE'}]):process.env.VISUAL_CERT_PLUGIN==='test-reports'?new ScriptedProvider([{text:'REPORT_AGENT_WORKING',hold:true},{text:'REPORT_AGENT_DONE'}]):process.env.VISUAL_CERT_PLUGIN==='ci-review'?new ScriptedProvider([{text:'CI_AGENT_WORKING',hold:true},{text:'CI_AGENT_DONE'}]):process.env.VISUAL_CERT_PLUGIN==='project-checks'?new ScriptedProvider([{text:'CHECK_AGENT_WORKING',hold:true},{text:'CHECK_AGENT_DONE'}]):process.env.VISUAL_CERT_PLUGIN==='git-review'?new ScriptedProvider([{text:'GIT_AGENT_WORKING',hold:true},{text:'GIT_AGENT_DONE'}]):process.env.VISUAL_MARKETPLACE_BUSY?marketplaceProvider:process.env.VISUAL_PERFORMANCE?performanceProvider:process.env.VISUAL_BACKGROUND?backgroundProvider:process.env.VISUAL_AUTHOR?{name:'author-proof',async *complete(req:any){const reply=authorReply(req.messages);if(reply.call)yield{type:'tool_call' as const,...reply.call};else yield{type:'text_delta' as const,text:reply.text!};yield{type:'finish' as const,reason:reply.call?'tool_calls' as const:'stop' as const};}}:process.env.VISUAL_WORKSPACES?{name:'workspace-proof',async *complete(req:any){const reply=workspaceReply(req.messages);if(reply.call)yield{type:'tool_call' as const,...reply.call};else yield{type:'text_delta' as const,text:reply.text!};yield{type:'finish' as const,reason:reply.call?'tool_calls' as const:'stop' as const};}}:process.env.VISUAL_CONTROLLERS?new ScriptedProvider([{text:'CUSTOM RESPONSE: storage and input verified'},{text:'CUSTOM CONTINUATION: restored history verified'}]):process.env.VISUAL_UX?{name:'ux-proof',async *complete(req:any){const reply=uxReply(req.messages);if(reply)yield{type:'text_delta' as const,text:reply};else yield{type:'tool_call' as const,...uxTool};yield{type:'finish' as const,reason:reply?'stop' as const:'tool_calls' as const};}}:process.env.VISUAL_HISTORY?{name:'history-proof',async *complete(req:any){yield{type:'text_delta' as const,text:historyReply(req.messages)};yield{type:'finish' as const,reason:'stop' as const};}}:process.env.VISUAL_QUESTIONS ? {name:'questions-proof',async *complete(req:any){const reply=questionsReply(req.messages);if(reply)yield{type:'text_delta' as const,text:reply};else yield{type:'tool_call' as const,id:'questionnaire-proof',name:'ask_questions',args:questionsSample};yield{type:'finish' as const,reason:reply?'stop' as const:'tool_calls' as const};}}:process.env.VISUAL_MARKDOWN ? new ScriptedProvider([{text:markdownSample}]):process.env.VISUAL_HARNESS?proofProvider:standardProvider,
});
if(process.env.VISUAL_STEER_RECOVERY){
 const create=app.createCore;
 app.createCore=(...args:Parameters<typeof create>)=>{
  const core=create(...args);core.subscribe(event=>{
   if(event.kind==='catalog'&&event.event==='prompt.steer')void import('node:fs/promises').then(({writeFile})=>writeFile(process.env.VISUAL_OUTPUT!+'/steer-persisted','yes'));
  });return core;
 };
}
if(process.env.VISUAL_QUEUE_WRITE_FAIL||process.env.VISUAL_INPUT_WRITE_FAIL){
 const create=app.createCore;
 app.createCore=(...args:Parameters<typeof create>)=>{
  const core=create(...args);
  core.runtime.setResolver('service.session.append',async({sessionId,cwd,event,data}:any)=>{
   if(event===(process.env.VISUAL_INPUT_WRITE_FAIL?'prompt.input.intent':'prompt.queue.intent'))return {deny:'Visual fixture: journal unavailable'};
   await app.store.create(cwd,{id:sessionId});await app.store.append(sessionId,[{type:event,...data}],cwd);return {value:true};
  });
  return core;
 };
}
if(process.env.VISUAL_ONBOARDING){const{writeFile}=await import('node:fs/promises');const{join}=await import('node:path');await writeFile(join(process.env.VISUAL_OUTPUT!,'onboarding-identity.json'),JSON.stringify({cwd:app.storage.paths.project,state:app.storage.paths.state,home:app.storage.paths.home}));}
const identityPlugin=process.env.VISUAL_IDENTITY_PLUGIN??process.env.VISUAL_CERT_PLUGIN;
if(identityPlugin){
 const{writeFile}=await import('node:fs/promises'),{join,resolve}=await import('node:path');
 const selected=app.plugins.find(p=>p.manifest.name===identityPlugin);
 if(!selected)throw Error('Certification package was not loaded');
 if(process.env.VISUAL_PLUGIN_DIR&&resolve(selected.dir)!==resolve(process.env.VISUAL_PLUGIN_DIR))throw Error('UI scenario loaded a different package copy');
 await writeFile(join(process.env.VISUAL_OUTPUT!,'fixture-identity.json'),JSON.stringify({plugin:selected.manifest.name,version:selected.manifest.version,directory:selected.dir,cwd:app.storage.paths.project,state:app.storage.paths.state}));
}
await runTui(app, process.stdin, process.stdout, process.env.VISUAL_START_HISTORY?"/history":undefined);
