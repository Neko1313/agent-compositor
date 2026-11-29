import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedProvider } from '@agent-compositor/core';
import { loadClaudePlugin } from '@agent-compositor/loader';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../src/build.js';

it.skipIf(process.platform === 'win32')('applies host options to Claude hook processes, slash commands and monitors', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-plugin-config-'));
  const home = join(cwd, 'home');
  const plugin = join(cwd, 'plugins', 'configured');
  const config = join(home, 'claude-plugin-config.json');
  const token = 'fixture-token-with-special-characters-[a]+';
  const label = 'workbench$(touch expanded-as-shell)';
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    await Promise.all([home, join(plugin, '.claude-plugin'), join(plugin, 'agents'), join(plugin, 'skills', 'observe')]
      .map(directory => mkdir(directory, { recursive: true })));
    await Promise.all([
      writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({
        enabledPlugins: ['configured'], permissions: { rules: [{ tool: 'task', decision: 'allow' }] },
      })),
      writeFile(config, JSON.stringify({ configured: { label, token } }), { mode: 0o600 }),
      writeFile(join(plugin, 'skills', 'observe', 'SKILL.md'), [
        '---', 'name: observe', 'description: Observe a fixture', '---',
        'Label: ${user_config.label}. Secret: ${user_config.token}. Arguments: $ARGUMENTS.',
      ].join('\n')),
      writeFile(join(plugin, 'agents', 'inspector.md'), 'Inspector label: ${user_config.label}. Secret: ${user_config.token}.'),
      writeFile(join(plugin, 'submit.cjs'), `
        const fs = require('node:fs');
        const event = JSON.parse(fs.readFileSync(0, 'utf8'));
        const { prompt } = event;
        const args = process.argv.slice(2);
        if (args[0] === 'expand') {
          if (event.expansion_type !== 'slash_command' || event.command_name !== 'configured:observe' || event.command_source !== 'plugin') process.exit(2);
          if (event.command_args === 'blocked') console.log(JSON.stringify({continue:false,stopReason:'Expansion blocked'}));
          else console.log('Expansion arguments: ' + event.command_args + ' ' + process.env.CLAUDE_PLUGIN_OPTION_TOKEN);
        } else if (args[0] === 'tail') {
          if (prompt === 'deny after context') console.log(JSON.stringify({decision:'block',reason:'fixture policy denied'}));
          if (prompt === 'probe configuration') console.log('Second hook: @missing-from-workspace');
        } else if (prompt === 'probe configuration') {
          if (process.env.CLAUDE_PLUGIN_OPTION_TOKEN !== args[1]) process.exit(2);
          console.log(JSON.stringify({ hookSpecificOutput: { additionalContext: args.join(' | ') } }));
        } else if (prompt === 'deny after context' || prompt.startsWith('/configured:observe ')) {
          console.log(JSON.stringify({ hookSpecificOutput: { additionalContext: 'First hook ran' } }));
        }
      `),
      writeFile(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({
        name: 'configured', version: '1.0.0',
        userConfig: {
          label: { type: 'string', title: 'Label', description: 'Project label', required: true },
          token: { type: 'string', title: 'Token', description: 'Fixture secret', sensitive: true, required: true },
          count: { type: 'number', title: 'Count', description: 'Fixture count', min: 0, default: 3 },
          enabled: { type: 'boolean', title: 'Enabled', description: 'Fixture toggle', default: false },
          tags: { type: 'string', title: 'Tags', description: 'Fixture list', multiple: true, default: ['one', 'two'] },
        },
        hooks: {
          SessionStart: [{ hooks: [{
            type: 'command', command: 'printf "%s" "${user_config.label}" > shell-label.txt',
          }] }],
          UserPromptSubmit: [{ hooks: [{
            type: 'command', command: process.execPath,
            args: ['${CLAUDE_PLUGIN_ROOT}/submit.cjs', '${user_config.label}', '${user_config.token}',
              '${user_config.count}', '${user_config.enabled}', '${user_config.tags}'],
          }, {
            type: 'command', command: process.execPath,
            args: ['${CLAUDE_PLUGIN_ROOT}/submit.cjs', 'tail'],
          }] }],
          UserPromptExpansion: [{ matcher:'configured:observe', hooks: [{
            type:'command', command:process.execPath, args:['${CLAUDE_PLUGIN_ROOT}/submit.cjs','expand'],
          }] }],
        },
        monitors: [{
          name: 'probe', description: 'Fixture output', when: 'on-skill-invoke:observe',
          command: ': > monitor-started.txt; printf "%250s%s\\n" "monitor:$CLAUDE_PLUGIN_OPTION_LABEL " "${user_config.token}"; ' +
            'printf "%s:%s\\n" "$CLAUDE_PLUGIN_OPTION_LABEL" "${user_config.token}"',
        }],
      })),
    ]);
    // Marketplace inspection permits required values to be supplied at activation.
    expect((await loadClaudePlugin(plugin)).manifest.name).toBe('configured');
    const provider = new ScriptedProvider([]);
    const options = { cwd, env: { HOME: home, AGENT_HOME: home }, agentHub: false, provider };
    app = await buildApp(options);
    expect(app.pluginErrors).toEqual([]);
    const core = app.createCore(async () => false);
    const policy = join(cwd,'policy');
    await mkdir(join(policy,'.claude-plugin'),{recursive:true});
    await writeFile(join(policy,'.claude-plugin','plugin.json'),JSON.stringify({
      name:'separate-prompt-policy',version:'1.0.0',hooks:{UserPromptSubmit:[{hooks:[{
        type:'command',command:process.execPath,args:[join(policy,'review.cjs')],
      }]}]},
    }));
    await writeFile(join(policy,'review.cjs'),`
      const {prompt} = JSON.parse(require('node:fs').readFileSync(0,'utf8'));
      if (prompt === '/configured:observe reject-in-submit') {
        console.log(JSON.stringify({decision:'block',reason:'Separate plugin rejected this command.'}));
      } else if (prompt.startsWith('/configured:observe ')) {
        console.log('Separate plugin observed: ' + prompt);
      }
    `);
    const review = await loadClaudePlugin(policy);
    core.host.registerPlugin({...review.manifest,priority:100},review.hooks);
    const blockedReasons: unknown[] = [];
    core.subscribe(event=>{
      if (event.kind==='catalog' && event.event==='prompt.blocked') blockedReasons.push(event.input.reason);
    });
    const prepared: string[] = [];
    core.host.registerPlugin({name:'observe-prompt-prepare',version:'1.0.0',trust:'trusted'}, {
      'service.context.prepare': event => { prepared.push(event.text as string); },
    });
    const prompts = () => provider.requests.flatMap(request => request.messages)
      .filter(message => message.role === 'user').map(message => message.content);
    await core.start();
    expect(await readFile(join(cwd, 'shell-label.txt'), 'utf8')).toBe(label);
    await expect(readFile(join(cwd, 'expanded-as-shell'))).rejects.toMatchObject({ code: 'ENOENT' });
    await core.submit('probe configuration');
    const promptNotes = `${label} | [redacted] | 3 | false | one,two\n\nSecond hook: @missing-from-workspace`;
    expect(prompts()).toContain(`probe configuration\n\nUser prompt hook context:\n${promptNotes}`);
    expect(prepared).toEqual(['probe configuration']);
    expect(core.getMessages().find(message=>message.role==='user')?.userRequest).toBe('probe configuration');
    const beforeBlock = provider.requests.length;
    await core.submit('deny after context');
    expect(provider.requests).toHaveLength(beforeBlock);
    expect(prepared).toEqual(['probe configuration']);

    await core.submit('/configured:observe reject-in-submit');
    expect(provider.requests).toHaveLength(beforeBlock);
    expect(blockedReasons.at(-1)).toBe('Separate plugin rejected this command.');
    await expect(readFile(join(cwd,'monitor-started.txt'))).rejects.toMatchObject({code:'ENOENT'});

    await core.submit('/configured:observe blocked');
    expect(provider.requests).toHaveLength(beforeBlock);
    await expect(readFile(join(cwd,'monitor-started.txt'))).rejects.toMatchObject({code:'ENOENT'});
    await core.submit('/configured:observe ${user_config.token}');
    await vi.waitFor(() => expect(prompts().join('\n')).toContain(`${label}:[redacted]`), { timeout: 3000 });
    expect(prompts().join('\n')).toContain(
      `Label: ${label}. Secret: [sensitive option unavailable in prompt content]. Arguments: ${'${user_config.token}'}.`,
    );
    expect(prompts().join('\n')).toContain('User prompt hook context:\nFirst hook ran');
    expect(prompts().join('\n')).toContain('Separate plugin observed: /configured:observe ${user_config.token}');
    expect(prompts().join('\n')).toContain('Expansion arguments: ${user_config.token} [redacted]');
    expect(prompts().join('\n')).not.toContain(token.slice(0, 6));
    await vi.waitFor(() => expect(core.getState()).toBe('idle'));
    expect(await core.invokeTool('skills', { name: 'observe' })).toMatchObject({
      ok: true, output: { body: expect.stringContaining(`Label: ${label}. Secret: [sensitive option unavailable in prompt content].`) },
    });
    expect(await core.invokeUserTool('task', { prompt: 'Inspect fixture', agentType: 'configured:inspector' }))
      .toMatchObject({ ok: true });
    const instructions = provider.requests.flatMap(request => request.messages)
      .filter(message => message.role === 'system').map(message => message.content).join('\n');
    expect(instructions).toContain(`Inspector label: ${label}. Secret: [sensitive option unavailable in prompt content].`);
    expect(instructions).not.toContain(token);
    await writeFile(config, JSON.stringify({ configured: { label: 'reloaded', token } }));
    expect(await app.reloadPlugins(core)).toContain('Reloaded 1 plugins.');
    await core.submit('probe configuration');
    expect(prompts().join('\n')).toContain('reloaded | [redacted] | 3 | false | one,two');
    await app.close();
    app = undefined;

    await writeFile(config, JSON.stringify({ configured: { label } }));
    app = await buildApp(options);
    expect(app.pluginErrors).toEqual([{ dir: plugin, error: 'Required Claude userConfig option "token" is missing.' }]);
    await app.close();
    app = undefined;

    await chmod(config, 0o644);
    await expect(buildApp(options)).rejects.toThrow('Expected a private Claude plugin configuration');
    app = await buildApp({ ...options, claudePluginConfig: { configured: { label: 'host-value', token } } });
    expect(app.pluginErrors).toEqual([]);
  } finally {
    await app?.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
