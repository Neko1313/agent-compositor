import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentCore, isStopHookContext, ScriptedProvider } from '@agent-compositor/core';
import { loadClaudePlugin } from '@agent-compositor/loader';
import { expect, it } from 'vitest';

it.each(['text','structured','blocked'])('reviews a delegated %s result in the worker loop', async mode => {
  const cwd = await mkdtemp(join(tmpdir(),'compositor-claude-subagent-stop-'));
  const log = join(cwd,'observations.jsonl');
  const script = join(cwd,'review.cjs');
  const secret = 'fixture-subagent-stop-secret';
  let parent: AgentCore | undefined;
  try {
    await mkdir(join(cwd,'.claude-plugin'));
    await writeFile(script,`
      const fs = require('node:fs');
      const event = JSON.parse(fs.readFileSync(0,'utf8'));
      fs.appendFileSync(process.argv[2],JSON.stringify({...event,matcher:process.argv[3]})+'\\n');
      if (event.hook_event_name === 'SubagentStop' && (!event.stop_hook_active || process.argv[4] === 'blocked')) {
        const reason = 'Check the delegated result ' + process.env.CLAUDE_PLUGIN_OPTION_SECRET;
        console.log(JSON.stringify({decision:'block',reason}));
      }
    `);
    const hooks = (matcher?:string)=>({matcher,hooks:[{type:'command',command:process.execPath,args:[script,log,matcher??'',mode]}]});
    await writeFile(join(cwd,'.claude-plugin','plugin.json'),JSON.stringify({
      name:'subagent-review',version:'1.0.0',
      userConfig:{secret:{type:'string',title:'Secret',description:'Fixture secret',required:true,sensitive:true}},
      hooks:{SubagentStop:[hooks('review'),hooks('unused')],Stop:[hooks()]},
    }));
    const plugin = await loadClaudePlugin(cwd,{options:{secret}});
    const draft = 'Draft worker result.';
    const revised = 'Revised worker result.';
    const task = {name:'task',args:{agentType:'review',prompt:'Check the report.'}};
    const submit = (result:string)=>({toolCalls:[{name:'StructuredOutput',args:{result}}]});
    const provider = new ScriptedProvider(mode==='text' ? [
      {toolCalls:[task]}, {text:draft}, {text:revised}, {text:'Parent answer.'},
    ] : mode==='structured' ? [submit(draft),submit(revised)] : [{text:draft},{text:revised}]);
    parent = new AgentCore({cwd,provider,plugins:[{manifest:plugin.manifest,hooks:plugin.hooks}],
      rules:[{tool:'task',decision:'allow'}],
      subagentTypes:{review:{instructions:'Review the answer.',allowedTools:[]}},
    });
    const completions: unknown[]=[];
    parent.subscribe(message=>{
      if(message.kind==='catalog' && message.event==='subagent.complete')completions.push(message.input);
    });
    await parent.start();
    if(mode==='text') {
      await parent.submit('Delegate a review.');
      expect(parent.failure).toBeUndefined();
      const request = provider.requests[3].messages;
      expect(request.find(message=>message.role==='tool')?.content).toContain(revised);
      expect(request.some(isStopHookContext)).toBe(false);
    } else {
      const schema = {type:'object',properties:{result:{type:'string'}},required:['result'],additionalProperties:false};
      const result = (await parent.host.emit('service.agent.spawn',{
        agentType:'review',prompt:'Check the report.',maxSteps:2,
        ...(mode==='structured'?{outputSchema:schema}:{}),
      })).value;
      if(mode==='structured')expect(result).toMatchObject({value:{output:JSON.stringify({result:revised}),structuredOutput:{result:revised}}});
      else expect(result).toMatchObject({deny:expect.stringContaining('SubagentStop hook still blocks completion')});
    }
    expect(provider.requests).toHaveLength(mode==='text'?4:2);
    const workerRequest=provider.requests[mode==='text'?2:1].messages;
    const feedback=workerRequest.at(-1)!;
    expect(isStopHookContext(feedback)).toBe(true);
    expect(JSON.parse(feedback.content.split('\n')[1])).toMatchObject({
      hook:'SubagentStop',blockingReason:'Check the delegated result [redacted]',
    });
    expect(JSON.stringify(workerRequest)).not.toContain(secret);
    const callbacks=(await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    expect(callbacks.filter(event=>event.hook_event_name==='Stop').map(event=>event.last_assistant_message))
      .toEqual(mode==='text'?['Parent answer.']:[]);
    const reviews=callbacks.filter(event=>event.hook_event_name==='SubagentStop');
    expect(reviews.map(event=>[event.session_id,event.agent_type,event.stop_hook_active,event.last_assistant_message])).toEqual([
      [parent.sessionId,'review',false,mode==='structured'?JSON.stringify({result:draft}):draft],
      [parent.sessionId,'review',true,mode==='structured'?JSON.stringify({result:revised}):revised],
    ]);
    expect(completions).toMatchObject([{agentId:reviews[0].agent_id,ok:mode!=='blocked',stopHooksHandled:true}]);
  } finally {
    await parent?.close();
    await rm(cwd,{recursive:true,force:true});
  }
});
