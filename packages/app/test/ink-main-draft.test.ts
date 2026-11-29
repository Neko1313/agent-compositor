import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {ScriptedProvider,type AgentCore} from '@agent-compositor/core';
import {hello,type WireMessage} from '@agent-compositor/protocol';
import {buildApp,type BuiltApp} from '../src/build.js';
import {MainDraftStore} from '../src/main-drafts.js';
import {AppUI} from '../src/ui.js';

const cleanups: (()=>Promise<unknown>)[]=[];
afterEach(async()=>{
  for(const cleanup of cleanups.splice(0).reverse())await cleanup();
});

async function fixture() {
  const cwd=await mkdtemp(join(tmpdir(),'ink-main-draft-'));
  cleanups.push(()=>rm(cwd,{recursive:true,force:true}));
  const provider=new ScriptedProvider([{text:'Draft sent'}]);
  const open=async(continueLatest=false)=>{
    const app=await buildApp({cwd,env:{HOME:cwd,AGENT_HOME:join(cwd,'home')},provider,continueLatest});
    cleanups.push(()=>app.close());
    return app;
  };
  return {cwd,provider,open};
}

async function ink(app:BuiltApp,store=MainDraftStore.open(app.storage.paths.state),configure?:(core:AgentCore)=>void) {
  const project=app.storage.paths.project;
  const ui=new AppUI(app.createCore,undefined,[],app.commands,{}, {
    resume:app.resume,
    mainDraft:{store,events:async core=>(await app.store.load(core.sessionId,project)).events},
  });
  let input='';
  configure?.(ui.core);
  ui.connect(message=>{if(message.type==='render'&&message.surface==='input')
    input=message.grid?.map(row=>row.map(cell=>cell.ch).join('')).join('\n')??'';});
  ui.receive(hello('renderer',{surfaces:['terminal'],sites:[],elements:['Text','Box','Layout'],encodings:['jsonl']}));
  await ui.core.start();
  await ui.restoreMainDraft(app.resumedEvents);
  await ui.offerInitialUserMessage();
  const send=(data:Extract<WireMessage,{type:'input'}>['data'])=>ui.receive({type:'input',surface:'input',data});
  const close=async()=>{ui.close();await ui.flushMainDraft();await ui.settled();};
  cleanups.push(close);
  return {ui,store,close,view:()=>input,text:(text:string)=>send({kind:'text',text}),
    key:(key:string,modifiers:('meta'|'ctrl'|'shift')[]=[])=>send({kind:'key',key,modifiers})};
}

it('continues an unsent first draft and admits it only when explicitly submitted',async()=>{
  const {open,provider}=await fixture(), app=await open(), first=await ink(app);
  const id=first.ui.core.sessionId;
  first.text('first dra');first.text('ft');
  await first.close();await app.close();
  expect(provider.requests).toHaveLength(0);

  const continued=await open(true), second=await ink(continued);
  expect(second.ui.core.sessionId).toBe(id);
  expect(second.view()).toContain('first draft');
  expect(provider.requests).toHaveLength(0);
  expect(continued.resumedEvents.map(event=>event.type)).toEqual(['session.start']);

  second.key('enter');await second.ui.settled();
  expect(second.view()).toContain('Describe your task');
  expect(provider.requests).toHaveLength(1);
  expect(provider.requests[0].messages.at(-1)?.content).toBe('first draft');
  const journal=(await continued.store.load(id,continued.storage.paths.project)).events;
  expect(journal.filter(event=>event.type==='prompt.input.intent')).toHaveLength(1);
  expect(await MainDraftStore.open(continued.storage.paths.state).load(id,journal)).toBeUndefined();
});

it('offers hook drafts on startup and clear while retaining a saved draft on resume',async()=>{
  const {open,provider}=await fixture();
  const configure=(core:AgentCore)=>{
    core.host.registerPlugin({name:'draft-offer',version:'1.0.0',trust:'trusted'},{
      'session.start':(event,$)=>$.next({...event,initialUserMessage:`Draft from ${event.source}`}),
    });
  };
  const app=await open(), first=await ink(app,undefined,configure);
  expect(first.view()).toContain('Draft from startup');
  expect(provider.requests).toHaveLength(0);
  first.text(' with edits');
  await first.close();
  await app.close();

  const second=await ink(await open(true),undefined,configure);
  expect(second.view()).toContain('Draft from startup with edits');
  expect(second.view()).not.toContain('Draft from resume');
  second.key('enter');
  await second.ui.settled();
  expect(provider.requests[0].messages.at(-1)?.content).toBe('Draft from startup with edits');
  second.ui.core.clear();
  await expect.poll(second.view).toContain('Draft from clear');
  expect(provider.requests).toHaveLength(1);
});

it('keeps a recovered input in explicit review and never dispatches it with Enter or Alt+D alone',async()=>{
  const {open,provider}=await fixture(), app=await open();
  const core=app.createCore(async()=>false),id=core.sessionId;
  await app.store.create(app.storage.paths.project,{id});
  await MainDraftStore.open(app.storage.paths.state).save(id,{text:'private input',intentId:core.prepareInput('private input').id});
  const current=await ink(await open(true));
  expect(current.view()).toContain('Unconfirmed send');
  expect(current.view()).toContain('private input');
  current.key('enter');current.text('ignore this');
  await current.ui.settled();
  expect(provider.requests).toHaveLength(0);
  current.key('d',['meta']);await current.ui.settled();
  expect(current.view()).not.toContain('Unconfirmed send');
  expect(current.view()).toContain('private input');
  expect(provider.requests).toHaveLength(0);
  current.key('enter');await current.ui.settled();
  expect(provider.requests[0].messages.at(-1)?.content).toBe('private input');
});

it('retains unsent built-in drafts across Core switches without bringing them into the other conversation',async()=>{
  const {open,provider}=await fixture(), app=await open(), current=await ink(app);
  const first=current.ui.core.sessionId, second='other-conversation';
  await app.store.create(app.storage.paths.project,{id:second});
  await MainDraftStore.open(app.storage.paths.state).save(second,{text:'other draft'});
  current.text('my draft');
  const switchTo=async(id:string)=>{
    const response=await current.ui.core.host.emit('service.session.control',{action:'resume',id});
    expect(response.value).toEqual({value:true});
    expect(current.ui.core.sessionId).toBe(id);
  };
  await switchTo(second);
  expect(current.view()).toContain('other draft');
  expect(current.view()).not.toContain('my draft');
  await switchTo(first);
  expect(current.view()).toContain('my draft');
  expect(current.view()).not.toContain('other draft');
  expect(provider.requests).toHaveLength(0);
});

it('requires the write-ahead save before admitting a host slash command',async()=>{
  const {open,provider}=await fixture(), app=await open(), current=await ink(app);
  const original=current.store.save.bind(current.store);
  let fail=true;
  current.store.save=async(id,draft)=>{
    if(fail&&draft.intentId)throw Error('fixture write failure');
    await original(id,draft);
  };
  current.text('/windows');current.key('enter');await current.ui.settled();
  expect(current.view()).toContain('/windows');
  expect(await current.store.load(current.ui.core.sessionId,[])).toEqual({kind:'draft',text:'/windows'});
  fail=false;
  current.key('enter');await current.ui.settled();
  expect(await current.store.load(current.ui.core.sessionId,[])).toBeUndefined();
  expect(provider.requests).toHaveLength(0);
});

it('preserves typeahead as a separate draft while the sent input is being saved',async()=>{
  const {open,provider}=await fixture(), app=await open(), current=await ink(app);
  const original=current.store.save.bind(current.store);
  let release!:()=>void,signal!:()=>void;
  const blocked=new Promise<void>(resolve=>{signal=resolve;});
  const gate=new Promise<void>(resolve=>{release=resolve;});
  current.store.save=async(id,draft)=>{
    if(draft.intentId){signal();await gate;}
    await original(id,draft);
  };
  current.text('sent message');current.key('enter');
  try {
    await blocked;
    expect(provider.requests).toHaveLength(0);
    current.text('next draft');
  } finally {release();}
  await current.ui.settled();await current.ui.flushMainDraft();
  expect(provider.requests).toHaveLength(1);
  expect(provider.requests[0].messages.at(-1)?.content).toBe('sent message');
  expect(current.view()).toContain('next draft');
  expect(await MainDraftStore.open(app.storage.paths.state).load(current.ui.core.sessionId,[])).toEqual({kind:'draft',text:'next draft'});
});

it('cycles read-only conflicting versions without dispatching or changing them',async()=>{
  const {open,provider}=await fixture(), app=await open(),project=app.storage.paths.project;
  const id='conflicting-session';
  await app.store.create(project,{id});
  const saved=()=>MainDraftStore.open(app.storage.paths.state);
  await saved().save(id,{text:'first conflicting draft'});
  await saved().save(id,{text:'second conflicting draft'});
  const current=await ink(await open(true));
  expect(current.view()).toContain('Draft conflict');
  current.key('d',['meta']);const first=current.view();
  current.key('d',['meta']);const second=current.view();
  expect(first).not.toBe(second);
  expect(first+second).toContain('first conflicting draft');
  expect(first+second).toContain('second conflicting draft');
  current.key('enter');current.text('replacement');
  await current.ui.settled();
  expect(provider.requests).toHaveLength(0);
  expect(await saved().load(id,[])).toMatchObject({kind:'conflict',variants:expect.arrayContaining([
    expect.objectContaining({text:'first conflicting draft'}),expect.objectContaining({text:'second conflicting draft'}),
  ])});
});
