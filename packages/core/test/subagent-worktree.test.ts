import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { subagentWorktreeSchema, type SubagentWorktree } from '@agent-compositor/events';
import type { ToolSpec } from '@agent-compositor/tools';
import { AgentCore, ScriptedProvider, type AgentCoreOptions, type SubagentWorktreeLease } from '../src/index.js';

const cores: AgentCore[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function workspace() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'compositor-subagent-worktree-')));
  roots.push(root);
  const project = join(root, 'project'), leased = join(root, 'leased'), attached = join(root, 'attached');
  await Promise.all([project, leased, attached].map(path => mkdir(path)));
  await Promise.all([writeFile(join(project, 'proof.txt'), 'parent'), writeFile(join(leased, 'proof.txt'), 'isolated')]);
  return { root, project, leased, attached };
}

function harness(provider: ScriptedProvider, options: Partial<AgentCoreOptions> = {}) {
  const core = new AgentCore({ cwd: process.cwd(), provider, tools: [], controlTools: [], ...options });
  cores.push(core);
  return core;
}

const desc = { tool: 'inspect' };
const branch = 'compositor/leased-worker';
const manifest = { name: 'worktree-fixture', version: '1.0.0', trust: 'trusted' } as const;

it('uses only the leased cwd for the worker and its normal descendants and keeps ordinary workers unchanged', async () => {
  const { root, project, leased, attached } = await workspace();
  const observations = vi.fn();
  const inspect: ToolSpec = {
    name: 'inspect', description: 'Report this workspace', parameters: { type: 'object' }, describe: () => desc,
    async execute(context) {
      const file = await context.resolvePath!('proof.txt');
      observations({ cwd: context.cwd, locations: context.workspaceRoots!(), data: await readFile(file, 'utf8'),
        parent: await context.resolvePath!(join(project, 'proof.txt')).catch(() => undefined),
        attachment: await context.resolvePath!(attached).catch(() => undefined),
        state: context.stateDir, settings: await context.settings!('fixture.json'),
      });
      return { ok: true, data: 'inspected' };
    },
  };
  const close = vi.fn(async () => 'removed' as const);
  const create = vi.fn<NonNullable<AgentCoreOptions['createSubagentWorktree']>>(async () => ({ cwd: leased, branch, close }));
  const preparePrompt = vi.fn(async (text: string) => text);
  const config = vi.fn(async () => ({ fromParent: true }));
  const storage: AgentCoreOptions['storage'] = {
    paths: { home: root, project, state: attached }, config, read: async () => undefined,
    write: async () => {}, legacyRead: async () => 'parent data', legacyWrite: async () => {},
  };
  const marked: SubagentWorktree[] = [];
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: inspect.name, args: {} }, { name: 'task', args: { prompt: 'Inspect in a descendant' } }] },
    { toolCalls: [{ name: inspect.name, args: {} }] }, { text: 'Descendant done' }, { text: 'Isolated done' },
    { toolCalls: [{ name: inspect.name, args: {} }] }, { text: 'Shared done' },
  ]);
  const core = harness(provider, { cwd: project, workspacePaths: [attached], storage, preparePrompt,
    tools: [inspect], controlTools: ['task'], rules: [{ tool: inspect.name, decision: 'allow' }], createSubagentWorktree: create,
  });
  const result = await core.host.emit('service.agent.spawn', {
    prompt: 'Inspect in isolation', systemPrompt: 'Custom worker instructions.', agentId: 'test-worker', isolation: 'worktree',
    onWorktree(worktree: SubagentWorktree) {
      marked.push(structuredClone(worktree));
      worktree.cwd = 'observer mutation';
      worktree.branch = 'observer mutation';
      if (worktree.status === 'active') throw Error('Unreliable observer');
      return Promise.reject(Error('Unreliable async observer'));
    },
  });
  expect(result.value).toMatchObject({ value: { output: 'Isolated done' } });
  expect(create).toHaveBeenCalledExactlyOnceWith({ cwd: project, agentId: 'test-worker', signal: expect.any(AbortSignal) });
  expect(close).toHaveBeenCalledOnce();
  expect(preparePrompt).not.toHaveBeenCalled();
  expect(config).not.toHaveBeenCalled();
  const isolated = { cwd: leased, locations: [{ path: leased, kind: 'directory' }], data: 'isolated',
    parent: undefined, attachment: undefined, state: undefined, settings: {},
  };
  expect(observations.mock.calls).toEqual([[isolated], [isolated]]);
  expect(marked).toEqual([{ cwd: leased, branch, status: 'active' }, { cwd: leased, branch, status: 'removed' }]);
  expect(marked.every(update => subagentWorktreeSchema.safeParse(update).success)).toBe(true);
  const workerSystem = provider.requests[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
  expect(workerSystem).toContain('Custom worker instructions.');
  expect(workerSystem).toContain('isolated Git worktree');
  expect(provider.requests[1].messages.some(message => message.role === 'system' && message.content.includes('isolated Git worktree'))).toBe(true);

  expect((await core.host.emit('service.agent.spawn', { prompt: 'Ordinary worker' })).value)
    .toMatchObject({ value: { output: 'Shared done' } });
  expect(observations).toHaveBeenLastCalledWith({ cwd: project, locations: [{ path: project, kind: 'directory' }, { path: attached, kind: 'directory' }], data: 'parent',
    parent: join(project, 'proof.txt'), attachment: attached, state: attached, settings: { fromParent: true },
  });
  expect(preparePrompt).toHaveBeenCalledOnce();
  expect(config).toHaveBeenCalledWith('fixture.json');
  expect(provider.requests.at(-1)?.messages.some(message => message.role === 'system' && message.content.includes('isolated Git worktree'))).toBe(false);
});

it('passes the current isolated cwd when a descendant requests another lease and refuses a root ancestor', async () => {
  const { project, leased } = await workspace();
  const closeParent = vi.fn(async () => 'retained' as const);
  const closeInvalid = vi.fn(async () => 'retained' as const);
  const create = vi.fn<NonNullable<AgentCoreOptions['createSubagentWorktree']>>()
    .mockResolvedValueOnce({ cwd: leased, branch, close: closeParent })
    .mockResolvedValueOnce({ cwd: project, branch: 'compositor/invalid-parent', close: closeInvalid });
  const nested = vi.fn();
  const provider = new ScriptedProvider([{ text: 'Parent still isolated' }]);
  const core = harness(provider, { cwd: project, createSubagentWorktree: create, plugins: [{ manifest, hooks: {
    'prompt.submit': async (event, $) => {
      if (event.text !== 'Try nested worktree') return;
      nested(await $.emit('service.agent.spawn', { prompt: 'Nested isolated worker', isolation: 'worktree' }));
    },
  } }] });
  expect((await core.host.emit('service.agent.spawn', { prompt: 'Try nested worktree', isolation: 'worktree' })).value)
    .toMatchObject({ value: { output: 'Parent still isolated' } });
  expect(create).toHaveBeenCalledTimes(2);
  expect(create.mock.calls.map(([request]) => request.cwd)).toEqual([project, leased]);
  expect(nested).toHaveBeenCalledWith({ deny: 'Host worker worktree overlaps an ancestor workspace' });
  expect(closeInvalid).toHaveBeenCalledOnce();
  expect(closeParent).toHaveBeenCalledOnce();
  expect(provider.requests).toHaveLength(1);
});

it('refuses unavailable, non-directory and symlink-overlapping worktree scopes before model work', async () => {
  const { root, project, leased } = await workspace();
  const provider = new ScriptedProvider([]);
  const noFactory = harness(provider, { cwd: project });
  expect((await noFactory.host.emit('service.agent.spawn', { prompt: 'Unavailable', isolation: 'worktree' })).value)
    .toEqual({ deny: 'Worker worktree isolation is unavailable on this host' });
  const symlinked = join(root, 'lease-link');
  await symlink(project, symlinked, 'junction');
  const close = vi.fn(async () => 'retained' as const);
  const create = vi.fn<NonNullable<AgentCoreOptions['createSubagentWorktree']>>()
    .mockResolvedValueOnce({ cwd: join(leased, 'proof.txt'), branch, close })
    .mockResolvedValueOnce({ cwd: symlinked, branch, close })
    .mockResolvedValueOnce({ cwd: 'relative', branch, close });
  const core = harness(provider, { cwd: project, createSubagentWorktree: create });
  const onWorktree = vi.fn();
  for (const deny of ['Host worker worktree is not an existing directory', 'Host worker worktree overlaps an ancestor workspace',
    'Host returned an invalid worker worktree lease']) {
    expect((await core.host.emit('service.agent.spawn', { prompt: 'Invalid scope', isolation: 'worktree', onWorktree })).value).toEqual({ deny });
  }
  expect(close).toHaveBeenCalledTimes(3);
  expect(onWorktree).not.toHaveBeenCalled();
  expect(provider.requests).toHaveLength(0);
});

it('validates the checkout root as well as the worker directory before starting a worker', async () => {
  const { root, project, leased, attached } = await workspace();
  const provider = new ScriptedProvider([]);
  const close = vi.fn(async () => 'retained' as const);
  const create = vi.fn<NonNullable<AgentCoreOptions['createSubagentWorktree']>>()
    .mockResolvedValueOnce({ cwd: leased, root, branch, close })
    .mockResolvedValueOnce({ cwd: leased, root: attached, branch, close });
  const core = harness(provider, { cwd: project, createSubagentWorktree: create });
  const request = { prompt: 'Inspect in isolation', isolation: 'worktree' } as const;
  expect((await core.host.emit('service.agent.spawn', request)).value)
    .toEqual({ deny: 'Host worker worktree overlaps an ancestor workspace' });
  expect((await core.host.emit('service.agent.spawn', request)).value)
    .toEqual({ deny: 'Host worker directory is outside its checkout root' });
  expect(close).toHaveBeenCalledTimes(2);
  expect(provider.requests).toHaveLength(0);
});

it('waits for a late cancelled allocation and its cleanup and still reports both lease statuses', async () => {
  const { project, leased } = await workspace();
  const provider = new ScriptedProvider([]);
  const controller = new AbortController();
  const reason = Error('Cancel worktree');
  let giveLease!: (lease: SubagentWorktreeLease) => void;
  let finishClose!: () => void;
  const allocation = new Promise<SubagentWorktreeLease>(resolve => { giveLease = resolve; });
  const cleanup = new Promise<void>(resolve => { finishClose = resolve; });
  const close = vi.fn(async () => { await cleanup; return 'removed' as const; });
  const create = vi.fn<NonNullable<AgentCoreOptions['createSubagentWorktree']>>(() => allocation);
  const core = harness(provider, { cwd: project, createSubagentWorktree: create,
    subagentTypes: { isolated: { instructions: 'Use an isolated checkout.', isolation: 'worktree' } } });
  const updates: SubagentWorktree[] = [];
  let settled = false;
  const running = core.host.emit('service.agent.spawn', { prompt: 'Do not reach the model', detached: true, agentType: 'isolated',
    onWorktree(update: SubagentWorktree) { updates.push(update); },
  }, controller.signal).catch(error => { settled = true; return error; });
  try {
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    controller.abort(reason);
    await yieldToHost();
    expect(settled).toBe(false);
    expect(create.mock.calls[0][0].signal.aborted).toBe(true);
    giveLease({ cwd: leased, branch, close });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    expect(updates).toEqual([{ cwd: leased, branch, status: 'active' }]);
  } finally {
    controller.abort(reason);
    giveLease({ cwd: leased, branch, close });
    finishClose();
  }
  expect(await running).toBe(reason);
  expect(updates).toEqual([{ cwd: leased, branch, status: 'active' }, { cwd: leased, branch, status: 'removed' }]);
  expect(provider.requests).toHaveLength(0);
});

it('retains lease metadata on worker failure and reports a conservative status if cleanup itself fails', async () => {
  const { project, leased } = await workspace();
  const provider = new ScriptedProvider([{ finish: 'error', error: 'Worker failed' }, { text: 'Legitimate result' }]);
  const retained = vi.fn(async () => 'retained' as const);
  const broken = vi.fn(async () => { throw Error('Host cannot confirm cleanup'); });
  const create = vi.fn<NonNullable<AgentCoreOptions['createSubagentWorktree']>>()
    .mockResolvedValueOnce({ cwd: leased, branch, close: retained })
    .mockResolvedValueOnce({ cwd: leased, branch, close: broken });
  const core = harness(provider, { cwd: project, createSubagentWorktree: create });
  const observer = vi.fn();
  expect((await core.host.emit('service.agent.spawn', { prompt: 'Worker failure', isolation: 'worktree', onWorktree: observer })).value)
    .toMatchObject({ deny: expect.stringContaining('Worker failed') });
  expect((await core.host.emit('service.agent.spawn', { prompt: 'Cleanup failure', isolation: 'worktree', onWorktree: observer })).value)
    .toEqual({ deny: 'Worker worktree cleanup failed' });
  expect(observer.mock.calls.flatMap(([update]) => update.status)).toEqual(['active', 'retained', 'active', 'retained']);
  expect(retained).toHaveBeenCalledOnce();
  expect(broken).toHaveBeenCalledOnce();
});
