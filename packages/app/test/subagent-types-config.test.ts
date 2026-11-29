import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedProvider } from '@agent-compositor/core';
import { afterEach, expect, it } from 'vitest';
import { buildApp } from '../src/build.js';

const roots: string[] = [];
const apps: Awaited<ReturnType<typeof buildApp>>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'compositor-subagent-config-'));
  roots.push(root);
  const cwd = join(root, 'project');
  const home = join(root, 'home');
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, 'config') };
  const globalConfig = join(env.XDG_CONFIG_HOME, 'agent-compositor');
  await Promise.all([cwd, globalConfig].map(dir => mkdir(dir, { recursive: true })));
  return { root, cwd, env, globalConfig };
}

it('uses immutable, inherited subagent roles from the effective JSONC composition', async () => {
  const f = await fixture();
  await writeFile(join(f.globalConfig, 'agent-compositor.json'), JSON.stringify({
    compaction: { enabled: false },
    agent: { skills: false, projectContext: false, fileReferences: false, subagents: {
      review: {
        description: 'Review source',
        instructions: 'Inspect the fixture without changing files.',
        profile: 'review-profile',
        reasoningEffort: 'low',
        allowedTools: ['read', 'write', 'exec'],
        disallowedTools: ['write'],
      },
      retired: { instructions: 'This global role is disabled by the project.' },
    } },
    providers: { 'review-profile': { baseUrl: 'http://127.0.0.1:1/v1', model: 'review-fixture' } },
    permissions: { rules: [{ tool: 'task', decision: 'allow' }] },
  }));
  await writeFile(join(f.cwd, 'agent-compositor.jsonc'), `{
  // Override only the project's role settings.
  "agent": {
    "subagents": {
      "review": {
        "reasoningEffort": "HIGH",
        "allowedTools": ["read", "write"],
      },
      "retired": { "enabled": false },
    },
  },
}`);
  const provider = new ScriptedProvider([{ text: 'Review complete.' }]);
  const app = await buildApp({ cwd: f.cwd, env: f.env, agentHub: false, provider });
  apps.push(app);

  const diagnostic = app.config.config.agent?.subagents as Record<string, {
    instructions: string; allowedTools?: string[]; enabled?: boolean;
  }>;
  diagnostic.review.instructions = 'Untrusted late mutation.';
  diagnostic.review.allowedTools?.push('exec');
  diagnostic.retired.enabled = true;

  const core = app.createCore(async () => true);
  await core.start();
  const request = await core.invokeUserTool('task', { prompt: 'Review the fixture', agentType: 'review' });
  expect(request).toMatchObject({ ok: true, output: { output: 'Review complete.' } });
  expect(provider.requests).toHaveLength(1);
  const [completion] = provider.requests;
  expect(completion).toMatchObject({ profile: 'review-profile', reasoningEffort: 'high' });
  expect(completion.tools.map(tool => tool.name)).toEqual(['read']);
  const system = completion.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
  expect(system).toContain('Inspect the fixture without changing files.');
  expect(system).not.toContain('Untrusted late mutation.');
  expect(await core.invokeUserTool('task', { prompt: 'Run the retired role', agentType: 'retired' })).toMatchObject({ ok: false });
  expect(provider.requests).toHaveLength(1);
});

it('rejects invalid effective subagent roles before importing an enabled plugin', async () => {
  const f = await fixture();
  const plugin = join(f.cwd, 'plugins', 'role-probe');
  const marker = join(f.root, 'plugin-imported');
  await mkdir(plugin, { recursive: true });
  await writeFile(join(plugin, 'plugin.json'), JSON.stringify({ name: 'role-probe', version: '1.0.0', trust: 'trusted' }));
  await writeFile(join(plugin, 'hooks.ts'), `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, 'plugin started');
export default {};`);
  await writeFile(join(f.cwd, 'agent-compositor.jsonc'), `{
    "enabledPlugins": ["role-probe"],
    "agent": { "subagents": { "review": {
      "instructions": "Valid instructions",
      "reasoningEffort": "invalid effort"
    } } }
  }`);
  const provider = new ScriptedProvider([]);
  await expect(buildApp({ cwd: f.cwd, env: f.env, agentHub: false, provider, pluginDirs: [plugin] }))
    .rejects.toThrow(/subagents/);
  await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(provider.requests).toHaveLength(0);
});

it('loads Markdown roles by scope, maps their tool policy, and keeps explicit JSONC roles authoritative', async () => {
  const f = await fixture();
  const cwd = join(f.cwd, 'packages', 'sample');
  const markdown = async (base: string, file: string, name: string, body: string, metadata = '') => {
    const dir = join(base, '.claude', 'agents');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, file), `---\nname: ${name}\ndescription: Review source\n${metadata}---\n${body}`);
  };
  await mkdir(join(f.cwd, '.git'));
  await markdown(f.env.HOME, 'review.md', 'review', 'Home review prompt.');
  await markdown(f.env.HOME, 'global.md', 'global-only', 'Home-only role.', 'model: sonnet\n');
  await markdown(f.cwd, 'review.md', 'review', 'Repository review prompt.');
  await markdown(f.cwd, 'repo.md', 'repo-only', 'Repository-only role.');
  await markdown(f.cwd, 'root.md', 'root-only', 'Root-only role.');
  await markdown(cwd, 'a-review.md', 'review', 'Nested review prompt.',
    'tools: Read, Bash, Write\ndisallowedTools: [Write, Bash]\nmodel: local-review-model\neffort: HIGH\nmaxTurns: 2\n');
  await markdown(cwd, 'z-duplicate.md', 'review', 'Duplicate role.');
  await markdown(cwd, 'restricted.md', 'restricted', 'Must not run.', 'disallowedTools: "Bash(git *)"\n');
  await markdown(cwd, 'hook.md', 'hooked', 'Must not run.', 'hooks: {}\n');
  const outside = join(f.root, 'outside');
  await markdown(outside, 'outside.md', 'outside', 'External role.');
  await symlink(join(outside, '.claude', 'agents'), join(cwd, '.claude', 'agents', 'linked'), 'junction');
  await writeFile(join(cwd, 'agent-compositor.jsonc'), JSON.stringify({
    agent: { projectContext: false, skills: false, subagents: { 'root-only': { enabled: false, instructions: 'JSONC override.' } } },
    providers: { 'local-review': { baseUrl: 'http://127.0.0.1:1/v1', model: 'local-review-model' } },
  }));
  const provider = new ScriptedProvider([{ text: 'Markdown review complete.' }]);
  const app = await buildApp({ cwd, env: f.env, agentHub: false, provider });
  apps.push(app);
  const core = app.createCore(async () => true);
  const preview = async (agentType: string) => (await core.host.emit('service.agent.type', { agentType })).value;
  expect(await preview('global-only')).toEqual({ value: { agentType: 'global-only', revision: expect.any(String) } });
  expect(await preview('repo-only')).toEqual({ value: { agentType: 'repo-only', revision: expect.any(String) } });
  expect(await preview('root-only')).toEqual({ deny: 'Subagent type root-only is disabled' });
  for (const role of ['restricted', 'hooked', 'outside']) expect(await preview(role)).toEqual({ deny: `Unknown subagent type: ${role}` });
  expect(app.config.warnings).toEqual(expect.arrayContaining([
    expect.stringContaining('duplicate name review'), expect.stringContaining('tool lists require exact names'),
    expect.stringContaining('unsupported subagent frontmatter field "hooks"'),
  ]));
  expect(await core.invokeUserTool('task', { prompt: 'Review the fixture', agentType: 'review' })).toMatchObject({ ok: true });
  expect(provider.requests[0]).toMatchObject({ profile: 'local-review', reasoningEffort: 'high' });
  expect(provider.requests[0].tools.map(tool => tool.name)).toEqual(['read']);
  const system = provider.requests[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
  expect(system).toContain('Nested review prompt.');
  expect(system).not.toMatch(/Home review prompt|Repository review prompt|Duplicate role/);

  const fixed = await buildApp({ cwd, env: f.env, agentHub: false, provider, fixedConfig: {} });
  apps.push(fixed);
  expect((await fixed.createCore(async () => true).host.emit('service.agent.type', { agentType: 'review' })).value)
    .toEqual({ deny: 'Unknown subagent type: review' });
});

it('loads qualified Claude plugin agents and refreshes their definitions in live cores', async () => {
  const f = await fixture();
  const plugin = join(f.cwd, 'plugins', 'review-kit');
  const manifest = join(plugin, '.claude-plugin', 'plugin.json');
  const agent = join(plugin, 'agents', 'security', 'audit.md');
  const custom = join(plugin, 'roles', 'triage.md');
  await Promise.all([join(plugin, '.claude-plugin'), join(plugin, 'agents', 'security'), join(plugin, 'roles')]
    .map(dir => mkdir(dir, { recursive: true })));
  const source = (body: string) =>
    `---\nname: audit\nwhen-to-use: Audit local changes\ntools: Read, Write\ndisallowedTools: Write\nmodel: inherit\n---\n${body}\n`;
  const withManifest = (fields: Record<string, unknown>) => writeFile(manifest,
    JSON.stringify({ name: 'review-kit', version: '1.0.0', ...fields }));
  await Promise.all([
    withManifest({ agents: ['./roles', './roles/triage.md'] }),
    writeFile(agent, source('First plugin instructions.')),
    writeFile(custom, 'Triage the requested workspace change.'),
    writeFile(join(plugin, 'roles', 'unsupported.md'),
      '---\nname: bad\nhooks: {}\n---\nReject this role.\n'),
    writeFile(join(f.cwd, 'agent-compositor.json'), JSON.stringify({
      enabledPlugins: ['review-kit'], permissions: { rules: [{ tool: 'task', decision: 'allow' }] },
    })),
  ]);
  const provider = new ScriptedProvider([{ text: 'Initial audit.' }, { text: 'Updated audit.' }]);
  const app = await buildApp({ cwd: f.cwd, env: f.env, agentHub: false, provider });
  apps.push(app);
  const core = app.createCore(async () => false);
  const second = app.createCore(async () => false);
  const id = 'review-kit:security:audit';
  const role = async (agentType: string, target = core) =>
    (await target.host.emit('service.agent.type', { agentType })).value;
  const initial = await role(id);
  expect(initial).toMatchObject({ value: { revision: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  expect(await role('audit')).toEqual({ deny: 'Unknown subagent type: audit' });
  expect(await role('review-kit:triage')).toMatchObject({ value: { agentType: 'review-kit:triage' } });
  expect(app.pluginErrors).toEqual([expect.objectContaining({ error: expect.stringContaining('unsupported subagent frontmatter field "hooks"') })]);

  expect(await core.invokeUserTool('task', { prompt: 'Audit this change', agentType: id })).toMatchObject({ ok: true });
  expect(provider.requests[0].tools.map(tool => tool.name)).toEqual(['read']);
  expect(provider.requests[0].messages.some(message => message.role === 'system' && message.content.includes('First plugin instructions.'))).toBe(true);

  await writeFile(agent, source('Revised plugin instructions.'));
  await rm(custom);
  await withManifest({ agents: './roles' });
  expect(await app.reloadPlugins(core)).toContain('Reloaded 1 plugins.');
  expect(await role(id, second)).not.toEqual(initial);
  expect(await role('review-kit:triage', second)).toEqual({ deny: 'Unknown subagent type: review-kit:triage' });
  expect(await second.invokeUserTool('task', { prompt: 'Audit again', agentType: id })).toMatchObject({ ok: true });
  expect(provider.requests[1].messages.some(message => message.role === 'system' && message.content.includes('Revised plugin instructions.'))).toBe(true);

  await withManifest({ agents: '../outside.md' });
  expect(await app.reloadPlugins(core)).toContain('Reloaded 0 plugins. Errors:');
  expect(await role(id)).toEqual({ deny: `Unknown subagent type: ${id}` });
});
