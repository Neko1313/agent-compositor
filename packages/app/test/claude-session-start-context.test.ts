import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentCore, ScriptedProvider } from '@agent-compositor/core';
import { loadClaudePlugin } from '@agent-compositor/loader';
import type { SessionEvent } from '@agent-compositor/session';
import { expect, it } from 'vitest';

it('refreshes bounded Claude SessionStart context for startup, resume and clear', async () => {
  const cwd = await mkdtemp(join(tmpdir(),'compositor-session-context-'));
  const journal: SessionEvent[] = [];
  const cores: AgentCore[] = [];
  const log = join(cwd,'startup.jsonl');
  const secret = 'fixture-session-start-token';
  const prefix = 'SessionStart hook context:\n';
  try {
    const script = join(cwd,'context.cjs');
    await mkdir(join(cwd,'.claude-plugin'));
    await writeFile(script,`
      const fs = require('node:fs');
      const event = JSON.parse(fs.readFileSync(0,'utf8'));
      const part = process.argv[3];
      fs.appendFileSync(process.argv[2],JSON.stringify({source:event.source,part})+'\\n');
      const text = part === 'oversize' ? 'x'.repeat(3000) : event.source+' '+part+' '+process.env.CLAUDE_PLUGIN_OPTION_SECRET;
      const initial = 'Proposed '+event.source+' '+part+' '+process.env.CLAUDE_PLUGIN_OPTION_SECRET;
      console.log(JSON.stringify({hookSpecificOutput:{additionalContext:text,initialUserMessage:initial}}));
    `);
    await writeFile(join(cwd,'.claude-plugin','plugin.json'),JSON.stringify({
      name:'startup-context',version:'1.0.0',
      userConfig:{secret:{type:'string',title:'Secret',description:'Fixture secret',required:true,sensitive:true}},
      hooks:{SessionStart:[
        {matcher:'startup',hooks:['first','oversize','third','fourth','fifth'].map(part=>({
          type:'command',command:process.execPath,args:[script,log,part],
        }))},
        ...['resume','clear'].map(source=>({matcher:source,hooks:[{type:'command',command:process.execPath,args:[script,log,'fresh']}]})),
      ]},
    }));
    const plugin = await loadClaudePlugin(cwd,{options:{secret}});
    const sessions = {create:async()=>{},append:async (_id:string,events:SessionEvent[])=>{journal.push(...events);}};
    const options = {cwd,sessions,model:()=> 'fixture-model',
      plugins:[{manifest:plugin.manifest,hooks:plugin.hooks}]};
    const opening = new ScriptedProvider([{text:'First answer.'},{text:'Second answer.'}]);
    const first = new AgentCore({...options,provider:opening});
    cores.push(first);
    await Promise.all([first.start(),first.start(),first.submit('First prompt.')]);
    expect(await first.takeInitialUserMessage()).toBe('Proposed startup fifth [redacted]');
    expect(await first.takeInitialUserMessage()).toBeUndefined();
    expect(first.failure).toBeUndefined();
    await first.submit('Second prompt.');
    for (const request of opening.requests) {
      const notes = request.messages.filter(message=>message.content.startsWith(prefix));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({role:'user',origin:'harness'});
      expect(JSON.parse(notes[0].content.slice(prefix.length))).toEqual([
        'startup first [redacted]','x'.repeat(2048),'startup third [redacted]','startup fourth [redacted]',
      ]);
      expect(request.messages.indexOf(notes[0])).toBeLessThan(request.messages.findIndex(message=>message.content==='First prompt.'));
    }
    expect(first.getMessages().some(message=>message.content.startsWith(prefix))).toBe(false);
    await first.close();

    const followup = new ScriptedProvider([{text:'Resumed answer.'},{text:'Cleared answer.'}]);
    const resumed = AgentCore.resume({...options,provider:followup},journal.slice());
    cores.push(resumed);
    await resumed.start();
    expect(followup.requests).toHaveLength(0);
    expect(await resumed.takeInitialUserMessage()).toBe('Proposed resume fresh [redacted]');
    await resumed.submit('After resume.');
    resumed.clear();
    expect(await resumed.takeInitialUserMessage()).toBe('Proposed clear fresh [redacted]');
    await resumed.submit('After clear.');
    expect(resumed.failure).toBeUndefined();
    expect(followup.requests).toHaveLength(2);
    for (const [index,source] of ['resume','clear'].entries()) {
      const request = followup.requests[index];
      const notes = request.messages.filter(message=>message.content.startsWith(prefix));
      expect(notes).toMatchObject([{role:'user',origin:'harness',content:prefix+JSON.stringify([source+' fresh [redacted]'])}]);
    }
    expect(followup.requests[1].messages.some(message=>message.content==='First prompt.')).toBe(false);
    expect(resumed.getMessages().some(message=>message.content.startsWith(prefix))).toBe(false);
    expect(JSON.stringify(journal)).not.toContain(secret);
    expect(journal.some(event=>JSON.stringify(event).includes(prefix))).toBe(false);
    expect(JSON.stringify(journal)).not.toContain('Proposed');
    const callbacks = (await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line).source);
    expect(callbacks).toEqual(['startup','startup','startup','startup','startup','resume','clear']);
  } finally {
    await Promise.all(cores.map(core=>core.close()));
    await rm(cwd,{recursive:true,force:true});
  }
});
