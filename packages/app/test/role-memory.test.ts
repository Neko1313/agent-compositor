import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ScriptedProvider } from '@agent-compositor/core';
import { createRoleMemory } from '../src/role-memory.js';
import { buildApp } from '../src/build.js';

const fixtures: string[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(root => rm(root, {recursive: true, force: true}))); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'compositor-role-memory-'));
  fixtures.push(root);
  const home = join(root, 'home'), project = join(root, 'project'), second = join(root, 'second'), cwd = join(project, 'src');
  await Promise.all([home, join(project, '.git'), second, cwd].map(dir => mkdir(dir, {recursive: true})));
  const env = {HOME: home, XDG_CONFIG_HOME: join(home, 'xdg')};
  return {root, project, second, cwd, home, env};
}

it('shares project and user notes at their intended scope and stores independent local notes concurrently', async () => {
  const f = await fixture();
  const signal = new AbortController().signal;
  const bind = (cwd: string, scope: 'user' | 'project' | 'local', agentType = 'reviewer') =>
    createRoleMemory(cwd, f.env)({scope, agentType, signal});
  const legacy = join(f.project, '.claude', 'agent-memory', 'reviewer');
  await mkdir(legacy, {recursive: true});
  await writeFile(join(legacy, 'MEMORY.md'), 'Existing project index.');
  const project = await bind(f.cwd, 'project');
  expect(await project.read(signal)).toBe('Existing project index.');
  const peers = [await bind(f.project, 'project'), await bind(f.cwd, 'project')];
  await Promise.all(peers.map((memory, index) => memory.append(`Parallel finding ${index}.`, signal)));
  const shared = await (await bind(f.project, 'project')).read(signal);
  expect(shared).toContain('Parallel finding 0.');
  expect(shared).toContain('Parallel finding 1.');
  expect(await (await bind(f.second, 'project')).read(signal)).toBe('');
  expect(await (await bind(f.cwd, 'project', 'other')).read(signal)).toBe('');

  const user = await bind(f.cwd, 'user');
  await user.append('User convention.', signal);
  expect(await (await bind(f.second, 'user')).read(signal)).toContain('User convention.');
  const state = join(f.home, '.agent-compositor');
  await mkdir(state);
  const local = await bind(f.cwd, 'local');
  await local.append('Local fixture preference.', signal);
  expect(await (await bind(f.project, 'local')).read(signal)).toContain('Local fixture preference.');
  expect(await (await bind(f.second, 'local')).read(signal)).toBe('');
  expect(await project.read(signal)).not.toContain('Local fixture preference.');
});

it('rejects symlinked project memory directories', async () => {
  const f = await fixture();
  const signal = new AbortController().signal;
  const outside = join(f.root, 'external');
  await mkdir(outside);
  await symlink(outside, join(f.project, '.claude'), 'junction');
  const memory = await createRoleMemory(f.cwd, f.env)({scope: 'project', agentType: 'reviewer', signal});
  await expect(memory.read(signal)).rejects.toThrow('Unsafe role memory directory');
  await expect(memory.append('No access.', signal)).rejects.toThrow('Unsafe role memory directory');
});

it('persists approved role notes across application restarts and scopes the tool to its worker', async () => {
  const f = await fixture();
  const directory = join(f.project, '.claude', 'agents');
  await mkdir(directory, {recursive: true});
  await writeFile(join(directory, 'reviewer.md'), '---\nname: reviewer\ndescription: Inspect a fixture.\nmemory: project\n---\nReview evidence.');
  const task = {toolCalls: [{name: 'task', args: {agentType: 'reviewer', prompt: 'Review the fixture.'}}]};
  const provider = new ScriptedProvider([task, {toolCalls: [{name: 'agent_memory', args: {action: 'append', note: 'Test fixture uses ISO dates.'}}]},
    {text: 'Worker finished.'}, {text: 'Finished.'}]);
  const open = (model: ScriptedProvider) => buildApp({cwd: f.cwd, env: f.env, agentHub: false, provider: model});
  const first = await open(provider);
  const approvals: string[] = [];
  try {
    await first.createCore(async request => { approvals.push(request.tool); return true; }).submit('Run a review.');
    expect(provider.requests).toHaveLength(4);
    expect(provider.requests[0].tools.some(tool => tool.name === 'agent_memory')).toBe(false);
    expect(provider.requests[1].tools.some(tool => tool.name === 'agent_memory')).toBe(true);
    expect(approvals).toContain('agent_memory');
    expect(provider.requests[2].messages.find(message => message.role === 'tool')?.content).toContain('saved');
  } finally { await first.close(); }

  const nextProvider = new ScriptedProvider([task, {text: 'Worker finished.'}, {text: 'Finished.'}]);
  const second = await open(nextProvider);
  try {
    await second.createCore(async () => false).submit('Run the reviewer again.');
    const system = nextProvider.requests[1].messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
    expect(system).toContain('Test fixture uses ISO dates.');
    expect(JSON.stringify(nextProvider.requests[0].messages)).not.toContain('Test fixture uses ISO dates.');
  } finally { await second.close(); }

  await writeFile(join(f.cwd, 'agent-compositor.jsonc'), JSON.stringify({
    permissions: {rules: [{tool: 'agent_memory', decision: 'deny'}]},
  }));
  const deniedProvider = new ScriptedProvider([task, {toolCalls: [{name: 'agent_memory', args: {action: 'read'}}]},
    {text: 'Worker finished.'}, {text: 'Finished.'}]);
  const denied = await open(deniedProvider);
  try {
    await denied.createCore(async () => true).submit('Run the reviewer with memory denied.');
    expect(deniedProvider.requests).toHaveLength(4);
    expect(JSON.stringify(deniedProvider.requests)).not.toContain('Test fixture uses ISO dates.');
    expect(deniedProvider.requests[2].messages.find(message => message.role === 'tool')?.content).toContain('denied');
  } finally { await denied.close(); }
});
