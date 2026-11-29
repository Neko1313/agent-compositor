import {recoveryCommand,recoverySummary} from './recovered-inputs.js';
import {randomUUID} from 'node:crypto';
import { activeReference } from "./project-context.js";
import {isCompactionEvidence,isPostToolHookContext,isStopHookContext} from '@agent-compositor/core';
import { ControllerDialog } from "./controller-dialog.js";
import { BackgroundTaskRequests } from './background-task-requests.js';
import { pluginReloadBusy } from './plugin-services.js';
import { type UiControllerFactory, UiControllerLease, type UiControllerInput, type UiControllerView, type UiEditorState, type UiEditorIntent } from "@agent-compositor/hooks";
import { ApprovalDialog } from "./approval.js";
import type { UserQuestionAnswer } from "@agent-compositor/events";
import { FormDialog } from "./form.js";
import { validateUiFormResult, type UiForm, type UiFormResult } from "@agent-compositor/events";
import type { UiTextView } from "@agent-compositor/events";
import { PluginPanel, type PluginWindow } from "./plugin-panel.js";
import {
  resolvePlacement,
  type PlacementConfig,
  type Placement,
} from "./placement.js";
import { WindowManager, type ResizeHandle, type DropEdge } from "./windows.js";
import { windowControl } from "./window-controls.js";
import {AppearanceContributions} from './appearance-contributions.js';
import {
  hello,
  answerHello,
  type WireMessage,
} from "@agent-compositor/protocol";
import type {
  AgentCore,
  AgentCoreOptions,
  CoreHumanRequestContext,
  LoopEvent,
} from "@agent-compositor/core";
import {
  surfacePlacementSchema,
  toolProgressSchema,
  uiTextViewSchema,
} from "@agent-compositor/events";
import {
  clean,
  appearanceFrom,
  isLightBackground,
  gridFrom,
  PaintedSurfaceRows,
  viewRows,
  rowActions,
  actionAt,
  rasterForView,
  textRows,
  transcriptRows,
  transcriptViewport,
  wrap,
  type Row,
  type TranscriptBlock,
} from "./presentation.js";
import { QuestionDialog, type QuestionRequest } from "./question.js";
import { MainDraftSession } from "./main-draft-session.js";
import type { MainDraftStore } from "./main-drafts.js";

import {
  previousGraphemeBoundary as previousDraftBoundary,
  nextGraphemeBoundary as nextDraftBoundary,
} from "./text-edit.js";

type InputMessage = Extract<WireMessage, { type: "input" }>;
type MouseInput = Extract<InputMessage["data"], { kind: "mouse" }>;
type DraftEvents = Parameters<MainDraftSession['load']>[0];
const maxMainDraftLength=64_000;
const maxMainDraftTypeaheadEvents=1024;
export interface AppCommand {
  name:string;description:string;usage?:string;
  execution?:'immediate';
  plugin?:string;
  /** Fully qualified surface owned by the declaring, loaded plugin. */
  ui?:{site:string};
}
type Drag =
  | { kind: "resize"; handle: ResizeHandle }
  | {
      kind: "move";
      surface: string;
      col: number;
      row: number;
      moved: boolean;
      target?: string;
      edge?: DropEdge;
      workspace?: number;
    };

type WindowPaintFrame = { surface: string; width: number; height: number };

/** Core-side controller. Renderers see only versioned wire messages. */
export class AppUI {
  core: AgentCore;
  private sink?: (message: WireMessage) => void;
  private transcript: TranscriptBlock[] = [];
  private appearances = new AppearanceContributions();
  private theme = appearanceFrom([]);
  private lightTerminal = false;
  private terminalBackground?: readonly [number,number,number];
  private viewCache = new Map<string, { key: string; rows?: Row[]; view?: UiTextView }>();
  private hitRows = new Map<string, Row[]>();
  private paintedSurfaces = new Map<string, { rows: PaintedSurfaceRows; grid?: ReturnType<PaintedSurfaceRows['paint']>; hasRaster: boolean }>();
  private savedLayout = "";
  private pendingTextDraw?: ReturnType<typeof setTimeout>;
  private conversationFrames: WindowPaintFrame[] = [];
  private pendingOperationDraw?: ReturnType<typeof setTimeout>;
  private reportedFocus = "";
  private activeAgentPane?: string;
  private fileCatalog?: string[];
  private filePrefix?:string;
  private fileRevision=0;
  private loadingFiles = false;
  private draft = "";
  private cursor = 0;
  private mainDraft?: MainDraftSession;
  private mainDraftWrite?: Promise<void>;
  private mainDraftAdmission?: Promise<void>;
  private mainDraftRestoreFailed = false;
  private mainDraftAcceptedMarker = false;
  private mainDraftFailedText?: string;
  private mainDraftRemembered?: UiEditorState;
  private mainDraftVariant = -1;
  private mainDraftTypeahead: InputMessage[] = [];
  private mainDraftTypeaheadLength = 0;
  private mainDraftTypeaheadFull = false;
  private history: string[] = [];
  private historyIndex = -1;
  private historyDraft = "";
  private selectedCommand = 0;
  private completionDismissed = false;
  private commandNavigated = false;
  private scroll = new Map<string, number>();
  private get offset(): number {
    return (
      this.scroll.get(
        this.windows.focused === "input" ? "session" : this.windows.focused
      ) ?? 0
    );
  }
  private set offset(value: number) {
    this.scroll.set(
      this.windows.focused === "input" ? "session" : this.windows.focused,
      value
    );
  }
  private tiled = false;
  private columns = 80;
  private rows = 24;
  readonly windows = new WindowManager();
  private serial = 0;
  private tools = "No tools called yet.";
  private panes = new Map<
    string,
    {
      title: string;
      kind: string;
      text?: string;
      view?: import("@agent-compositor/events").UiTextView;
    }
  >([
    ["session", { title: "Conversation", kind: "session" }],
    ["tools", { title: "Tools", kind: "tools" }],
    ["plan-tasks", { title: "Plan tasks", kind: "plan-tasks" }],
  ]);
  private viewInputs = new Map<string, {id:string;value:string}>();
  private viewChangeTails = new Map<string,Promise<void>>();
  private viewSubmissions = new Map<string,Promise<void>>();
  private reboundViewInputs = new WeakMap<object,{id:string;value:string}>();
  private viewRecovery = new Map<string,{value:string;restore:string;discard:string;owner:string;core:AgentCore;pending?:boolean}>();
  private viewActions = new Map<string,Set<AbortController>>();
  private switchingSession = false;
  private visibility = new Map<string, string>();
  private composerViews = new Map<string, {plugin:string;surface:string;view:UiTextView}>();
  private pluginWindows = new Map<string, PluginWindow>();
  private closedPluginWindows = new Map<string, string>();
  private panel?: PluginPanel;
  private placementController?:UiControllerLease;
  private drag?: Drag;
  private editor?:UiControllerLease;
  private controllerUnsubscribe?:()=>void;
  private controllerBypass=false;
  private editorCapture?:UiControllerLease;
  private readonly uiLifetime=new AbortController();
  private taskRequestLifetime = new AbortController();
  private readonly backgroundTaskRequests = new BackgroundTaskRequests((id, kind) => {
    const task = this.core.listBackgroundTasks().find(task => task.id === id);
    if (task) this.taskRequestNotice(`${task.label} requested ${kind}. Use /tasks review to see pending requests.`);
  });
  private lastMouse?: MouseInput;
  private hoveredTitle?: string;
  private pointerSupported = false;
  private pointer?: Extract<WireMessage, { type: "pointer" }>["shape"];
  private contextIndicator = "";
  private status = "Ready";
  private pendingReload = false;
  private pluginReload?: Promise<void>;
  private reloadRetry?: ReturnType<typeof setTimeout>;
  private unsubscribePluginChanges?: () => void;
  private pluginManagementRevision = 0;
  private inputTitle = "Message";
  private statusNavigationRows = 1;
  private statusButtons: {label: string; command: string; start: number; end: number}[] = [];
  private windowMode = false;
  private windowPicker?: {query: string; selected?: string; offset: number; previous: {workspace: number; focus: string; fullscreen: boolean}};
  private pickerHits = new Map<number, string>();
  private approval?: {
    dialog: ControllerDialog<Parameters<NonNullable<AgentCoreOptions["onApproval"]>>[0]>;
    resolve: (
      answer: Awaited<ReturnType<NonNullable<AgentCoreOptions["onApproval"]>>>
    ) => void;
  };
  private approvalQueue: NonNullable<AppUI["approval"]>[] = [];
  private question?: {
    dialog: ControllerDialog<QuestionRequest>;
    resolve: (answer: UserQuestionAnswer) => void;
    reject: (error: Error) => void;
  };
  private questionQueue: NonNullable<AppUI["question"]>[] = [];
  private unsubscribe: () => void;
  private closed = false;
  private actionFocus = new Map<string, string>();
  private form?: { dialog: ControllerDialog<UiForm>; finish: (result: UiFormResult | null) => void };
  private formUnsubscribe?: () => void;
  private humanRequestsUnsubscribe?: () => void;
  private ready = false;
  private nativeRaster = false;
  private tasks = new Set<Promise<void>>();
  private greeting = hello("core", {
    surfaces: ["terminal", "headless"],
    sites: [],
    elements: ["Text", "Box", "Layout", "Pointer", "Raster"],
    encodings: ["jsonl"],
  });

  constructor(
    createCore: (
      approve: NonNullable<AgentCoreOptions["onApproval"]>,
      ask?: NonNullable<AgentCoreOptions["onAsk"]>
    ) => AgentCore,
    private reload?: (core: AgentCore) => Promise<string>,
    notices: string[] = [],
    private commandList: () => AppCommand[] = () => [],
    private placementConfig: PlacementConfig = {},
    private panelOptions: {
      save?: (
        rule: NonNullable<PlacementConfig["rules"]>[number]
      ) => Promise<string>;
      resume?: (
        id: string,
        approve: NonNullable<AgentCoreOptions["onApproval"]>,
        ask: NonNullable<AgentCoreOptions["onAsk"]>
      ) => Promise<AgentCore>;
      edit?: (draft: string) => Promise<string>;
      files?: (prefix?:string) => Promise<string[]>;
      saveLayout?: (layout: unknown) => Promise<void>;
      bindHumanRequests?: import('./build.js').BuiltApp['bindHumanRequests'];
      onPluginChanges?: import('./build.js').BuiltApp['onPluginChanges'];
      mainDraft?: {
        store: MainDraftStore;
        events: (core: AgentCore) => Promise<DraftEvents>;
      };
    } = {}
  ) {
    this.core = createCore(this.receiveApproval, this.receiveQuestion);
    this.unsubscribePluginChanges = panelOptions.onPluginChanges?.(() => {
      this.pendingReload = true;
      this.schedulePluginReload();
      this.draw();
    });
    this.transcript = this.core
      .getMessages()
      .filter((m) => (m.role === "user" || m.role === "assistant")&&!isCompactionEvidence(m)&&!isPostToolHookContext(m)&&!isStopHookContext(m))
      .map((m) => ({
        kind: m.role === "user" ? "user" : "assistant",
        text: m.content,
      }));
    for (const notice of notices)
      this.transcript.push({ kind: "notice", text: notice });
    const recovered=recoverySummary(this.core);if(recovered)this.transcript.push({kind:"notice",text:recovered});
    this.windows.focused = "tools";
    this.windows.close();
    this.windows.focused = "input";
    this.refreshPlanTasks();
    this.unsubscribe = this.core.subscribe((event) => this.event(event));
    this.bindForms();
    this.bindControllers();
    this.installResume();
  }
  private editorSnapshot():UiEditorState {
    try {
      const value=this.editor?.snapshot() as UiEditorState|undefined;
      if(value && typeof value.text==='string' && Number.isInteger(value.cursor) && value.cursor>=0 && value.cursor<=value.text.length)
        return structuredClone(value);
    } catch {/* Preserve the last host draft if an extension cannot snapshot. */}
    return {text:this.draft,cursor:this.cursor};
  }
  private bindControllers():void {
    this.controllerUnsubscribe?.();
    const replace=()=>{
      const wasDefault=this.editor?.isDefault;
      const state=this.editorSnapshot();this.editor?.dispose();this.draft=state.text;this.cursor=state.cursor;
      const fallback:UiControllerFactory=()=>({
        snapshot:()=>({text:this.draft,cursor:this.cursor}),
        render:({columns,rows})=>this.defaultEditorView(columns,rows),
        preferredRows:()=>this.defaultDockHeight()-5,
        pointer:()=>"text",
        handle:input=>{
          if(input.kind==='action'||input.kind==='change')return;
          const data=input.kind==='mouse'?{...input,row:input.row+this.rows-this.dockHeight()+2,col:input.col+2}:input;
          this.controllerBypass=true;try{this.receive({type:'input',surface:'input',data});}finally{this.controllerBypass=false;}
        },
      });
      const capabilities=new AbortController();
      try{this.editor=this.core.host.controllers.create('editor',{
        sessionId:this.core.sessionId,
        commands:()=>{capabilities.signal.throwIfAborted();return structuredClone(this.commandList());},
        files:this.panelOptions.files?async(prefix?:string)=>{capabilities.signal.throwIfAborted();const files=await this.panelOptions.files!(prefix);capabilities.signal.throwIfAborted();return files;}:undefined,
      },fallback,()=>this.draw(),state,this.uiLifetime.signal);
        this.editor.signal.addEventListener('abort',()=>capabilities.abort(),{once:true});
      }
      catch{
        capabilities.abort();
        this.editor=new UiControllerLease('@unavailable','editor',()=>({snapshot:()=>state,
          render:()=>({lines:[{text:'Selected editor is unavailable',tone:'danger'}]}),
          handle:input=>input.kind==='key'&&input.key==='c'&&input.modifiers?.includes('ctrl')?{type:'interrupt'}:undefined,
        }),{kind:'editor',data:null,state},this.uiLifetime.signal,()=>this.draw(),(_owner,fn)=>fn());
      }
      if(this.mainDraft&&wasDefault&&!this.editor.isDefault)this.mainDraftRemembered=state;
      if(this.mainDraft&&wasDefault===false&&this.editor.isDefault){
        if(this.mainDraftRemembered){
          this.draft=this.mainDraftRemembered.text;this.cursor=this.mainDraftRemembered.cursor;
          this.mainDraftRemembered=undefined;
        }else this.restoreMainDraftText(this.mainDraft);
      }
    };
    replace();this.controllerUnsubscribe=this.core.host.controllers.subscribe(kinds=>{if(kinds.includes('editor')){replace();this.draw();}});
  }
  private controllerView(lease:UiControllerLease,columns:number,rows:number):UiControllerView {
    try{return lease.render(columns,rows);}catch{lease.dispose();return{lines:[{text:"Selected controller is unavailable",tone:"danger"}]};}
  }
  private dispatchController(lease:UiControllerLease,input:UiControllerInput,accept:(result:unknown)=>void):void {
    const finish=(result:unknown)=>{if(this.closed||lease.signal.aborted)return;accept(result);this.draw();};
    const failed=()=>{if(lease.signal.aborted||this.closed)return;lease.dispose();this.transcript.push({kind:'notice',tone:'danger',text:`${lease.kind} controller failed`});this.draw();};
    try{const value=lease.handle(input);if(value&&typeof(value as PromiseLike<unknown>).then==='function')this.track(Promise.resolve(value).then(finish,failed));else finish(value);}
    catch{failed();}
  }
  private routeEditorInput(data:Extract<WireMessage,{type:'input'}>['data']):boolean {
    if(!this.editor||this.approval||this.question||this.form||this.panel||this.drag)return false;
    if(data.kind==='key'&&data.modifiers?.includes('meta')){
      const key=data.key.toLowerCase();
      const tiling=['h','j','k','l','left','right','up','down','b','v','f','q','i','=','+','-','enter','t','s','o',','];
      if(this.editor.isDefault||tiling.includes(key)||/^[1-9]$/.test(key))return false;
    }
    let input=data;
    if(data.kind==='mouse') {
      const start=this.rows-this.dockHeight()+2;
      const inside=data.row>=start&&data.row<this.rows-2&&data.col>=2&&data.col<this.columns-2;
      if(!inside&&!this.editorCapture)return false;
      if(data.action==='move'&&!this.editorCapture)return false;
      if(data.action==='press'&&data.button==='left'){this.windows.focused='input';this.editorCapture=this.editor;}
      if(data.action==='release')this.editorCapture=undefined;
      input={...data,row:data.row-start,col:data.col-2};
    } else if(this.windows.focused!=='input')return false;
    const editor=this.editor;
    this.dispatchController(editor,input,result=>{if(this.editor===editor)this.editorIntent(result);});return true;
  }
  private editorIntent(result:unknown):void {
    const intent=result as UiEditorIntent|undefined;if(!intent)return;
    if(intent.type==='interrupt'){if(this.core.hasInterruptibleWork){this.core.interrupt();this.status='Interrupted';this.draw();}else this.close();return;}
    if(intent.type==='scroll'&&Number.isFinite(intent.rows)){this.offset=Math.max(0,this.offset+intent.rows);return;}
    if((intent.type==='submit'||intent.type==='steer')&&typeof intent.text==='string'&&intent.text.trim()) {
      const text=intent.text;this.transcript.push({kind:'user',text});
      if(this.managementCommand(text))return;
      this.dispatchEditorPrompt(text,intent.type);
    }
  }
  /** Host management does not enter the model prompt queue or borrow its tool turn. */
  private managementCommand(text:string):boolean {
    const action=this.managementAction(text);
    if(!action)return false;
    action();return true;
  }
  private managementAction(text:string):(()=>void)|undefined {
    const [command, action, ...args]=text.trim().split(/\s+/);
    if(command==='/tasks'&&action==='review'&&this.panelOptions.bindHumanRequests) return ()=>this.reviewTaskRequests(args);
    if(command==='/plan-tasks') return ()=>{
      if (action) return this.taskRequestNotice('Usage: /plan-tasks');
      this.refreshPlanTasks();
      const workspace = this.windows.workspaceOf('plan-tasks');
      if (workspace !== undefined && workspace !== this.windows.workspace) this.windows.switchTo(workspace);
      this.windows.fullscreen = false;
      this.windows.place('plan-tasks',{site:'status-bar',size:.36,relativeTo:'session',focus:false});
      this.draw();
    };
    if(command==='/windows')return ()=>{
      if(text.trim()===command)this.openWindowPicker();
      else {this.transcript.push({kind:'notice',text:'Usage: /windows'});this.draw();}
    };
    if(command==='/reload'&&this.reload)return ()=>{
      this.pendingReload=true;
      if(this.core.getState()==='running')this.transcript.push({kind:'notice',text:'Plugin changes queued. They will apply when running work finishes.'});
      this.applyPendingReload();
    };
    if(command==='/recover')return ()=>{const owner=this.core;this.track(recoveryCommand(owner,text).then(result=>{if(this.core===owner&&!this.closed){this.transcript.push({kind:'notice',text:result});this.draw();}},error=>{if(this.core===owner&&!this.closed){this.transcript.push({kind:'notice',text:String(error),tone:'danger'});this.draw();}}));};
    if(command==='/placement')return ()=>this.openPanel();
    if(command==='/chat')return ()=>{
      if(text.trim()!==command){this.transcript.push({kind:'notice',text:'Usage: /chat'});this.draw();return;}
      this.openConversation();
    };
    const opensExtensions = command === '/plugins' || command === '/extensions' || (command === '/plugin' && !action);
    const registered=this.commandList().find(entry=>entry.name===command);
    if (command === '/advisor' && !action && registered?.plugin === 'advisor' && registered.ui)
      return () => this.openManagement(registered.ui!.site, 'command:/advisor');
    if(!opensExtensions&&registered?.execution==='immediate')return ()=>{
      if(registered.plugin)for(const [id,owner]of this.closedPluginWindows)if(owner===registered.plugin)this.closedPluginWindows.delete(id);
      this.track(this.core.invokeCommand(text).then(()=>{}));
    };
    if(['/settings','/models','/providers'].includes(command))return ()=>this.openManagement('plugin-model-selector-models','settings');
    const owner=opensExtensions?'extension-manager-extensions':command==='/marketplace'?'marketplace-manager-marketplaces':undefined;
    if(!owner)return registered?.ui?()=>this.openManagement(registered.ui!.site,'command:'+text.trim()):undefined;
    return ()=>{
      for(const id of ['plugin-extension-manager-extensions','plugin-marketplace-manager-marketplaces'])if(id!=='plugin-'+owner)this.windows.forget(id);
      this.openManagement('plugin-'+owner,'command:'+(opensExtensions&&command!=='/extensions'?'/extensions':text));
    };
  }
  private taskRequestNotice(text: string): void {
    this.transcript.push({ kind: 'notice', text });
    this.draw();
  }
  private refreshPlanTasks(): void {
    const tasks = this.core.listPlanTasks();
    const completed = tasks.filter(task=>task.status==='completed').length;
    const labels = {pending:'Pending',in_progress:'In progress',completed:'Completed'};
    const lines: UiTextView['lines'] = [{text:tasks.length ? `${completed}/${tasks.length} completed` : 'No plan tasks yet.',tone:'muted'}];
    for (const task of tasks.slice(0,1998)) {
      const subject = clean(task.subject).replace(/\s+/gu,' ');
      const blockers = task.blockedBy.length ? ' · blocked by '+task.blockedBy.map(id=>'#'+id).join(', ') : '';
      const text = `#${task.id} ${subject} · ${labels[task.status]}${blockers}`;
      lines.push({text:text.slice(0,1500),tone:task.status==='completed'?'success':task.status==='in_progress'?'accent':'text'});
    }
    if (tasks.length > 1998) lines.push({text:`${tasks.length-1998} more tasks`,tone:'muted'});
    this.panes.get('plan-tasks')!.view = {lines,scrollKeys:'host'};
    this.viewCache.delete('plan-tasks');
  }
  private reviewTaskRequests(args: string[]): void {
    const tasks = this.core.listBackgroundTasks();
    if (args.length === 0) {
      const waiting = tasks.flatMap(({id, label}) => {
        const count = this.backgroundTaskRequests.pending(id);
        return count ? [`${label} · ${count} pending · /tasks review ${id}`] : [];
      });
      this.taskRequestNotice(waiting.join('\n') || 'No background task requests in this session.');
      return;
    }
    if (args.length !== 1) return this.taskRequestNotice('Usage: /tasks review [id]');
    if (this.form || this.approval || this.question) return this.taskRequestNotice('Finish the current request before reviewing another.');
    const task = tasks.find(({id}) => id === args[0]);
    if (!task || !this.backgroundTaskRequests.pending(task.id)) return this.taskRequestNotice('This task has no pending requests.');
    this.windowMode = false;
    this.windowPicker = undefined;
    this.windows.focused = 'input';
    this.transcript.push({ kind: 'notice', text: `Reviewing request from ${task.label}.` });
    this.backgroundTaskRequests.review(task.id);
  }
  private openManagement(site:string,key:string):void {
    this.track(this.press(site,key).then(()=>{
      const workspace=this.windows.workspaceOf(site);
      if(workspace===undefined||this.closed)return;
      if(workspace!==this.windows.workspace)this.windows.switchTo(workspace);
      this.windows.focused=site;
      this.draw();
    }));
  }
  private openConversation():void {
    let id=[...this.panes].find(([id,pane])=>pane.kind==='session'&&this.windows.has(id))?.[0];
    if(!id)id=[...this.panes].find(([,pane])=>pane.kind==='session')?.[0];
    if(!id){id=`window-${++this.serial}`;this.panes.set(id,{kind:'session',title:'Conversation'});}
    const workspace=this.windows.workspaceOf(id);
    if(workspace!==undefined)this.windows.switchTo(workspace);
    if(!this.windows.has(id))this.windows.open(id);
    this.windows.focused=id;this.selectMainConversation();this.draw();
  }
  private openWindowPicker():void {
    if(this.form||this.panel)return;
    this.cancelDrag();this.editorCapture=undefined;
    const previous=this.windowPicker?.previous??{workspace:this.windows.workspace,focus:this.windows.focused,fullscreen:this.windows.fullscreen};
    this.windowPicker={query:'',selected:this.windows.focused,offset:0,previous};
    this.draw();
  }
  private closeWindowPicker():void {
    const previous=this.windowPicker?.previous;
    this.windowPicker=undefined;
    if(previous){
      if(this.windows.workspace!==previous.workspace)this.windows.switchTo(previous.workspace);
      if(previous.focus==='input'||this.windows.ids().includes(previous.focus))this.windows.focused=previous.focus;
      this.windows.fullscreen=previous.fullscreen&&this.windows.ids().length>0;
    }
  }
  private windowEntries() {
    const entries=new Map([...this.panes].map(([id,pane])=>[id,{id,title:pane.title,kind:pane.kind,command:undefined as string|undefined}]));
    for(const command of this.commandList())if(command.ui){
      const entry=entries.get(command.ui.site);
      if(entry)entry.command??=command.name;
      else entries.set(command.ui.site,{id:command.ui.site,title:command.name,kind:'plugin',command:command.name});
    }
    const query=this.windowPicker?.query.toLocaleLowerCase()??'';
    return [...entries.values()].map(entry=>({...entry,workspace:this.windows.workspaceOf(entry.id)}))
      .filter(entry=>(entry.title+' '+entry.kind+' '+(entry.command??'')).toLocaleLowerCase().includes(query))
      .sort((a,b)=>Number(b.workspace===this.windows.workspace)-Number(a.workspace===this.windows.workspace)
        ||Number(a.workspace===undefined)-Number(b.workspace===undefined)
        ||(a.workspace??0)-(b.workspace??0));
  }
  private windowPickerRows(width:number,height:number):Row[] {
    const picker=this.windowPicker!;
    const entries=this.windowEntries();
    const index=Math.max(0,entries.findIndex(entry=>entry.id===picker.selected));
    const room=Math.max(1,height-4);
    picker.offset=Math.max(0,Math.min(picker.offset,index,Math.max(0,entries.length-room)));
    if(index>=picker.offset+room)picker.offset=index-room+1;
    const query=Array.from(picker.query).slice(-Math.max(1,width-8)).join('');
    const rows:Row[]=[{text:'Find: '+query+'▏',tone:'accent'},
      {text:entries.length+' windows · Enter opens · Esc returns',tone:'muted'},{text:''}];
    this.pickerHits.clear();
    for(const [offset,entry]of entries.slice(picker.offset,picker.offset+room).entries()){
      const selected=picker.offset+offset===index;
      const place=entry.workspace===undefined?'Closed':'WS '+entry.workspace;
      const suffix='  '+place;
      const title=Array.from(clean(entry.title));
      const available=Math.max(1,width-suffix.length-2);
      const shown=title.length>available?title.slice(0,Math.max(0,available-1)).join('')+'…':title.join('');
      this.pickerHits.set(rows.length,entry.id);
      rows.push({text:(selected?'› ':'  ')+shown+suffix,tone:selected?'accent':'text',selected,bold:selected});
    }
    if(!entries.length)rows.push({text:'No matching windows. Backspace changes the search.',tone:'muted'});
    else if(entries.length>room)rows.push({text:`${picker.offset+1}-${Math.min(entries.length,picker.offset+room)}/${entries.length} · ↑↓ or PgUp/PgDn`,tone:'muted'});
    return rows;
  }
  private openWindow(id:string):void {
    const entry=this.windowEntries().find(entry=>entry.id===id);
    if(!entry)return;
    this.windowPicker=undefined;this.windowMode=false;
    if(entry.workspace===undefined&&entry.command){this.managementCommand(entry.command);this.draw();return;}
    if(!this.panes.has(id))return;
    this.closedPluginWindows.delete(id);
    if(entry.workspace!==undefined&&entry.workspace!==this.windows.workspace)this.windows.switchTo(entry.workspace);
    this.windows.open(id);
    if(entry.kind==='session')this.selectMainConversation();
    this.draw();
  }
  /** Local window navigation never reaches an editor, model prompt or decision controller. */
  private routeWindowInput(data:Extract<WireMessage,{type:'input'}>['data']):boolean {
    const meta=data.kind==='key'&&data.modifiers?.includes('meta')&&!data.modifiers.some(m=>!['meta','shift'].includes(m));
    const nativeInput=!this.form&&!this.panel&&this.editor?.isDefault!==false
      &&this.approval?.dialog.lease.isDefault!==false&&this.question?.dialog.lease.isDefault!==false;
    const pickerKey=data.kind==='key'&&data.key==='f2'&&!data.modifiers?.length
      &&(nativeInput||this.windowMode||this.windowPicker!==undefined);
    if(pickerKey||(meta&&(data.key.toLowerCase()==='w'||data.key==='tab'))){
      if(this.form||this.panel)return true;
      if(pickerKey||data.key==='tab')this.openWindowPicker();
      else {
        this.cancelDrag();this.editorCapture=undefined;this.windowPicker=undefined;
        this.windowMode=!this.windowMode;
        if(this.windowMode)this.windows.focusContent();
        else this.windows.focused='input';
        this.draw();
      }
      return true;
    }
    const picker=this.windowPicker;
    if(picker){
      const entries=this.windowEntries();
      if(data.kind==='mouse'){
        if(data.button==='wheel-up'||data.button==='wheel-down'){
          const index=Math.max(0,entries.findIndex(entry=>entry.id===picker.selected));
          picker.selected=entries[Math.max(0,Math.min(entries.length-1,index+(data.button==='wheel-up'?-3:3)))]?.id;
          this.draw();
        }else if(data.action==='press'&&data.button==='left'&&data.col>=2&&data.col<this.columns-2){
          const id=this.pickerHits.get(data.row-2);
          if(id)this.openWindow(id);
        }
        this.updatePointer();
        return true;
      }
      if(data.kind==='key'){
        if(data.key==='escape'||(data.key==='c'&&data.modifiers?.includes('ctrl'))){this.closeWindowPicker();this.draw();return true;}
        if(data.key==='u'&&data.modifiers?.includes('ctrl')){picker.query='';picker.selected=undefined;picker.offset=0;this.draw();return true;}
        if(data.modifiers?.some(m=>m!=='shift'))return true;
        const index=Math.max(0,entries.findIndex(entry=>entry.id===picker.selected));
        if(['up','down','tab','pageup','pagedown'].includes(data.key)){
          const delta=data.key==='up'||(data.key==='tab'&&data.modifiers?.includes('shift'))?-1:data.key==='pageup'?-5:data.key==='pagedown'?5:1;
          picker.selected=entries[Math.max(0,Math.min(entries.length-1,index+delta))]?.id;
        } else if(data.key==='enter'){
          if(entries[index])this.openWindow(entries[index].id);
          return true;
        } else if(data.key==='backspace'){
          picker.query=picker.query.slice(0,previousDraftBoundary(picker.query,picker.query.length));picker.selected=undefined;picker.offset=0;
        }
      } else if(data.kind==='text'){
        const text=clean(data.text).replace(/[\r\n\t]/g,'');
        picker.query=Array.from(picker.query+text).slice(0,128).join('');picker.selected=undefined;picker.offset=0;
      }
      this.draw();return true;
    }
    if(!this.windowMode)return false;
    if(meta&&data.key.toLowerCase()==='i'){
      this.windowMode=false;this.windows.focused='input';this.draw();return true;
    }
    if(data.kind==='mouse'){
      // Content clicks keep normal spatial focus; the composer explicitly leaves the mode.
      if(data.action==='press'&&data.button==='left'&&data.row>=this.rows-this.dockHeight()&&data.row<this.rows-2){
        this.windowMode=false;this.windows.focused='input';this.draw();return true;
      }
      return false;
    }
    if(data.kind==='key'&&data.key==='c'&&data.modifiers?.includes('ctrl')){
      this.windowMode=false;this.draw();return true;
    }
    const command=windowControl(data);
    if(command)switch(command.type){
      case 'focus':case 'move':this.windows.direction(command.direction,this.columns,this.rows-this.dockHeight(),command.type==='move');break;
      case 'resize':this.windows.resize(command.delta);break;
      case 'axis':this.windows.setSplitAxis(command.axis);break;
      case 'cycle':this.windows.cycle(command.reverse);break;
      case 'workspace':this.windows.switchTo(command.id);break;
      case 'moveWorkspace':this.windows.moveWorkspace(command.id);break;
      case 'zoom':if(this.windows.ids().length)this.windows.fullscreen=!this.windows.fullscreen;break;
      case 'close':this.closeFocusedPane();break;
      case 'picker':this.openWindowPicker();break;
      case 'exit':this.windowMode=false;if(command.input)this.windows.focused='input';break;
    }
    this.draw();return true;
  }
  private selectMainConversation():void {
    this.activeAgentPane=undefined;
    // Conversation copies have distinct window IDs, but share the main input
    // destination. Reset routing even if this window was already focused.
    this.track(this.core.host.emit('ui.focus',{site:'session'}).then(()=>{}));
  }
  private cancelViewActions(site:string):boolean {
    const actions=this.viewActions.get(site);if(!actions?.size)return false;
    for(const controller of actions)controller.abort(new Error('Plugin action cancelled'));
    return true;
  }
  private dismissPluginWindow(site:string):boolean {
    const owner=this.pluginWindows.get(site)?.plugin;
    if(!owner)return false;
    // Record user intent before cancellation can publish a final result. Keep
    // updates hidden until an explicit action reopens this plugin's views.
    this.closedPluginWindows.set(site,owner);
    this.windows.forget(site);
    this.cancelViewActions(site);
    if(![...this.pluginWindows.values()].some(view=>view.plugin===owner&&this.windows.has(view.id)))
      this.core.cancelOperations(owner);
    return true;
  }
  private closeFocusedPane():void {
    const site=this.windows.focused;
    if(!this.dismissPluginWindow(site)){this.windows.close();return;}
    this.track(this.core.host.emit('ui.press',{site,key:'close'}).then(result=>{
      if(result.faults.length)throw Error('Plugin close failed: '+JSON.stringify(result.faults));
    }));
  }
  private async press(site:string,key:string):Promise<void> {
    const manager=['plugin-extension-manager-extensions','plugin-marketplace-manager-marketplaces','plugin-setup-guide-setup'].includes(site);
    if (manager) {
      this.pluginManagementRevision++;
      const owner = this.core;
      if (this.pluginReload) await this.pluginReload.catch(() => {});
      if (this.closed || this.core !== owner) return;
    }
    const recovery=this.viewRecovery.get(site);
    if(recovery&&recovery.core===this.core&&this.pluginWindows.get(site)?.plugin===recovery.owner&&(key===recovery.restore||key===recovery.discard)){
      if(recovery.pending)return;
      if(key===recovery.discard){this.viewRecovery.delete(site);this.viewCache.delete(site);this.draw();return;}
      const view=this.panes.get(site)?.view,input=view?.input,field=this.viewInputs.get(site),core=this.core;
      if(!input||!field||this.pluginWindows.get(site)?.plugin!==recovery.owner)throw Error('The input is no longer available');
      recovery.pending=true;const original=field.value,originalViewValue=view.input?.value;
      try{
        const prior=this.viewChangeTails.get(site);if(prior)await prior;
        if(this.closed||this.core!==core||this.viewInputs.get(site)!==field||this.viewRecovery.get(site)!==recovery)throw Error('Plugin input expired before recovery');
        field.value=recovery.value;this.draw();
        const result=await core.host.emit('ui.change',{site,id:field.id,value:recovery.value});
        if(result.faults.length)throw Error('Could not restore queued input');
        if(this.viewRecovery.get(site)===recovery){this.viewRecovery.delete(site);this.viewCache.delete(site);this.draw();}
      }catch(error){if(this.viewInputs.get(site)===field&&this.panes.get(site)?.view?.input?.value===originalViewValue){field.value=original;this.draw();}throw error;}
      finally{recovery.pending=false;}return;
    }
    if(recovery&&recovery.core===this.core&&this.pluginWindows.get(site)?.plugin===recovery.owner&&this.panes.get(site)?.view?.input?.submitAction===key){this.status='Resolve queued input first';this.draw();return;}
    if(this.viewRecovery.size>=256&&this.panes.get(site)?.view?.input?.submitAction===key){this.status='Resolve retained input before submitting more';this.draw();return;}
    if(manager&&key.startsWith('navigate:')){
      const target=key.slice(9);
      if(['extensions','marketplace','reload','placement','settings'].includes(target))this.managementCommand('/'+target);
      return;
    }
    // Result views keep the original surface, but management belongs to Extensions.
    if(manager&&(key.startsWith('manage:')||key.startsWith('enable-installed:')||key==='updates')){
      if(site!=='plugin-extension-manager-extensions')this.windows.forget(site);
      site='plugin-extension-manager-extensions';
    }
    if(key==='close')this.dismissPluginWindow(site);
    else if(!['cancel','escape'].includes(key)){
      const owner=this.pluginWindows.get(site)?.plugin??this.closedPluginWindows.get(site);
      this.closedPluginWindows.delete(site);
      if(owner)for(const [id,plugin]of this.closedPluginWindows)if(plugin===owner)this.closedPluginWindows.delete(id);
    }
    const controller=new AbortController(),actions=this.viewActions.get(site)??new Set<AbortController>();actions.add(controller);this.viewActions.set(site,actions);this.draw();
    try{
      const result=await this.core.host.emit('ui.press',{site,key},AbortSignal.any([controller.signal,this.uiLifetime.signal]));
      if(!controller.signal.aborted&&result.faults.length)throw Error('Plugin action failed: '+JSON.stringify(result.faults));
    }finally{actions.delete(controller);if(!actions.size&&this.viewActions.get(site)===actions)this.viewActions.delete(site);if(!this.closed)this.draw();}
  }
  private schedulePluginReload(): void {
    if (this.reloadRetry || this.closed || !this.reload) return;
    this.reloadRetry = setTimeout(() => {
      this.reloadRetry = undefined;
      this.applyPendingReload();
    }, 250);
    this.reloadRetry.unref?.();
  }
  private applyPendingReload(): void {
    if (!this.pendingReload || this.pluginReload || this.reloadRetry || this.closed || !this.reload) return;
    if (this.form || this.viewActions.size || this.core.getState() === 'running' || this.core.hasActiveOperations) {
      this.schedulePluginReload();
      return;
    }
    const owner = this.core;
    const extensionsSite = 'plugin-extension-manager-extensions';
    const refreshExtensions = this.windows.focused === extensionsSite;
    const revision = this.pluginManagementRevision;
    this.pendingReload = false;
    this.pluginReload = owner.host.withoutServiceScope(() => this.reload!(owner)).then(async text => {
      if (text === pluginReloadBusy) {
        this.pendingReload = true;
        this.schedulePluginReload();
      } else {
        this.transcript.push({kind:'notice',text,tone:text.includes(' Errors: ')?'warning':undefined});
        this.viewCache.clear();
        if (refreshExtensions && !this.closed && owner === this.core && revision === this.pluginManagementRevision) {
          await owner.host.emit('ui.press',{site:extensionsSite,key:'command:/extensions list'},this.uiLifetime.signal);
        }
      }
    }).finally(() => { this.pluginReload = undefined; this.draw(); });
    this.track(this.pluginReload);
    this.draw();
  }
  private formResult(request:UiForm,value:unknown):UiFormResult|null {
    try { return validateUiFormResult(request, value); }
    catch { return null; }
  }
  private bindForms(): void {
    this.formUnsubscribe?.();
    this.humanRequestsUnsubscribe?.();
    const form:NonNullable<Parameters<AgentCore['setHumanFormHandler']>[0]> = (_plugin, request, signal, source) =>
      source.backgroundHuman ? this.backgroundTaskRequests.request(source, 'a form', signal => this.requestForm(request,signal,source), () => null)
        : this.requestForm(request,signal,source);
    this.formUnsubscribe = this.core.setHumanFormHandler(form);
    this.humanRequestsUnsubscribe = this.panelOptions.bindHumanRequests?.({
      approve: this.receiveApproval, ask: this.receiveQuestion, form,
      onBackgroundHumanOwner: context => this.backgroundTaskRequests.owner(this.core, this.taskRequestLifetime.signal, context),
    });
  }
  private receiveApproval: NonNullable<AgentCoreOptions['onApproval']> = (request, source) => source?.backgroundHuman
    ? this.backgroundTaskRequests.request(source, 'an approval', signal => this.requestApproval({...request, signal},source), () => false)
    : this.requestApproval(request, source);
  private receiveQuestion: NonNullable<AgentCoreOptions['onAsk']> = (request, source) => source?.backgroundHuman
    ? this.backgroundTaskRequests.request(source, 'a question', signal => this.askUser({...request, signal},source), () => {
      throw Error('Background task question cancelled');
    })
    : this.askUser(request, source);
  private requestForm(request:UiForm, signal:AbortSignal, source?:CoreHumanRequestContext):Promise<UiFormResult|null> {
      if (this.closed || signal.aborted) return Promise.resolve(null);
      if (this.form) return Promise.reject(new Error('Close the current form first'));
      this.windowMode=false;this.windowPicker=undefined;
      return new Promise(resolve => {
        const native = new FormDialog(request);
        const dialog = new ControllerDialog((source?.host??this.core.host).controllers.create("form",request,()=>({
          render:({columns,rows})=>({lines:native.visible(columns,rows)}),
          handle:input=>native.handle(input as Extract<WireMessage,{type:'input'}>['data']),
          preferredRows:(_columns,max)=>max,pointer:()=>['password','text','url'].includes(native.request.fields[native.focus]?.type??'')?'text':'pointer',
          dispose:()=>native.clear(),
        }),()=>this.draw()),request);
        let settled=false;
        const abort = () => finish(null);
        const finish = (result: UiFormResult | null) => {
          if(settled)return;settled=true;
          signal.removeEventListener('abort', abort);dialog.lease.signal.removeEventListener('abort',abort);
          if (this.form?.dialog === dialog) this.form = undefined;
          if(this.windows.focused==='settings-form')this.windows.focused='input';
          dialog.clear(); resolve(result); this.draw();
        };
        this.form = { dialog, finish };
        this.windows.focused='settings-form';
        signal.addEventListener('abort', abort, { once: true });
        dialog.lease.signal.addEventListener('abort',abort,{once:true});
        this.cancelDrag(); this.draw();
      });
  }
  connect(sink: (message: WireMessage) => void): void {
    this.sink = sink;
    this.paintedSurfaces.clear();
    this.conversationFrames = [];
    sink(this.greeting);
  }
  resize(columns: number, rows: number): void {
    this.cancelDrag();
    this.columns = Math.max(16, columns);
    this.rows = Math.max(12, rows);
    this.draw();
  }
  setTerminalBackground(rgb: readonly [number,number,number]): void {
    const light = isLightBackground(rgb);
    if (this.terminalBackground?.every((value,index)=>value===rgb[index])) return;
    this.terminalBackground = [...rgb];
    this.lightTerminal = light;
    this.theme = appearanceFrom([this.appearances.snapshot()], light,this.terminalBackground);
    this.viewCache.clear();
    this.draw();
  }
  restoreLayout(value: unknown): void {
    const layout = value as {
      windows?: unknown;
      views?: { id: string; title: string; kind: string }[];
    };
    if (!layout?.windows) return;
    for (const view of (layout.views ?? []).slice(0, 100)) {
      if (
        /^window-\d+$/.test(view.id) &&
        ["session", "tools", "help"].includes(view.kind)
      ) {
        this.panes.set(view.id, { title: view.title, kind: view.kind });
        this.serial = Math.max(this.serial, Number(view.id.slice(7)));
      }
    }
    this.windows.restore(layout.windows, new Set(this.panes.keys()));
    for (const window of this.pluginWindows.values()) {
      if (
        this.placementConfig.rules?.some(
          (rule) =>
            (!rule.match.plugin || rule.match.plugin === window.plugin) &&
            (!rule.match.surface || rule.match.surface === window.surface)
        )
      ) {
        this.windows.relocate(
          window.id,
          resolvePlacement(
            this.placementConfig,
            window.plugin,
            window.surface,
            window.placement
          )
        );
      }
    }
    this.draw();
  }
  private event(event: LoopEvent): void {
    // The subsequent text notification contains the rewritten delta. Rendering
    // its catalog precursor would draw the previous transcript a second time.
    if(event.kind==='catalog'&&event.event==='assistant.text')return;
    if (event.kind === "text") {
      let block = this.transcript.at(-1);
      if (block?.kind !== "assistant") {
        block = { kind: "assistant", text: "" };
        this.transcript.push(block);
      }
      block.text += event.delta;
    } else {
      const { input, event: name } = event;
      if (name === 'plan.tasks.updated') {
        this.refreshPlanTasks();
        if (this.windows.ids().includes('plan-tasks')) this.draw();
        return;
      }
      if (name === 'tool.progress') {
        const parsed = toolProgressSchema.safeParse(input);
        if (!parsed.success) return;
        const { turnId, callId, tool, progress, total, message } = parsed.data;
        const block = this.runningToolBlock(callId, tool, turnId);
        if (!block) return;
        const amount = total !== undefined && total > 0 ? `${progress} / ${total}` : String(progress);
        const status = message ? `${message} · ${amount}` : amount;
        if (block.progress !== status) {
          block.progress = status;
          this.scheduleConversationDraw();
        }
        return;
      }
      if (name === "ui.inputTarget") {
        if(typeof input.surface==='string')this.closedPluginWindows.delete(input.surface);
        this.activeAgentPane =
          typeof input.surface === "string" &&
          input.surface.startsWith("plugin-agent-hub-agent-")
            ? input.surface.slice("plugin-agent-hub-agent-".length)
            : undefined;
        this.inputTitle = input.label ? `Message → ${String(input.label)}` : "Message";
        this.sink?.({
          type: "declare",
          surfaces: [
            {
              id: "input",
              kind: "pane",
              title: input.label
                ? `Message → ${String(input.label)}`
                : "Message",
            },
          ],
        });
      }
      if (name === "context.pressure") this.contextIndicator = ` · ctx ${Math.round(Number(input.pressure)*100)}%/${Math.round(Number(input.contextWindow)/1024)}k${input.source==='fallback'?' ~':''}`;
      if (name === "context.restored" && Array.isArray(input.messages))
        this.transcript = input.messages
          .filter((m: any) => (m.role === "user" || m.role === "assistant")&&!isCompactionEvidence(m)&&!isPostToolHookContext(m)&&!isStopHookContext(m))
          .map((m: any) => ({
            kind: m.role === "user" ? "user" : "assistant",
            text: m.content,
          }));
      if (name === "ui.invalidate") this.viewCache.clear();
      if (name === 'session.draft.available' && input.sessionId === this.core.sessionId)
        this.track(this.offerInitialUserMessage());
      if (name === "subagent.start")
        this.transcript.push({
          kind: "notice",
          text: `Subagent ${input.agentId} · working`,
          tone: "muted",
        });
      if (name === "subagent.complete")
        this.transcript.push({
          kind: "notice",
          text: `Subagent ${input.agentId} · ${
            input.ok ? "completed" : input.error
          }`,
          tone: input.ok ? "success" : "danger",
        });
      if (name === "ui.notification")
        this.transcript.push({
          kind: "notice",
          text: `${input.plugin}: ${input.message}`,
          tone:
            input.level === "error"
              ? "danger"
              : input.level === "warn"
              ? "warning"
              : "muted",
        });
      if (name === "turn.start") {
        this.status = "Working";
      }
      if (name === 'prompt.blocked') {
        this.status = 'Prompt blocked';
        this.transcript.push({kind:'notice', tone:'warning', text:String(input.reason)});
      }
      if (name === "ui.appearance" || name === "ui.pluginRemoved") {
        const scope = this.core.host.currentServiceScope;
        if (name === 'ui.appearance' && (scope?.lifetime.aborted || scope?.signal.aborted)) return;
        const plugin = String(input.plugin ?? "custom");
        if (name === "ui.pluginRemoved") {
          for(const [id,owner]of this.closedPluginWindows)if(owner===plugin)this.closedPluginWindows.delete(id);
          for(const [id,view] of this.composerViews)if(view.plugin===plugin)this.removeComposer(id);
        }
        if (name === "ui.pluginRemoved")
          for (const window of [...this.pluginWindows.values()]) {
            if (window.plugin !== plugin) continue;
            this.windows.forget(window.id);
            this.panes.delete(window.id);
            this.pluginWindows.delete(window.id);
            this.visibility.delete(window.id);
            this.viewCache.delete(window.id);
            void this.core.host
              .emit("ui.visibility", {
                site: `plugin:${window.plugin}/${window.surface}`,
                attached: false,
                visible: false,
                columns: 0,
                rows: 0,
              })
              .catch(() => {});
          }
        let showTools: boolean | undefined;
        if (name === 'ui.pluginRemoved') this.appearances.remove(plugin);
        else {
          const publication = this.appearances.publish(plugin, input.appearance);
          if (!publication.accepted) return;
          showTools = publication.showTools;
        }
        this.theme = appearanceFrom([this.appearances.snapshot()],this.lightTerminal,this.terminalBackground);
        this.viewCache.clear();
        if (showTools !== undefined) {
          if (showTools)
            this.windows.place("tools", {
              site: "sidebar",
              size: 0.3,
              focus: false,
            });
          else if (this.windows.has("tools")) {
            const focus = this.windows.focused;
            this.windows.focused = "tools";
            this.windows.close();
            this.windows.focused = focus === "tools" ? "input" : focus;
          }
        }
      }
      if (name === "tool.call")
        this.tools += `\n${input.tool} ${JSON.stringify(input.input)}\n`;
      if (name === "tool.result")
        this.tools += `\n${input.tool}: ${input.ok ? "done" : input.error}\n`;
      if (name === "ui.surfaceRemoved") {
        const id = String(input.id);
        this.removeComposer(id);
        const window = this.pluginWindows.get(id);
        if (window)
          void this.core.host
            .emit("ui.visibility", {
              site: `plugin:${window.plugin}/${window.surface}`,
              attached: false,
              visible: false,
              columns: 0,
              rows: 0,
            })
            .catch(() => {});
        this.visibility.delete(id);
        if(this.windows.focused===id&&this.panes.get(id)?.view?.input)this.windows.focused="input";
        this.windows.forget(id);
        this.panes.delete(id);
        this.pluginWindows.delete(id);
        this.viewCache.delete(id);
        this.viewInputs.delete(id);
      }
      if (name === "ui.surface") {
        const id = String(input.id);
        if(this.closedPluginWindows.has(id))return;
        const view = uiTextViewSchema.safeParse(input.view);
        if(view.success&&view.data.attachment){
          this.windows.forget(id); this.panes.delete(id); this.pluginWindows.delete(id);
          this.composerViews.set(id,{plugin:String(input.plugin??"custom"),surface:String(input.surface??input.id),view:view.data});
          this.draw(); return;
        }
        this.removeComposer(id);
        if(!view.success||!view.data.input)this.viewInputs.delete(id);
        if(view.success&&view.data.input&&this.viewInputs.get(id)?.id!==view.data.input.id)
          this.viewInputs.set(id,{id:view.data.input.id,value:view.data.input.value});
        this.panes.set(id, {
          title: String(input.title),
          kind: "plugin",
          text: String(input.text),
          view: view.success ? view.data : undefined,
        });
        const plugin = String(input.plugin ?? "custom"),
          surface = String(input.surface ?? input.id);
        const placement = resolvePlacement(
          this.placementConfig,
          plugin,
          surface,
          this.pluginWindows.get(id)?.placement ??
            ((input.placement ?? {}) as Placement)
        );
        this.pluginWindows.set(id, {
          id,
          plugin,
          surface,
          title: String(input.title),
          placement,
        });
        if (!this.windows.has(id)) this.windows.place(id, placement);
        if((input.placement as Placement|undefined)?.focus===true&&resolvePlacement(this.placementConfig,plugin,surface,{...placement,focus:true}).focus!==false){
          const workspace=this.windows.workspaceOf(id);
          if(workspace!==undefined&&workspace!==this.windows.workspace)this.windows.switchTo(workspace);
          this.windows.focused=id;
        }
      }
      if (name === "tool.call") {
        const args = input.input as Record<string, unknown> | undefined;
        this.transcript.push({
          kind: "tool",
          tool: String(input.tool),
          callId: typeof input.callId==='string'?input.callId:undefined,
          turnId: typeof input.turnId === 'string' ? input.turnId : undefined,
          args: JSON.stringify(input.input),
          state: "running",
          text: String(args?.path ?? args?.command ?? "running"),
        });
      }
      if (name === "tool.result") {
        const block = this.runningToolBlock(input.callId, input.tool);
        if (block) {
          delete block.progress;
          block.state = input.ok ? "done" : "error";
          block.text = input.ok
            ? block.text === "running"
              ? "completed"
              : block.text
            : String(input.error);
          if (input.tool === 'advisor' && input.ok && input.output && typeof input.output === 'object') {
            const result = input.output as {status?: string; model?: string; reason?: string};
            if (result.status === 'reviewed') block.text = `Reviewed · ${result.model}`;
            if (result.status === 'unavailable') {
              block.state = 'error';
              block.text = `Unavailable (${result.reason})`;
            }
          }
        } else if (!input.ok)
          this.transcript.push({
            kind: "notice",
            tone: "danger",
            text: `Tool error: ${input.error}`,
          });
      }
      if (name === "prompt.queued")
        this.status = `Working · ${input.depth} queued`;
      if(['tool.operation','command.operation'].includes(name)&&input.phase==='completed'){
        const block=name==='tool.operation'?this.transcript.find(b=>b.kind==='tool'&&b.callId===input.callId&&b.state==='running'):undefined;
        if(block){block.state=input.ok?'done':'error';block.text=String(input.error??'completed');}
        // Completion is broadcast just before the core removes its operation.
        // A normal draw must not cancel this final settlement refresh.
        this.pendingOperationDraw??=setTimeout(()=>{this.pendingOperationDraw=undefined;this.applyPendingReload();this.draw();},16);
      }
      if (name === "turn.complete") {
        this.status = "Ready";
      }
      if (name === "turn.failed" || name === "turn.interrupted") {
        for (const block of this.transcript) {
          if (!block.progress || block.turnId !== input.turnId) continue;
          delete block.progress;
          block.state = 'error';
          block.text = name === 'turn.interrupted' ? 'interrupted' : 'turn failed';
        }
        this.status =
          name === "turn.failed"
            ? String(input.error??"").includes("Session journal failed;") ? "Storage error — reopen session" : "Failed — submit to try again"
            : "Interrupted";
        this.transcript.push({
          kind: "notice",
          tone: name === "turn.failed" ? "danger" : "warning",
          text: String(input.error ?? "Interrupted"),
        });
      }
    }
    if (event.kind === 'text') this.scheduleConversationDraw();
    else this.draw();
  }

  private runningToolBlock(callId: unknown, tool: unknown, turnId?: string): TranscriptBlock | undefined {
    for (let index = this.transcript.length - 1; index >= 0; index--) {
      const block = this.transcript[index];
      if (block?.kind !== 'tool' || block.state !== 'running') continue;
      if (turnId !== undefined && (block.turnId !== turnId || block.tool !== tool)) continue;
      if (typeof callId === 'string' ? block.callId === callId : block.tool === tool) return block;
    }
  }

  private scheduleConversationDraw(): void {
    this.pendingTextDraw ??= setTimeout(() => {
      this.pendingTextDraw = undefined;
      if (!this.ready || this.closed) return;
      for (const frame of this.conversationFrames) this.paintWindow(frame);
    }, 16);
  }

  receive(message: WireMessage): void {
    if (this.closed) return;
    if (message.type === "hello") {
      this.nativeRaster = message.capabilities.elements.includes("Raster");
      this.paintedSurfaces.clear();
      this.viewCache.clear();
      this.tiled = message.capabilities.elements.includes("Layout");
      this.pointerSupported = message.capabilities.elements.includes("Pointer");
      const ack = answerHello(this.greeting, message);
      this.sink?.(ack);
      this.ready = ack.ok;
      if (!ack.ok) {
        this.close();
        return;
      }
      this.sink?.({
        type: "declare",
        surfaces: [
          { id: "session", kind: "pane", title: "Conversation" },
          { id: "input", kind: "pane", title: "Message" },
          { id: "status", kind: "status-bar" },
        ],
      });
      this.sink?.({ type: "focus", surface: "input" });
      this.draw();
      return;
    }
    if (message.type === "bye") {
      this.close();
      return;
    }
    if (!this.ready || message.type !== "input") return;
    const data = message.data;
    if (data.kind === "mouse") this.lastMouse = data;
    if (data.kind === "key" && this.drag) {
      this.cancelDrag();
      if (data.key === "escape") {this.draw();return;}
    }
    if(this.routeWindowInput(data))return;
    if(data.kind==='key'&&data.key==='c'&&data.modifiers?.includes('ctrl')&&this.windows.focused!=='input'){
      if(this.cancelViewActions(this.windows.focused)){this.draw();return;}
      const owner=this.pluginWindows.get(this.windows.focused)?.plugin;
      if(owner&&this.core.cancelOperations(owner)){this.draw();return;}
    }
    if(!this.controllerBypass && this.routeEditorInput(data))return;
    if (!this.windowMode && data.kind === 'mouse' && this.compactInteraction() && data.row >= this.rows-this.dockHeight()+2 && data.row < this.rows-2 && data.col >= 2 && data.col < this.columns-2) {
      // Expanding the dock must not also choose an answer or approve a tool.
      if(data.button==='left' && data.action==='press') {this.windows.focused='input';this.draw();}
      return;
    }
    if (!this.windowMode && this.approval && data.kind==='mouse') {
      const start=this.rows-this.dockHeight()+2;
      if(data.row>=start&&data.row<this.rows-2&&data.col>=2&&data.col<this.columns-2){
        this.windows.focused='input';this.handleApproval({...data,row:data.row-start,col:data.col-2});return;
      }
    }
    if (!this.windowMode && this.question && !this.approval && data.kind === "mouse") {
      const start = this.rows - this.dockHeight() + 2;
      if (data.row >= start && data.row < this.rows - 2 && data.col >= 2 && data.col < this.columns - 2){
        this.windows.focused='input';this.handleQuestion({ ...data, row: data.row - start, col: data.col - 2 });return;
      }
    }
    if (
      data.kind === "mouse" &&
      (data.action === "move" || data.action === "release")
    ) {
      if (this.drag && (!this.approval||this.windowMode) && !this.panel) this.continueDrag(data);
      else {
        const previous = this.hoveredTitle;
        this.updatePointer();
        if (previous !== this.hoveredTitle) this.draw();
      }
      return;
    }
    if (this.form && (!(this.approval||this.question)||this.windows.focused!=='input'||data.kind==='mouse')) {
      if (data.kind === 'mouse' && (data.row < 2 || data.row >= this.rows - this.dockHeight() - 1 || data.col < 2 || data.col >= this.columns - 2)) return;
      const input = data.kind === 'mouse' ? { ...data, row: data.row - 2, col: data.col - 2 } : data;
      this.windows.focused='settings-form';
      const current=this.form;
      this.dispatchController(current.dialog.lease,input,result=>{
        if(this.form!==current)return;
        if(result)current.finish(result==='cancel'?null:this.formResult(current.dialog.request,result));
      });return;
    }
    if (this.panel) {
      const lease=this.placementController!;
      this.dispatchController(lease,data,result=>{
        if(this.placementController!==lease)return;
        if(result==="close")this.closePanel();
        else if(result==="apply"||result==="save")this.track(this.applyPanel(result==="save"));
      });
      return;
    }
    if (data.kind === "mouse") {
      if (this.drag) this.cancelDrag();
      if (data.button === "left" && data.row >= this.rows - 2) {
        if(data.row>=this.rows-2+this.statusNavigationRows)return;
        const wrap = this.columns - 2;
        if(data.col<0||data.col>=wrap)return;
        const position = (data.row - (this.rows - 2)) * wrap + data.col;
        const tab = this.workspaceTabs().find(
          (tab) =>
            data.col < wrap && position >= tab.start && position < tab.end
        );
        const button=this.statusButtons.find(button=>position>=button.start&&position<button.end);
        if(button){
          if(button.command==='arrange')this.routeWindowInput({kind:'key',key:'w',modifiers:['meta']});
          else this.managementCommand(button.command);
          return;
        }
        if (tab) {
          this.windows.switchTo(tab.id);
          this.draw();
        }
        return;
      }
      const dock = this.dockHeight();
      if (
        data.button === "left" &&
        data.row >= this.rows - dock + 3 &&
        data.row < this.rows - 3
      ) {
        const match =
          this.visibleCompletions()[data.row - (this.rows - dock + 3)];
        if (match) {
          this.windows.focused = "input";
          this.complete(match);
          return;
        }
      }
      const separator =
        data.button === "left" && data.action === "press"
          ? this.windows.separator(
              data.col,
              data.row,
              this.columns,
              this.rows - dock
            )
          : undefined;
      if (separator) {
        this.drag = { kind: "resize", handle: separator };
        this.draw();
        return;
      }
      const frames = [
        ...this.windows.frames(this.columns, this.rows - dock),
        {
          surface: "input",
          x: 0,
          y: this.rows - dock,
          width: this.columns,
          height: dock - 2,
        },
      ];
      const hit = frames.find(
        (f) =>
          data.col >= f.x &&
          data.col < f.x + f.width &&
          data.row >= f.y &&
          data.row < f.y + f.height
      );
      if (!hit) return;
      if (data.button === "left") {
        this.windows.focused = hit.surface;
        const action = actionAt(this.hitRows.get(hit.surface)?.[data.row - hit.y - 2],data.col-hit.x-2);
        if (
          action && !this.windowMode &&
          data.col >= hit.x + 2 &&
          data.col < hit.x + hit.width - 2 &&
          data.action !== "release"
        ) {
          this.actionFocus.set(hit.surface,action);
          this.track(
            this.press(hit.surface,action)
          );
          this.draw();
          return;
        }
        if (
          hit.surface !== "input" &&
          data.row === hit.y + 1 &&
          hit.width >= 14
        ) {
          if (
            data.col >= hit.x + hit.width - 4 &&
            data.col < hit.x + hit.width - 1
          ) {
            this.closeFocusedPane();
            this.draw();
            return;
          }
          if (
            data.col >= hit.x + hit.width - 7 &&
            data.col < hit.x + hit.width - 4
          ) {
            this.windows.fullscreen = !this.windows.fullscreen;
            this.draw();
            return;
          }
        }
        if (
          data.action === "press" &&
          hit.surface !== "input" &&
          data.row <= hit.y + 1
        )
          this.drag = {
            kind: "move",
            surface: hit.surface,
            col: data.col,
            row: data.row,
            moved: false,
          };
      } else if (data.button === "wheel-up" || data.button === "wheel-down") {
        const current = this.scroll.get(hit.surface) ?? 0;
        this.scroll.set(
          hit.surface,
          Math.max(0, current + (data.button === "wheel-up" ? 3 : -3) * (this.panes.get(hit.surface)?.view ? -1 : 1))
        );
      }
      this.draw();
      return;
    }
    if (
      data.kind === "key" &&
      data.key === "c" &&
      data.modifiers?.includes("ctrl")
    ) {
      if (this.approval) {
        this.approval.resolve(false);
        this.approval = undefined;
      }
      for (const approval of this.approvalQueue.splice(0))
        approval.resolve(false);
      this.cancelQuestions();
      if (this.activeAgentPane) {
        this.track(
          this.core.host
            .emit("service.agent.control", {
              action: "stop",
              id: this.activeAgentPane,
            })
            .then(() => {})
        );
        this.draw();
        return;
      }
      if (this.core.hasInterruptibleWork) {
        this.core.interrupt();
        this.status="Interrupted";this.draw();
      } else this.close();
      return;
    }
    if (this.question && !this.approval && this.windows.focused==='input' && !(data.kind==='key'&&data.modifiers?.includes('meta'))) {
      this.handleQuestion(data);
      return;
    }
    if (this.mainDraft && this.editor?.isDefault && this.windows.focused === 'input' && !this.approval && !this.question
        && data.kind === 'key' && data.key === 'd' && data.modifiers?.includes('meta')) {
      this.reviewMainDraft(this.mainDraft);
      return;
    }
    if (this.mainDraft && this.editor?.isDefault && this.windows.focused === 'input' && !this.approval && !this.question
        && (data.kind === 'text' || data.kind === 'key' && !data.modifiers?.includes('meta'))) {
      if (this.mainDraftAdmission && !this.switchingSession) {
        this.bufferMainDraftInput(message);
        return;
      }
      if (this.switchingSession) return;
      if (this.mainDraft.snapshot().status !== 'draft') {
        if (data.kind === 'key') this.moveMainDraftReviewCursor(data.key);
        return;
      }
    }
    if (
      data.kind === "key" &&
      data.key === "g" &&
      data.modifiers?.includes("ctrl") &&
      this.windows.focused === "input" &&
      this.panelOptions.edit
    ) {
      const owner=this.core, editor=this.editor;
      this.track(
        this.panelOptions.edit(this.draft).then((value) => {
          if (this.closed || this.core!==owner || this.editor!==editor) return;
          this.draft = value;
          this.cursor = value.length;
          this.draw();
        })
      );
      return;
    }
    if (this.approval && this.windows.focused==='input' && !(data.kind==='key'&&data.modifiers?.includes('meta'))) {
      this.handleApproval(data);
      return;
    }
    const matches = this.completions();
    if (
      this.windows.focused === "input" &&
      data.kind === "key" &&
      matches.length
    ) {
      if (data.key === "escape") {
        this.completionDismissed = true;
        this.draw();
        return;
      }
      if (data.key === "up" || data.key === "down") {
        this.selectedCommand =
          (this.selectedCommand +
            (data.key === "up" ? -1 : 1) +
            matches.length) %
          matches.length;
        this.commandNavigated = true;
        this.draw();
        return;
      }
      const selected =
        matches[Math.min(this.selectedCommand, matches.length - 1)];
      if (
        data.key === "tab" ||
        (data.key === "enter" &&
          !data.modifiers?.includes("shift") &&
          (this.commandNavigated || (!activeReference(this.draft,this.cursor) && this.draft !== selected.name)))
      ) {
        this.complete(selected);
        return;
      }
    }
    if (data.kind === "key" && data.modifiers?.includes("meta")) {
      const key = data.key.toLowerCase(),
        shift = data.modifiers.includes("shift");
      const direction =
        (
          { h: "left", j: "down", k: "up", l: "right" } as Record<
            string,
            string
          >
        )[key] ?? key;
      if (["left", "right", "up", "down"].includes(direction))
        this.windows.direction(
          direction,
          this.columns,
          this.rows - this.dockHeight(),
          shift
        );
      else if (/^[1-9]$/.test(key)) {
        if (shift) this.windows.moveWorkspace(Number(key));
        else this.windows.switchTo(Number(key));
      } else if (key === "p") this.openPanel();
      else if (key === "o") this.managementCommand('/plugins');
      else if (key === ",") this.managementCommand('/settings');
      else if (key === "b") this.windows.axis = "horizontal";
      else if (key === "v") this.windows.axis = "vertical";
      else if (key === "f") this.windows.fullscreen = !this.windows.fullscreen;
      else if (key === "q") this.closeFocusedPane();
      else if (key === "i") {
        this.windows.focused = "input";
      } else if (key === "=" || key === "+") this.windows.resize(0.05);
      else if (key === "-") this.windows.resize(-0.05);
      else if (["enter", "t", "s", "?", "/"].includes(key)) {
        const kind =
          key === "t"
            ? "tools"
            : key === "s" || key === "enter"
            ? "session"
            : "help";
        const id = `window-${++this.serial}`;
        this.panes.set(id, {
          title:
            kind === "tools"
              ? "Tools"
              : kind === "session"
              ? "Conversation"
              : "Window controls",
          kind,
        });
        this.windows.open(id);
        if(kind==='session')this.selectMainConversation();
      }
      this.draw();
      return;
    }
    const focusedView=this.panes.get(this.windows.focused)?.view;
    const tabs=(this.viewCache.get(this.windows.focused)?.view??focusedView)?.tabs;
    if(this.windows.focused!=='input'&&tabs&&data.kind==='key'&&['left','right'].includes(data.key)&&!data.modifiers?.length){
      const enabled=tabs.filter(tab=>!tab.disabled);
      if(enabled.length){
        let index=enabled.findIndex(tab=>tab.selected);
        if(index<0)index=enabled.findIndex(tab=>tab.action===this.actionFocus.get(this.windows.focused));
        const next=index<0?(data.key==='left'?enabled.length-1:0):(index+(data.key==='left'?-1:1)+enabled.length)%enabled.length;
        this.actionFocus.set(this.windows.focused,enabled[next].action);
        const frame=this.windows.frames(this.columns,this.rows-this.dockHeight()).find(frame=>frame.surface===this.windows.focused);
        const width=Math.max(1,(frame?.width??this.columns)-4),height=Math.max(1,(frame?.height??this.rows)-3);
        const rows=viewRows((this.viewCache.get(this.windows.focused)?.view??focusedView)!,width,height);
        const target=rows.findIndex(row=>rowActions(row).includes(enabled[next].action)),room=Math.max(1,height-(rows.length>height?1:0));
        this.scroll.set(this.windows.focused,Math.max(0,target-room+1));
        this.track(this.press(this.windows.focused,enabled[next].action));
      }
      this.draw();return;
    }
    if(this.windows.focused!=='input'&&focusedView&&data.kind==='key'&&['pageup','pagedown'].includes(data.key)
      &&(focusedView.scrollKeys??(focusedView.input?'plugin':'host'))==='host'){
      const frame=this.windows.frames(this.columns,this.rows-this.dockHeight()).find(frame=>frame.surface===this.windows.focused);
      const width=Math.max(1,(frame?.width??this.columns)-4),height=Math.max(1,(frame?.height??this.rows)-3);
      const view=this.viewCache.get(this.windows.focused)?.view??focusedView;
      const count=viewRows(view,width,height,this.nativeRaster).length+(focusedView.input?1:0);
      const room=Math.max(1,height-(count>height?1:0)),maximum=Math.max(0,count-room);
      this.offset=Math.max(0,Math.min(maximum,Math.min(maximum,this.offset)+(data.key==='pageup'?-1:1)*room));
      this.draw();return;
    }
    const focusedRecovery=this.viewRecovery.get(this.windows.focused);
    if(data.kind==='key'&&data.modifiers?.includes('ctrl')&&focusedRecovery&&focusedRecovery.core===this.core&&this.pluginWindows.get(this.windows.focused)?.plugin===focusedRecovery.owner&&(data.key==='r'||data.key==='d')){
      this.track(this.press(this.windows.focused,data.key==='r'?focusedRecovery.restore:focusedRecovery.discard));return;
    }
    const editable = this.panes.get(this.windows.focused)?.view?.input;
    if (this.windows.focused !== "input" && editable) {
      const site = this.windows.focused;
      const field = this.viewInputs.get(site) ?? { id: editable.id, value: editable.value };
      const clear = data.kind === "key" && data.key === "u" && data.modifiers?.includes("ctrl");
      if (clear || data.kind === "text" || (data.kind === "key" && ["backspace", "delete"].includes(data.key))) {
        field.value = clear ? "" : data.kind === "text"
          ? (field.value + data.text.replace(/[\x00-\x1f\x7f]/g, " ")).slice(0, 4000)
          : Array.from(field.value).slice(0, -1).join("");
        this.viewInputs.set(site, field);
        this.scroll.set(site, 0);
        const core=this.core,prior=this.viewChangeTails.get(site),submission=this.viewSubmissions.get(site),value=field.value,id=field.id;
        const owner=this.pluginWindows.get(site)?.plugin,submitAction=editable.submitAction;
        const change=Promise.all([prior?.catch(()=>{}),submission?.catch(()=>{})]).then(async()=>{
          if(this.closed||this.core!==core)throw Error('Plugin input expired before it was applied');
          let target=this.viewInputs.get(site);
          if(target!==field||(submission&&(this.pluginWindows.get(site)?.plugin!==owner||this.panes.get(site)?.view?.input?.submitAction!==submitAction))){
            const current=this.panes.get(site)?.view?.input,known=this.reboundViewInputs.get(field);
            if(!submission||!owner)throw Error('Plugin input expired before it was applied');
            if(!target||!current||this.pluginWindows.get(site)?.plugin!==owner||current.submitAction!==submitAction){
              const previous=this.viewRecovery.get(site);
              if(previous&&previous.owner===owner&&previous.core===core)previous.value=value;
              else if(!previous)this.viewRecovery.set(site,{value,restore:'recover:'+randomUUID(),discard:'discard:'+randomUUID(),owner,core});
              this.viewCache.delete(site);this.draw();return;
            }
            if(known?known!==target:current.value!==''||target.value!==''){
              const previous=this.viewRecovery.get(site);
              if(previous)previous.value=value;
              else this.viewRecovery.set(site,{value,restore:'recover:'+randomUUID(),discard:'discard:'+randomUUID(),owner,core});
              this.viewCache.delete(site);this.draw();return;
            }
            if(!known)this.reboundViewInputs.set(field,target);
            target.value=value;this.draw();
          }else target=field;
          const result=await core.host.emit("ui.change",{site,id:target.id,value});if(result.faults.length)throw Error('Plugin input failed');
        });
        this.viewChangeTails.set(site,change);
        void change.then(()=>{if(this.viewChangeTails.get(site)===change)this.viewChangeTails.delete(site);},()=>{if(this.viewChangeTails.get(site)===change)this.viewChangeTails.delete(site);});
        this.track(change);
      } else if (data.kind === "key") {
        const view=this.panes.get(site)?.view,submit=editable.submitAction;
        const declared=submit&&view&&(
          view.lines.some(line=>line.action===submit)||view.tabs?.some(tab=>!tab.disabled&&tab.action===submit)||
          view.table?.rows.some(row=>row.action===submit||row.expanded&&row.details?.some(line=>line.action===submit)));
        if(data.key==='enter'&&declared){
          if(!this.viewSubmissions.has(site)){
            const core=this.core,tail=this.viewChangeTails.get(site)??Promise.resolve(),fieldId=editable.id;
            const submission=tail.then(()=>{const current=this.panes.get(site)?.view;if(!this.closed&&this.core===core&&current?.input?.id===fieldId&&current.input.submitAction===submit)return this.press(site,submit!);});
            this.viewSubmissions.set(site,submission);this.viewCache.delete(site);
            const finish=()=>{if(this.viewSubmissions.get(site)!==submission)return;const later=this.viewChangeTails.get(site);if(later){void later.then(finish,finish);return;}this.viewSubmissions.delete(site);this.viewCache.delete(site);if(!this.closed)this.draw();};
            void submission.then(finish,finish);
            this.track(submission);
          }
        }else this.track(this.press(site,data.key));
      }
      this.draw();return;
    }
    if (data.kind === "key" && data.key === "escape") {
      this.windows.focused = this.windows.ids()[0] ?? "input";
      this.draw();
      return;
    }
    if (this.windows.focused !== 'input' && this.panes.get(this.windows.focused)?.kind === 'plugin' && data.kind === 'key' && ['up','down','enter'].includes(data.key)) {
      const site=this.windows.focused,pane=this.panes.get(site)!;
      const frame=this.windows.frames(this.columns,this.rows-this.dockHeight()).find(f=>f.surface===site);
      const width=Math.max(1,(frame?.width??this.columns)-4),height=Math.max(1,(frame?.height??this.rows)-3);
      const view=this.viewCache.get(site)?.view??pane.view;
      const rows=view?viewRows(view,width,height):this.hitRows.get(site)??[];
      const visited=new Set<string>();
      const actions=rows.flatMap((row,index)=>rowActions(row).map(action=>({action,row:index}))).filter(item=>{
        if(visited.has(item.action))return false;visited.add(item.action);return true;
      });
      if (actions.length) {
        const current=actions.findIndex(r=>r.action===this.actionFocus.get(site));
        const index=current<0?(data.key==='up'?actions.length-1:0):(current+(data.key==='up'?-1:data.key==='down'?1:0)+actions.length)%actions.length;
        const action=actions[index].action!;this.actionFocus.set(site,action);
        const target=actions[index].row,room=Math.max(1,height-(rows.length>height?1:0));
        const offset=this.scroll.get(site)??0;
        if(target<offset)this.scroll.set(site,target);
        else if(target>=offset+room)this.scroll.set(site,target-room+1);
        if(data.key==='enter')this.track(this.press(site,action));
        this.draw();return;
      }
    }
    if (this.windows.focused !== "input") {
      if (data.kind === "key" && data.key === "pageup" && focusedView?.scrollKeys!=="plugin")
        this.offset = Math.max(0, this.offset + (this.panes.get(this.windows.focused)?.view ? -1 : 1) * Math.max(1, this.rows - 10));
      else if (data.kind === "key" && data.key === "pagedown" && focusedView?.scrollKeys!=="plugin")
        this.offset = Math.max(0, this.offset + (this.panes.get(this.windows.focused)?.view ? 1 : -1) * Math.max(1, this.rows - 10));
      else if (this.panes.get(this.windows.focused)?.kind === "plugin")
        this.track(
          this.press(this.windows.focused,data.kind === "text" ? data.text : data.key)
        );
      this.draw();
      return;
    }
    if (
      data.kind === "text" ||
      (data.kind === "key" && ["backspace", "delete"].includes(data.key))
    ) {
      this.completionDismissed = false;
      this.selectedCommand = 0;
      this.commandNavigated = false;
    }
    if (data.kind === "text") {
      const text = data.text
        .replace(/\r\n?/g, "\n")
        .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, " ");
      this.draft =
        this.draft.slice(0, this.cursor) + text + this.draft.slice(this.cursor);
      this.cursor += text.length;

    } else if (
      (data.key === "enter" && data.modifiers?.includes("shift")) ||
      (data.key === "j" && data.modifiers?.includes("ctrl"))
    ) {
      this.draft =
        this.draft.slice(0, this.cursor) + "\n" + this.draft.slice(this.cursor);
      this.cursor++;
    } else if (
      (data.key === "up" || data.key === "down") &&
      (!this.draft.includes("\n") || this.historyIndex >= 0) &&
      this.history.length
    ) {
      if (this.historyIndex === -1) this.historyDraft = this.draft;
      this.historyIndex = Math.max(
        -1,
        Math.min(
          this.history.length - 1,
          this.historyIndex + (data.key === "up" ? 1 : -1)
        )
      );
      this.draft =
        this.historyIndex < 0
          ? this.historyDraft
          : this.history[this.history.length - 1 - this.historyIndex];
      this.cursor = this.draft.length;
    } else if (data.key === "pageup") this.offset += this.rows;
    else if (data.key === "pagedown")
      this.offset = Math.max(0, this.offset - this.rows);
    else if (data.key === "left") this.cursor = previousDraftBoundary(this.draft, this.cursor);
    else if (data.key === "right")
      this.cursor = nextDraftBoundary(this.draft, this.cursor);
    else if (data.key === "home") this.cursor = 0;
    else if (data.key === "end") this.cursor = this.draft.length;
    else if (data.key === "backspace" && this.cursor > 0) {
      const previous = previousDraftBoundary(this.draft, this.cursor);
      this.draft =
        this.draft.slice(0, previous) + this.draft.slice(this.cursor);
      this.cursor = previous;
    } else if (data.key === "delete")
      this.draft =
        this.draft.slice(0, this.cursor) + this.draft.slice(nextDraftBoundary(this.draft, this.cursor));
    else if (
      (data.key === "enter" || data.key === "tab") &&
      this.draft.trim()
    ) {
      const text = this.draft;
      const intent = data.key === 'tab' ? 'steer' : 'submit';
      if (this.mainDraft && this.editor?.isDefault) {
        this.submitMainDraft(this.mainDraft,text,intent);
        return;
      }
      this.draft = "";
      this.cursor = 0;
      this.recordEditorSubmission(text);
      if (this.managementCommand(text)) {this.draw();return;}
      this.dispatchEditorPrompt(text,intent);
    }
    this.refreshReferenceFiles();
    this.draw();
  }
  private recordEditorSubmission(text:string):void {
    this.offset = 0;
    if (this.history.at(-1) !== text) this.history.push(text);
    this.historyIndex = -1;
    this.historyDraft = "";
    this.transcript.push({kind:'user',text});
  }
  async restoreMainDraft(events?:DraftEvents):Promise<void> {
    const persistence=this.panelOptions.mainDraft;
    if (!persistence || this.closed) return;
    const owner=this.core;
    const session=this.mainDraft??=MainDraftSession.open(persistence.store,owner,()=>this.core===owner,()=>{});
    this.mainDraftRestoreFailed=false;
    try {
      await session.load(events??await persistence.events(owner));
    } catch {if(this.mainDraft===session)this.mainDraftRestoreFailed=true;}
    if (this.closed || this.mainDraft!==session) return;
    if (this.editor?.isDefault) this.restoreMainDraftText(session);
    this.draw();
  }
  async offerInitialUserMessage():Promise<void> {
    const owner=this.core;
    await this.mainDraftAdmission;
    const canOffer=()=>!this.closed && this.core===owner && this.editor?.isDefault && !this.draft &&
      !this.mainDraftRestoreFailed && !this.mainDraftAdmission &&
      (!this.mainDraft || this.mainDraft.snapshot().status==='draft');
    if(!canOffer())return;
    const draft=await owner.takeInitialUserMessage();
    if(!draft || !canOffer())return;
    this.draft=draft;
    this.cursor=draft.length;
    this.completionDismissed=true;
    this.refreshReferenceFiles();
    this.queueMainDraftWrite();
    this.draw();
  }
  private restoreMainDraftText(session:MainDraftSession):void {
    const saved=session.snapshot();
    this.draft='text' in saved?saved.text:'';
    this.cursor=this.draft.length;
    this.mainDraftVariant=-1;
    this.completionDismissed=true;
    this.refreshReferenceFiles();
  }
  private queueMainDraftWrite():void {
    const session=this.mainDraft;
    if (!session || !this.editor?.isDefault || this.mainDraftWrite || this.mainDraftAdmission) return;
    const state=session.snapshot();
    if (state.status!=='draft' || this.draft===state.text || this.draft===this.mainDraftFailedText) return;
    const notice=this.mainDraftNotice();
    const write=async()=>{
      // Keep one save in flight. Edits received while it writes are folded into the next version.
      while (this.mainDraft===session) {
        const state=session.snapshot(), text=this.editor?.isDefault?this.draft:this.mainDraftRemembered?.text;
        if (state.status!=='draft' || text===undefined || text===state.text) break;
        if (text.length>maxMainDraftLength) {this.mainDraftFailedText=text;break;}
        if (!await session.change(text,state.revision)) {this.mainDraftFailedText=text;break;}
        this.mainDraftFailedText=undefined;
      }
    };
    this.mainDraftWrite=write().finally(()=>{
      this.mainDraftWrite=undefined;
      if (this.closed) return;
      this.queueMainDraftWrite();
      if (this.mainDraftNotice()!==notice) this.draw();
    });
  }
  async flushMainDraft():Promise<void> {
    await this.mainDraftWrite;
    await this.mainDraftAdmission;
    if(this.closed)this.mainDraft?.close();
  }
  private submitMainDraft(session:MainDraftSession,text:string,intent:'submit'|'steer'):void {
    this.mainDraftFailedText=undefined;
    this.queueMainDraftWrite();
    const action=this.managementAction(text);
    let accepted=false;
    const admit=async()=>{
      await this.mainDraftWrite;
      const state=session.snapshot();
      if (this.closed || this.mainDraft!==session || state.status!=='draft' || state.text!==text) return;
      if (action) {
        accepted=!!await session.command(text,state.revision,async()=>{
          if(this.closed)return false;
          this.recordEditorSubmission(text);
          action();
          return 'command';
        });
      } else {
        this.recordEditorSubmission(text);
        const receipt=await session.submit(text,intent,state.revision);
        if (receipt.completion) this.track(receipt.completion);
        accepted=!!receipt.admission;
      }
      if (this.closed || this.mainDraft!==session) return;
      if (accepted) {
        this.mainDraftAcceptedMarker=session.snapshot().status==='review';
        if (this.editor?.isDefault) {this.draft='';this.cursor=0;this.refreshReferenceFiles();}
        else this.mainDraftRemembered={text:'',cursor:0};
      } else {
        const guidance=session.snapshot().status==='review'?'Alt+D opens the saved text for review.':'Your draft is still in the editor.';
        this.transcript.push({kind:'notice',tone:'danger',text:`Message was not accepted. ${guidance}`});
      }
    };
    this.mainDraftAdmission=admit().finally(()=>{
      this.mainDraftAdmission=undefined;
      if (session.snapshot().status==='draft') this.replayMainDraftTypeahead(accepted);
      this.draw();
    });
    this.track(this.mainDraftAdmission);
  }
  private replayMainDraftTypeahead(accepted:boolean):void {
    const inputs=this.mainDraftTypeahead.splice(0);
    this.mainDraftTypeaheadLength=0;this.mainDraftTypeaheadFull=false;
    if (this.closed || this.switchingSession || !this.editor?.isDefault) return;
    for (const input of inputs) {
      const {data}=input;
      if (accepted || data.kind!=='key' || !['enter','tab'].includes(data.key)) this.receive(input);
    }
  }
  private bufferMainDraftInput(input:InputMessage):void {
    const length=input.data.kind==='text'?input.data.text.length:1;
    if (this.mainDraftTypeahead.length>=maxMainDraftTypeaheadEvents || this.mainDraftTypeaheadLength+length>maxMainDraftLength) {
      if (!this.mainDraftTypeaheadFull) this.transcript.push({kind:'notice',tone:'warning',text:'Input buffer full while saving. Type any remaining text after the editor is ready.'});
      this.mainDraftTypeaheadFull=true;
      return;
    }
    this.mainDraftTypeahead.push(input);
    this.mainDraftTypeaheadLength+=length;
  }
  private reviewMainDraft(session:MainDraftSession):void {
    if (this.mainDraftAdmission || this.switchingSession) return;
    const state=session.snapshot();
    if (state.status==='loading' || state.status==='error') {
      this.track(this.restoreMainDraft());
    } else if (state.status==='review' || state.status==='journal') {
      this.track(session.review(state.revision).then(ok=>{
        if (!ok || this.closed || this.mainDraft!==session || !this.editor?.isDefault) return;
        this.mainDraftAcceptedMarker=false;
        this.restoreMainDraftText(session);
        this.replayMainDraftTypeahead(false);
        this.draw();
      }));
    } else if (state.status==='conflict') {
      this.mainDraftVariant=(this.mainDraftVariant+1)%state.variants.length;
      this.draft=state.variants[this.mainDraftVariant].text;
      this.cursor=0;
      this.draw();
    }
  }
  private moveMainDraftReviewCursor(key:string):void {
    if (key==='left') this.cursor=previousDraftBoundary(this.draft,this.cursor);
    else if (key==='right') this.cursor=nextDraftBoundary(this.draft,this.cursor);
    else if (key==='home') this.cursor=0;
    else if (key==='end') this.cursor=this.draft.length;
    else return;
    this.draw();
  }
  private mainDraftNotice():string|undefined {
    const state=this.mainDraft?.snapshot();
    if (!state || !this.editor?.isDefault) return;
    if (state.status==='loading') return this.mainDraftRestoreFailed?'Draft restore failed · Alt+D retry':'Loading saved draft…';
    if (state.status==='error') return 'Draft restore failed · Alt+D retry';
    if (state.status==='review') return this.mainDraftAcceptedMarker?'Input accepted · Alt+D edit saved text':'Unconfirmed send · Alt+D edit draft';
    if (state.status==='journal') return 'Input already in journal · Alt+D edit draft';
    if (state.status==='conflict') return this.mainDraftVariant<0?'Draft conflict · Alt+D view saved versions':`Saved version ${this.mainDraftVariant+1}/${state.variants.length} · Alt+D next`;
    if (this.mainDraftFailedText===this.draft) return this.draft.length>maxMainDraftLength?'Draft exceeds 64,000 characters':'Draft save failed · Enter retries';
  }
  private dispatchEditorPrompt(text:string,intent:'submit'|'steer'):void {
    const owner=this.core,receipt=owner.dispatchInput(text,intent);
    this.track(receipt.completion);
    this.track(receipt.admitted.then(admission=>{
      if(admission!==false||this.closed||this.core!==owner)return;
      const current=this.editorSnapshot();
      if(!current.text&&this.editor?.isDefault){
        this.draft=text;this.cursor=text.length;this.refreshReferenceFiles();
        this.transcript.push({kind:'notice',tone:'danger',text:'Message was not accepted; restored to the input.'});
      } else this.transcript.push({kind:'notice',tone:'danger',text:'Message was not accepted. Its text remains above; your current draft was preserved.'});
      this.draw();
    }));
  }
  private refreshReferenceFiles():void {
    const reference=activeReference(this.draft,this.cursor),prefix=reference?.prefix;
    if(prefix===this.filePrefix)return;
    this.filePrefix=prefix;this.fileCatalog=undefined;const revision=++this.fileRevision,core=this.core;
    if(prefix===undefined||!this.panelOptions.files)return;
    this.loadingFiles=true;
    this.track(this.panelOptions.files(prefix).then(files=>{if(this.core===core&&this.fileRevision===revision)this.fileCatalog=files;},()=>{}).finally(()=>{if(this.fileRevision===revision){this.loadingFiles=false;this.draw();}}));
  }
  private track(task: Promise<void>): void {
    const safe = task.catch((error) => {
      this.transcript.push({
        kind: "notice",
        tone: "danger",
        text: `Error: ${String(error)}`,
      });
      this.status = "Error";
      this.draw();
    });
    this.tasks.add(safe);
    void safe.finally(() => {this.tasks.delete(safe);this.applyPendingReload();});
  }
  private requestApproval(
    req: Parameters<NonNullable<AgentCoreOptions["onApproval"]>>[0],
    source?:CoreHumanRequestContext
  ): ReturnType<NonNullable<AgentCoreOptions["onApproval"]>> {
    if (req.signal?.aborted || this.closed) return Promise.resolve(false);
    return new Promise((resolve) => {
      this.cancelDrag();
      const native=new ApprovalDialog(req, source?.backgroundHuman !== undefined);
      let dialog:ControllerDialog<typeof req>;
      const controllerRequest = {tool: req.tool, descriptor: req.descriptor, reason: req.reason, signal: undefined};
      try{dialog=new ControllerDialog((source?.host??this.core.host).controllers.create('approval',controllerRequest,()=>({
        render:({columns,rows})=>({lines:native.visible(columns,rows)}),handle:input=>native.handle(input as Extract<WireMessage,{type:'input'}>['data']),
        preferredRows:columns=>native.rows(columns).length,pointer:row=>native.interactiveRow(row)?'pointer':'default',
      }),()=>this.draw()),req);}catch{resolve(false);return;}
      let settled=false;
      const entry = {
        dialog,
        resolve: (
          value: Awaited<
            ReturnType<NonNullable<AgentCoreOptions["onApproval"]>>
          >
        ) => {
          if(settled)return;settled=true;
          req.signal?.removeEventListener("abort", abort);dialog.lease.signal.removeEventListener('abort',abort);
          dialog.clear();resolve(value);
        },
      };
      const abort = () => {
        if (this.approval === entry) this.approval = this.approvalQueue.shift();
        else
          this.approvalQueue = this.approvalQueue.filter(
            (item) => item !== entry
          );
        entry.resolve(false);
        this.draw();
      };
      req.signal?.addEventListener("abort", abort, { once: true });
      dialog.lease.signal.addEventListener('abort',abort,{once:true});
      if (this.approval || this.question) this.approvalQueue.push(entry);
      else this.approval = entry;
      this.draw();
    });
  }
  private handleApproval(data:Extract<WireMessage,{type:'input'}>['data']):void {
    const current=this.approval;if(!current)return;
    this.dispatchController(current.dialog.lease,data,result=>{
      if(this.approval!==current||!result)return;
      const value=result as {allow?:boolean;scope?:string};
      const valid=typeof value.allow==='boolean'&&['once','session','project'].includes(value.scope??'once');
      this.approval=this.approvalQueue.shift();
      current.resolve(valid?{allow:value.allow!,scope:(value.scope??'once') as 'once'|'session'|'project'}:false);
    });
  }
  private installResume(): void {
    if (!this.panelOptions.resume) return;
    this.core.runtime.setResolver(
      "service.session.control",
      this.sessionResolver(),
      {settleOnCancel:true,preserveResultOnCancel:true}
    );
  }
  private sessionResolver(): (args: any) => Promise<unknown> {
    // Delegate non-resume actions through the original service resolver by
    // retaining it via a private alias installed by the app host.
    return async (args) => {
      if (args.action !== "resume")
        return (await this.core.host.emit("service.session.store", args)).value;
      if (!this.core.controlsReady || this.switchingSession)
        return { deny: "Wait until the current turn finishes" };
      this.switchingSession = true;
      try {
        const next = await this.panelOptions.resume!(
          args.id ?? this.core.sessionId,
          this.receiveApproval,
          this.receiveQuestion,
        );
        await this.flushMainDraft();
        this.taskRequestLifetime.abort(Error('Session changed'));
        this.taskRequestLifetime = new AbortController();
        this.unsubscribe();this.closePanel();
        const editorState=this.mainDraft&&this.editor?.isDefault?{text:'',cursor:0}:this.editorSnapshot();this.controllerUnsubscribe?.();
        this.form?.finish(null);this.cancelQuestions();
        const approvals=[...(this.approval?[this.approval]:[]),...this.approvalQueue];this.approval=undefined;this.approvalQueue=[];
        for(const approval of approvals)approval.resolve(false);
        this.core.host.controllers.disposeAll();
        this.formUnsubscribe?.();this.formUnsubscribe=undefined;
        this.viewRecovery.clear();for(const actions of this.viewActions.values())for(const controller of actions)controller.abort(new Error('Session changed'));this.viewActions.clear();
        this.mainDraft?.close();this.mainDraft=undefined;this.mainDraftFailedText=undefined;
        this.mainDraftRemembered=undefined;this.mainDraftTypeahead=[];this.mainDraftAcceptedMarker=false;
        this.mainDraftTypeaheadLength=0;this.mainDraftTypeaheadFull=false;
        this.core = next;
        this.refreshPlanTasks();
        this.filePrefix=undefined;this.fileCatalog=undefined;this.fileRevision++;
        this.bindForms();
        this.draft=editorState.text;this.cursor=editorState.cursor;this.editor=undefined;this.bindControllers();
        this.unsubscribe = next.subscribe((event) => this.event(event));
        this.installResume();
        this.transcript = next
          .getMessages()
          .filter((m) => (m.role === "user" || m.role === "assistant")&&!isCompactionEvidence(m)&&!isPostToolHookContext(m)&&!isStopHookContext(m))
          .map((m) => ({
            kind: m.role === "user" ? "user" : "assistant",
            text: m.content,
          }));
        const recovered=recoverySummary(next);if(recovered)this.transcript.push({kind:'notice',text:recovered});
        this.appearances.clear();
        this.theme = appearanceFrom([],this.lightTerminal,this.terminalBackground);
        this.viewCache.clear();
        this.status = "Ready";
        const chatTitle=String(args.name??next.sessionId.slice(0,8)).replace(/[\x00-\x1f\x7f]/g,' ').slice(0,80);
        const conversation=this.panes.get('session');if(conversation)conversation.title=`Conversation · ${chatTitle}`;
        this.contextIndicator = '';
        this.activeAgentPane = undefined;
        this.inputTitle = 'Message';
        this.historyIndex=-1;this.historyDraft='';
        this.offset = 0;
        this.scroll.set('session',0);
        this.tools = '';
        this.windows.focused = 'input';
        await this.restoreMainDraft();
        await next.start();
        await this.offerInitialUserMessage();
        this.draw();
        return { value: true };
      } finally { this.switchingSession = false; }
    };
  }
  private handleQuestion(data:Extract<WireMessage,{type:'input'}>['data']):void {
    const current=this.question;if(!current)return;
    this.dispatchController(current.dialog.lease,data,result=>{
      if(this.question!==current||!result)return;
      this.question=undefined;
      if(result==='cancel')current.reject(new Error('Question cancelled by user'));
      else if(typeof result==='object'&&'answer' in result)current.resolve((result as {answer:UserQuestionAnswer}).answer);
      else current.reject(new Error('Invalid question controller result'));
      this.question=this.questionQueue.shift();if(!this.question)this.approval??=this.approvalQueue.shift();
    });
  }
  private askUser(
    request: QuestionRequest & { signal?: AbortSignal },
    source?:CoreHumanRequestContext
  ): Promise<UserQuestionAnswer> {
    return new Promise((resolve, reject) => {
      if (this.closed || request.signal?.aborted) {
        reject(new Error("UI closed or question cancelled"));
        return;
      }
      const native=new QuestionDialog(request);
      let dialog:ControllerDialog<QuestionRequest>;
      try{dialog=new ControllerDialog((source?.host??this.core.host).controllers.create('question',{...request,signal:undefined},()=>({
        render:({columns,rows})=>({lines:native.visible(columns,rows)}),handle:input=>native.handle(input as Extract<WireMessage,{type:'input'}>['data']),
        snapshot:()=>({review:native.review}),preferredRows:columns=>native.rows(columns).length,
        pointer:row=>native.interactiveRow(row)?'pointer':'default',
      }),()=>this.draw()),request);}catch(error){reject(error);return;}
      let settled=false;
      const cleanup = () => {request.signal?.removeEventListener("abort", abort);dialog.lease.signal.removeEventListener('abort',abort);dialog.clear();};
      const entry = {
        dialog,
        resolve: (value: UserQuestionAnswer) => {
          if(settled)return;settled=true;cleanup();resolve(value);
        },
        reject: (error: Error) => {
          if(settled)return;settled=true;cleanup();reject(error);
        },
      };
      const abort = () => {
        const active = this.question === entry;
        if (active) this.question = this.questionQueue.shift();
        else
          this.questionQueue = this.questionQueue.filter(
            (item) => item !== entry
          );
        if (active && !this.question) this.approval ??= this.approvalQueue.shift();
        entry.reject(new Error("Question cancelled"));
        this.draw();
      };
      request.signal?.addEventListener("abort", abort, { once: true });
      dialog.lease.signal.addEventListener('abort',abort,{once:true});
      this.questionQueue.push(entry);
      this.question ??= this.questionQueue.shift();
      this.cancelDrag();
      this.draw();
    });
  }
  private cancelQuestions(): void {
    const questions = [
      ...(this.question ? [this.question] : []),
      ...this.questionQueue,
    ];
    this.question = undefined;
    this.questionQueue = [];
    for (const question of questions)
      question.reject(new Error("Question cancelled"));
  }
  private lines(text: string, columns = this.columns - 2): string[] {
    return wrap(text, columns);
  }
  private updatePointer(): void {
    const mouse = this.lastMouse;
    this.hoveredTitle = undefined;
    let shape: Extract<WireMessage, { type: "pointer" }>["shape"] = "default";
    if(mouse&&this.windowPicker){
      if(mouse.col>=2&&mouse.col<this.columns-2)
        shape=this.pickerHits.has(mouse.row-2)?'pointer':mouse.row===2?'text':'default';
    }else if(mouse&&this.compactInteraction()&&mouse.row>=this.rows-this.dockHeight()+2&&mouse.row<this.rows-2){
      shape=mouse.col>=2&&mouse.col<this.columns-2?'pointer':'default';
    } else if(mouse&&this.approval&&mouse.row>=this.rows-this.dockHeight()+2&&mouse.row<this.rows-2){
      const row=mouse.row-(this.rows-this.dockHeight()+2);
      shape=mouse.col>=2&&mouse.col<this.columns-2&&this.approval.dialog.interactiveRow(row)?'pointer':'default';
    } else if (mouse && this.question && !this.approval && mouse.row>=this.rows-this.dockHeight()+2 && mouse.row<this.rows-2) {
      const row = mouse.row - (this.rows - this.dockHeight() + 2);
      shape = mouse.col >= 2 && mouse.col < this.columns - 2 && this.question.dialog.interactiveRow(row)
        ? "pointer" : "default";
    } else if (mouse) {
      if (this.drag?.kind === "resize")
        shape =
          this.drag.handle.node.axis === "horizontal"
            ? "ew-resize"
            : "ns-resize";
      else if (this.drag?.kind === "move")
        shape =
          this.drag.moved &&
          !this.drag.target &&
          this.drag.workspace === undefined
            ? "not-allowed"
            : "grabbing";
      else if (this.form)
        shape = this.form.dialog.lease.pointer(mouse.row-2,mouse.col-2);
      else if (this.panel)
        shape = this.placementController?.pointer(mouse.row,mouse.col)??"default";
      else {
        const { col, row } = mouse,
          dock = this.dockHeight();
        const wrap = this.columns - 2,
          position = (row - (this.rows - 2)) * wrap + col;
        if (
          row >= this.rows - 2 && row < this.rows - 2 + this.statusNavigationRows &&
          col < wrap &&
          (this.workspaceTabs().some(
            (tab) => position >= tab.start && position < tab.end
          ) ||
            this.statusButtons.some(button=>position>=button.start&&position<button.end))
        )
          shape = "pointer";
        else if (
          row >= this.rows - dock + 3 &&
          row < this.rows - 3 &&
          this.visibleCompletions()[row - (this.rows - dock + 3)]
        )
          shape = "pointer";
        else if (
          row >= this.rows - dock &&
          row < this.rows - 2 &&
          col < this.columns
        )
          shape = this.editor?.pointer(row-(this.rows-dock+2),col-2)??"text";
        else {
          const split = this.windows.separator(
            col,
            row,
            this.columns,
            this.rows - dock
          );
          if (split) {
            this.hoveredTitle=this.windows.frames(this.columns,this.rows-dock).filter(f=>col>=f.x-1&&col<=f.x+f.width&&row>=f.y-1&&row<=f.y+f.height).map(f=>f.surface).join("\0");
            shape = split.node.axis === "horizontal" ? "ew-resize" : "ns-resize";
          }
          else {
            const frame = this.windows
              .frames(this.columns, this.rows - dock)
              .find(
                (f) =>
                  col >= f.x &&
                  col < f.x + f.width &&
                  row >= f.y &&
                  row < f.y + f.height
              );
            if (
              frame &&
              actionAt(this.hitRows.get(frame.surface)?.[row - frame.y - 2],col-frame.x-2)
            )
              shape = "pointer";
            else if (frame && row <= frame.y + 1) {
              this.hoveredTitle = frame.surface;
              shape =
                row === frame.y + 1 &&
                frame.width >= 14 &&
                col >= frame.x + frame.width - 7 &&
                col < frame.x + frame.width - 1
                  ? "pointer"
                  : "grab";
            }
          }
        }
      }
    }
    if (this.pointerSupported && shape !== this.pointer) {
      this.pointer = shape;
      this.sink?.({ type: "pointer", shape });
    }
  }
  private cancelDrag(): void {
    if (this.drag?.kind === "resize")
      this.windows.cancelResize(this.drag.handle);
    this.drag = undefined;
  }
  private continueDrag(data: MouseInput): void {
    const drag = this.drag;
    if (!drag) return;
    if (drag.kind === "resize") {
      if (!this.windows.dragResize(drag.handle, data.col, data.row))
        this.cancelDrag();
      else if (data.action === "release") this.drag = undefined;
      this.draw();
      return;
    }
    drag.moved ||=
      Math.abs(data.col - drag.col) + Math.abs(data.row - drag.row) >= 2;
    drag.workspace = undefined;
    drag.target = undefined;
    drag.edge = undefined;
    if (drag.moved) {
      if (data.row >= this.rows - 2) {
        if(data.row>=this.rows-2+this.statusNavigationRows)return;
        const wrap = this.columns - 2,
          position = (data.row - (this.rows - 2)) * wrap + data.col;
        drag.workspace = this.workspaceTabs().find(
          (tab) =>
            data.col < wrap && position >= tab.start && position < tab.end
        )?.id;
      } else {
        const frame = this.windows
          .frames(this.columns, this.rows - this.dockHeight())
          .find(
            (f) =>
              f.surface !== drag.surface &&
              data.col >= f.x &&
              data.col < f.x + f.width &&
              data.row >= f.y &&
              data.row < f.y + f.height
          );
        if (frame) {
          drag.target = frame.surface;
          const x = (data.col - frame.x) / frame.width,
            y = (data.row - frame.y) / frame.height;
          const edges = [
            { edge: "left" as const, distance: x },
            { edge: "right" as const, distance: 1 - x },
            { edge: "top" as const, distance: y },
            { edge: "bottom" as const, distance: 1 - y },
          ].sort((a, b) => a.distance - b.distance);
          drag.edge = edges[0].distance < 0.25 ? edges[0].edge : "center";
        }
      }
    }
    if (data.action === "release") {
      if (
        drag.moved &&
        drag.workspace !== undefined &&
        drag.workspace !== this.windows.workspace
      ) {
        this.windows.focused = drag.surface;
        this.windows.moveWorkspace(drag.workspace);
      } else if (drag.moved && drag.target && drag.edge)
        this.windows.drop(drag.surface, drag.target, drag.edge);
      this.drag = undefined;
    }
    this.draw();
  }
  private dragHint(): string {
    const drag = this.drag;
    if (!drag)
      return "Drag title to move · drag divider to resize · Esc cancels";
    if (drag.kind === "resize")
      return "Resizing split · release to keep · Esc cancels";
    if (drag.workspace !== undefined)
      return `Move to workspace ${drag.workspace} · release to place · Esc cancels`;
    if (drag.target)
      return `${
        drag.edge === "center" ? "Swap with" : `Place ${drag.edge} of`
      } ${
        this.panes.get(drag.target)?.title ?? drag.target
      } · release to place · Esc cancels`;
    return "Drag to an edge to split, center to swap, or workspace number to move";
  }
  private openPanel(): void {
    this.windowMode=false;this.windowPicker=undefined;
    this.closePanel();
    this.panel = new PluginPanel(
      () =>
        [...this.pluginWindows.values()].map((window) => ({
          ...window,
          placement: {
            ...resolvePlacement(
              this.placementConfig,
              window.plugin,
              window.surface,
              window.placement
            ),
            workspace:
              this.windows.workspaceOf(window.id) ??
              window.placement.workspace ??
              this.windows.workspace,
          },
        })),
      () => [...this.panes.keys()]
    );
    const panel=this.panel;
    try{
      const lease=this.core.host.controllers.create("placement",{
        windows:()=>panel.windows(),anchors:()=>[...this.panes.keys()],
        apply:async(id:string,placement:Placement,save=false)=>{
          lease.signal.throwIfAborted();
          const target=panel.windows().find(window=>window.id===id);
          if(!target)throw new Error("Unknown window");
          const parsed=surfacePlacementSchema.parse(placement);
          panel.selected=id;panel.draft=parsed;
          await this.applyPanel(save);
        },
      },()=>({render:({rows})=>({lines:panel.rows(rows).map(text=>({text}))}),
        handle:input=>input.kind==='action'||input.kind==='change'?undefined:panel.handle(input),
        pointer:row=>panel.interactiveRow(row)?'pointer':'default',
      }),()=>this.draw());
      this.placementController=lease;
      lease.signal.addEventListener("abort",()=>{if(this.placementController===lease){this.closePanel();this.draw();}},{once:true});
    }catch{this.closePanel();this.transcript.push({kind:"notice",tone:"danger",text:"Selected placement controller is unavailable"});}
  }
  private closePanel():void {const lease=this.placementController;this.placementController=undefined;this.panel=undefined;lease?.dispose();}
  private async applyPanel(save: boolean): Promise<void> {
    const panel = this.panel,
      window = panel?.target();
    if (!panel || !window || panel.busy) return;
    const lease=this.placementController;
    lease?.signal.throwIfAborted();
    const placement = { ...panel.draft };
    const rule = {
      ...placement,
      match: { plugin: window.plugin, surface: window.surface },
    };
    const apply = () => {
      lease?.signal.throwIfAborted();
      if(this.panel!==panel)throw new Error("Placement controller closed");
      const rules = (this.placementConfig.rules ?? []).filter(
        (r) =>
          r.match.plugin !== window.plugin || r.match.surface !== window.surface
      );
      this.placementConfig.rules = [...rules, rule];
      this.windows.relocate(window.id, placement);
      panel.message = save
        ? "Rule saved. Placement applied."
        : "Applied for this run. Choose Save to keep it.";
    };
    if (!save) {
      apply();
      return;
    }
    if (!this.panelOptions.save) {
      panel.message = "Saving is unavailable in this host.";
      return;
    }
    panel.busy = true;
    try{await this.panelOptions.save(rule);apply();}
    catch(error){panel.message=`Save failed: ${String(error)}`;throw error;}
    finally{panel.busy=false;this.draw();}
  }
  private completions(): {
    name: string;
    description: string;
    usage?: string;
  }[] {
    if (
      (this.editor && !this.editor.isDefault) ||
      this.panel ||
      this.windowMode || this.windowPicker ||
      this.completionDismissed ||
      this.approval ||
      this.question ||
      this.windows.focused !== "input"
    )
      return [];
    const file=activeReference(this.draft,this.cursor);
    if(file)return(this.fileCatalog??[]).filter(path=>path.startsWith(file.prefix)).slice(0,100).map(path=>({
      name:`@${/[\s"\\]/.test(path)?JSON.stringify(path):path}`,description:path.endsWith('/')?'Attach directory or continue its path':'Attach file',
    }));
    if (!/^\/[^\s]*$/.test(this.draft)) return [];
    return [
      ...this.commandList().filter((command) => !['/plugin','/plugins','/chat','/windows'].includes(command.name)),
      { name: "/plugin", description: "Manage installed plugins" },
      { name: "/plugins", description: "Install, enable and update plugins" },
      { name: "/placement", description: "Arrange plugin windows" },
      { name: "/chat", description: "Return to the main conversation" },
      { name: "/windows", description: "Find, focus or reopen a window" },
      { name: "/plan-tasks", description: "Show the current session plan" },
    ].filter((command) => command.name.startsWith(this.draft));
  }
  private visibleCompletions() {
    const matches = this.completions();
    const count = Math.min(5, Math.max(0, this.rows - 12));
    const start = Math.max(
      0,
      Math.min(this.selectedCommand - count + 1, matches.length - count)
    );
    return matches.slice(start, start + count);
  }
  private removeComposer(id:string): void {
    const contribution=this.composerViews.get(id); if(!contribution)return;
    this.composerViews.delete(id); this.visibility.delete(id);
    void this.core.host.emit("ui.visibility",{site:`plugin:${contribution.plugin}/${contribution.surface}`,attached:false,visible:false,columns:0,rows:0}).catch(()=>{});
  }
  private composer() { return [...this.composerViews].at(-1); }
  private composerRows(): number { return this.composer()?.[1].view.attachment?.rows ?? 4; }
  private composerWidth(): number {
    const view=this.composer()?.[1].view;
    return !this.windowMode&&!this.windowPicker&&(!this.editor || this.editor.isDefault)&&view&&(view.lines.length>0||!!view.raster)&&(!view.raster||this.nativeRaster)&&!this.approval&&!this.question&&!this.form&&!this.visibleCompletions().length&&this.columns>=60&&this.rows>=24 ? view.attachment!.width+2 : 0;
  }
  private dockHeight():number {
    if(this.windowMode)return Math.min(this.rows-4,9);
    if(this.compactInteraction())return 6;
    if(!this.approval && !this.question && this.editor && !this.editor.isDefault) {
      try{return Math.min(this.rows-4,Math.max(6,this.editor.preferredRows(this.columns-4,this.rows-9)+5));}
      catch{return 7;}
    }
    return this.defaultDockHeight();
  }
  private compactInteraction():boolean {
    return !!(this.approval||this.question) && this.windows.focused!=='input' && this.rows-this.defaultDockHeight()<8;
  }
  private defaultDockHeight(): number {
    if (this.question && !this.approval)
      return Math.min(
        this.rows - 4,
        Math.max(8, this.question.dialog.rows(this.columns - 4).length + 6)
      );
    const extra = Math.min(
      3,
      Math.max(0, this.rows - 10),
      Math.max(0, wrap(`› ${this.draft}▏`, this.columns - 4 - this.composerWidth()).length - 1)
    );
    if(this.approval)return Math.min(this.rows-4,Math.max(14,Math.min(22,this.approval.dialog.rows(this.columns-4).length+5)));
    return Math.max(6 + extra + this.visibleCompletions().length + (this.mainDraftNotice()?1:0),this.composerWidth()?this.composerRows()+5:6);
  }
  private complete(command: { name: string; usage?: string }): void {
    if (command.name.startsWith("@")) {
      const reference=activeReference(this.draft,this.cursor);if(!reference)return;
      const quoted=command.name[1]==='"',directory=command.name.endsWith('/')||command.name.endsWith('/"');
      const suffix=directory?'':' ';
      this.draft=this.draft.slice(0,reference.start)+command.name+suffix+this.draft.slice(reference.end);
      this.cursor=reference.start+command.name.length+(directory&&quoted?-1:suffix.length);
      if(directory){this.completionDismissed=false;this.commandNavigated=false;this.refreshReferenceFiles();this.draw();return;}

    } else {
      this.draft = command.name + (command.usage ? " " : "");
      this.cursor = this.draft.length;
    }
    this.completionDismissed = true;
    this.commandNavigated = false;
    this.draw();
  }
  /** Same labels and character offsets drive painting and mouse hit testing. */
  private workspaceTabs(): {
    id: number;
    label: string;
    start: number;
    end: number;
  }[] {
    let offset = 0;
    return this.windows.workspaces().map((id) => {
      const label =
        this.drag?.kind === "move" && this.drag.workspace === id
          ? `<${id}>`
          : id === this.windows.workspace
          ? `[${id}]`
          : ` ${id} `;
      const tab = { id, label, start: offset, end: offset + label.length };
      offset += label.length + 1;
      return tab;
    });
  }
  /** Default view first; cached plugin overrides replace it after the hook settles.
   * A cache-entry identity check discards stale async responses after resize/reload. */
  private paint(
    surface: string,
    site: string,
    rows: Row[],
    width: number,
    height: number,
    props: Record<string, unknown> = {}
  ): void {
    const input = {
      site,
      surface: "terminal" as const,
      props: {
        ...props,
        lines: props.lines ?? rows.map(({ cells,actions, ...row }) => row),
      },
      viewport: { columns: width, rows: height },
    };
    const send = (content: Row[], view?: UiTextView) => {
      if (this.closed || !this.sink) return;
      const visible = content.slice(0, height);
      this.hitRows.set(surface, visible);
      let previous = this.paintedSurfaces.get(surface);
      if (!previous) {
        previous = { rows: new PaintedSurfaceRows(), hasRaster: false };
        this.paintedSurfaces.set(surface, previous);
      }
      const selected = this.actionFocus.get(surface);
      const focused = surface === this.windows.focused;
      const grid = previous.rows.paint(visible.map(row => {
        if (row.actions) return { ...row, actions: row.actions.map(range => ({
          ...range, focused: focused && range.action !== undefined && range.action === selected,
        })) };
        return row.action && selected !== undefined && focused ? { ...row, selected: row.action === selected } : row;
      }), this.theme, width, surface === 'input');
      const raster = this.nativeRaster
        ? (props.attachmentRaster as ReturnType<typeof rasterForView> | undefined) ?? (view && rasterForView(view, width, height))
        : undefined;
      if (previous.grid === grid && !raster && !previous.hasRaster) return;
      previous.grid = grid;
      previous.hasRaster = Boolean(raster);
      this.sink({ type: 'render', surface, mode: 'full', flush: true, grid, ...(raster ? { raster } : {}) });
    };
    // Host-owned input has no ui.render override. In particular, do not stringify
    // the composer's full RGBA image into a cache key on every animation frame.
    if(surface==='input'||this.viewSubmissions.has(surface)||(this.viewRecovery.has(surface)&&this.viewRecovery.get(surface)!.core===this.core&&this.viewRecovery.get(surface)!.owner===this.pluginWindows.get(surface)?.plugin)){send(rows);return;}
    const defaultView = uiTextViewSchema.safeParse({ raster: props.raster, table:props.table,tabs:props.tabs, lines: input.props.lines }).data;
    const key = JSON.stringify(input);
    let cached = this.viewCache.get(surface);
    if (cached?.key === key) {
      send(cached.rows ?? rows, cached.view ?? defaultView);
      return;
    }
    cached = { key };
    this.viewCache.set(surface, cached);
    send(rows, defaultView);
    const entry = cached;
    const task = this.core.host
      .emit("ui.render", input)
      .then((result) => {
        if (this.closed || this.viewCache.get(surface) !== entry) return;
        const parsed = uiTextViewSchema.safeParse(
          (result.value as { tree?: unknown } | undefined)?.tree
        );
        if (!parsed.success) return; // no answer / bad answer: keep the working default
        entry.view = parsed.data;
        const full=[...((props.fieldRows??[]) as Row[]),...viewRows(parsed.data,width,height)];
        const overflow=props.scrollable===true&&full.length>height;
        const room=Math.max(1,height-(overflow?1:0));
        const offset=props.scrollable===true?Math.max(0,Math.min(Number(props.scrollOffset??0),Math.max(0,full.length-room))):0;
        entry.rows=full.slice(offset,offset+room);
        if(overflow)entry.rows.push({text:`${offset>0?'↑ ':''}${offset+1}-${Math.min(full.length,offset+room)}/${full.length} ${offset+room<full.length?'↓ ':''}· ${props.hostScrollKeys?'PgUp/PgDn':'Wheel'} · Alt+f`,tone:'muted'});
        send(entry.rows, parsed.data);
      })
      .catch(() => {});
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task));
  }
  private defaultEditorView(inputWidth:number,height:number):UiControllerView {
    const notice=this.mainDraftNotice();
    const draftHeight=Math.max(1,height-(notice?1:0));
    const prompt = `› ${this.draft.slice(0, this.cursor)}▏${this.draft.slice(
      this.cursor
    )}`;
    const draftRows = textRows(prompt, inputWidth);
    const caretRow =
      wrap(`› ${this.draft.slice(0, this.cursor)}▏`, inputWidth).length - 1;
    const startRow = Math.max(0, caretRow - draftHeight + 1);
    let inputRows: Row[] = draftRows.slice(startRow, startRow + draftHeight);
    if (!this.approval && !this.draft && !notice)
      inputRows = [{ text: "› ▏Describe your task…", tone: "muted" }];
    if (!this.approval && this.visibleCompletions().length) {
      const selected =
        this.completions()[
          Math.min(this.selectedCommand, this.completions().length - 1)
        ];
      inputRows = [
        ...textRows(prompt, inputWidth).slice(-1),
        ...this.visibleCompletions().map((command) => ({
          text: `${command.name === selected?.name ? "›" : " "} ${
            command.usage ?? command.name
          } — ${command.description}`,
          tone:
            command.name === selected?.name
              ? ("accent" as const)
              : ("muted" as const),
          bold: command.name === selected?.name,
          selected: command.name === selected?.name,
        })),
      ];
    }
    if(notice)inputRows.unshift({text:notice,tone:'warning'});
    return {lines:inputRows};
  }
  private paintWindow(frame: WindowPaintFrame): void {
    const width = Math.max(1, frame.width - 4),
      height = Math.max(1, frame.height - 3);
    if(frame.surface==='window-switcher'){
      this.sink?.({type:'render',surface:frame.surface,mode:'full',flush:true,
        grid:gridFrom(this.windowPickerRows(width,height),this.theme,width,true)});
      return;
    }
    if (frame.surface === 'settings-form' && this.form) {
      this.sink?.({type:'render',surface:'settings-form',mode:'full',flush:true,grid:gridFrom(this.form.dialog.visible(width,height),this.theme,width,true)});
      return;
    }
    if (frame.surface === "plugin-placement" && this.panel) {
      // Panel click rows retain their existing coordinates; no interior padding.
      this.sink?.({
        type: "render",
        surface: frame.surface,
        mode: "full",
        flush: true,
        grid: gridFrom(
          this.controllerView(this.placementController!,frame.width-2,frame.height).lines,
          this.theme,
          frame.width - 2
        ),
      });
      return;
    }
    const pane = this.panes.get(frame.surface);
    const scrollOffset = this.scroll.get(frame.surface) ?? 0;
    const conversationViewport = pane?.kind === 'session' && !pane.view;
    let rows: Row[];
    if (pane?.kind === "session") {
      const prefix = this.transcript.some(block => block.kind !== 'notice') ? [] : [
          { text: "" },
          ...textRows(this.theme.presentation.welcome, width).map((row) => ({
            ...row,
            bold: true,
          })),
          { text: "" },
          ...textRows(
            "Describe a task, ask a question, or type / for commands.",
            width,
            "muted"
          ),
          { text: "" },
        ];
      rows = conversationViewport
        ? transcriptViewport(this.transcript, width, this.theme, height, scrollOffset, prefix)
        : [...prefix, ...transcriptRows(this.transcript, width, this.theme)];
    } else {
      const held=this.viewRecovery.get(frame.surface),recovery=held&&held.core===this.core&&this.pluginWindows.get(frame.surface)?.plugin===held.owner?held:undefined,base=this.viewCache.get(frame.surface)?.view??pane?.view;
      const view=base&&recovery?{...base,lines:[...(base.input?[{text:'[ Restore queued input · Ctrl+r ]',action:recovery.restore,tone:'warning' as const}]:[{text:'Waiting for an input to restore',tone:'warning' as const}]),
        {text:'[ Discard queued input · Ctrl+d ]',action:recovery.discard,tone:'muted' as const},...base.lines.slice(0,1998)]}:base;
      rows = view
        ? viewRows(view, width, height)
        : textRows(
            pane?.kind === "tools"
              ? this.tools
              : pane?.kind === "help"
              ? HELP
              : pane?.text ?? "",
            width
          );
      if (pane?.kind === "plugin" && !pane.view)
        rows = rows.map((row) => ({
          ...row,
          tone: row.text.startsWith("[x]")
            ? "success"
            : row.text.startsWith("[~]")
            ? "accent"
            : "text",
        }));
    }
    let fieldRows:Row[]=[];
    if (pane?.view?.input) {
      const field = this.viewInputs.get(frame.surface) ?? pane.view.input;
      const label=`${pane.view.input.label??'Search'}: `;
      const available=Math.max(1,width-Array.from(label).length-1);
      const value=Array.from(field.value||pane.view.input.placeholder||'');
      const shown=field.value?value.slice(-available).join(''):value.length>available?value.slice(0,Math.max(0,available-1)).join('')+'…':value.join('');
      const line=label+shown+(this.windows.focused===frame.surface?'▏':'');
      const search:Row[]=[{text:line,cells:Array.from(line).map(ch=>({ch,fg:this.theme.colors.accent}))}];
      fieldRows=search;
      rows = [...search, ...rows];
    }
    const overflow=!!pane?.view&&rows.length>height;
    const room=Math.max(1,height-(overflow?1:0));
    const offset = conversationViewport ? 0 : Math.min(
      scrollOffset,
      Math.max(0, rows.length - room)
    );
    const end = rows.length - offset;
    const visible =
      pane?.view
        ? rows.slice(offset, offset + room)
        : pane?.kind === "help"
        ? rows.slice(0, height)
        : rows.slice(Math.max(0, end - height), end);
    if(overflow)visible.push({text:`${offset>0?'↑ ':''}${offset+1}-${Math.min(rows.length,offset+room)}/${rows.length} ${offset+room<rows.length?'↓ ':''}· ${(pane?.view?.scrollKeys??(pane?.view?.input?'plugin':'host'))==='host'?'PgUp/PgDn':'Wheel'} · Alt+f`,tone:'muted'});
    const plugin = this.pluginWindows.get(frame.surface);
    this.paint(
      frame.surface,
      pane?.kind === "session"
        ? "conversation"
        : pane?.kind === "tools"
        ? "tools"
        : plugin
        ? `plugin:${plugin.plugin}/${plugin.surface}`
        : pane?.kind ?? "pane",
      visible,
      width,
      height,
      {
        title: pane?.title,
        status: this.status,
        ...(pane?.view?{lines:pane.view.lines,table:pane.view.table,tabs:pane.view.tabs,scrollable:true,scrollOffset:offset,fieldRows,hostScrollKeys:(pane.view.scrollKeys??(pane.view.input?'plugin':'host'))==='host'}:{}),
        ...(pane?.view?.raster
          ? { raster: pane.view.raster, lines: pane.view.lines }
          : {}),
        ...(plugin ? { plugin: plugin.plugin, surface: plugin.surface } : {}),
      }
    );
  }

  private draw(): void {
    clearTimeout(this.pendingTextDraw);this.pendingTextDraw=undefined;
    if (!this.closed) this.queueMainDraftWrite();
    if (this.windows.focused.startsWith("plugin-agent-hub-agent-"))
      this.activeAgentPane = this.windows.focused.slice(
        "plugin-agent-hub-agent-".length
      );
    else if (this.windows.focused === "session")
      this.activeAgentPane = undefined;
    if (this.reportedFocus !== this.windows.focused) {
      this.reportedFocus = this.windows.focused;
      void this.core.host
        .emit("ui.focus", { site: this.windows.focused })
        .catch(() => {});
    }
    if (!this.ready || this.closed) return;
    if (this.panelOptions.saveLayout) {
      const layout = {
        windows: this.windows.snapshot(),
        views: [...this.panes]
          .filter(([id]) => id.startsWith("window-"))
          .map(([id, pane]) => ({ id, title: pane.title, kind: pane.kind })),
      };
      const signature = JSON.stringify(layout);
      if (signature !== this.savedLayout) {
        this.savedLayout = signature;
        this.track(this.panelOptions.saveLayout(layout));
      }
    }
    this.updatePointer();
    const dock = this.dockHeight();
    const formActive = this.form;
    const panelActive = !formActive && this.panel;
    const frames = this.windowPicker ? [{surface:'window-switcher',x:0,y:0,width:this.columns,height:this.rows-dock}]
      : formActive ? [{surface:"settings-form",x:0,y:0,width:this.columns,height:this.rows-dock}] : panelActive
      ? [
          {
            surface: "plugin-placement",
            x: 0,
            y: 0,
            width: this.columns,
            height: this.rows - dock,
          },
        ]
      : this.windows.frames(this.columns, this.rows - dock);
    const allFrames = [
      ...frames,
      {
        surface: "input",
        x: 0,
        y: this.rows - dock,
        width: this.columns,
        height: dock - 2,
      },
      {
        surface: "status",
        x: 0,
        y: this.rows - 2,
        width: this.columns,
        height: 2,
      },
    ];
    const visibleSurfaces = new Set(allFrames.map(frame => frame.surface));
    for (const surface of this.paintedSurfaces.keys()) {
      if (!visibleSurfaces.has(surface)) this.paintedSurfaces.delete(surface);
    }
    const chrome = { ...this.theme.chrome, ...this.theme.colors,
      ...(this.windowMode?{controls:'always' as const}:{}) };
    this.sink?.({
      type: "declare",
      surfaces: [...[...this.panes].map(([id, pane]) => ({id,kind:'pane' as const,title:pane.title+(this.viewActions.get(id)?.size?' · Working':'')})),
        {id:'input',kind:'pane' as const,title:this.approval?'Approval required':this.question?(this.question.dialog.request.questions?'Questionnaire':'Your answer'):`${this.inputTitle}${this.composer()?" · "+clean(this.composer()![1].view.attachment!.label)+(this.composer()![1].view.raster&&!this.nativeRaster?" · images unavailable":""):""}`}],
    });
    if (formActive) this.sink?.({ type: 'declare', surfaces: [{ id: 'settings-form', kind: 'pane', title: this.form!.dialog.request.title }] });
    if(this.windowPicker)this.sink?.({type:'declare',surfaces:[{id:'window-switcher',kind:'pane',title:'Windows'}]});
    if (panelActive)
      this.sink?.({
        type: "declare",
        surfaces: [
          {
            id: "plugin-placement",
            kind: "pane",
            title: "Plugins · placement",
          },
        ],
      });
    if (this.tiled)
      this.sink?.({
        type: "layout",
        width: this.columns,
        height: this.rows,
        frames: allFrames.map((frame) => ({
          ...frame,
          chrome,
          controls: this.windows.ids().includes(frame.surface),
          hovered: this.hoveredTitle?.split("\0").includes(frame.surface) ?? false,
          ...(this.drag?.kind === "move" && this.drag.target === frame.surface
            ? { drop: this.drag.edge }
            : {}),
        })),
      });
    this.sink?.({
      type: "focus",
      surface: this.windowPicker?'window-switcher':formActive && !(this.windows.focused==='input'&&(this.approval||this.question)) ? "settings-form" : panelActive ? "plugin-placement" : this.windows.focused,
    });
    for(const [id,contribution] of this.composerViews){
      const selected=this.composer()?.[0]===id;
      const data={site:`plugin:${contribution.plugin}/${contribution.surface}`,attached:true,visible:selected,columns:selected?(this.composerWidth()?contribution.view.attachment!.width:0):0,rows:selected?(this.composerWidth()?this.composerRows():1):0};
      const signature=JSON.stringify(data);if(this.visibility.get(id)!==signature){this.visibility.set(id,signature);void this.core.host.emit("ui.visibility",data).catch(()=>{});}
    }
    for (const window of this.pluginWindows.values()) {
      const frame = frames.find((frame) => frame.surface === window.id);
      const data = {
        site: `plugin:${window.plugin}/${window.surface}`,
        attached: this.windows.has(window.id),
        visible: !!frame,
        columns: frame ? Math.max(1, frame.width - 4) : 0,
        rows: frame ? Math.max(1, frame.height - 3) : 0,
      };
      const signature = JSON.stringify(data);
      if (this.visibility.get(window.id) !== signature) {
        this.visibility.set(window.id, signature);
        void this.core.host.emit("ui.visibility", data).catch(() => {});
      }
    }
    this.conversationFrames = frames.filter(frame => this.panes.get(frame.surface)?.kind === 'session');
    for (const frame of frames) this.paintWindow(frame);
    const attachmentWidth=this.composerWidth();
    const inputWidth = Math.max(1, this.columns - 4 - attachmentWidth);
    let inputRows:Row[];
    try{inputRows=this.editor?.render(inputWidth,dock-5).lines??this.defaultEditorView(inputWidth,dock-5).lines;}
    catch{inputRows=[{text:"Selected editor is unavailable",tone:"danger"}];}
    if (this.approval)
      inputRows = this.approval.dialog.visible(inputWidth,dock-5);
    else if (this.question)
      inputRows = this.question.dialog.visible(inputWidth, dock - 5);
    if(this.compactInteraction()) inputRows=[{text:this.approval?'Approval needed · Alt+i to review':'Answer needed · Alt+i to answer',tone:'warning'}];
    if(this.windowMode)inputRows=this.columns<40?[
      {text:'WINDOW MODE',tone:'accent',bold:true},
      {text:'i type · Esc',tone:'text'},
      {text:'w windows',tone:'text'},
      {text:'hjkl focus',tone:'muted'},
    ]:this.columns<70?[
      {text:'WINDOW MODE · WS '+this.windows.workspace,tone:'accent',bold:true},
      {text:'hjkl focus · Shift move · +/- size',tone:'text'},
      {text:'b/v split · 1-9 WS · f full · q close',tone:'text'},
      {text:'i type · w windows · Esc leave',tone:'muted'},
    ]:[
      {text:'WINDOW MODE · WS '+this.windows.workspace+' · '+clean(this.panes.get(this.windows.focused)?.title??'Empty workspace'),tone:'accent',bold:true},
      {text:'h/j/k/l focus · Shift move · b/v split · +/- resize',tone:'text'},
      {text:'1-9 workspace · Shift+1-9 move · f fullscreen · q close',tone:'text'},
      {text:this.approval?'Approval remains pending · i to review':this.question?'Answer remains pending · i to answer':'w windows · Tab next · i type · Esc leave',tone:this.approval||this.question?'warning':'muted'},
    ];
    if (formActive && !this.approval && !this.question) inputRows = [{text:"Settings form active · Esc cancels without saving",tone:"muted"}];
    if(attachmentWidth){
      const art=this.composer()![1].view;
      const left=gridFrom(viewRows(art,attachmentWidth-2,this.composerRows(),this.nativeRaster),this.theme,attachmentWidth-2,true);
      // Solid blocks use cell backgrounds so font baselines cannot stripe the art.
      for(const row of left)for(const cell of row)if(cell.ch==="█"){cell.ch=" ";cell.bg=cell.fg;}
      const right=gridFrom(inputRows,this.theme,inputWidth,true);
      inputRows=Array.from({length:Math.max(this.composerRows(),right.length)},(_,i)=>{
        const cells=[...(left[i]??[])];while(cells.length<attachmentWidth)cells.push({ch:" "});
        cells.push(...(right[i]??[]));return{text:"",cells};
      });
    }
    const art=this.composer()?.[1].view;
    this.paint("input", "input", inputRows, this.columns-4, dock - 5,attachmentWidth&&art?.raster?{attachmentRaster:rasterForView(art,attachmentWidth-2,this.composerRows())}:{});
    const barWidth = this.columns - 2;
    const waiting=this.approval?'Approval needed':this.question?'Answer needed':formActive?'Settings form':this.status;
    const protectedInput=!!(this.approval||this.question||formActive);
    const tabs=this.workspaceTabs().map(tab=>tab.label).join(' ');
    this.statusButtons=[];
    let bar=tabs+' | ';
    if(!formActive&&!panelActive)for(const [label,command]of [
      ['[Windows]','/windows'],[this.windowMode?'[Typing]':'[Arrange]','arrange'],['[Plugins]','/plugins'],['[Settings]','/settings'],
    ]){
      if(bar.length+label.length+1+waiting.length>barWidth)continue;
      this.statusButtons.push({label,command,start:bar.length,end:bar.length+label.length});
      bar+=label+' ';
    }
    bar+=waiting+(this.pluginReload?' · applying plugins':this.pendingReload?' · plugins pending':'');
    const operations=this.core.getOperations();
    if(operations.length&&bar.length+12<=barWidth)bar+=` · ${operations.length} UI tools`;
    const hidden=Math.max(0,this.windows.ids().length-frames.filter(f=>this.windows.ids().includes(f.surface)).length);
    for(const part of [this.windows.fullscreen?' · FULLSCREEN':'',!protectedInput&&hidden?` · ${hidden} hidden`:'',this.contextIndicator,
      !protectedInput?' · '+clean(this.panes.get(this.windows.focused)?.title??(this.windows.focused==='input'?'Message':'')):''])if(bar.length+part.length<=barWidth)bar+=part;
    const pane=this.panes.get(this.windows.focused),narrow=this.columns<70;
    const hint=this.windowPicker?'Windows · type to filter · Enter opens · Esc returns'
      :this.windowMode?(narrow?'Esc leave · i type · w windows':'WINDOW · Esc leave · i type · w windows · h/j/k/l focus · Shift move · b/v split · +/- resize')
      :operations.some(op=>op.owner===this.pluginWindows.get(this.windows.focused)?.plugin)?'Ctrl+C cancel tool · Alt+i return to agent'
      :this.windows.focused==='input'&&this.approval?this.approval.dialog.hint??(narrow?'Y once · N deny · PgDn details':'↑↓ scopes · Enter select · PgUp/PgDn details · Esc deny')
      :this.windows.focused==='input'&&this.question?this.question.dialog.hint??(this.question.dialog.review?'↑↓ edit · Enter select/submit · Esc cancel':narrow?'↑↓ choose · Space toggle · Tab · Enter next · Esc cancel':'↑↓ choose · Space toggle · Tab fields · Enter next · Esc cancel')
      :formActive?this.form?.dialog.hint??'Tab / Shift+Tab fields · Enter next · Esc cancel'
      :this.panel?this.placementController?.lastView?.hint??'Tab / ↑↓ fields · ←→ change · Esc close'
      :this.drag?this.dragHint()
      :(this.windows.focused==='input'?this.editor?.lastView?.hint:undefined)??pane?.view?.hint??(pane?.view?.input?'Type search · ↑↓ select · Enter resume · Esc close'
      :pane?.kind==='plugin'?narrow?'↑↓ actions · Enter · PgDn scroll · Esc leave':'↑↓ actions · Enter activate · PgUp/PgDn scroll · Esc leave'
      :!frames.some(frame=>this.panes.get(frame.surface)?.kind==='session')?'Alt+Enter or /chat: restore conversation'
      :this.status.startsWith('Working')?'Ctrl+C stop · Tab steer · Enter queue'
      :narrow?'F2 windows · Alt+w arrange':'F2 windows · Alt+w arrange · / commands · Ctrl+J newline');
    this.statusNavigationRows=tabs.length>barWidth?2:1;
    const barRows:Row[]=this.statusNavigationRows===2?[{text:tabs.slice(0,barWidth),tone:'accent'},{text:tabs.slice(barWidth,barWidth*2),tone:'accent'}]:[{text:bar.slice(0,barWidth),tone:'accent'}];
    if(this.statusNavigationRows===1&&this.theme.presentation.hints)barRows.push({text:hint,tone:'muted'});
    this.paint('status','status',barRows,barWidth,2,{status:waiting,workspace:this.windows.workspace});
  }
  close(): void {
    if (this.closed) return;
    this.queueMainDraftWrite();
    this.closed = true;
    this.taskRequestLifetime.abort(Error('UI closed'));
    this.viewRecovery.clear();this.viewChangeTails.clear();this.viewSubmissions.clear();
    clearTimeout(this.pendingTextDraw);this.pendingTextDraw=undefined;
    clearTimeout(this.pendingOperationDraw);this.pendingOperationDraw=undefined;
    clearTimeout(this.reloadRetry);
    this.unsubscribePluginChanges?.();
    this.closePanel();
    this.uiLifetime.abort(new Error("UI closed"));this.editor?.dispose();this.controllerUnsubscribe?.();
    for(const id of this.composerViews.keys())this.removeComposer(id);
    this.form?.finish(null);
    this.formUnsubscribe?.();this.formUnsubscribe=undefined;
    this.humanRequestsUnsubscribe?.();this.humanRequestsUnsubscribe=undefined;
    this.cancelDrag();
    for (const window of this.pluginWindows.values())
      void this.core.host
        .emit("ui.visibility", {
          site: `plugin:${window.plugin}/${window.surface}`,
          visible: false,
          attached: false,
          columns: 0,
          rows: 0,
        })
        .catch(() => {});
    this.approval?.resolve(false);
    for (const approval of this.approvalQueue.splice(0))
      approval.resolve(false);
    this.core.interrupt();
    this.unsubscribe();
    this.cancelQuestions();
    this.core.host.controllers.disposeAll();
    this.sink?.({ type: "bye", reason: "closed" });
  }
  async settled(): Promise<void> {
    while (this.tasks.size) await Promise.all([...this.tasks]);
  }
}

const HELP = `WINDOW CONTROLS
Alt+w: enter window mode (bare keys arrange, i types, Esc leaves)
F2 or /windows: find, focus or reopen windows across workspaces
Window mode: h/j/k/l focus · Shift move · Tab cycle
Window mode: b/v split columns/rows · +/- resize · f fullscreen · q close
Window mode: 1..9 workspace · Shift+1..9 move · w windows
Alt+h/j/k/l or Alt+arrows: directional focus
Alt+Shift+direction: move window
Alt+b: next split side by side
Alt+v: next split top/bottom
Alt+Enter / Alt+s: open conversation view; /chat: return or restore
Alt+t: open tools view
Alt+q: close focused window
Alt+f: toggle fullscreen
Alt+= / Alt+-: resize focused split
Alt+1..9: switch workspace
Alt+Shift+1..9: move window to workspace
Alt+i: focus message input
Alt+o: open plugin management
Alt+,: open settings
Alt+p or /placement: place plugin windows
/plugins: install, enable and update plugins
Escape: focus first window
PageUp/PageDown: scroll window content
Enter: send or queue · Tab: steer
Ctrl+C: interrupt work / exit when idle`;
