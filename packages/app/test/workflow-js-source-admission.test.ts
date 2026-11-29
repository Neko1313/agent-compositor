import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ScriptedProvider, type AgentCoreOptions } from '@agent-compositor/core';
import { expect, it, vi } from 'vitest';
import { saveWorkflowJavaScriptTemplate } from '../../../plugins/workflows/saved.js';
import { ApprovalDialog } from '../src/approval.js';
import { buildAppWithPlugins } from './plugin-fixture.js';

const start = { action: 'start', language: 'javascript', completion: 'none' };
type Approval = NonNullable<AgentCoreOptions['onApproval']>;

async function fixture<T>(run: (value: {
  app: Awaited<ReturnType<typeof buildAppWithPlugins>>;
  cwd: string;
  external: string;
}) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-js-source-admission-'));
  const external = await mkdtemp(join(tmpdir(), 'compositor-js-source-external-'));
  try {
    const app = await buildAppWithPlugins({
      cwd, env: { HOME: cwd, AGENT_HOME: join(cwd, 'state') },
      provider: new ScriptedProvider([]), agentHub: false,
      pluginDirs: [join(process.cwd(), 'plugins', 'workflows')],
      fixedConfig: { permissions: { rules: [
        { tool: 'workflow_run', decision: 'allow' },
        { tool: 'workflow', decision: 'allow' },
        { tool: 'read', decision: 'allow', path: join(cwd, 'readable.js') },
        { tool: 'read', decision: 'deny', path: join(cwd, 'blocked.js') },
        { tool: 'read', decision: 'ask', path: join(cwd, 'review-required.js') },
      ] } },
    });
    try { return await run({ app, cwd, external }); }
    finally { await app.close(); }
  } finally {
    await Promise.all([cwd, external].map(path => rm(path, { recursive: true, force: true })));
  }
}

async function result(core: ReturnType<Awaited<ReturnType<typeof buildAppWithPlugins>>['createCore']>, output: unknown) {
  const { id } = output as { id: string };
  const status = await core.invokeTool('workflow_run', { action: 'status', id, waitMs: 2_000 });
  expect(status, status.error).toMatchObject({ ok: true, output: { id, status: 'completed', kind: 'javascript' } });
  expect(status.output).not.toHaveProperty('program');
  return (status.output as { javascript: { output: unknown } }).javascript.output;
}

it('discovers and reviews active data-only workflows from native and Claude packages', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-plugin-workflows-'));
  const plugins = join(cwd, '.agent-compositor', 'plugins');
  const native = join(plugins, 'native-kit'), claude = join(plugins, 'claude-kit');
  const source = `export const meta = { name:'Review_v2', title:'Native review', description:'Review the fixture' };
    return { value: args, origin: 'PRIVATE_ACTIVATED_SOURCE' };`;
  const nativeFile = join(native, 'templates', 'review.js');
  const workerSource = "export const meta = { name:'Confirm', description:'Confirm a result' }; return await agent('Confirm the fixture');";
  const provider = new ScriptedProvider([{ text: 'claude extra file' }]);
  let app: Awaited<ReturnType<typeof buildAppWithPlugins>> | undefined;
  try {
    await Promise.all([
      mkdir(join(native, 'templates'), { recursive: true }),
      mkdir(join(claude, 'workflows'), { recursive: true }),
      mkdir(join(claude, 'extras'), { recursive: true }),
      mkdir(join(claude, '.claude-plugin'), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(native, 'plugin.json'), JSON.stringify({ name: 'native-kit', version: '1.0.0',
        workflows: ['templates', './collect.js'] })),
      writeFile(join(claude, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'claude-kit', version: '1.0.0',
        workflows: ['./workflows/review.js', 'extras', './extras/check.js', 'verify.js'] })),
      writeFile(join(native, 'collect.js'), "return 'native extra';"),
      writeFile(nativeFile, source),
      writeFile(join(claude, 'workflows', 'review.js'), "return 'claude child';"),
      writeFile(join(claude, 'extras', 'check.js'), "return 'claude extra directory';"),
      writeFile(join(claude, 'verify.js'), workerSource),
    ]);
    app = await buildAppWithPlugins({ cwd, env: { HOME: cwd, AGENT_HOME: join(cwd, 'state') },
      provider, agentHub: false, pluginDirs: [join(process.cwd(), 'plugins', 'workflows')],
    });
    expect(app.pluginErrors).toEqual([]);
    const requests: unknown[] = [];
    const core = app.createCore(async request => { requests.push(request.input); return true; });
    const list = () => core.invokeTool('workflow_run', { action: 'templates', scope: 'plugin' });
    const claudeTemplates = [
      { name: 'claude-kit:Confirm', scope: 'plugin', title: 'Confirm', description: 'Confirm a result' },
      { name: 'claude-kit:check', scope: 'plugin' },
      { name: 'claude-kit:review', scope: 'plugin' },
    ];
    expect((await list()).output).toEqual({ templates: [
      ...claudeTemplates,
      { name: 'native-kit:Review_v2', scope: 'plugin', title: 'Native review', description: 'Review the fixture' },
      { name: 'native-kit:collect', scope: 'plugin' },
    ] });
    expect(requests).toEqual([]);
    await writeFile(nativeFile, "return 'modified on disk';");
    const launched = await core.invokeTool('workflow_run', { ...start, scope: 'plugin', name: 'native-kit:review', args: 9 });
    expect(launched, launched.error).toMatchObject({ ok: true });
    expect(requests[0]).toMatchObject({ sourceName: 'native-kit:review', sourceKind: 'named', code: source });
    expect(await result(core, launched.output)).toEqual({ value: 9, origin: 'PRIVATE_ACTIVATED_SOURCE' });
    const canonical = await core.invokeTool('workflow_run', { ...start, name: 'native-kit:Review_v2', args: 10 });
    expect(canonical, canonical.error).toMatchObject({ ok: true });
    expect(requests[1]).toMatchObject({ sourceName: 'native-kit:Review_v2', code: source });
    expect(await result(core, canonical.output)).toEqual({ value: 10, origin: 'PRIVATE_ACTIVATED_SOURCE' });
    const alias = { name: 'claude-kit:verify' };
    const declared = { name: 'claude-kit:Confirm', scope: 'plugin' };
    expect((await core.invokeTool('workflow_run', { ...start, code: 'return 1;', dependencies: [alias, declared] })).ok).toBe(false);
    expect(requests).toHaveLength(2);
    const composed = await core.invokeTool('workflow_run', { ...start, code: "return await workflow('claude-kit:verify');",
      dependencies: [alias],
    });
    expect(composed, composed.error).toMatchObject({ ok: true });
    expect(await result(core, composed.output)).toBe('claude extra file');
    expect(requests[2]).toMatchObject({ dependencies: [{ ...alias, canonicalName: declared.name, code: workerSource }] });
    const revised = await core.invokeTool('workflow_run', { ...start, code: "return await workflow('claude-kit:Confirm');",
      dependencies: [declared], resumeFromRunId: (composed.output as { id: string }).id,
    });
    expect(revised, revised.error).toMatchObject({ ok: true });
    const final = await core.invokeTool('workflow_run', { action: 'status', id: (revised.output as { id: string }).id, waitMs: 2000 });
    expect(final.output).toMatchObject({ status: 'completed', tokensCharged: 0,
      javascript: { output: 'claude extra file', replayed: 1, inherited: 1, ran: 0 } });
    expect(provider.requests).toHaveLength(1);
    expect((await core.invokeTool('extension_control', { action: 'disable', name: 'native-kit', scope: 'project' })).ok).toBe(true);
    expect(await app.reloadPlugins(core)).not.toMatch(/error|failed/i);
    expect((await list()).output).toEqual({ templates: claudeTemplates });
    const reviewed = requests.length;
    expect((await core.invokeTool('workflow_run', { ...start, name: 'native-kit:review' })).ok).toBe(false);
    expect(requests).toHaveLength(reviewed);
  } finally {
    await app?.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('discovers scoped template metadata without revealing source or skipping launch review', () => fixture(async ({ app, external }) => {
  const source = `export const meta = {name: 'read-review', title: 'Read review', description: 'Review selected files',
    whenToUse: 'Check the current changes'};
    return 'PRIVATE_PROJECT_BODY';`;
  const named = await saveWorkflowJavaScriptTemplate(app.storage.paths, 'project', 'review', source);
  await saveWorkflowJavaScriptTemplate(app.storage.paths, 'project', 'bad', 'const = 1;');
  await saveWorkflowJavaScriptTemplate(app.storage.paths, 'user', 'review', 'return "user";');
  const outside = join(external, 'private.js');
  await writeFile(outside, "export const meta = {name:'Outside', description:'PRIVATE_LINK'}; return 1;");
  await symlink(outside, join(dirname(named), 'linked.js'));
  const approve = vi.fn<Approval>(async () => true);
  const core = app.createCore(approve);
  const query = (fields: Record<string, unknown> = {}) => core.invokeTool('workflow_run', { action: 'templates', ...fields });
  expect(await query({ limit: 1 })).toMatchObject({ ok: true, output: { templates: [], nextOffset: 1 } });
  expect(await query({ limit: 1, offset: 1 })).toMatchObject({ ok: true, output: { templates: [{
    name: 'review', scope: 'project', title: 'Read review', description: 'Review selected files', whenToUse: 'Check the current changes',
  }], nextOffset: 2 } });
  const user = await query({ scope: 'user' });
  expect(user.output).toEqual({ templates: [{ name: 'review', scope: 'user' }] });
  const all = await query();
  expect((all.output as { templates: unknown[] }).templates).toHaveLength(2);
  expect(JSON.stringify(all.output)).not.toMatch(/PRIVATE_|linked|read-review/);
  expect(await query({ limit: 51 })).toMatchObject({ ok: false });
  expect(await query({ code: 'return 42;' })).toMatchObject({ ok: false });
  expect(approve).not.toHaveBeenCalled();
  const admitted = await core.invokeTool('workflow_run', { ...start, name: 'review', scope: 'user' });
  expect(admitted, admitted.error).toMatchObject({ ok: true });
  expect(approve).toHaveBeenCalledOnce();
  expect(await result(core, admitted.output)).toBe('user');
}));

it('starts exact named source after manual review even when the project file changes', () => fixture(async ({ app }) => {
  const before = 'return {origin:"project before", data:args};';
  const after = 'return {origin:"project after", data:args};';
  const other = 'return {origin:"user", data:args};';
  const path = await saveWorkflowJavaScriptTemplate(app.storage.paths, 'project', 'same', before);
  await saveWorkflowJavaScriptTemplate(app.storage.paths, 'user', 'same', other);
  await app.storage.configure('workflows.json', {maxTokensTotal: 40_000});
  const seen: unknown[] = [];
  const approve: Approval = async request => {
    expect(request.onceOnly).toBe(true);
    const dialog = new ApprovalDialog(request);
    expect(dialog.rows(90).map(row => row.text).join('\n')).not.toMatch(/allow for session|allow for project/);
    expect(dialog.handle({ kind: 'text', text: 'a' })).toBeUndefined();
    seen.push(request.input);
    if (seen.length === 1) return false;
    if (seen.length === 2) {
      await writeFile(path, after);
      await app.storage.configure('workflows.json', {maxTokensTotal: 50_000});
    }
    return true;
  };
  const core = app.createCore(approve);
  const publicEvents: unknown[] = [];
  core.subscribe(event => { if (event.kind === 'catalog') publicEvents.push(event); });
  const reviewer = vi.fn(() => ({ value: { decision: 'allow', risk: 'low', reason: 'Fixture' } }));
  core.host.registerPlugin({ name: 'approval-review-fixture', version: '1.0.0', trust: 'trusted' }, {
    'service.permission.review': reviewer,
  });
  const input = { ...start, name: 'same', args: [1, { collect: true }] };
  expect((await core.invokeTool('workflow_run', { ...input, code: 'return "ambiguous source";' })).ok).toBe(false);
  expect(seen).toEqual([]);
  expect((await core.invokeTool('workflow_run', input)).ok).toBe(false);
  expect(await core.invokeTool('workflow_run', { action: 'list' })).toMatchObject({ ok: true, output: [] });
  expect(JSON.stringify(publicEvents)).not.toContain('project before');

  const admitted = await core.invokeTool('workflow_run', input);
  expect(admitted, admitted.error).toMatchObject({ ok: true, output: { title: 'same', maxTokensTotal: 40_000 } });
  expect(seen.slice(0, 2)).toEqual([1, 2].map(() => ({ ...start, code: before, title: 'same', sourceKind: 'named', args: input.args, maxTokensTotal: 40_000 })));
  expect(admitted.output).not.toHaveProperty('program');
  expect(await result(core, admitted.output)).toEqual({ origin: 'project before', data: input.args });
  const fresh = await core.invokeTool('workflow_run', input);
  expect(fresh.output).toMatchObject({maxTokensTotal: 50_000});
  expect(await result(core, fresh.output)).toEqual({ origin: 'project after', data: input.args });
  const user = await core.invokeTool('workflow_run', { ...input, scope: 'user', maxTokensTotal: 75_000 });
  expect(user.output).toMatchObject({maxTokensTotal: 75_000});
  expect(await result(core, user.output)).toEqual({ origin: 'user', data: input.args });
  expect(reviewer).not.toHaveBeenCalled();
}));

it('snapshots an already-permitted script path and makes out-of-scope or denied reads fail closed', () => fixture(async ({ app, cwd, external }) => {
  const initial = 'return {approved:args};';
  const readable = join(cwd, 'readable.js');
  const outside = join(external, 'actual.js');
  await Promise.all([readable, join(cwd, 'blocked.js'), join(cwd, 'review-required.js'), outside]
    .map(path => writeFile(path, initial)));
  await symlink(outside, join(cwd, 'link.js'));
  const approve = vi.fn<Approval>(async () => {
    await writeFile(readable, 'return {substituted:true};');
    return true;
  });
  const core = app.createCore(approve);
  for (const scriptPath of ['blocked.js', 'review-required.js', 'link.js', outside]) {
    expect(await core.invokeTool('workflow_run', { ...start, scriptPath })).toMatchObject({
      ok: false, error: expect.stringContaining('current read permissions'),
    });
  }
  expect(approve).not.toHaveBeenCalled();
  const admitted = await core.invokeTool('workflow_run', { ...start, scriptPath: 'readable.js', args: 'fixture' });
  expect(admitted, admitted.error).toMatchObject({ ok: true });
  expect(approve).toHaveBeenCalledOnce();
  expect(approve.mock.calls[0][0].input).toMatchObject({ code: initial, sourceKind: 'file', args: 'fixture' });
  expect(await result(core, admitted.output)).toEqual({ approved: 'fixture' });
}));

it.each(['workflow', 'workflow_run'] as const)('reviews and runs the exact dependency snapshot through %s', tool => fixture(async ({ app, cwd }) => {
  const namedCode = 'return {source:"named before", input:args};';
  const fileCode = '/* ' + 'x'.repeat(12_000) + ' DEPENDENCY_END */\nreturn {source:"file before", input:args};';
  const file = join(cwd, 'readable.js');
  const named = await saveWorkflowJavaScriptTemplate(app.storage.paths, 'project', 'review-child', namedCode);
  await writeFile(file, fileCode);
  const input = {
    ...(tool === 'workflow_run' ? { action: 'start', completion: 'none' } : {}),
    language: 'javascript',
    args: { area: 'fixtures' },
    code: 'return [await workflow("review-child", args), await workflow({scriptPath:"readable.js"}, args)];',
    dependencies: [{ name: 'review-child', scope: 'project' }, { scriptPath: 'readable.js' }],
  };
  const approve = vi.fn<Approval>(async request => {
    expect(request.onceOnly).toBe(true);
    expect(request.input).toMatchObject({ code: input.code, args: input.args, dependencies: [
      { name: 'review-child', scope: 'project', code: namedCode }, { scriptPath: 'readable.js', code: fileCode },
    ] });
    const review = new ApprovalDialog(request);
    expect(review.rows(80).map(row => row.text).join('')).toContain('DEPENDENCY_END');
    expect(review.handle({ kind: 'text', text: 'a' })).toBeUndefined();
    await Promise.all([named, file].map(path => writeFile(path, 'return "replacement";')));
    return true;
  });
  const core = app.createCore(approve);
  const malformed = [
    { ...input, dependencies: [{ name: 'review-child', code: 'return "model source";' }] },
    { ...input, dependencies: [{ name: 'review-child' }, { name: 'review-child', scope: 'project' }] },
    { ...input, dependencies: [{ scriptPath: 'blocked.js' }] },
  ];
  for (const candidate of malformed) expect((await core.invokeTool(tool, candidate)).ok).toBe(false);
  expect(approve).not.toHaveBeenCalled();
  const launched = await core.invokeTool(tool, input);
  expect(launched.ok, launched.error).toBe(true);
  expect(approve).toHaveBeenCalledOnce();
  const output = tool === 'workflow_run' ? await result(core, launched.output) : (launched.output as { output: unknown }).output;
  expect(output).toEqual([{ source: 'named before', input: input.args }, { source: 'file before', input: input.args }]);
}));

it.each(['name', 'scriptPath'] as const)('runs a foreground workflow from %s using the approved snapshot', selector => fixture(async ({app, cwd}) => {
  const before = '/* PRIVATE_REVIEW_SOURCE */ return {value: args, current: true};';
  const after = 'return {value: args, current: false};';
  const name = 'foreground-review';
  const file = selector === 'name' ? await saveWorkflowJavaScriptTemplate(app.storage.paths, 'project', name, before)
    : join(cwd, 'readable.js');
  if (selector === 'scriptPath') await writeFile(file, before);
  const input = {language: 'javascript', args: ['fixture'],
    ...(selector === 'name' ? {name, scope: 'project'} : {scriptPath: 'readable.js'})};
  const approve = vi.fn<Approval>(async request => {
    expect(request.onceOnly).toBe(true);
    expect(request.input).toMatchObject({...input, code: before});
    const dialog = new ApprovalDialog(request);
    expect(dialog.rows(100).map(row => row.text).join('')).toContain('PRIVATE_REVIEW_SOURCE');
    await writeFile(file, after);
    return true;
  });
  const core = app.createCore(approve);
  const calls: unknown[] = [];
  core.subscribe(event => { if (event.kind === 'catalog' && event.event === 'tool.call') calls.push(event.input); });
  expect((await core.invokeTool('workflow', {...input, code: after})).ok).toBe(false);
  expect(approve).not.toHaveBeenCalled();
  expect(await core.invokeTool('workflow', input)).toMatchObject({ok: true, output: {output: {value: input.args, current: true}}});
  expect(approve).toHaveBeenCalledOnce();
  expect(JSON.stringify(calls)).not.toContain('PRIVATE_REVIEW_SOURCE');
}));

it('rejects a foreground file read outside the permitted workspace before source approval', () => fixture(async ({app, cwd}) => {
  await writeFile(join(cwd, 'blocked.js'), 'return "unapproved";');
  const approve = vi.fn<Approval>(async () => true);
  const core = app.createCore(approve);
  expect(await core.invokeTool('workflow', {language: 'javascript', scriptPath: 'blocked.js'})).toMatchObject({
    ok: false, error: expect.stringContaining('current read permissions'),
  });
  expect(approve).not.toHaveBeenCalled();
}));

it('runs the explicit foreground command, retaining the submitted command and approved result', () => fixture(async ({app}) => {
  const source = 'return {reviewed: args};';
  const file = await saveWorkflowJavaScriptTemplate(app.storage.paths, 'project', 'foreground-test', source);
  const command = '/workflow-foreground --scope project foreground-test [1, "item"]';
  const approve = vi.fn<Approval>(async request => {
    expect(request.onceOnly).toBe(true);
    expect(request.input).toMatchObject({name: 'foreground-test', scope: 'project', args: [1, 'item'], code: source});
    await writeFile(file, 'return "replacement";');
    return true;
  });
  const core = app.createCore(approve);
  const deltas: string[] = [];
  core.subscribe(event => { if (event.kind === 'text') deltas.push(event.delta); });
  await core.submit(command);
  expect(approve).toHaveBeenCalledOnce();
  expect(core.failure).toBeUndefined();
  expect(core.getMessages().find(message => message.role === 'user')?.userRequest).toBe(command);
  expect(core.getMessages().at(-1)).toMatchObject({role: 'assistant', content: '{"reviewed":[1,"item"]}'});
  expect(deltas).toEqual(['{"reviewed":[1,"item"]}']);
}));

it('drops malformed foreground command arguments and stops when source approval is denied', () => fixture(async ({app}) => {
  await saveWorkflowJavaScriptTemplate(app.storage.paths, 'project', 'foreground-test', 'return "must not run";');
  const approve = vi.fn<Approval>(async () => false);
  const core = app.createCore(approve);
  await core.submit('/workflow-foreground foreground-test {broken');
  expect(approve).not.toHaveBeenCalled();
  await core.submit('/workflow-foreground foreground-test');
  expect(approve).toHaveBeenCalledOnce();
  expect(core.failure).toContain('denied');
  expect(core.getMessages().filter(message => message.role === 'assistant').every(message => !message.content)).toBe(true);
}));

it('limits new JavaScript runs to named sources and dependencies when configured', () => fixture(async ({app, cwd}) => {
  await app.storage.configure('workflows.json', {namedJavaScriptOnly: true});
  const code = 'return args;';
  await writeFile(join(cwd, 'readable.js'), code);
  await saveWorkflowJavaScriptTemplate(app.storage.paths, 'project', 'named-review', code);
  await saveWorkflowJavaScriptTemplate(app.storage.paths, 'user', 'named-child', 'return 1;');
  const approve = vi.fn<Approval>(async () => true);
  const core = app.createCore(approve);
  for (const [tool, root] of [
    ['workflow', {language: 'javascript'}],
    ['workflow_run', start],
  ] as const) {
    for (const selector of [{code}, {scriptPath: 'readable.js'}, {name: 'named-review', code}]) {
      expect(await core.invokeTool(tool, {...root, ...selector})).toMatchObject({
        ok: false, error: expect.stringContaining('by saved name only'),
      });
    }
    expect(await core.invokeTool(tool, {...root, name: 'named-review', dependencies: [{scriptPath: 'readable.js'}]}))
      .toMatchObject({ok: false, error: expect.stringContaining('dependencies by saved name only')});
  }
  expect(await core.invokeTool('workflow_run', {...start, name: 'named-review',
    resumeFromRunId: 'aaaaaaaa-1111-4222-8333-aaaaaaaaaaaa'}))
    .toMatchObject({ok: false, error: expect.stringContaining('by saved name only')});
  expect(approve).not.toHaveBeenCalled();

  await core.submit('/workflow-foreground --scope project named-review {"value":1}');
  expect(core.getMessages().at(-1)).toMatchObject({role: 'assistant', content: '{"value":1}'});
  const admitted = await core.invokeTool('workflow_run', {...start, name: 'named-review', scope: 'project',
    args: {value: 2}, dependencies: [{name: 'named-child', scope: 'user'}]});
  expect(await result(core, admitted.output)).toEqual({value: 2});
  expect(approve).toHaveBeenCalledTimes(2);
}));

it('rejects an overlarge set of dependency sources before showing approval', () => fixture(async ({ app }) => {
  const code = '/* ' + 'x'.repeat(45_000) + ' */\nreturn 1;';
  for (const name of ['large-one', 'large-two', 'large-three']) {
    await saveWorkflowJavaScriptTemplate(app.storage.paths, 'project', name, code);
  }
  const approve = vi.fn<Approval>(async () => true);
  const core = app.createCore(approve);
  const output = await core.invokeTool('workflow_run', {
    ...start, code: 'return 1;', dependencies: ['large-one', 'large-two', 'large-three'].map(name => ({ name })),
  });
  expect(output).toMatchObject({ ok: false, error: expect.stringContaining('128 KiB') });
  expect(approve).not.toHaveBeenCalled();
}));
