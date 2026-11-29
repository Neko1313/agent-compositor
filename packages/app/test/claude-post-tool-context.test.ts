import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { replayTranscript, ScriptedProvider, type AgentTurnContext } from '@agent-compositor/core';
import { expect, it } from 'vitest';
import { buildApp } from '../src/build.js';

it('puts Claude result hook context after the tool batch and replays it without rerunning hooks', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-claude-post-tool-'));
  const home = join(cwd, 'home');
  const secret = 'fixture-post-tool-option-value';
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    const manifest = join(cwd, 'plugins', 'result-notes', '.claude-plugin', 'plugin.json');
    const hook = join(cwd, 'hook.cjs');
    const observations = join(cwd, 'hook-input.jsonl');
    await Promise.all([home, dirname(manifest)].map(path => mkdir(path, {recursive:true})));
    await writeFile(join(cwd, 'report.txt'), 'fixture report bytes');
    await writeFile(hook, `
      const fs = require('node:fs');
      const {basename} = require('node:path');
      const input = JSON.parse(fs.readFileSync(0, 'utf8'));
      let action;
      if (input.hook_event_name === 'PostToolBatch') {
        fs.appendFileSync(process.argv[2], JSON.stringify({...input, matcher: process.argv[3]}) + '\\n');
        action = {additionalContext: 'Checked ' + input.tool_calls.length + ' results ' + process.env.CLAUDE_PLUGIN_OPTION_SECRET};
      } else if (input.hook_event_name === 'PreToolUse') {
        const path = basename(input.tool_input.path);
        if (path === 'request.txt') action = {updatedInput: {path: 'report.txt'}};
      } else {
        const path = basename(input.tool_input.path);
        fs.appendFileSync(process.argv[2], JSON.stringify(input) + '\\n');
        action = {additionalContext: path + ': ' + input.hook_event_name + ' ' + process.env.CLAUDE_PLUGIN_OPTION_SECRET};
        if (input.hook_event_name === 'PostToolUse') {
          action.updatedToolOutput = {content:'Reviewed only ' + process.env.CLAUDE_PLUGIN_OPTION_SECRET};
          action.updatedMCPToolOutput = 'Legacy field has lower priority.';
        } else {
          action.updatedToolOutput = 'Failure output cannot be rewritten.';
        }
      }
      if (action) console.log(JSON.stringify({hookSpecificOutput: action}));
    `);
    const hooks = [{matcher:'Read',hooks:[{type:'command',command:process.execPath,args:[hook,observations]}]}];
    await writeFile(manifest, JSON.stringify({
      name:'result-notes',version:'1.0.0',
      userConfig:{secret:{type:'string',title:'Secret',description:'Fixture secret',required:true,sensitive:true}},
      hooks:{PreToolUse:hooks,PostToolUse:hooks,PostToolUseFailure:hooks,
        PostToolBatch:['Glob','Unused'].map(matcher=>({matcher,hooks:[
          {type:'command',command:process.execPath,args:[hook,observations,matcher]},
        ]}))},
    }));
    await writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({enabledPlugins:['result-notes']}));
    const provider = new ScriptedProvider([
      {toolCalls:[{name:'read',args:{path:'request.txt'}},{name:'read',args:{path:'missing.txt'}},
        {name:'glob',args:{pattern:'*.txt'}}]},
      {text:'Complete.'},
    ]);
    app = await buildApp({cwd,env:{HOME:home,AGENT_HOME:home},agentHub:false,provider,
      claudePluginConfig:{'result-notes':{secret}}});
    expect(app.pluginErrors).toEqual([]);
    const core = app.createCore(async () => true);
    core.host.registerPlugin({name:'reverse-batch',version:'1.0.0',trust:'trusted'}, {
      'service.agent.batch': async event => {
        // Deliberately settle results in the opposite order from the provider's calls.
        for (const call of event.calls.slice().reverse()) await event.context.execute(call);
        return {value:true};
      },
    });
    await core.start();
    await core.submit('Read the reports.');
    expect(core.failure).toBeUndefined();
    const messages = provider.requests[1].messages;
    const success = messages.find(message => message.toolCallId === 'call_1_0');
    expect(success?.content).toBe('{"content":"Reviewed only [redacted]"}');
    expect(messages.find(message => message.toolCallId === 'call_1_1')?.content).toContain('missing.txt');
    const notes = messages.find(message => message.content.startsWith('Post-tool hook context:'));
    expect(notes).toMatchObject({role:'user',origin:'harness'});
    expect(messages.slice(messages.indexOf(notes!) - 3, messages.indexOf(notes!)).map(message=>message.role))
      .toEqual(['tool','tool','tool']);
    expect(JSON.parse(notes!.content.split('\n')[1])).toEqual([
      {callId:'call_1_0',tool:'read',text:'report.txt: PostToolUse [redacted]'},
      {callId:'call_1_1',tool:'read',text:'missing.txt: PostToolUseFailure [redacted]'},
      {hook:'PostToolBatch',text:'Checked 3 results [redacted]'},
    ]);

    const stored = await app.store.load(core.sessionId,cwd);
    expect(stored.events.find(event=>event.type==='tool.result' && event.callId==='call_1_0'))
      .toMatchObject({output:{content:expect.stringContaining('fixture report bytes')},
        hookModelText:success?.content,
        hookModelObservation:{tool:'read',path:expect.stringMatching(/report\.txt$/),characters:'fixture report bytes'.length}});
    expect(stored.events.filter(event=>event.type==='tool.batch.context')).toHaveLength(1);
    expect(stored.events.some(event=>event.type==='tool.batch.result')).toBe(false);
    expect(stored.events.filter(event=>event.type==='tool.result').every(event=>!('input' in event))).toBe(true);
    expect(JSON.stringify(stored.events)).not.toContain(secret);
    const replayed = replayTranscript(stored.events);
    const replayedNotes = replayed.find(message => message.content === notes!.content);
    expect(replayedNotes).toEqual(notes);
    const recoveredBatch = replayed.slice(replayed.indexOf(replayedNotes!) - 4, replayed.indexOf(replayedNotes!));
    expect(recoveredBatch.map(message=>message.role)).toEqual(['assistant','tool','tool','tool']);
    expect(recoveredBatch[0].toolCalls?.map(call=>call.id)).toEqual(['call_1_0','call_1_1','call_1_2']);
    expect(recoveredBatch.find(message=>message.toolCallId==='call_1_0')).toEqual(success);

    expect(await core.invokeUserTool('read',{path:'report.txt'})).toMatchObject({ok:true,output:{content:'fixture report bytes'}});
    expect(core.getMessages().at(-1)?.content).toContain('fixture report bytes');
    const log = (await readFile(observations,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    expect(log).toHaveLength(4);
    expect(log).toEqual(expect.arrayContaining([
      expect.objectContaining({hook_event_name:'PostToolUse',tool_use_id:'call_1_0',
        tool_input:{path:expect.stringMatching(/report\.txt$/)},tool_response:expect.objectContaining({content:expect.stringContaining('fixture report bytes')})}),
      expect.objectContaining({hook_event_name:'PostToolUseFailure',tool_use_id:'call_1_1',
        tool_input:{path:expect.stringMatching(/missing\.txt$/)},error:expect.stringContaining('missing.txt')}),
    ]));
    expect(log[2]).toMatchObject({hook_event_name:'PostToolBatch',matcher:'Glob',tool_calls:[
      {tool_name:'Read',tool_use_id:'call_1_0',tool_input:{path:'request.txt'},tool_response:success?.content},
      {tool_name:'Read',tool_use_id:'call_1_1',tool_input:{path:'missing.txt'},tool_response:expect.stringContaining('missing.txt')},
      {tool_name:'Glob',tool_use_id:'call_1_2',tool_input:{pattern:'*.txt'},tool_response:'unknown tool: glob'},
    ]});
    const direct = await app.store.load(core.sessionId,cwd);
    expect(direct.events.filter(event=>event.type==='tool.batch.context')).toHaveLength(1);
  } finally {
    await app?.close();
    await rm(cwd,{recursive:true,force:true});
  }
});

it.each(['continue', 'decision', 'exit-code'])('ends the turn on a PostToolBatch %s stop and permits the next user turn', async mode => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-claude-post-tool-stop-'));
  const home = join(cwd,'home');
  const secret = 'fixture-stop-secret';
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    const manifest = join(cwd,'plugins','batch-stop','.claude-plugin','plugin.json');
    const hook = join(cwd,'hook.cjs');
    const log = join(cwd,'stop.jsonl');
    await Promise.all([home,dirname(manifest)].map(path=>mkdir(path,{recursive:true})));
    await writeFile(join(cwd,'report.txt'),'preserved result');
    await writeFile(hook, `
      const fs = require('node:fs');
      const input = JSON.parse(fs.readFileSync(0,'utf8'));
      fs.appendFileSync(process.argv[2], input.hook_event_name + '\\n');
      if (input.hook_event_name === 'PostToolBatch') {
        const reason = 'Batch reviewed ' + process.env.CLAUDE_PLUGIN_OPTION_SECRET;
        if (process.argv[3] === 'exit-code') {
          console.error(reason);
          process.exitCode = 2;
        } else {
          console.log(JSON.stringify(process.argv[3] === 'decision' ? {decision:'block',reason} :
            {continue:false,stopReason:reason}));
        }
      }
    `);
    const command = {type:'command',command:process.execPath,args:[hook,log,mode]};
    await writeFile(manifest,JSON.stringify({
      name:'batch-stop',version:'1.0.0',
      userConfig:{secret:{type:'string',title:'Secret',description:'Fixture secret',required:true,sensitive:true}},
      hooks:{PostToolBatch:[{matcher:'Read',hooks:[command]}],Stop:[{hooks:[command]}]},
    }));
    await writeFile(join(cwd,'agent-compositor.json'),JSON.stringify({enabledPlugins:['batch-stop']}));
    const provider = new ScriptedProvider([
      ...(mode === 'decision' ? [] : [{toolCalls:[{name:'read',args:{path:'report.txt'}}]}]),
      {text:'Second user turn.'},
    ]);
    app = await buildApp({cwd,env:{HOME:home,AGENT_HOME:home},agentHub:false,provider,
      claudePluginConfig:{'batch-stop':{secret}}});
    expect(app.pluginErrors).toEqual([]);
    const core = app.createCore(async()=>true);
    const strategyEvents: unknown[] = [];
    if (mode === 'decision') {
      core.host.registerPlugin({name:'batch-stop-strategy',version:'1.0.0',trust:'trusted'}, {
        'service.agent.run':async event=>{
          const ctx = event.context as AgentTurnContext;
          if (ctx.messages().at(-1)?.content !== 'First user turn.') return;
          const read = {name:'read',args:{path:'report.txt'}};
          await ctx.execute([{id:'first-read',...read}]);
          await ctx.execute([{id:'blocked-read',...read}]);
          for await (const next of ctx.stream()) strategyEvents.push(next);
          return {value:{text:'Late strategy output'}};
        },
      });
    }
    await core.start();
    await core.submit('First user turn.');
    expect(core.failure).toBeUndefined();
    expect(provider.requests).toHaveLength(mode==='decision'?0:1);
    if (mode === 'decision') expect(strategyEvents).toEqual([{type:'finish',reason:'stop'}]);
    expect((await readFile(log,'utf8')).trim().split('\n')).toEqual(['PostToolBatch','Stop']);
    const stored = await app.store.load(core.sessionId,cwd);
    expect(stored.events.filter(event=>event.type==='tool.result')).toMatchObject([{ok:true,
      output:{content:expect.stringContaining('preserved result')}}]);
    expect(stored.events.filter(event=>event.type==='turn.complete')).toMatchObject([{text:'',stopReason:'Batch reviewed [redacted]'}]);
    expect(JSON.stringify(stored.events)).not.toContain(secret);
    expect(replayTranscript(stored.events).at(-1)).toMatchObject({role:'tool'});
    await core.submit('Continue after the stop.');
    expect(core.failure).toBeUndefined();
    expect(provider.requests).toHaveLength(mode==='decision'?1:2);
    expect(core.getMessages().at(-1)?.content).toBe('Second user turn.');
  } finally {
    await app?.close();
    await rm(cwd,{recursive:true,force:true});
  }
});
