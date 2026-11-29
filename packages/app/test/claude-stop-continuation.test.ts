import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isStopHookContext, replayTranscript, ScriptedProvider } from '@agent-compositor/core';
import { expect, it } from 'vitest';
import { buildApp } from '../src/build.js';

it.each(['notes','block','exit-code','repeated-block'])('handles Claude Stop continuation from %s', async mode => {
  const cwd = await mkdtemp(join(tmpdir(),'compositor-claude-stop-'));
  const home = join(cwd,'home');
  const manifest = join(cwd,'plugins','stop-review','.claude-plugin','plugin.json');
  const script = join(cwd,'review.cjs');
  const log = join(cwd,'observations.jsonl');
  const secret = 'fixture-stop-review-private';
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    await Promise.all([home,dirname(manifest)].map(path=>mkdir(path,{recursive:true})));
    await writeFile(script,`
      const fs = require('node:fs');
      const input = JSON.parse(fs.readFileSync(0,'utf8'));
      fs.appendFileSync(process.argv[2],JSON.stringify(input)+'\\n');
      const mode = process.argv[3];
      if (input.stop_hook_active && mode !== 'repeated-block') process.exit(0);
      const reason = 'Review the proposed answer ' + process.env.CLAUDE_PLUGIN_OPTION_SECRET;
      if (mode === 'exit-code') {
        console.error(reason);
        process.exitCode = 2;
      } else {
        console.log(JSON.stringify(mode === 'notes' ?
          {hookSpecificOutput:{additionalContext:reason}} : {decision:'block',reason}));
      }
    `);
    await writeFile(manifest,JSON.stringify({
      name:'stop-review',version:'1.0.0',
      userConfig:{secret:{type:'string',title:'Secret',description:'Fixture secret',required:true,sensitive:true}},
      hooks:{Stop:[{hooks:[{type:'command',command:process.execPath,args:[script,log,mode]}]}]},
    }));
    await writeFile(join(cwd,'agent-compositor.json'),JSON.stringify({enabledPlugins:['stop-review']}));
    const provider = new ScriptedProvider([
      {text:'Proposed answer.'},{text:'Reviewed answer.'},{text:'Last available answer.'},
    ]);
    app = await buildApp({cwd,env:{HOME:home,AGENT_HOME:home},agentHub:false,provider,
      claudePluginConfig:{'stop-review':{secret}}});
    expect(app.pluginErrors).toEqual([]);
    const core = app.createCore(async()=>false);
    await core.start();
    await core.submit('Answer the question.');

    const repeated = mode === 'repeated-block';
    expect(provider.requests).toHaveLength(repeated?3:2);
    const callbacks = (await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    expect(callbacks.map(item=>[item.stop_hook_active,item.last_assistant_message])).toEqual([
      [false,'Proposed answer.'],[true,'Reviewed answer.'],
      ...(repeated?[[true,'Last available answer.']]:[]),
    ]);
    const messages = provider.requests[1].messages;
    const feedback = messages.at(-1)!;
    expect(isStopHookContext(feedback)).toBe(true);
    expect(messages.at(-2)).toMatchObject({role:'assistant',content:'Proposed answer.'});
    const reason = 'Review the proposed answer [redacted]';
    expect(JSON.parse(feedback.content.split('\n')[1])).toEqual(
      mode==='notes'?{notes:[reason]}:{blockingReason:reason,notes:[]});

    const stored = await app.store.load(core.sessionId,cwd);
    expect(stored.events.filter(event=>event.type==='turn.stop.continued')).toHaveLength(repeated?2:1);
    expect(JSON.stringify(stored.events)).not.toContain(secret);
    expect(replayTranscript(stored.events).filter(isStopHookContext)[0]).toEqual(feedback);
    if(repeated) {
      expect(core.failure).toContain('Stop hook still blocks completion');
      expect(stored.events.filter(event=>event.type==='turn.complete')).toHaveLength(0);
    } else {
      expect(core.failure).toBeUndefined();
      expect(stored.events.filter(event=>event.type==='turn.complete')).toMatchObject([{text:'Reviewed answer.'}]);
    }
  } finally {
    await app?.close();
    await rm(cwd,{recursive:true,force:true});
  }
});
