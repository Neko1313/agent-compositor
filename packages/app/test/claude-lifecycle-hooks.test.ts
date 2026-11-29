import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TokenBudget } from '@agent-compositor/context';
import { AgentCore, ScriptedProvider } from '@agent-compositor/core';
import { loadClaudePlugin } from '@agent-compositor/loader';
import { expect, it, vi } from 'vitest';

it('routes actual session, subagent and compaction lifecycle metadata to Claude hook matchers', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-claude-lifecycle-'));
  const journal = join(cwd, 'observations.jsonl');
  const cores: AgentCore[] = [];
  const token = 'fixture-subagent-start-secret';
  try {
    await mkdir(join(cwd, '.claude-plugin'));
    const fixture = join(cwd, 'hook.cjs');
    await writeFile(fixture, `
      const fs = require('node:fs');
      const input = JSON.parse(fs.readFileSync(0, 'utf8'));
      fs.appendFileSync(process.argv[2], JSON.stringify({ ...input, matched: process.argv[3] }) + '\\n');
      if (input.hook_event_name === 'SubagentStart') {
        if (process.argv[4] === 'fail') {console.error('fixture nonblocking failure'); process.exit(2);}
        console.log(JSON.stringify({hookSpecificOutput:{additionalContext:'Worker note '+process.env.CLAUDE_PLUGIN_OPTION_TOKEN}}));
      }
      if (input.hook_event_name === 'StopFailure' && process.argv[3] === 'rate_limit') {
        console.error('fixture advisory hook failed');
        process.exit(2);
      }
    `);
    const groups = (...matchers: string[]) => matchers.map(matcher => ({
      matcher, hooks: [{ type: 'command', command: process.execPath, args: [fixture, journal, matcher] }],
    }));
    await writeFile(join(cwd, '.claude-plugin', 'plugin.json'), JSON.stringify({
      name: 'lifecycle', version: '1.0.0',
      userConfig:{token:{type:'string',title:'Token',description:'Fixture option',sensitive:true}},
      hooks: {
        SessionStart: groups('startup', 'resume', 'clear', 'unused'),
        SessionEnd: groups('clear', 'other', 'logout'),
        SubagentStart: [{matcher:'review',hooks:[
          {type:'command',command:process.execPath,args:[fixture,journal,'review','fail']},
          ...groups('review')[0].hooks,
        ]}, ...groups('unused')],
        SubagentStop: groups('review'),
        PreCompact: groups('auto', 'manual'),
        PostCompact: groups('auto', 'manual'),
        PostToolUseFailure: groups('Read', 'unused'),
        StopFailure: groups('rate_limit', 'authentication_failed', 'unknown', '*'),
      },
    }));
    await writeFile(join(cwd, 'large.txt'), 'x'.repeat(28000));
    const adapted = await loadClaudePlugin(cwd, { options: {token} });
    const plugins = [{ manifest: adapted.manifest, hooks: adapted.hooks }];
    const makeCompaction = (window: number) => ({
      budget: new TokenBudget({contextWindow: window, reserveOutput: 1024, reserveSystem: 1024}),
      summarize: async () => 'Lifecycle fixture summary.',
    });
    const observations = async () => (await readFile(journal, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const provider = new ScriptedProvider([
        { toolCalls: [{name: 'read', args: {path: 'large.txt'}}] },
        { text: 'Read complete.' },
        { text: 'Worker complete.' },
        { text: 'Parent follow-up.' },
    ]);
    const first = new AgentCore({
      cwd, plugins, model: () => 'fixture-model', provider,
      compaction: makeCompaction(8192),
      subagentTypes: { review: { description: 'Fixture', instructions: 'Read fixture', allowedTools: ['read'] } },
      rules: [{tool: 'task', decision: 'allow'}],
    });
    cores.push(first);
    await first.start();
    await first.submit('Inspect the fixture file.');
    expect(first.failure).toBeUndefined();
    expect(await first.invokeUserTool('read', { path: 'missing.txt' })).toMatchObject({ok: false});
    expect(await first.invokeUserTool('task', { agentType: 'review', prompt: 'Check the fixture' })).toMatchObject({ok: true});
    await first.submit('Continue in the parent');
    const matching = provider.requests.filter(request=>request.messages.some(message=>message.content.startsWith('SubagentStart hook context:')));
    expect(matching).toHaveLength(1);
    expect(matching[0].messages).toContainEqual({role:'user',origin:'harness',
      content:'SubagentStart hook context:\n["Worker note [redacted]"]'});
    expect(matching[0].messages.at(-1)?.content).toBe('Check the fixture');
    expect(JSON.stringify(first.getMessages())).not.toContain('Worker note');
    expect(JSON.stringify(provider.requests)).not.toContain(token);
    first.clear();
    await vi.waitFor(async () => expect(await observations()).toContainEqual(expect.objectContaining({
      hook_event_name: 'SessionStart', source: 'clear', matched: 'clear', session_id: first.sessionId,
    })));
    await first.close();

    const saved = Array.from({length: 9}, (_, index) => ({
      type: 'prompt.submit', text: ('Saved history ' + index + ' ').repeat(25),
    }));
    const resumed = AgentCore.resume({
      cwd, plugins, model: () => 'fixture-model',
      provider: new ScriptedProvider([
        {finish:'error',error:`Fixture rate limit ${token}`,errorCode:'rate_limit',text:`Partial response ${token}`},
        {finish:'error',error:'Fixture provider stopped'},
        {text:'The next turn succeeded.'},
      ]),
      compaction: makeCompaction(32768),
    }, saved);
    cores.push(resumed);
    await resumed.start();
    await resumed.compactNow();
    await resumed.submit('Run the rate-limit fixture');
    expect(resumed.failure).toBe(`Fixture rate limit ${token}`);
    await resumed.submit('Run the failure fixture');
    await resumed.submit('Continue after an error');
    expect(resumed.failure).toBeUndefined();
    await resumed.close();
    const log = await observations();
    expect(log).toEqual(expect.arrayContaining([
      expect.objectContaining({hook_event_name: 'SessionStart', matched: 'startup', source: 'startup',
        model: 'fixture-model', cwd, session_id: first.sessionId}),
      expect.objectContaining({hook_event_name: 'SessionStart', matched: 'resume', source: 'resume', session_id: resumed.sessionId}),
      expect.objectContaining({hook_event_name: 'SessionEnd', matched: 'clear', reason: 'clear', session_id: first.sessionId}),
      expect.objectContaining({hook_event_name: 'SessionEnd', matched: 'other', reason: 'other', session_id: resumed.sessionId}),
      expect.objectContaining({hook_event_name: 'PreCompact', matched: 'auto', trigger: 'auto', session_id: first.sessionId}),
      expect.objectContaining({hook_event_name: 'PostCompact', matched: 'auto', trigger: 'auto', compact_summary: 'Lifecycle fixture summary.'}),
      expect.objectContaining({hook_event_name: 'PreCompact', matched: 'manual', trigger: 'manual', session_id: resumed.sessionId}),
      expect.objectContaining({hook_event_name: 'PostCompact', matched: 'manual', trigger: 'manual', compact_summary: 'Lifecycle fixture summary.'}),
      expect.objectContaining({hook_event_name: 'PostToolUseFailure', matched: 'Read', error: expect.stringContaining('missing.txt')}),
      expect.objectContaining({hook_event_name:'StopFailure',matched:'unknown',error:'unknown',
        error_details:'Fixture provider stopped'}),
    ]));
    const start = log.find(entry => entry.hook_event_name === 'SubagentStart');
    expect(start).toMatchObject({matched: 'review', agent_type: 'review', agent_id: expect.any(String)});
    expect(log).toContainEqual(expect.objectContaining({hook_event_name: 'SubagentStop', agent_type: 'review',
      agent_id: start.agent_id, last_assistant_message: 'Worker complete.'}));
    expect(log.some(entry => entry.matched === 'unused' || entry.matched === 'logout')).toBe(false);
    const failures = log.filter(entry=>entry.hook_event_name==='StopFailure');
    const limited = failures.filter(entry=>entry.error==='rate_limit');
    const unknown = failures.filter(entry=>entry.error==='unknown');
    expect(limited.map(entry=>entry.matched)).toEqual(['rate_limit','*']);
    expect(unknown.map(entry=>entry.matched)).toEqual(['unknown','*']);
    expect(failures).toHaveLength(4);
    expect(limited[1]).toMatchObject({error:'rate_limit',error_details:'Fixture rate limit [redacted]',
      last_assistant_message:'Partial response [redacted]'});
    expect(unknown[0]).not.toHaveProperty('last_assistant_message');
    expect(log.filter(entry => entry.hook_event_name === 'SessionEnd').map(entry => [entry.session_id, entry.reason]))
      .toEqual([[first.sessionId, 'clear'], [first.sessionId, 'other'], [resumed.sessionId, 'other']]);
  } finally {
    await Promise.all(cores.map(core => core.close()));
    await rm(cwd, { recursive: true, force: true });
  }
});
