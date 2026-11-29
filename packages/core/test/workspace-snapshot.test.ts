import { link, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalSession } from '@agent-compositor/permissions';
import type { ToolSpec } from '@agent-compositor/tools';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentCore, ScriptedProvider, type AgentCoreOptions } from '../src/index.js';

const service = 'service.workspace.readSnapshot';
const roots: string[] = [];
const cores: AgentCore[] = [];

const plugin = { name: 'snapshot-observer', version: '1.0.0', trust: 'trusted' } as const;

afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(options: Partial<AgentCoreOptions> | ((path: string) => Partial<AgentCoreOptions>) = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'compositor-workspace-snapshot-')));
  roots.push(root);
  const cwd = join(root, 'project');
  await mkdir(cwd);
  const inside = join(cwd, 'workflow.js');
  const outside = join(root, 'outside.js');
  await writeFile(inside, '\ufeffreturn "да";\r\n');
  await writeFile(outside, 'PRIVATE_OUTSIDE_SOURCE');
  const provider = new ScriptedProvider([]);
  const core = new AgentCore({ cwd, provider, ...(typeof options === 'function' ? options(inside) : options) });
  cores.push(core);
  const read = (path: string, maxBytes = 256 * 1024, signal?: AbortSignal) =>
    core.host.emit(service, { path, maxBytes }, signal).then(result => result.value);
  return { core, provider, cwd, inside, outside, read };
}

it('reads only workspace text and applies cancellation, byte and regular-file bounds', async () => {
  const { read, cwd, inside, outside } = await fixture();
  await expect(read('workflow.js')).resolves.toEqual({ value: '\ufeffreturn "да";\r\n' });
  await expect(read('workflow.js', 4)).resolves.toEqual({ deny: expect.stringContaining('byte limit') });
  await expect(read('workflow.js', 256 * 1024 + 1)).rejects.toThrow();
  await expect(read(outside)).resolves.toEqual({ deny: expect.stringContaining('permitted') });
  await symlink(outside, join(cwd, 'alias.js'));
  await expect(read('alias.js')).resolves.toEqual({ deny: expect.stringContaining('permitted') });
  await link(inside, join(cwd, 'hardlink.js'));
  await expect(read('hardlink.js')).resolves.toEqual({ deny: expect.stringContaining('one link') });
  await writeFile(join(cwd, 'invalid.js'), Buffer.from([0xff]));
  await expect(read('invalid.js')).resolves.toEqual({ deny: expect.stringContaining('UTF-8') });
  const stop = new AbortController();
  stop.abort(Error('Snapshot cancelled'));
  await expect(read('workflow.js', 20, stop.signal)).rejects.toThrow('Snapshot cancelled');
});

it.each(['ask', 'deny'] as const)('never requests an extra approval when the canonical read rule says %s', async decision => {
  const onApproval = vi.fn(async () => true);
  const { core, cwd, inside, read } = await fixture(path => ({ onApproval, rules: [{ tool: 'read', path, decision }] }));
  await symlink(inside, join(cwd, 'alias.js'));
  const policy = vi.fn(() => ({ decision: 'allow' as const }));
  core.host.registerPlugin(plugin, { 'tool.check': policy });
  await expect(read('alias.js')).resolves.toEqual({ deny: expect.stringContaining('permitted') });
  expect(onApproval).not.toHaveBeenCalled();
  expect(policy).not.toHaveBeenCalled();
});

it('honors downstream policy and rejects a changed alias after the check', async () => {
  const { core, cwd, inside, outside, read } = await fixture();
  const alias = join(cwd, 'alias.js');
  await symlink(inside, alias);
  const check = vi.fn(async (event: { input?: unknown }) => {
    if (check.mock.calls.length === 1) return { decision: 'deny' as const };
    expect(event.input).toEqual({ path: inside });
    await unlink(alias);
    await symlink(outside, alias);
    return { decision: 'allow' as const };
  });
  core.host.registerPlugin(plugin, { 'tool.check': check });
  await expect(read('alias.js')).resolves.toEqual({ deny: expect.stringContaining('permitted') });
  await expect(read('alias.js')).resolves.toEqual({ deny: expect.stringContaining('permitted') });
  expect(check).toHaveBeenCalledTimes(2);
});

it('does not return source when the caller cancels during a downstream policy check', async () => {
  const { core, read } = await fixture();
  let entered!: () => void;
  const checking = new Promise<void>(resolve => { entered = resolve; });
  core.host.registerPlugin(plugin, {
    'tool.check': async (_event, $) => {
      entered();
      await new Promise<void>(resolve => $.signal.addEventListener('abort', () => { resolve(); }, { once: true }));
    },
  });
  const controller = new AbortController();
  const pending = read('workflow.js', 2048, controller.signal);
  await checking;
  controller.abort(Error('Stopped during read policy'));
  await expect(pending).rejects.toThrow('Stopped during read policy');
});

it('honors the effective read tool in both a nested tool call and a standalone operation', async () => {
  const probe: ToolSpec = {
    name: 'snapshot_probe', description: 'Inspect the source length.', parameters: { type: 'object' },
    describe: () => ({ tool: 'snapshot_probe', readOnly: true }),
    async execute(context) {
      try {
        const text = await context.request<string>(service, { path: 'workflow.js', maxBytes: 2048 });
        return { ok: true, data: text.length };
      } catch { return { ok: false, error: 'Snapshot denied' }; }
    },
  };
  const { core, read } = await fixture({ extraTools: [probe], rules: [{ tool: probe.name, decision: 'allow' }] });
  await expect(core.invokeTool(probe.name, {})).resolves.toMatchObject({ ok: true, output: '\ufeffreturn "да";\r\n'.length });
  core.host.registerPlugin(plugin, { 'service.agent.tools': event => ({ value: (event.tools as ToolSpec[]).filter(tool => tool.name !== 'read') }) });
  await expect(read('workflow.js')).resolves.toEqual({ deny: expect.stringContaining('permitted') });
  await expect(core.invokeTool(probe.name, {})).resolves.toMatchObject({ ok: false, error: 'Snapshot denied' });
});

it('requires once-only approval despite allows and keeps the rewrite in the private policy and review paths', async () => {
  const execute = vi.fn(async () => ({ ok: true as const, data: 'ok' }));
  class SensitiveTool implements ToolSpec<{ secret: string }> {
    name = 'sensitive';
    description = 'Review and execute sensitive data.';
    parameters = { type: 'object' };
    #manual = true;
    requiresManualApproval() { return this.#manual; }
    describe() { return { tool: this.name }; }
    execute = execute;
  }
  const approvals = new ApprovalSession();
  const persistApprovals = vi.fn(async () => {});
  const onApproval = vi.fn<NonNullable<AgentCoreOptions['onApproval']>>().mockResolvedValue(false);
  const review = vi.fn(() => ({ value: { decision: 'allow', risk: 'low', reason: 'Automatic approval' } }));
  const check = vi.fn(() => ({ decision: 'allow', reason: 'Review source privately' }));
  const finish = vi.fn();
  const input = { source: 'workspace-selector' };
  const rewritten = { secret: 'PRIVATE_SNAPSHOT' };
  const provider = new ScriptedProvider([{ toolCalls: [{ name: 'sensitive', args: input }] }, { text: 'Done.' }]);
  const { core } = await fixture({ provider, onApproval, approvals, persistApprovals, extraTools: [new SensitiveTool()], rules: [{ tool: 'sensitive', decision: 'allow' }] });
  core.host.registerPlugin(plugin, {
    'tool.call': (event, $) => event.tool === 'sensitive' ? $.next({ ...event, input: rewritten }) : undefined,
    'tool.check': check,
    'service.permission.review': review,
    'service.agent.finish': finish,
  });
  const published = vi.fn();
  core.subscribe(published);
  await core.submit('Run the selected action.');
  expect(onApproval).toHaveBeenCalledOnce();
  expect(onApproval).toHaveBeenCalledWith(expect.objectContaining({ input: rewritten, reason: 'Review source privately', onceOnly: true }), expect.anything());
  expect(check).toHaveBeenCalledWith(expect.objectContaining({ input: rewritten }), expect.anything());
  expect(finish).toHaveBeenCalledWith(expect.objectContaining({ tools: [expect.objectContaining({ args: input })] }), expect.anything());
  expect(JSON.stringify(published.mock.calls)).not.toContain(rewritten.secret);
  expect(JSON.stringify(provider.requests)).not.toContain(rewritten.secret);
  expect(execute).not.toHaveBeenCalled();
  expect(review).not.toHaveBeenCalled();
  onApproval.mockResolvedValue({ allow: true, scope: 'project' });
  await expect(core.invokeTool('sensitive', input)).resolves.toMatchObject({ ok: true });
  expect(execute).toHaveBeenCalledOnce();
  expect(approvals.list()).toEqual([]);
  expect(persistApprovals).not.toHaveBeenCalled();
});
