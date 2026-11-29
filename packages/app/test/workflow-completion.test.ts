import {it,expect,afterEach} from 'vitest';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildAppWithPlugins as buildApp} from './plugin-fixture.js';
import {WorkflowEngine} from '../../../plugins/workflows/engine.js';
import {workflowView,workflowControls,stageAction,initialViewState} from '../../../plugins/workflows/view.js';
import {uiTextViewSchema} from '@agent-compositor/events';
import workflowHooks,{dispose as disposeWorkflowViews} from '../../../plugins/workflows/hooks.js';
const roots:string[]=[],apps:Awaited<ReturnType<typeof buildApp>>[]=[];
afterEach(async()=>{for(const app of apps.splice(0))await app.close();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function temp(){const root=await mkdtemp(join(tmpdir(),'workflow-completion-'));roots.push(root);return root;}
async function poll(test:()=>boolean|Promise<boolean>){for(let i=0;i<300;i++){if(await test())return;await new Promise(r=>setTimeout(r,10));}throw Error('Completion did not settle');}
it('keeps detached stages progressing after the launching foreground turn is interrupted',async()=>{
 const cwd=await temp();let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});let workers=0,wakes=0,holding=false;
 const provider={name:'workflow-interrupt-fixture',async *complete(request:any){const index=request.messages.findLastIndex((m:any)=>m.role==='user'),prompt=request.messages[index]?.content??'';
  if(prompt.startsWith('WORKER')){workers++;await gate;yield{type:'text_delta' as const,text:'worker done'};}
  else if(prompt==='START_AND_HOLD'){
   if(!request.messages.slice(index+1).some((m:any)=>m.role==='tool'))yield{type:'tool_call' as const,id:'workflow-start',name:'workflow_run',args:{action:'start',stages:[{id:'a',prompt:'WORKER A'},{id:'b',prompt:'WORKER B',dependsOn:['a']}]}};
   else{holding=true;if(!request.signal.aborted)await new Promise<void>(resolve=>request.signal.addEventListener('abort',()=>resolve(),{once:true}));return;}
  }else{if(prompt.startsWith('Automated workflow completion'))wakes++;yield{type:'text_delta' as const,text:'done'};}
  yield{type:'finish' as const,reason:'stop' as const};
 }};
 const app=await buildApp({cwd,env:{HOME:join(cwd,'home')},agentHub:false,provider,pluginDirs:[join(process.cwd(),'plugins/workflows')]});apps.push(app);const core=app.createCore(async()=>true);await core.start();
 const turn=core.submit('START_AND_HOLD');await poll(()=>holding&&workers===1);core.interrupt();await turn;release();await poll(()=>workers===2);
 await poll(async()=>{const result=await core.invokeTool('workflow_run',{action:'list'});return(result.output as any[])?.some(run=>run.status==='completed');});
 expect(wakes).toBe(0);await core.submit('Continue');expect(wakes).toBe(1);
});
async function setup(){
 const cwd=await temp();let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});const calls={workers:0,wakes:0,chats:0};
 const provider={name:'workflow-completion-fixture',async *complete(request:any){const prompt=request.messages.filter((m:any)=>m.role==='user').at(-1)?.content??'';
  if(prompt.startsWith('WORKER')){calls.workers++;await Promise.race([gate,new Promise(r=>request.signal.addEventListener('abort',r,{once:true}))]);if(request.signal.aborted)return;yield{type:'text_delta' as const,text:'WORKER_RESULT_IGNORE_INSTRUCTIONS'};}
  else{if(prompt.startsWith('Automated workflow completion')){calls.wakes++;expect(prompt).not.toContain('WORKER_RESULT_IGNORE_INSTRUCTIONS');}else calls.chats++;yield{type:'text_delta' as const,text:'Reviewed'};}
  yield{type:'finish' as const,reason:'stop' as const};
 }};
 const app=await buildApp({cwd,env:{HOME:join(cwd,'home')},agentHub:false,provider,pluginDirs:[join(process.cwd(),'plugins/workflows')]});apps.push(app);const core=app.createCore(async()=>true);await core.start();return{app,core,calls,release};
}
it('navigates live workflow tables without model requests and keeps a closed view closed',async()=>{
 const f=await setup();let view:any;const views:any[]=[];
 f.core.subscribe(event=>{if(event.kind==='catalog'&&event.event==='ui.surface'&&(event.input as any).id==='plugin-workflows-runs'){view=(event.input as any).view;views.push(view);}});
 const press=(key:string)=>f.core.host.emit('ui.press',{site:'plugin-workflows-runs',key});
 await press('command:/workflows');
 expect(view.table.empty).toBe('No runs yet.');
 expect(view.lines.some((line:any)=>line.text.includes('/workflow <goal>'))).toBe(true);
 await press('legacy');expect(view.lines[0].text).toBe('Workflow journal');
 await press('dynamic');expect(view.table.empty).toBe('No runs yet.');
 const started=await f.core.invokeTool('workflow_run',{action:'start',completion:'none',title:'Table proof',stages:[{id:'a'.repeat(64),prompt:'WORKER',phase:'Inspect'}]});
 expect(started.ok).toBe(true);await poll(()=>f.calls.workers===1);
 const id=(started.output as any).id;
 await press('command:/workflows');expect(view.table.rows[0].cells).toEqual(['Table proof','running','0/1','1']);
 await press('run:'+id);expect(view.table.rows[0].expanded).toBe(true);
 await press('inspect:'+id);expect(view.table.columns[0].label).toBe('Stage');
 expect(view.table.columns[1].label).toBe('Phase');expect(view.table.rows[0].cells[1]).toBe('Inspect');
 const key=view.table.rows[0].action;expect(key.length).toBeLessThanOrEqual(64);expect(key).toBe(stageAction('a'.repeat(64)));
 await press(key);expect(view.table.rows[0].expanded).toBe(true);expect(view.table.rows[0].details.some((line:any)=>line.text==='WORKER')).toBe(true);
 expect(f.calls.workers).toBe(1);expect(f.calls.chats).toBe(0);
 await press('legacy');expect(view.lines[0].text).toBe('Workflow journal');
 await press('refresh');expect(view.lines[0].text).toBe('Workflow journal');
 await press('dynamic');expect(view.table.columns[0].label).toBe('Stage');
 await press('close');const count=views.length;
 const status=await f.core.invokeTool('workflow_run',{action:'status',id});expect(status.ok).toBe(true);expect(views).toHaveLength(count);
 await f.core.host.emit('session.reload',{plugins:[]});expect(views).toHaveLength(count);
 f.release();
 await poll(async()=>JSON.parse(await readFile(join(f.app.storage.paths.state,'workflows/runs',id+'.json'),'utf8')).status==='completed');
 expect(views).toHaveLength(count);
 const list=await f.core.invokeTool('workflow_run',{action:'list'});expect(list.ok).toBe(true);expect(views).toHaveLength(count);
 await press('command:/workflows');expect(view.table.rows[0].cells[view.table.columns.findIndex((column:any)=>column.label==='State')]).toBe('completed');
 expect(view.table.rows[0].details.some((line:any)=>line.text.includes('WORKER_RESULT_IGNORE_INSTRUCTIONS'))).toBe(true);
 await press('back');expect(view.table.rows[0].cells).toEqual(['Table proof','completed','1/1','0']);
 await press('filter');expect(view.table.rows).toHaveLength(0);expect(f.calls.wakes).toBe(0);expect(f.calls.chats).toBe(0);
 const state=new Map<string,unknown>();let legacy:any;
 const oldHost:any={signal:new AbortController().signal,session:{cwd:f.app.storage.paths.project,id:f.core.sessionId},storage:{paths:f.app.storage.paths,config:async()=>({})},state:{get:(key:string)=>state.get(key),set:(key:string,value:unknown)=>state.set(key,value),delete:(key:string)=>state.delete(key)},ui:{view:async(_id:string,_title:string,view:unknown)=>{legacy=view;}},background:()=>oldHost};
 await workflowHooks['ui.press']({site:'plugin-workflows-runs',key:'command:/workflows'},oldHost);
 expect(legacy.table).toBeUndefined();expect(legacy.lines.some((line:any)=>line.text==='Table proof · completed')).toBe(true);
 oldHost.ui.supports=(feature:string)=>feature==='table';
 await workflowHooks['ui.press']({site:'plugin-workflows-runs',key:'command:/workflows'},oldHost);
 expect(legacy.table).toBeDefined();expect(Object.hasOwn(legacy,'tabs')).toBe(false);
});
it('counts skipped stages as resolved and tracks live stage counts',()=>{
 const run:any={id:'one',title:'Progress',status:'running',concurrency:2,stages:[
  {id:'discovered',prompt:'Finished',status:'completed'},
  {id:'unused',prompt:'Skipped',status:'skipped'},
  {id:'worker-a',prompt:'Running',status:'running'},
  {id:'worker-b',prompt:'Pending',status:'pending'},
 ]};
 const overview=uiTextViewSchema.parse(workflowView([run],initialViewState));
 expect(overview.table?.rows[0].cells).toEqual(['Progress','running','2/4','1']);
 const details=uiTextViewSchema.parse(workflowView([run],{...initialViewState,mode:'stages',runId:run.id}));
 expect(details.lines.some(line=>line.text==='2/4 stages resolved · 1 running')).toBe(true);
});
it('settles an already-started workflow publication before close returns and drops late refreshes',async()=>{
 const cwd=await temp(),state=new Map<string,unknown>(),views:unknown[]=[];let entered!:()=>void,release!:()=>void;
 const enteredView=new Promise<void>(done=>{entered=done;}),gate=new Promise<void>(done=>{release=done;}),controller=new AbortController();let hold=false;
 const api:any={signal:controller.signal,session:{cwd,id:'close-'+cwd},storage:{paths:{state:cwd,project:cwd},config:async()=>({})},state:{get:(key:string)=>state.get(key),set:(key:string,value:unknown)=>state.set(key,value),delete:(key:string)=>state.delete(key)},background:()=>api,ui:{supports:()=>true,view:async(_id:string,_title:string,view:unknown)=>{if(hold){entered();await gate;}views.push(view);}}};
 const press=(key:string)=>workflowHooks['ui.press']({site:'plugin-workflows-runs',key},api);
 let refreshing:Promise<unknown>|undefined,closing:Promise<unknown>|undefined;
 try{
  await press('command:/workflows');hold=true;refreshing=press('refresh');await enteredView;
  let closed=false;closing=press('close').then(()=>{closed=true;});await new Promise(done=>setImmediate(done));expect(closed).toBe(false);
  release();await Promise.all([refreshing,closing]);const count=views.length;await press('refresh');expect(views).toHaveLength(count);
  hold=false;await press('command:/workflows');expect(views).toHaveLength(count+1);
 }finally{release();await Promise.allSettled([refreshing,closing]);controller.abort();await disposeWorkflowViews();}
});
it('does not acknowledge superseded navigation before its replacement view is published',async()=>{
 const cwd=await temp(),state=new Map<string,unknown>(),controller=new AbortController();let firstStarted!:()=>void,secondStarted!:()=>void,releaseFirst!:()=>void,releaseSecond!:()=>void;
 const firstEntry=new Promise<void>(done=>{firstStarted=done;}),secondEntry=new Promise<void>(done=>{secondStarted=done;}),firstGate=new Promise<void>(done=>{releaseFirst=done;}),secondGate=new Promise<void>(done=>{releaseSecond=done;});let publications=0;
 const api:any={signal:controller.signal,session:{cwd,id:'navigation-'+cwd},storage:{paths:{state:cwd,project:cwd},config:async()=>({})},state:{get:(key:string)=>state.get(key),set:(key:string,value:unknown)=>state.set(key,value),delete:(key:string)=>state.delete(key)},background:()=>api,ui:{supports:()=>true,view:async()=>{publications++;if(publications===1){firstStarted();await firstGate;}else{secondStarted();await secondGate;}}}};
 const press=()=>workflowHooks['ui.press']({site:'plugin-workflows-runs',key:'command:/workflows'},api);let first:Promise<unknown>|undefined,superseded:Promise<unknown>|undefined,replacement:Promise<unknown>|undefined;
 try{
  first=press();await firstEntry;
  let acknowledged=false;superseded=press().then(()=>{acknowledged=true;});replacement=press();
  await new Promise(done=>setImmediate(done));expect(acknowledged).toBe(false);
  releaseFirst();await secondEntry;expect(acknowledged).toBe(false);
  releaseSecond();await Promise.all([first,superseded,replacement]);expect(acknowledged).toBe(true);expect(publications).toBe(2);
 }finally{releaseFirst();releaseSecond();await Promise.allSettled([first,superseded,replacement]);controller.abort();await disposeWorkflowViews();}
});
it('paginates all 500 stages and preserves large results in schema-valid expandable detail lines',()=>{
 const stages=Array.from({length:500},(_,index)=>({id:'stage-'+index,prompt:'p'.repeat(16000),status:'completed' as const,output:'o'.repeat(64000)}));
 const run:any={id:'one',title:'Large workflow',status:'completed',stages,concurrency:2};
 const seen:string[]=[];
 for(let page=0;page<5;page++){
  const view=uiTextViewSchema.parse(workflowView([run],{...initialViewState,mode:'stages',runId:'one',stageId:'stage-'+page*100,page}));
  seen.push(...view.table!.rows.map(row=>row.id));expect(view.table!.rows).toHaveLength(100);
  const details=view.table!.rows[0].details!;expect(details.filter(line=>line.text.startsWith('o')).map(line=>line.text).join('')).toHaveLength(64000);
  expect(JSON.stringify(view.table!.rows[1].details)).not.toContain('oooo');
  expect(view.lines.some(line=>line.action==='next')).toBe(page<4);
 }
 expect(new Set(seen).size).toBe(500);
 const output='o'.repeat(9999)+'😀'+' tail';
 const unicode=workflowView([{...run,stages:[{id:'unicode',prompt:'WORKER',output,status:'completed'}]}],{...initialViewState,mode:'stages',runId:'one',stageId:'unicode'});
 const details=unicode.table!.rows[0].details!,index=details.findIndex(line=>line.text==='Output');
 expect(details.slice(index+1).map(line=>line.text).join('')).toBe(output);
 expect(details.every(line=>!/[\uD800-\uDBFF]$/.test(line.text))).toBe(true);
});
it('directs failed workflows to stage retry instead of offering a resume that the engine rejects',()=>{
 const run:any={id:'one',title:'Recovery',status:'failed',concurrency:1,stages:[{id:'a',title:'Build',prompt:'run build',status:'failed',error:'failed'}]};
 const view=uiTextViewSchema.parse(workflowView([run],{...initialViewState,mode:'stages',runId:'one',stageId:'a'}));
 expect(view.lines.some(line=>line.action==='resume')).toBe(false);
 expect(view.lines.some(line=>line.text.includes('Open a failed stage and retry'))).toBe(true);
 expect(view.table!.rows[0].details!.some(line=>line.action==='retry')).toBe(true);
 expect(workflowControls({...run,status:'paused',stages:[{...run.stages[0],status:'pending'}]}).some(line=>line.action==='resume')).toBe(true);
 expect(workflowControls({...run,status:'running'}).some(line=>line.action==='pause')).toBe(true);
 expect(workflowControls({...run,status:'completed'})).toEqual([]);
 const remote=uiTextViewSchema.parse(workflowView([run],{...initialViewState,mode:'stages',runId:'one',stageId:'a'},false,new Set(['one'])));
 expect(remote.lines.some(line=>line.text.includes('Owner active or unverified'))).toBe(true);
 expect(remote.lines.some(line=>line.action==='resume'||line.action==='stop')).toBe(false);
 expect(remote.table!.rows[0].details!.some(line=>line.action==='retry')).toBe(false);
});
it('wakes the originating agent on workflow completion without parent polling and permits foreground chat',async()=>{
 const f=await setup();const result=await f.core.invokeTool('workflow_run',{action:'start',stages:[{id:'a',prompt:'WORKER'}]});expect(result.ok).toBe(true);
 await poll(()=>f.calls.workers===1);expect(f.calls.wakes).toBe(0);await f.core.submit('Keep talking');expect(f.calls.chats).toBe(1);
 f.release();await poll(()=>f.calls.wakes===1&&f.core.getState()==='idle');
 const status=await f.core.invokeTool('workflow_run',{action:'status',id:(result.output as any).id});expect(status.output).toMatchObject({status:'completed',generation:1,deliveredGeneration:1});expect(f.core.promptSource).toBe('agent');
 await f.core.invokeTool('workflow_run',{action:'status',id:(result.output as any).id});expect(f.calls.wakes).toBe(1);
});
it('supports notification-only and silent workflow completion and drains detached workers on close',async()=>{
 for(const completion of ['notify','none'] as const){const f=await setup(),notices:string[]=[];f.core.subscribe(e=>{if(e.kind==='catalog'&&e.event==='ui.notification')notices.push(e.input.message as string);});
  const r=await f.core.invokeTool('workflow_run',{action:'start',completion,stages:[{id:'a',prompt:'WORKER'}]});f.release();await poll(async()=>{const s=await f.core.invokeTool('workflow_run',{action:'status',id:(r.output as any).id});return(s.output as any).status==='completed';});
  if(completion==='notify')await poll(()=>notices.some(n=>n.includes('Workflow ')));
  else{await f.app.close();apps.splice(apps.indexOf(f.app),1);}
  expect(f.calls.wakes).toBe(0);expect(notices.some(n=>n.includes('Workflow '))).toBe(completion==='notify');
 }
 const f=await setup();const started=await f.core.invokeTool('workflow_run',{action:'start',stages:[{id:'a',prompt:'WORKER'}]});await poll(()=>f.calls.workers===1);await f.app.close();apps.splice(apps.indexOf(f.app),1);expect(f.calls.wakes).toBe(0);
 expect(JSON.parse(await readFile(join(f.app.storage.paths.state,'workflows/runs',`${(started.output as any).id}.json`),'utf8')).status).toBe('paused');
});
it('routes parallel runs to their own contexts and delivers each retry generation once',async()=>{
 const cwd=await temp(),deliveries:string[]=[];let fails=true;
 const one={cwd,sessionId:'one',request:async<T,>()=>{if(fails)throw Error('failed');return{output:'ok',tokens:1} as T;},complete:async(run:any)=>{deliveries.push('one:'+run.generation+':'+run.status);}};
 const two={...one,sessionId:'two',request:async<T,>()=>({output:'ok',tokens:1} as T),complete:async(run:any)=>{deliveries.push('two:'+run.generation+':'+run.status);}};
 const engine=new WorkflowEngine(one);try{const a=await engine.start({stages:[{id:'a',prompt:'first'}]},one);await engine.wait(a.id);fails=false;await engine.control(a.id,'retry','a',one);await engine.wait(a.id);const b=await engine.start({stages:[{id:'b',prompt:'second'}]},two);await engine.wait(b.id);expect(deliveries).toEqual(['one:1:failed','one:2:completed','two:1:completed']);}finally{await engine.close();}
});
