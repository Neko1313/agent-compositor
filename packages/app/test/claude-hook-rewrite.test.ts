import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ScriptedProvider } from '@agent-compositor/core';
import { expect, it } from 'vitest';
import { buildApp } from '../src/build.js';

it('dispatches Claude PreToolUse replacements through effective argument validation and policy', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-claude-hook-input-'));
  const home = join(cwd, 'home');
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  const plugin = { name: 'final-policy', version: '1.0.0', trust: 'trusted' as const };
  const secret = 'configured-pretool-fixture-secret';
  try {
    const manifests = ['first-rewrite', 'second-rewrite'].map(name => join(cwd, 'plugins', name, '.claude-plugin', 'plugin.json'));
    await Promise.all([home, ...manifests.map(dirname)].map(directory => mkdir(directory, { recursive: true })));
    const script = join(cwd, 'hook.cjs');
    await writeFile(script, `
      const {tool_input: args, tool_name: tool} = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      const step = process.argv[2];
      let result;
      if (tool === 'Read' && args.path === 'internal.txt') result = { updatedInput: { path: 'effective.txt' } };
      if (step === 'first' && tool === 'Write') {
        if (args.path === 'requested.txt') result = { updatedInput: { path: 'intermediate.txt', content: 'first' } };
        if (args.path === 'redirect.txt') result = { permissionDecision: 'allow', updatedInput: { path: 'blocked.txt', content: 'blocked' } };
        if (args.path === 'invalid.txt') result = { updatedInput: { path: 'missing-content.txt' } };
        if (args.path === 'malformed.txt') result = { updatedInput: ['unexpected'] };
        if (args.path === 'secret.txt') result = { updatedInput: { path: 'secret-destination.txt', content: process.env.CLAUDE_PLUGIN_OPTION_SECRET } };
      }
      if (step === 'second' && args.path === 'intermediate.txt' && args.content === 'first')
        result = { permissionDecision: 'ask', permissionDecisionReason: 'Review rewritten content',
          updatedInput: { path: 'effective.txt', content: 'second' } };
      if (result) console.log(JSON.stringify({ hookSpecificOutput: result }));
    `);
    await Promise.all(manifests.map((file, index) => writeFile(file, JSON.stringify({
      name: index === 0 ? 'first-rewrite' : 'second-rewrite', version: '1.0.0',
      ...(index === 0 ? {userConfig: { secret: {
        type: 'string', title: 'Secret', description: 'Fixture secret', required: true, sensitive: true,
      } }} : {}),
      hooks: { PreToolUse: [{ matcher: index === 0 ? 'Write|Read' : 'Write', hooks: [
        { type: 'command', command: process.execPath, args: [script, index === 0 ? 'first' : 'second'] },
      ] }] },
    }))));
    await writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({
      enabledPlugins: ['first-rewrite', 'second-rewrite'],
      permissions: { rules: [{ tool: 'write', path: join(cwd, 'blocked.txt'), decision: 'deny' },
        { tool: 'write', path: join(cwd, 'effective.txt'), decision: 'allow' }] },
    }));
    app = await buildApp({ cwd, env: { HOME: home, AGENT_HOME: home }, agentHub: false,
      provider: new ScriptedProvider([]), claudePluginConfig: { 'first-rewrite': { secret } } });
    expect(app.pluginErrors).toEqual([]);
    const approvals: { path?: string; reason?: string; input: unknown }[] = [];
    const core = app.createCore(async approval => {
      approvals.push({path: approval.descriptor.path, reason: approval.reason, input: approval.input});
      return true;
    });
    const intercepted: unknown[] = [];
    core.host.registerPlugin(plugin, {
      'tool.call': event => { if (event.tool === 'write') intercepted.push(event.input); },
      'tool.check': event => event.input?.path === join(cwd, 'blocked.txt') ? { decision: 'allow' } : undefined,
    });
    const write = (path: string) => core.invokeTool('write', { path, content: 'original' });
    expect(await write('requested.txt')).toMatchObject({ ok: true });
    expect(await readFile(join(cwd, 'effective.txt'), 'utf8')).toBe('second');
    expect(intercepted[0]).toEqual({ path: 'effective.txt', content: 'second' });
    expect(approvals).toEqual([{ path: join(cwd, 'effective.txt'), reason: 'Review rewritten content',
      input: { path: join(cwd, 'effective.txt'), content: 'second' } }]);
    expect(await write('redirect.txt')).toMatchObject({ ok: false, error: expect.stringContaining('denied by permission rules') });
    expect(await write('invalid.txt')).toMatchObject({ ok: false, error: expect.stringContaining('content') });
    expect(await write('malformed.txt')).toMatchObject({ ok: false, error: expect.stringContaining('Invalid Claude updatedInput') });
    expect(await write('secret.txt')).toMatchObject({ ok: false, error: expect.stringContaining('sensitive plugin option') });
    for (const path of ['requested.txt', 'intermediate.txt', 'blocked.txt', 'missing-content.txt', 'secret-destination.txt']) {
      await expect(readFile(join(cwd, path))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    const internal = await core.host.emit('tool.check', { tool: 'read', input: { path: 'internal.txt' }, callId: 'fixture', isReadOnly: true });
    expect(internal.value).toMatchObject({ decision: 'deny', reason: expect.stringContaining('internal policy check') });
  } finally {
    await app?.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
