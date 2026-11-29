import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentCore, ScriptedProvider } from '@agent-compositor/core';
import { loadClaudePlugin } from '@agent-compositor/loader';
import type { SessionEvent } from '@agent-compositor/session';
import { expect, it } from 'vitest';

it('reviews task changes through Claude hooks and restores the graph from the session journal', async () => {
  const cwd = await mkdtemp(join(tmpdir(),'compositor-plan-tasks-'));
  const log = join(cwd,'hooks.jsonl');
  const fixture = join(cwd,'hook.cjs');
  const journal: SessionEvent[] = [];
  const cores: AgentCore[] = [];
  try {
    await mkdir(join(cwd,'.claude-plugin'));
    await writeFile(fixture,`
      const fs = require('node:fs');
      const input = JSON.parse(fs.readFileSync(0,'utf8'));
      fs.appendFileSync(process.argv[2],JSON.stringify(input)+'\\n');
      if (input.task_subject === 'Reject creation' ||
          (input.hook_event_name === 'TaskCompleted' && input.task_subject === 'Test first')) {
        console.error('Review rejected this change');
        process.exit(2);
      }
    `);
    const hooks = [{hooks:[{type:'command',command:process.execPath,args:[fixture,log]}]}];
    await writeFile(join(cwd,'.claude-plugin','plugin.json'),JSON.stringify({
      name:'review-plan',version:'1.0.0',hooks:{TaskCreated:hooks,TaskCompleted:hooks},
    }));
    const adapted = await loadClaudePlugin(cwd);
    const first = new AgentCore({
      cwd, provider:new ScriptedProvider([]), controlTools:[],
      sessions:{
        async create(){},
        async append(_id,events){journal.push(...events);},
      },
      plugins:[{manifest:adapted.manifest,hooks:adapted.hooks}],
    });
    cores.push(first);
    const published: string[][] = [];
    first.subscribe(event=>{
      if (event.kind==='catalog' && event.event==='plan.tasks.updated') {
        if (!journal.some(entry=>entry.type==='plan.task.changed')) throw Error('Plan was published before its journal record');
        published.push(first.listPlanTasks().map(task=>task.id));
      }
    });
    expect(await first.invokeTool('task_create',{subject:'Reject creation',description:'Discard this change'}))
      .toMatchObject({ok:false,error:expect.stringContaining('Review rejected this change')});
    expect(published).toEqual([]);
    expect(await first.invokeTool('task_create',{subject:'Test first',description:'Write a test'}))
      .toMatchObject({ok:true,output:{task:{id:'1',subject:'Test first'}}});
    expect(published).toEqual([['1']]);
    await first.invokeTool('task_create',{subject:'Ship',description:'Ship the result',metadata:{phase:2}});
    expect(await first.invokeTool('task_update',{taskId:'2',addBlockedBy:['1'],owner:'main'}))
      .toMatchObject({ok:true,output:{success:true}});
    expect(await first.invokeTool('task_update',{taskId:'1',addBlockedBy:['2']}))
      .toMatchObject({ok:false,error:expect.stringContaining('cycle')});
    expect(await first.invokeTool('task_update',{taskId:'1',subject:'Attempt to rename',status:'completed'}))
      .toMatchObject({ok:true,output:{success:false,error:'Review rejected this change'}});
    expect(published).toEqual([['1'],['1','2'],['1','2']]);
    expect(await first.invokeTool('task_get',{taskId:'1'})).toMatchObject({ok:true,output:{task:{
      subject:'Test first',status:'pending',blocks:['2'],blockedBy:[],
    }}});
    await first.invokeTool('task_update',{taskId:'1',subject:'Test verified'});
    expect(await first.invokeTool('task_update',{taskId:'1',status:'completed'}))
      .toMatchObject({ok:true,output:{success:true}});
    await first.close();

    const resumed = AgentCore.resume({cwd,provider:new ScriptedProvider([]),controlTools:[]},journal);
    cores.push(resumed);
    expect(await resumed.invokeTool('task_list',{})).toMatchObject({ok:true,output:{tasks:[
      {id:'1',subject:'Test verified',status:'completed',blockedBy:[]},
      {id:'2',subject:'Ship',owner:'main',status:'pending',blockedBy:[]},
    ]}});
    expect(await resumed.invokeTool('task_get',{taskId:'2'})).toMatchObject({ok:true,output:{task:{
      description:'Ship the result',metadata:{phase:2},blockedBy:['1'],
    }}});
    expect(await resumed.invokeTool('task_update',{taskId:'1',status:'deleted'})).toMatchObject({ok:true});
    expect(await resumed.invokeTool('task_get',{taskId:'2'})).toMatchObject({ok:true,output:{task:{blockedBy:[]}}});
    expect(await resumed.invokeTool('task_create',{subject:'After resume',description:''}))
      .toMatchObject({ok:true,output:{task:{id:'3'}}});
    resumed.clear();
    expect(await resumed.invokeTool('task_list',{})).toMatchObject({ok:true,output:{tasks:[]}});
    const concurrent = await Promise.all(['First concurrent task','Second concurrent task'].map(subject =>
      resumed.host.emit('service.plan.task',{action:'create',subject,description:''})));
    expect(concurrent.map(result=>result.value)).toEqual([
      {value:{task:{id:'4',subject:'First concurrent task'}}},
      {value:{task:{id:'5',subject:'Second concurrent task'}}},
    ]);

    const events = (await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    expect(events.map(({hook_event_name,task_id,task_subject})=>[hook_event_name,task_id,task_subject]))
      .toEqual([
        ['TaskCreated','1','Reject creation'],['TaskCreated','1','Test first'],
        ['TaskCreated','2','Ship'],['TaskCompleted','1','Test first'],
        ['TaskCompleted','1','Test verified'],
      ]);
  } finally {
    await Promise.all(cores.map(core=>core.close()));
    await rm(cwd,{recursive:true,force:true});
  }
});
