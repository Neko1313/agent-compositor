import {createHash} from 'node:crypto';
import type {SubagentActivity, UiTextView} from '@agent-compositor/events';
import {workflowTemplateSource, type Run, type Stage} from './engine.js';

type WorkerHistorySelection = 'latest' | number;
export type WorkflowViewState={mode:'overview'|'stages';filter:'all'|'running'|'attention';expanded:string[];runId?:string;stageId?:string;page:number;javascriptResult?:boolean;javascriptLog?:boolean;workerRetryConfirmation?:string;workerHistory?:WorkerHistorySelection};
export const initialViewState:WorkflowViewState={mode:'overview',filter:'all',expanded:[],page:0};
export const workflowLaunchHint = 'Start from chat with /workflow <goal>.';
export const savedLaunchAction = {text:'[ Run saved template ]',action:'launch-saved',tone:'accent' as const};
export function savedWorkflowAction(run: Run): UiTextView['lines'] {
 return workflowTemplateSource(run) ? [{text:'[ Save as template ]',action:'save:'+run.id,tone:'accent'}] : [];
}
const PAGE_SIZE=100;
export const stageAction=(id:string)=>'stage:'+createHash('sha256').update(id).digest('hex').slice(0,56);
export type WorkerViewAction = 'retry' | 'confirm' | 'cancel' | 'skip';
export function workflowWorkerActionKey(run: Run, stage: Stage, action: WorkerViewAction): string {
 const attempt = createHash('sha256').update(JSON.stringify([run.id, stage.id, stage.attempts])).digest('hex').slice(0, 44);
 return `worker-${action}:${attempt}`;
}
export function workflowWorkerControls(run: Run, stage: Stage, owned: boolean, confirmation?: string): UiTextView['lines'] {
 if (run.kind !== 'javascript' || run.status !== 'running') return [];
 if (stage.workerAction) return [{text: stage.workerAction === 'retry' ? 'Retrying worker…' : 'Skipping worker…', tone: 'muted'}];
 if (!owned || stage.status !== 'running' || typeof stage.canRetry !== 'boolean' || !Number.isSafeInteger(stage.attempts) || (stage.attempts ?? 0) < 1) return [];
 const confirm = workflowWorkerActionKey(run, stage, 'confirm');
 if (stage.canRetry === true && confirmation === confirm) return [
  {text: 'Retry starts a new attempt and may repeat actions already taken.', tone: 'warning'},
  {text: '[ Cancel ]', action: workflowWorkerActionKey(run, stage, 'cancel'), tone: 'accent'},
  {text: '[ Confirm retry ]', action: confirm, tone: 'danger'},
 ];
 return [
  ...(stage.canRetry === true ? [{text: '[ Retry worker ]', action: workflowWorkerActionKey(run, stage, 'retry'), tone: 'accent' as const}] : []),
  {text: '[ Skip worker ]', action: workflowWorkerActionKey(run, stage, 'skip'), tone: 'danger'},
 ];
}
const title=(value:unknown,fallback:string)=>typeof value==='string'?value:fallback;
const countLabel=(count:number,label:string)=>`${count} ${label}${count===1?'':'s'}`;
export function workflowProgress(stages: readonly Stage[]) {
 const resolved = stages.filter(stage => stage.status === 'completed' || stage.status === 'skipped').length;
 const running = stages.filter(stage => stage.status === 'running').length;
 return { resolved: `${resolved}/${stages.length}`, resolvedCount: resolved, running };
}
const chunks=(value:string):UiTextView['lines']=>{
 const result:UiTextView['lines']=[];
 let part='';
 for(const point of value){if(part.length+point.length>10000){result.push({text:part});part='';}part+=point;}
 if(part)result.push({text:part});
 return result;
};
const pagination=(count:number,page:number)=>{
 const pages=Math.max(1,Math.ceil(count/PAGE_SIZE)),current=Math.max(0,Math.min(page,pages-1));
 return{start:current*PAGE_SIZE,page:current,lines:[
  {text:`Page ${current+1}/${pages} · ${count} items`,tone:'muted' as const},
  ...(current>0?[{text:'[ Previous page ]',action:'previous'}]:[]),
  ...(current+1<pages?[{text:'[ Next page ]',action:'next'}]:[]),
 ]};
};
export function workflowWorkerModelLine(stage: Stage): UiTextView['lines'][number] {
 const agentType = stage.agentType ? `Agent type: ${stage.agentType} · ` : '';
 const effort = stage.reasoningEffort ? ` · Reasoning effort: ${stage.reasoningEffort}` : '';
 return { text: `${agentType}Profile: ${stage.profile ?? 'workflow default'}${effort}` };
}

export function workflowStageUsageSummary(stage: Stage): string {
 if (!stage.progress) return countLabel(stage.tokens ?? 0, 'token');
 const tokens = `${countLabel(stage.progress.tokens, 'token')} used`;
 return stage.status === 'running' ? `${tokens} · ${countLabel(stage.progress.toolCalls, 'tool call')}` : tokens;
}

export function workflowStageActivityLines(stage: Stage): UiTextView['lines'] {
 const lines: UiTextView['lines'] = [];
 const progress = stage.progress;
 const current = stage.status === 'running' ? progress?.currentTool : undefined;
 const last = progress?.lastTool;
 if (progress) lines.push({ text: `Tokens used: ${progress.tokens} · Tool calls: ${progress.toolCalls}` });
 if (current) lines.push({ text: `Current tool: ${current}` });
 if (last) lines.push({ text: `Last tool: ${last.name} · ${last.ok ? 'succeeded' : 'failed'}` });
 const repeatsLastTool = last && stage.activity === `${last.name} · ${last.ok ? 'done' : 'failed'}`;
 if (stage.activity && !current && !repeatsLastTool) lines.push({
  text: `${stage.status === 'running' ? 'Activity' : 'Last activity'}: ${stage.activity}`.slice(0, 10000),
 });
 return lines;
}

function attemptEventLine(event: SubagentActivity): UiTextView['lines'][number] {
 if (event.kind === 'model') return { text: `Model step ${event.step}` };
 if (event.kind === 'tool') return { text: `${event.tool} · ${event.state}` };
 return { text: `${event.request === 'approval' ? 'Approval' : 'Question'} · ${event.state}` };
}

export function workflowWorkerAttemptLines(stage: Stage, selection?: WorkerHistorySelection): UiTextView['lines'] {
 const attempts = stage.attemptHistory ?? [];
 if (!attempts.length) return [];
 const lines: UiTextView['lines'] = [
  { text: `[ ${selection === undefined ? 'Show' : 'Hide'} attempt history ]`, action: 'worker-history', tone: 'accent' },
 ];
 if (selection === undefined) return lines;
 const attempt = attempts.find(entry => entry.attempt === selection) ?? attempts.at(-1)!;
 for (const entry of attempts) lines.push({
  text: `[ Attempt ${entry.attempt} · ${entry.status} ]`, action: `worker-attempt:${entry.attempt}`, selected: entry === attempt,
 });
 if (attempt.dropped) lines.push({ text: `${countLabel(attempt.dropped, 'earlier event')} omitted`, tone: 'muted' });
 if (!attempt.events.length) lines.push({ text: 'No recorded activity.', tone: 'muted' });
 else lines.push(...attempt.events.map(attemptEventLine));
 return lines;
}

export function workflowWorkerIsolationLines(stage: Stage): UiTextView['lines'] {
 if (stage.isolation !== 'worktree') return [];
 const lines: UiTextView['lines'] = [{ text: 'Isolation: Git worktree' }];
 for (const { status, branch, cwd } of stage.worktrees ?? []) {
  lines.push({ text: `Worktree: ${status}`, tone: 'muted' });
  if (status !== 'removed') lines.push(...chunks(`Branch: ${branch}`), ...chunks(`Path: ${cwd}`));
 }
 return lines;
}

function stageDetails(stage:Stage,unverifiedOwner=false,worker=false,controls:UiTextView['lines']=[],history?:WorkerHistorySelection):UiTextView['lines']{
 return[
  {text:`${worker?'Worker':'Stage'}: ${title(stage.title,stage.id)}`.slice(0,10000),bold:true},
  {text:`ID: ${stage.id}`},{text:`Agent: ${stage.agentId??'not started'}`},
  ...(stage.phase ? [{text:`Phase: ${stage.phase}`}] : []),
  ...(!worker?chunks(`Depends on: ${(stage.dependsOn??[]).join(', ')||'none'}`):[]),
  ...(worker ? [workflowWorkerModelLine(stage), {text:`Attempts: ${stage.attempts??0} · ${stage.tokens??0} accounted tokens`}]
   : [{text:`Profile: ${stage.profile??'workflow default'} · Attempts: ${stage.attempts??0} · ${stage.tokens??0} accounted tokens`}]),
  ...(worker&&stage.reusedFromRunId?[{text:`Source run ${stage.reusedFromRunId}`,tone:'muted' as const}]:[]),
  ...workflowWorkerIsolationLines(stage),
  ...workflowStageActivityLines(stage),
  ...controls,
  ...(worker ? workflowWorkerAttemptLines(stage, history) : []),
  ...(!worker&&!unverifiedOwner&&['failed','stopped'].includes(stage.status??'')?[{text:'[ Retry selected stage ]',action:'retry',tone:'accent' as const}]:[]),
  ...(!worker?[{text:'Prompt',bold:true},...chunks(stage.prompt)]:[]),
  {text:stage.error?'Error':'Output',bold:true},
  ...chunks(stage.error??stage.output??(stage.status==='skipped'?'No output: stage skipped.':'Waiting for a result')),
 ];
}

export function workflowJavaScriptLines(run:Run,options:{expanded?:boolean;logExpanded?:boolean;action?:boolean}={}):UiTextView['lines'] {
 const javascript=run.kind==='javascript'?run.javascript:undefined;
 if(!javascript)return [];
 const {output,logs,ran,replayed,inherited}=javascript;
 const reused=run.reusedStages??inherited;
 const lines:UiTextView['lines']=[];
 if(run.resumedFromRunId)lines.push({text:`Source run ${run.resumedFromRunId}`,tone:'muted'});
 if(ran||replayed||run.resumedFromRunId)lines.push({
  text:`${countLabel(ran,'worker call')} executed · ${replayed} replayed${reused===undefined||!run.resumedFromRunId?'':` · ${reused} from source run`}`,
  tone:'muted',
 });
 if(output!==undefined){
  if(options.action)lines.push({text:`[ ${options.expanded?'Hide':'Show'} result ]`,action:'javascript-result',tone:'accent'});
  if(options.expanded)lines.push({text:'JavaScript result',bold:true},...chunks(JSON.stringify(output)));
 }
 if(logs.length){
  if(options.action)lines.push({text:`[ ${options.logExpanded?'Hide':'Show'} run log ]`,action:'javascript-log',tone:'accent'});
  if(options.logExpanded)lines.push({text:'Run log',bold:true},...chunks(logs.join('\n')));
 }
 return lines;
}

export function workflowPhaseWorkerLines(run: Run, options: { page?: number; stageId?: string; unverifiedOwner?: boolean; workerControls?: (stage: Stage) => UiTextView['lines']; workerHistory?: WorkerHistorySelection }) {
 if (run.kind !== 'javascript') return;
 const phases = new Map<string, Stage[]>((run.javascript?.phases ?? []).map(phase => [phase, []]));
 const unassigned: Stage[] = [];
 for (const stage of run.stages) {
  if (stage.phase) {
   if (!phases.has(stage.phase)) phases.set(stage.phase, []);
   phases.get(stage.phase)!.push(stage);
  } else unassigned.push(stage);
 }
 if (!phases.size) return;
 if (unassigned.length) phases.set('', unassigned);
 const workers = Array.from(phases, ([phase, stages]) => stages.length
  ? stages.map(stage => ({ phase, stage })) : [{ phase, stage: undefined }]).flat();
 const page = options.page === undefined ? undefined : pagination(workers.length, options.page);
 const visible = page ? workers.slice(page.start, page.start + PAGE_SIZE) : workers;
 const lines: UiTextView['lines'] = [...page?.lines ?? []];
 let heading: string | undefined;
 for (const { phase, stage } of visible) {
  if (phase !== heading) {
   heading = phase;
   lines.push({ text: phase || 'Unassigned', bold: true });
  }
  if (!stage) {
   lines.push({ text: '  No worker calls.', tone: 'muted' });
   continue;
  }
  const expanded = options.stageId === stage.id;
  lines.push({
   text: `  ${expanded ? '-' : '+'} ${title(stage.title, stage.id).slice(0, 500)} · ${stage.status ?? 'pending'} · attempt ${stage.attempts ?? 0} · ${workflowStageUsageSummary(stage)}`,
   action: stageAction(stage.id), selected: expanded,
   tone: stage.status === 'failed' ? 'danger' : stage.status === 'running' ? 'accent' : undefined,
  });
  if (expanded) lines.push(...stageDetails(stage, options.unverifiedOwner, true, options.workerControls?.(stage), options.workerHistory));
 }
 return lines;
}

/** Match the engine's recovery rules in both semantic and legacy views. */
export function workflowControls(run:Run,unverifiedOwner=false):UiTextView['lines']{
 if(unverifiedOwner)return [{text:'Owner active or unverified. Control it there, or refresh after it exits.',tone:'warning'}];
 if(run.status==='completed')return [];
 if(run.kind==='javascript')return [
  run.status==='running'?{text:'[ Pause workflow ]',action:'pause',tone:'accent'}
   :{text:'[ Resume workflow ]',action:'resume',tone:'accent'},
  ...(['running','paused'].includes(run.status)?[{text:'[ Stop workflow ]',action:'stop',tone:'danger' as const}]:[]),
 ];
 const hasFailedStage=run.stages.some(stage=>stage.status==='failed');
 return [
  ...(run.status==='running'?[{text:'[ Pause scheduling ]',action:'pause',tone:'accent' as const}]:
   hasFailedStage?[{text:'Open a failed stage and retry it to resume.',tone:'warning' as const}]:
   [{text:'[ Resume workflow ]',action:'resume',tone:'accent' as const}]),
  {text:'[ Stop workflow ]',action:'stop',tone:'danger'},
 ];
}

/** Pure semantic views; the plugin owns navigation and the engine owns execution. */
export function workflowView(runs:Run[],state:WorkflowViewState,withTabs=false,unverifiedOwners:ReadonlySet<string>=new Set(),workerOwner?:string):UiTextView{
 const common:UiTextView['lines']=[{text:'Dynamic workflows',bold:true},{text:'[ Refresh ]',action:'refresh'}];
 const run=runs.find(run=>run.id===state.runId);
 if(state.mode==='stages'&&run){
  const javascript=run.kind==='javascript';
  const page=pagination(run.stages.length,state.page);
  const visibleStages=run.stages.slice(page.start,page.start+PAGE_SIZE);
  const progress=workflowProgress(run.stages);
  const showPhase=run.stages.some(stage=>stage.phase);
  const showLiveState=visibleStages.some(stage=>stage.status==='running'&&stage.progress);
  const unverifiedOwner=unverifiedOwners.has(run.id);
  const workerControls=(stage:Stage)=>workflowWorkerControls(run,stage,!unverifiedOwner&&workerOwner===run.id,state.workerRetryConfirmation);
  const groups=workflowPhaseWorkerLines(run,{page:state.page,stageId:state.stageId,unverifiedOwner,workerControls,workerHistory:state.workerHistory});
  return{hint:`Enter or click a ${javascript?'worker':'stage'} to expand. All runs returns to the overview.`,lines:[
   ...common,{text:'[ All runs ]',action:'back',tone:'accent'},
   {text:`${run.title}${javascript?' · JavaScript':''} · ${run.status}`,bold:true},
   {text:`${javascript?countLabel(progress.resolvedCount,'worker'):`${progress.resolved} stages`} resolved · ${progress.running} running`,tone:'muted'},
   {text:`${javascript?run.tokensCharged:run.stages.reduce((n,stage)=>n+(stage.tokens??0),0)} accounted tokens · ${run.concurrency} workers max`,tone:'muted'},
   ...(run.error?chunks(run.error).map(line=>({...line,tone:'warning' as const})):[]),
   ...workflowControls(run,unverifiedOwner),
   ...workflowJavaScriptLines(run,{expanded:state.javascriptResult,logExpanded:state.javascriptLog,action:true}),
   ...savedWorkflowAction(run),
   ...(groups??(!javascript||run.stages.length?page.lines:[])),
  ],table:groups?undefined:{columns:[{label:javascript?'Worker':'Stage',width:26},...(showPhase?[{label:'Phase',width:18}]:[]),{label:'State',width:showLiveState?20:12},{label:'Attempt',width:7},{label:'Tokens',width:10}],rows:visibleStages.map(stage=>{
   const live=stage.status==='running'?stage.progress:undefined;
   return {
    id:stage.id,cells:[title(stage.title,stage.id).slice(0,500),...(showPhase?[stage.phase?.slice(0,500)??'—']:[]),live?`running · ${countLabel(live.toolCalls,'call')}`:stage.status??'pending',String(stage.attempts??0),String(stage.progress?.tokens??stage.tokens??0)],
    action:stageAction(stage.id),expanded:state.stageId===stage.id,
    tone:stage.status==='failed'?'danger':stage.status==='running'?'accent':undefined,
    details:state.stageId===stage.id?stageDetails(stage,unverifiedOwner,javascript,workerControls(stage),state.workerHistory)
     :[{text:javascript?'Open this worker to inspect its result.':'Open this stage to inspect its prompt and result.'}],
   };
  }),empty:javascript?'No worker calls.':'No stages.'}};
 }
 const visible=runs.filter(run=>state.filter==='all'||(state.filter==='running'?run.status==='running':['failed','paused','stopped'].includes(run.status)));
 const page=pagination(visible.length,state.page);
 return{...(withTabs?{tabs:[
  {id:'all',label:`All (${runs.length})`,action:'filter:all',selected:state.filter==='all'},
  {id:'running',label:`Running (${runs.filter(run=>run.status==='running').length})`,action:'filter:running',selected:state.filter==='running'},
  {id:'attention',label:`Attention (${runs.filter(run=>['failed','paused','stopped'].includes(run.status)).length})`,action:'filter:attention',selected:state.filter==='attention'},
 ]}:{}),hint:runs.length?(withTabs?'Left/Right switches tabs · Enter or click a run to expand · Inspect stages opens its stage table':'Enter or click a run to expand. Inspect stages opens its live stage table.'):undefined,lines:[...common,
  ...(!runs.length?[{text:workflowLaunchHint,tone:'accent' as const}]:[]),
  savedLaunchAction,
  ...(!withTabs?[{text:`[ View: ${state.filter==='all'?'All':state.filter==='running'?'Running':'Needs attention'} · ${visible.length}/${runs.length} ]`,action:'filter',tone:'accent' as const}]:[]),
  {text:'[ Legacy Python journals ]',action:'legacy'},...(runs.length?page.lines:[]),
 ],table:{columns:[{label:'Workflow',width:28},{label:'State',width:12},{label:'Progress',width:10},{label:'Active',width:6}],empty:runs.length?'No runs match this view. Change View or start a workflow.':'No runs yet.',rows:visible.slice(page.start,page.start+PAGE_SIZE).map(run=>{
  const progress=workflowProgress(run.stages);
  const javascript=run.kind==='javascript';
  return {
  id:run.id,cells:[run.title.slice(0,500),run.status,javascript?`${progress.resolvedCount} done`:progress.resolved,String(progress.running)],
  action:'run:'+run.id,expanded:state.expanded.includes(run.id),
  tone:run.status==='failed'?'danger':run.status==='running'?'accent':undefined,
  details:[{text:`${javascript?'JavaScript workflow':'Workflow'}: ${run.title}`,bold:true},{text:`ID: ${run.id}`},
   ...(javascript&&run.resumedFromRunId?[{text:`Source run ${run.resumedFromRunId}`,tone:'muted' as const}]:[]),
   {text:`${javascript?countLabel(progress.resolvedCount,'worker'):`${progress.resolved} stages`} resolved · ${progress.running} running`},
   {text:`${javascript?run.tokensCharged:run.stages.reduce((sum,stage)=>sum+(stage.tokens??0),0)} accounted tokens · ${run.concurrency} workers max`},
   ...(unverifiedOwners.has(run.id)?[{text:'Owner active or unverified. Control it there, or refresh after it exits.',tone:'warning' as const}]:[]),
   ...(run.error?chunks(run.error).map(line=>({...line,tone:'warning' as const})):[]),
   {text:javascript?'[ Inspect workers and result ]':'[ Inspect stages ]',action:'inspect:'+run.id,tone:'accent'},
   ...savedWorkflowAction(run),
  ],
 };})}};
}
