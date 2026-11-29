import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedProvider, type AgentCoreOptions } from '@agent-compositor/core';
import { expect, it, vi } from 'vitest';
import { buildAppWithPlugins } from './plugin-fixture.js';

const proposal = '# Add a workspace note\n\n1. Read the existing note.\n2. Add a checked example — пример.\n';
const revised = `${proposal}\n3. Verify the resulting note.\n`;
const write = { path: 'planned.txt', content: 'Approved fixture change.\n' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(provider = new ScriptedProvider([]), additionalPlugins: string[] = []) {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-plan-review-'));
  const resolved = await realpath(cwd);
  const app = await buildAppWithPlugins({
    cwd, env: { HOME: cwd, AGENT_HOME: join(cwd, 'state') }, provider, agentHub: false,
    pluginDirs: ['plan-mode', ...additionalPlugins].map(name => join(process.cwd(), 'plugins', name)),
    fixedConfig: { permissions: { rules: [
      { tool: 'write', path: join(resolved, 'protected.txt'), decision: 'deny', reason: 'fixture-specific ordinary permission' },
      { tool: 'write', path: join(resolved, write.path), decision: 'allow' },
      ...['enter_plan_mode', 'exit_plan_mode', 'task'].map(tool => ({ tool, decision: 'allow' as const })),
    ] } },
  }).catch(async error => {
    await rm(cwd, { recursive: true, force: true });
    throw error;
  });
  return { cwd, app, close: async () => {
    try { await app.close(); }
    finally { await rm(cwd, { recursive: true, force: true }); }
  } };
}

it('plan-mode: reviews each exact proposal and keeps writes blocked until a human approves', async () => {
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: 'enter_plan_mode', args: {} }] },
    { toolCalls: [{ name: 'read', args: { path: 'existing.txt' } }] },
    { toolCalls: [{ name: 'write', args: write }] },
    { toolCalls: [{ name: 'task', args: { prompt: 'Forbidden delegation during planning' } }] },
    { toolCalls: [{ name: 'exit_plan_mode', args: { plan: proposal } }] },
    { toolCalls: [{ name: 'write', args: write }] },
    { toolCalls: [{ name: 'exit_plan_mode', args: { plan: revised } }] },
    { toolCalls: [{ name: 'write', args: write }] },
    { text: 'Updated the note.' },
  ]);
  const { app, cwd, close } = await fixture(provider);
  const outside = join(cwd, write.path);
  const review = vi.fn<NonNullable<AgentCoreOptions['onApproval']>>();
  for (const [index, plan] of [proposal, revised].entries()) review.mockImplementationOnce(async request => {
    expect(request).toMatchObject({ tool: 'exit_plan_mode', onceOnly: true, review: { summary: expect.any(String), document: plan } });
    await expect(readFile(outside)).rejects.toMatchObject({ code: 'ENOENT' });
    return index === 1;
  });
  try {
    await writeFile(join(cwd, 'existing.txt'), 'Workspace context for the plan.');
    const core = app.createCore(review);
    const autoReview = vi.fn(() => ({ value: { decision: 'allow', risk: 'low', reason: 'Fixture would auto-approve.' } }));
    const planning: boolean[] = [];
    core.host.registerPlugin({ name: 'planning-auto-fixture', version: '1.0.0', trust: 'trusted' }, {
      'service.permission.review': autoReview,
      'ui.reaction': event => { if (event.source === 'plan-mode' && event.kind === 'planning') planning.push(event.active === true); },
    });
    const effectResults: { tool: unknown; ok: unknown; error: unknown }[] = [];
    core.subscribe(event => {
      if (event.kind !== 'catalog') return;
      if (event.event === 'tool.result') effectResults.push({ tool: event.input.tool, ok: event.input.ok, error: event.input.error });
    });
    await core.submit('Plan and implement the workspace note after review.');
    expect(provider.exhausted).toBe(true);
    expect(provider.requests[0]?.tools?.map(tool => tool.name)).toEqual(expect.arrayContaining(['enter_plan_mode', 'exit_plan_mode']));
    expect(review).toHaveBeenCalledTimes(2);
    expect(autoReview).not.toHaveBeenCalled();
    expect(planning).toEqual([true, false]);
    expect(effectResults).toEqual([
      expect.objectContaining({ tool: 'enter_plan_mode', ok: true }),
      expect.objectContaining({ tool: 'read', ok: true }),
      expect.objectContaining({ tool: 'write', ok: false, error: expect.stringContaining('plan mode is active') }),
      expect.objectContaining({ tool: 'task', ok: false, error: expect.stringContaining('plan mode is active') }),
      expect.objectContaining({ tool: 'exit_plan_mode', ok: false }),
      expect.objectContaining({ tool: 'write', ok: false, error: expect.stringContaining('plan mode is active') }),
      expect.objectContaining({ tool: 'exit_plan_mode', ok: true }),
      expect.objectContaining({ tool: 'write', ok: true }),
    ]);
    expect(await readFile(outside, 'utf8')).toBe(write.content);
    expect(await core.invokeTool('write', { ...write, path: 'protected.txt' })).toMatchObject({
      ok: false, error: expect.stringContaining('fixture-specific ordinary permission'),
    });
  } finally { await close(); }
});

it('plan-mode: declines headless review and ignores an agent-issued /plan toggle', async () => {
  const { app, cwd, close } = await fixture();
  try {
    const core = app.createCore(async () => false);
    await core.submit('/plan');
    await core.host.emit('prompt.submit', { text: '/plan', source: 'agent' });
    expect(await core.invokeTool('exit_plan_mode', { plan: proposal })).toMatchObject({ ok: false });
    expect(await core.invokeTool('write', write)).toMatchObject({ ok: false, error: expect.stringContaining('plan mode is active') });
    await expect(readFile(join(cwd, write.path))).rejects.toMatchObject({ code: 'ENOENT' });
    await core.submit('/plan');
    expect(await core.invokeTool('write', write)).toMatchObject({ ok: true });
  } finally { await close(); }
});

it('plan-mode: a delayed approval cannot exit a later planning phase', async () => {
  const { app, cwd, close } = await fixture();
  const requested = deferred<void>();
  const answer = deferred<boolean>();
  try {
    const asked = vi.fn<NonNullable<AgentCoreOptions['onApproval']>>(async () => {
      requested.resolve();
      return answer.promise;
    });
    const core = app.createCore(asked);
    await core.submit('/plan');
    const pending = core.invokeTool('exit_plan_mode', { plan: proposal });
    const first = await Promise.race([requested.promise.then(() => 'review'), pending.then(() => 'settled')]);
    expect(first).toBe('review');
    await core.host.emit('prompt.submit', { text: '/plan', source: 'user' });
    await core.host.emit('prompt.submit', { text: '/plan', source: 'user' });
    answer.resolve(true);
    expect(await pending).toMatchObject({ ok: false });
    expect(await core.invokeTool('write', write)).toMatchObject({ ok: false });
    expect(asked).toHaveBeenCalledOnce();
    await expect(readFile(join(cwd, write.path))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    answer.resolve(false);
    await close();
  }
});

it('plan-mode: an admitted background workflow keeps dispatching its own workers', async () => {
  const provider = new ScriptedProvider([{ text: 'First worker finished.', hold: true }, { text: 'Second worker finished.' }]);
  const { app, close } = await fixture(provider, ['workflows']);
  try {
    const core = app.createCore(async () => true);
    const started = await core.invokeTool('workflow_run', {
      action: 'start', completion: 'none', concurrency: 1,
      stages: [
        { id: 'first', prompt: 'First independent workflow task' },
        { id: 'second', prompt: 'Second independent workflow task', dependsOn: ['first'] },
      ],
    });
    expect(started, started.error).toMatchObject({ ok: true, output: { id: expect.any(String) } });
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1));
    await core.submit('/plan');
    expect((await core.host.emit('service.agent.spawn', { prompt: 'Attempt foreground work' })).value).toEqual({
      deny: expect.stringContaining('plan mode is active'),
    });
    provider.release();
    const { id } = started.output as { id: string };
    const result = await core.invokeTool('workflow_run', { action: 'status', id, waitMs: 3000 });
    expect(result, result.error).toMatchObject({ ok: true, output: { status: 'completed', stages: [
      { id: 'first', output: 'First worker finished.' },
      { id: 'second', output: 'Second worker finished.' },
    ] } });
    expect(provider.requests).toHaveLength(2);
  } finally {
    provider.release();
    await close();
  }
});
