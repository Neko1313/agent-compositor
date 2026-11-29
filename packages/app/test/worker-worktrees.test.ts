import { execFile } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { createWorkerWorktrees } from '../src/worker-worktrees.js';
import { AgentCore, ScriptedProvider } from '@agent-compositor/core';
import { buildApp } from '../src/build.js';

const exec = promisify(execFile);
const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'compositor-worker-worktree-'));
  temporary.push(root);
  const cwd = join(root, 'project');
  const state = join(root, 'state');
  await Promise.all([cwd, state].map(path => mkdir(path, { mode: 0o700 })));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = async (directory: string, ...args: string[]) => (await exec('git', args, { cwd: directory, env })).stdout.trim();
  await git(cwd, 'init', '-b', 'main');
  await writeFile(join(cwd, 'tracked.txt'), 'committed content\n');
  await writeFile(join(cwd, '.gitignore'), '*.scratch\n');
  await git(cwd, 'add', '.');
  const commit = (directory: string, message: string) =>
    git(directory, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', message);
  await commit(cwd, 'initial');
  const base = await git(cwd, 'rev-parse', 'HEAD');
  const refs = () => git(cwd, 'for-each-ref', '--format=%(refname)', 'refs/heads/agent-worker/');
  const request = (signal = new AbortController().signal) => ({ cwd, agentId: '../untrusted worker label', signal });
  return { root, cwd, state, env, git, commit, base, refs, request, create: createWorkerWorktrees(state, env) };
}

it('uses committed HEAD, disables checkout hooks and releases a pristine branch and worktree once', async () => {
  const f = await fixture();
  const hook = join(f.cwd, '.git', 'hooks', 'post-checkout');
  await writeFile(hook, '#!/bin/sh\n touch hook-ran.txt\n', { mode: 0o700 });
  await writeFile(join(f.cwd, 'tracked.txt'), 'main checkout change\n');
  await writeFile(join(f.cwd, 'local.txt'), 'local untracked data\n');
  const create = createWorkerWorktrees(f.state, {
    ...f.env, GIT_DIR: '/missing', GIT_WORK_TREE: '/missing', GIT_INDEX_FILE: '/missing',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: join(f.cwd, '.git', 'hooks'),
  });
  const lease = await create(f.request());
  expect(lease.branch).toMatch(/^agent-worker\/[a-f0-9-]{36}$/u);
  expect(lease.cwd).toMatch(new RegExp('worker-worktrees[\\\\/][a-f0-9-]{36}$', 'u'));
  expect(await f.git(lease.cwd, 'rev-parse', 'HEAD')).toBe(f.base);
  expect(await f.git(lease.cwd, 'symbolic-ref', '--short', 'HEAD')).toBe(lease.branch);
  expect(await readFile(join(lease.cwd, 'tracked.txt'), 'utf8')).toBe('committed content\n');
  await expect(access(join(lease.cwd, 'local.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(access(join(lease.cwd, 'hook-ran.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  const closing = lease.close();
  expect(lease.close()).toBe(closing);
  await expect(closing).resolves.toBe('removed');
  await expect(access(lease.cwd)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await f.refs()).toBe('');
  expect(await f.git(f.cwd, 'branch', '--show-current')).toBe('main');
  expect(await readFile(join(f.cwd, 'tracked.txt'), 'utf8')).toBe('main checkout change\n');
});

it('prepares worker and descendant references with instructions from the leased checkout', async () => {
  const f = await fixture();
  const skills = join(f.cwd, '.claude', 'skills');
  await mkdir(skills, {recursive: true});
  const audit = join(skills, 'audit.md');
  await writeFile(audit, '---\nname: audit\ndescription: Audit code\n---\nCOMMITTED_SKILL_INSTRUCTIONS');
  await writeFile(join(skills, 'manual.md'), '---\r\nname: manual\r\ndescription: Manual procedure\r\ndisable-model-invocation: "true"\r\n---\r\nMANUAL_SKILL_BODY');
  await mkdir(join(f.cwd, 'spec'));
  await mkdir(join(f.cwd, '.claude', 'rules'), {recursive: true});
  await writeFile(join(f.cwd, 'CLAUDE.md'), 'COMMITTED_WORKTREE_INSTRUCTIONS');
  await writeFile(join(f.cwd, 'spec', 'fixture.ts'), 'export const WORKTREE_PREVIEW = true;');
  await writeFile(join(f.cwd, '.claude', 'rules', 'typescript.md'), "---\npaths: 'spec/*.ts'\n---\nWORKTREE_REFERENCE_RULE");
  await writeFile(join(f.cwd, '.claude', 'rules', 'text.md'), "---\npaths: 'tracked.txt'\n---\nWORKTREE_NATIVE_READ_RULE");
  await f.git(f.cwd, 'add', '.');
  await f.commit(f.cwd, 'commit project instructions');
  await writeFile(audit, '---\nname: audit\ndescription: Dirty skill\n---\nDIRTY_PARENT_SKILL');
  await writeFile(join(f.cwd, 'CLAUDE.md'), 'DIRTY_PARENT_INSTRUCTIONS');
  await writeFile(join(f.cwd, 'spec', 'fixture.ts'), 'DIRTY_PARENT_PREVIEW');
  const provider = new ScriptedProvider([
    {toolCalls: [
      {name: 'read', args: {path: 'tracked.txt'}},
      {name: 'task', args: {prompt: 'Inspect @spec/fixture.ts in the same checkout.'}},
    ]},
    {text: 'Descendant finished.'},
    {text: 'Worker finished.'},
  ]);
  const app = await buildApp({cwd: f.cwd, env: f.env, provider, agentHub: false, systemPrompt: 'HOST_INSTRUCTIONS',
    fixedConfig: { agent: { subagents: { inspector: {
      instructions: 'Inspect the fixture.', skills: ['audit', 'missing', 'audit', 'manual'], allowedTools: ['read', 'task'],
    } } } },
  });
  try {
    const core = app.createCore(async () => false);
    const updates: Array<{cwd: string; status: string}> = [];
    const result = await core.host.emit('service.agent.spawn', {
      agentType: 'inspector',
      prompt: `Inspect @spec/fixture.ts and @"${join(f.cwd, 'spec', 'fixture.ts')}"`,
      isolation: 'worktree',
      onWorktree(update: {cwd: string; status: string}) { updates.push(update); },
    });
    expect(result.value).toMatchObject({value: {output: 'Worker finished.'}});
    expect(provider.requests).toHaveLength(3);
    expect(updates.map(update => update.status)).toEqual(['active', 'removed']);
    const lease = updates[0].cwd;
    for (const request of provider.requests.slice(0, 2)) {
      const system = request.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
      expect(system).toMatch(/HOST_INSTRUCTIONS[\s\S]*COMMITTED_WORKTREE_INSTRUCTIONS/);
      expect(system).toContain(`Your working directory is ${JSON.stringify(lease)}.`);
      expect(system).toContain(`The corresponding directory in the parent checkout is ${JSON.stringify(f.cwd)}.`);
      expect(system).toContain('WORKTREE_REFERENCE_RULE');
      expect(system).not.toContain('WORKTREE_NATIVE_READ_RULE');
      const user = request.messages.find(message => message.role === 'user')?.content;
      expect(user).toContain(join(lease, 'spec', 'fixture.ts'));
      expect(user).toContain('WORKTREE_PREVIEW');
    }
    expect(provider.requests[2].messages.some(message => message.role === 'system' && message.content.includes('WORKTREE_NATIVE_READ_RULE'))).toBe(true);
    const workerSystem = provider.requests[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
    const descendantSystem = provider.requests[1].messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
    expect(workerSystem.match(/COMMITTED_SKILL_INSTRUCTIONS/g)).toHaveLength(1);
    expect(workerSystem).toContain('Configured skills unavailable for preload: missing, manual.');
    expect(descendantSystem).not.toContain('COMMITTED_SKILL_INSTRUCTIONS');
    expect(provider.requests[0].tools.map(tool => tool.name)).not.toContain('skills');
    expect(JSON.stringify(provider.requests)).not.toMatch(/DIRTY_PARENT_INSTRUCTIONS|DIRTY_PARENT_PREVIEW|DIRTY_PARENT_SKILL|MANUAL_SKILL_BODY/);
    await expect(access(lease)).rejects.toMatchObject({code: 'ENOENT'});
    expect(await f.refs()).toBe('');
  } finally {
    await app.close();
  }
});

it('cleans up a lease when committed instructions fail to load before the model runs', async () => {
  const f = await fixture();
  await writeFile(join(f.cwd, 'CLAUDE.md'), Buffer.from([0xff]));
  await f.git(f.cwd, 'add', 'CLAUDE.md');
  await f.commit(f.cwd, 'commit unreadable instructions');
  await writeFile(join(f.cwd, 'CLAUDE.md'), 'Working copy repaired');
  const directory = join(f.cwd, '.claude', 'agents');
  await mkdir(directory, {recursive: true});
  await writeFile(join(directory, 'reviewer.md'), '---\nname: reviewer\ndescription: Inspect committed files.\nisolation: worktree\nomitClaudeMd: true\n---\nReport the fixture.');
  const provider = new ScriptedProvider([{text: 'Checkout inspected.'}]);
  const app = await buildApp({cwd: f.cwd, env: f.env, provider, agentHub: false, systemPrompt: 'HOST_POLICY'});
  try {
    const updates: string[] = [];
    const core = app.createCore(async () => false);
    const result = await core.host.emit('service.agent.spawn', {
      prompt: 'Inspect the checkout', isolation: 'worktree',
      onWorktree(update: {status: string}) { updates.push(update.status); },
    });
    expect(result.value).toMatchObject({deny: expect.stringContaining('valid UTF-8')});
    expect(provider.requests).toHaveLength(0);
    expect(updates).toEqual(['active', 'removed']);
    const isolated = await core.host.emit('service.agent.spawn', {
      agentType: 'reviewer', prompt: 'Inspect @tracked.txt',
      onWorktree(update: {status: string}) { updates.push(update.status); },
    });
    expect(isolated.value).toMatchObject({value: {output: 'Checkout inspected.'}});
    const worker = provider.requests[0].messages;
    const system = worker.filter(message => message.role === 'system').map(message => message.content).join('\n');
    expect(system).toContain('HOST_POLICY');
    expect(system).toContain('Report the fixture.');
    expect(system).toContain('isolated Git worktree');
    expect(system).not.toContain('Working copy repaired');
    expect(worker.find(message => message.role === 'user')?.content).toMatch(/worker-worktrees[\s\S]*committed content/);
    expect(updates).toEqual(['active', 'removed', 'active', 'removed']);
    expect(await f.refs()).toBe('');
  } finally {
    await app.close();
  }
});

it('returns the retained checkout when the model launches a role requiring worktree isolation', async () => {
  const f = await fixture();
  const directory = join(f.cwd, '.claude', 'agents');
  await mkdir(directory, {recursive: true});
  await writeFile(join(directory, 'writer.md'), '---\nname: isolated-writer\ndescription: Write reports.\nisolation: worktree\n---\nWrite an isolated report.');
  const provider = new ScriptedProvider([
    {toolCalls: [{name: 'task', args: {prompt: 'Write the report in the worker checkout.', agentType: 'isolated-writer'}}]},
    {toolCalls: [{name: 'write', args: {path: 'report.txt', content: 'worker report'}}]},
    {text: 'Report written.'},
    {text: 'Worker completed.'},
  ]);
  const app = await buildApp({cwd: f.cwd, env: f.env, provider, agentHub: false});
  try {
    const core = app.createCore(async () => true);
    await core.submit('Delegate a report to a separate checkout.');
    expect(core.failure).toBeUndefined();
    expect(provider.requests).toHaveLength(4);
    expect(provider.requests[0].tools.find(tool => tool.name === 'task')?.parameters).toMatchObject({
      properties: {isolation: {enum: ['worktree']}},
    });
    expect(provider.requests[0].messages.some(message => message.role === 'system' &&
      message.content.includes('isolated-writer: Write reports. Runs in an isolated Git worktree.'))).toBe(true);
    const output = JSON.parse(core.getMessages().find(message => message.role === 'tool' && message.name === 'task')!.content);
    expect(output).toMatchObject({output: 'Report written.', worktree: {
      cwd: expect.any(String), branch: expect.stringMatching(/^agent-worker\//), status: 'retained',
    }});
    expect(await readFile(join(output.worktree.cwd, 'report.txt'), 'utf8')).toBe('worker report');
    await expect(access(join(f.cwd, 'report.txt'))).rejects.toMatchObject({code: 'ENOENT'});
    expect(await f.refs()).toBe(`refs/heads/${output.worktree.branch}`);
  } finally {
    await app.close();
  }
});

it('retains background worktree details after journal replay and keeps continuation scoped to checkpoints', async () => {
  const f = await fixture();
  const directory = join(f.cwd, '.claude', 'agents');
  await mkdir(directory, {recursive: true});
  await writeFile(join(directory, 'writer.md'), '---\nname: isolated-writer\ndescription: Write reports.\nbackground: true\nisolation: worktree\n---\nWrite an isolated report.');
  const provider = new ScriptedProvider([
    {toolCalls: [{name: 'write', args: {path: 'background.txt', content: 'background report'}}]},
    {text: 'Background report written.'},
    {text: 'Noted the task update.'},
  ]);
  const app = await buildApp({cwd: f.cwd, env: f.env, provider, agentHub: false});
  try {
    const core = app.createCore(async () => true);
    const result = await core.invokeTool('task', {prompt: 'Write the report.', agentType: 'isolated-writer'});
    expect(result).toMatchObject({ok: true, output: {id: expect.any(String), status: 'running'}});
    const {id} = result.output as {id: string};
    await vi.waitFor(() => expect(core.listBackgroundTasks()).toMatchObject([{id, status: 'completed'}]));
    const status = (await core.host.emit('service.agent.task.control', {action: 'status', id})).value as {
      value: {status: string; worktree: {cwd: string; branch: string; status: string}};
    };
    expect(status.value).toMatchObject({status: 'completed', worktree: {status: 'retained'}});
    expect(await readFile(join(status.value.worktree.cwd, 'background.txt'), 'utf8')).toBe('background report');
    expect(core.canContinueBackgroundTask(id)).toBe(false);
    const stored = await app.store.load(core.sessionId, f.cwd);
    const restored = AgentCore.resume({cwd: f.cwd, sessionId: core.sessionId}, stored.events);
    try {
      expect((await restored.host.emit('service.agent.task.control', {action: 'status', id})).value).toEqual(status);
      expect(restored.canContinueBackgroundTask(id)).toBe(false);
    } finally {
      await restored.close();
    }
  } finally {
    await app.close();
  }
});

it('keeps the managed worktree agent startup prompt specific to its checkout', async () => {
  const f = await fixture();
  await writeFile(join(f.cwd, 'CLAUDE.md'), 'MANAGED_COMMITTED_INSTRUCTIONS');
  await f.git(f.cwd, 'add', 'CLAUDE.md');
  await f.commit(f.cwd, 'commit managed instructions');
  await writeFile(join(f.cwd, 'CLAUDE.md'), 'MANAGED_DIRTY_PARENT_INSTRUCTIONS');
  const provider = new ScriptedProvider([{text: 'Managed inspection complete.'}]);
  const app = await buildApp({cwd: f.cwd, env: f.env, provider});
  try {
    const core = app.createCore(async () => true);
    const created = await core.invokeTool('agent_control', {action: 'create', name: 'Review', worktree: true});
    expect(created).toMatchObject({ok: true, output: {id: expect.any(String), branch: expect.any(String)}});
    const {id} = created.output as {id: string};
    expect(await core.invokeTool('agent_control', {action: 'send', id, prompt: 'Inspect @tracked.txt'})).toMatchObject({ok: true});
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1));
    const sent = provider.requests[0].messages;
    const system = sent.filter(message => message.role === 'system').map(message => message.content).join('\n');
    expect(system).toContain('MANAGED_COMMITTED_INSTRUCTIONS');
    expect(system).not.toContain('MANAGED_DIRTY_PARENT_INSTRUCTIONS');
    expect(sent.find(message => message.role === 'user')?.content).toContain('committed content');
  } finally {
    await app.close();
  }
});

it.each(['unstaged change', 'untracked file', 'ignored file', 'new commit', 'reset commit', 'uncertain index'] as const)(
  'retains a worktree and branch containing a %s',
  async effect => {
    const f = await fixture();
    const lease = await f.create(f.request());
    const tracked = join(lease.cwd, 'tracked.txt');
    if (effect === 'untracked file') await writeFile(join(lease.cwd, 'result.txt'), 'result');
    else if (effect === 'ignored file') await writeFile(join(lease.cwd, 'result.scratch'), 'result');
    else if (effect === 'uncertain index') await f.git(lease.cwd, 'update-index', '--assume-unchanged', 'tracked.txt');
    else {
      await writeFile(tracked, 'worker change\n');
      if (effect === 'new commit' || effect === 'reset commit') {
        await f.git(lease.cwd, 'add', 'tracked.txt');
        await f.commit(lease.cwd, 'worker commit');
        if (effect === 'reset commit') await f.git(lease.cwd, 'reset', '--hard', f.base);
      }
    }
    await expect(lease.close()).resolves.toBe('retained');
    await expect(access(lease.cwd)).resolves.toBeUndefined();
    expect(await f.refs()).toBe(`refs/heads/${lease.branch}`);
    expect(await f.git(f.cwd, 'rev-parse', 'HEAD')).toBe(f.base);
    expect(await readFile(join(f.cwd, 'tracked.txt'), 'utf8')).toBe('committed content\n');
  },
);

it('rejects a subdirectory missing from HEAD and a symlink for the private worker directory', async () => {
  const f = await fixture();
  const nested = join(f.cwd, 'nested');
  await mkdir(nested);
  await expect(f.create({ ...f.request(), cwd: nested })).rejects.toThrow('directory in committed HEAD');
  expect(await f.refs()).toBe('');
  const { symlink } = await import('node:fs/promises');
  await symlink(nested, join(f.state, 'worker-worktrees'), 'dir');
  await expect(f.create(f.request())).rejects.toThrow('private directory');
  expect(await f.refs()).toBe('');
});

it('maps a committed subdirectory into the lease and checks the whole checkout for cleanup', async () => {
  const f = await fixture();
  const source = join(f.cwd, 'packages', 'worker');
  await mkdir(source, {recursive: true});
  await writeFile(join(source, 'entry.txt'), 'committed entry');
  await f.git(f.cwd, 'add', '.');
  await f.commit(f.cwd, 'add nested worker directory');
  const first = await f.create({...f.request(), cwd: source});
  expect(first.cwd).toBe(join(first.root, 'packages', 'worker'));
  expect(await readFile(join(first.cwd, 'entry.txt'), 'utf8')).toBe('committed entry');
  await expect(first.close()).resolves.toBe('removed');
  await expect(access(first.root)).rejects.toMatchObject({code: 'ENOENT'});

  const second = await f.create({...f.request(), cwd: source});
  await writeFile(join(second.root, 'tracked.txt'), 'edit outside the working directory');
  await expect(second.close()).resolves.toBe('retained');
  expect(await f.refs()).toBe(`refs/heads/${second.branch}`);
  expect(await readFile(join(f.cwd, 'tracked.txt'), 'utf8')).toBe('committed content\n');
});

it('runs a native worktree task from nested cwd with inherited instructions and a bounded file workspace', async () => {
  const f = await fixture();
  const cwd = join(f.cwd, 'packages', 'worker');
  await mkdir(cwd, {recursive: true});
  await writeFile(join(f.cwd, 'CLAUDE.md'), 'ROOT_WORKTREE_RULE');
  await writeFile(join(cwd, 'CLAUDE.md'), 'NESTED_WORKTREE_RULE');
  await writeFile(join(cwd, 'entry.txt'), 'COMMITTED_NESTED_PREVIEW');
  await f.git(f.cwd, 'add', '.');
  await f.commit(f.cwd, 'commit nested worker rules');
  await writeFile(join(cwd, 'entry.txt'), 'DIRTY_NESTED_PREVIEW');
  const provider = new ScriptedProvider([
    {toolCalls: [{name: 'task', args: {prompt: 'Inspect @entry.txt', isolation: 'worktree'}}]},
    {toolCalls: [{name: 'read', args: {path: '../../tracked.txt'}}]},
    {text: 'Worker inspected the scoped directory.'},
    {text: 'Inspection complete.'},
  ]);
  const app = await buildApp({cwd, env: f.env, provider, agentHub: false});
  try {
    const core = app.createCore(async () => false);
    await core.submit('Check this package in an isolated checkout.');
    expect(core.failure).toBeUndefined();
    expect(provider.requests).toHaveLength(4);
    const worker = provider.requests[1].messages;
    const system = worker.filter(message => message.role === 'system').map(message => message.content).join('\n');
    expect(system).toMatch(/ROOT_WORKTREE_RULE[\s\S]*NESTED_WORKTREE_RULE/);
    expect(system).toMatch(/Your working directory is "[^"\n]+worker-worktrees[\\/]+[\w-]+[\\/]+packages[\\/]+worker"/);
    expect(system).toContain(`The corresponding directory in the parent checkout is ${JSON.stringify(cwd)}.`);
    const prompt = worker.find(message => message.role === 'user')?.content;
    expect(prompt).toMatch(/worker-worktrees[\\/][\w-]+[\\/]packages[\\/]worker[\\/]entry\.txt/);
    expect(prompt).toContain('COMMITTED_NESTED_PREVIEW');
    expect(prompt).not.toContain('DIRTY_NESTED_PREVIEW');
    expect(provider.requests[2].messages.find(message => message.role === 'tool')?.content).toContain('escapes attached workspaces');
    expect(await f.refs()).toBe('');
  } finally {
    await app.close();
  }
});

it.skipIf(process.platform === 'win32')('settles an aborted Git checkout and removes its pristine allocation', async () => {
  const f = await fixture();
  const bin = join(f.root, 'test-bin');
  await mkdir(bin);
  const entered = join(f.root, 'checkout-started');
  const release = join(f.root, 'release-checkout');
  const git = (await exec('which', ['git'])).stdout.trim();
  const wrapper = join(bin, 'git');
  await writeFile(wrapper, `#!/usr/bin/env node
const fs = require('node:fs');
const {spawnSync} = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('worktree') && args.includes('add')) {
  fs.writeFileSync(${JSON.stringify(entered)}, '');
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(${JSON.stringify(release)})) Atomics.wait(wait, 0, 0, 10);
}
const run = spawnSync(${JSON.stringify(git)}, args, {stdio: 'inherit'});
process.exit(run.status ?? 1);
`);
  await chmod(wrapper, 0o700);
  const create = createWorkerWorktrees(f.state, { ...f.env, PATH: [bin, f.env.PATH].join(delimiter) });
  const abort = new AbortController();
  const error = Error('cancel while Git checkout is running');
  const allocation = create(f.request(abort.signal)).catch(reason => reason);
  try {
    await vi.waitFor(() => access(entered), { timeout: 5_000 });
    expect(await f.refs()).toMatch(/^refs\/heads\/agent-worker\//u);
    abort.abort(error);
  } finally {
    await writeFile(release, '');
    expect(await allocation).toBe(error);
  }
  expect(await f.refs()).toBe('');
  expect(await readdir(join(f.state, 'worker-worktrees'))).toEqual([]);
  expect(await f.git(f.cwd, 'rev-parse', 'HEAD')).toBe(f.base);
});
