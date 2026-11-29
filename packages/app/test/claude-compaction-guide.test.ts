import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ScriptedProvider } from '@agent-compositor/core';
import { expect, it } from 'vitest';
import { buildApp } from '../src/build.js';

it('routes /compact focus and redacted PreCompact notes only to the summarizer', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-compaction-guide-'));
  const home = join(cwd, 'home');
  const plugin = join(cwd, 'plugins', 'fold-guide');
  const observed = join(cwd, 'precompact.jsonl');
  const focus = 'Keep failure details and public API decisions';
  const token = 'private-compaction-hook-fixture';
  const userRequest = 'Continue to preserve the actual task scope';
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    await Promise.all([mkdir(home), mkdir(join(plugin, '.claude-plugin'), {recursive: true})]);
    const fixture = join(plugin, 'hook.cjs');
    const hook = (mode: string) => ({
      type: 'command', command: process.execPath, args: [fixture, observed, mode],
    });
    await Promise.all([
      writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({enabledPlugins: ['session-ctl', 'fold-guide']})),
      writeFile(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({
        name: 'fold-guide', version: '1.0.0',
        userConfig: {token: {type: 'string', title: 'Token', description: 'Fixture token', sensitive: true, required: true}},
        hooks: {PreCompact: [{matcher: 'manual', hooks: [hook('first'), hook('second')]}]},
      })),
      writeFile(fixture, `
        const fs = require('node:fs');
        const event = JSON.parse(fs.readFileSync(0, 'utf8'));
        const [file, mode] = process.argv.slice(2);
        fs.appendFileSync(file, JSON.stringify({...event, mode}) + '\\n');
        if (event.custom_instructions === 'hold summary') {
          console.error('Fixture declined compaction.');
          process.exit(2);
        }
        if (mode === 'first') console.log('Preserve exit status. ' + process.env.CLAUDE_PLUGIN_OPTION_TOKEN);
        if (mode === 'second') console.log('Preserve overwritten filenames.');
      `),
    ]);
    const provider = new ScriptedProvider([
      ...Array.from({length: 8}, () => ({text: 'History reply'})),
      {text: 'Fixture compacted the retained facts.'},
      {text: 'Continued normally.'},
    ]);
    app = await buildApp({
      cwd, env: {HOME: home, AGENT_HOME: home}, agentHub: false, provider,
      pluginDirs: [resolve('plugins/session-ctl')], claudePluginConfig: {'fold-guide': {token}},
    });
    expect(app.pluginErrors).toEqual([]);
    const core = app.createCore(async () => false);
    const notices: unknown[] = [];
    core.subscribe(event => {
      if (event.kind === 'catalog' && event.event === 'ui.notification') notices.push(event.input.message);
    });
    for (let i = 0; i < 7; i++) await core.submit(`Historical turn ${i} ` + 'details '.repeat(18));
    await core.submit(userRequest);
    const before = JSON.stringify(core.getMessages());

    await core.submit('/compact hold summary');
    expect(notices).toContainEqual(expect.stringContaining('Fixture declined compaction.'));
    expect(provider.requests).toHaveLength(8);
    expect(JSON.stringify(core.getMessages())).toBe(before);

    await core.submit('/compact ' + focus);
    expect(provider.requests).toHaveLength(9);
    const request = provider.requests[8];
    expect(request.toolChoice).toBe('none');
    expect(request.tools).toEqual([]);
    const guidance = request.messages.find(message => message.content.startsWith('Focus for this summary'));
    expect(JSON.parse(guidance!.content.split('\n')[1])).toEqual({
      focus, notes: ['Preserve exit status. [redacted]', 'Preserve overwritten filenames.'],
    });
    expect(request.messages.some(message => message.content.includes(userRequest))).toBe(true);
    expect(JSON.stringify(request.messages)).not.toContain(token);
    expect(core.getMessages()).toContainEqual(expect.objectContaining({content: expect.stringContaining('Fixture compacted the retained facts.')}));
    expect(JSON.stringify(core.getMessages())).not.toContain(focus);

    await core.submit('Continue after folding');
    expect(provider.requests).toHaveLength(10);
    expect(JSON.stringify(provider.requests[9].messages)).not.toContain(focus);
    const log = (await readFile(observed, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(log).toEqual([
      expect.objectContaining({trigger: 'manual', custom_instructions: 'hold summary', mode: 'first'}),
      expect.objectContaining({trigger: 'manual', custom_instructions: focus, mode: 'first'}),
      expect.objectContaining({trigger: 'manual', custom_instructions: focus, mode: 'second'}),
    ]);
  } finally {
    await app?.close();
    await rm(cwd, {recursive:true, force:true});
  }
});
