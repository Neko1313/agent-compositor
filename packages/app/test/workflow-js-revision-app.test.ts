import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentCoreOptions, ModelProvider } from '@agent-compositor/core';
import { expect, it } from 'vitest';
import { ApprovalDialog } from '../src/approval.js';
import { buildAppWithPlugins } from './plugin-fixture.js';

type Approval = NonNullable<AgentCoreOptions['onApproval']>;
type App = Awaited<ReturnType<typeof buildAppWithPlugins>>;
type Core = ReturnType<App['createCore']>;
const start = { action: 'start', language: 'javascript', completion: 'none' };
const code = (middle: string) => `
const a = await agent('A', { key: 'first' });
const b = await agent('${middle}', { key: 'middle' });
const c = await agent('C', { key: 'last' });
return { a, b, c };`;

async function fixture<T>(run: (app: App, workers: string[]) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-js-revision-admission-'));
  const workers: string[] = [];
  const provider: ModelProvider = {
    name: 'js-revision-fixture',
    async *complete({ messages }) {
      const prompt = messages.at(-1)?.content.split('\n', 1)[0] ?? '';
      workers.push(prompt);
      yield { type: 'text_delta', text: `${prompt}:${workers.length}` };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  try {
    const app = await buildAppWithPlugins({
      cwd, env: { HOME: cwd, AGENT_HOME: join(cwd, 'state') }, provider, agentHub: false,
      pluginDirs: [join(process.cwd(), 'plugins', 'workflows')],
      fixedConfig: { permissions: { rules: [{ tool: 'workflow_run', decision: 'allow' }] } },
    });
    try { return await run(app, workers); }
    finally { await app.close(); }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function startAndWait(core: Core, input: Record<string, unknown>) {
  const admitted = await core.invokeTool('workflow_run', input);
  expect(admitted, admitted.error).toMatchObject({ ok: true, output: { id: expect.any(String) } });
  const { id } = admitted.output as { id: string };
  const status = await core.invokeTool('workflow_run', { action: 'status', id, waitMs: 4_000 });
  expect(status, status.error).toMatchObject({ ok: true, output: { id, status: 'completed' } });
  return { id, result: status.output };
}

it('reviews a revised script once, inherits only its compatible prefix, and links the new run', () => fixture(async (app, workers) => {
  let allow = true;
  const revisions: Parameters<Approval>[0][] = [];
  const review: Approval = async request => {
    if (request.onceOnly) revisions.push(request);
    return allow;
  };
  const core = app.createCore(review);
  const source = await startAndWait(core, { ...start, code: `phase('Draft');\n${code('B')}` });
  const revised = { ...start, code: `phase('Review');\n${code('B updated')}`, resumeFromRunId: source.id };
  allow = false;
  expect(await core.invokeTool('workflow_run', revised)).toMatchObject({ ok: false });
  expect(workers).toEqual(['A', 'B', 'C']);
  expect(await core.invokeTool('workflow_run', { action: 'list' })).toMatchObject({ ok: true, output: [{ id: source.id }] });
  expect(revisions[0]).toMatchObject({
    onceOnly: true, input: { code: revised.code, resumeFromRunId: source.id, resumeRevision: expect.stringMatching(/^[a-f0-9]{64}$/) },
  });
  expect(new ApprovalDialog(revisions[0]).rows(120).map(row => row.text).join('\n')).toContain(`Source run: ${source.id}`);

  allow = true;
  const next = await startAndWait(core, revised);
  expect(next.id).not.toBe(source.id);
  expect(next.result).toMatchObject({
    resumedFromRunId: source.id,
    stages: [{ phase: 'Review', reusedFromRunId: source.id }, { phase: 'Review' }, { phase: 'Review' }],
    javascript: { phases: ['Review'], ran: 2, replayed: 1, inherited: 1, output: { a: 'A:1', b: 'B updated:4', c: 'C:5' } },
  });
  expect(source.result).toMatchObject({ javascript: { phases: ['Draft'] } });
  expect(workers).toEqual(['A', 'B', 'C', 'B updated', 'C']);
}));

it('replays equivalent worker controls and reruns calls with changed effort or disallowed tools', () => fixture(async (app, workers) => {
  const core = app.createCore(async () => true);
  const source = await startAndWait(core, { ...start, code: `
    const first = await agent('A', {profile:'local', effort:' LOW ', disallowedTools:['write', 'bash', 'write']});
    return [first, await agent('B', {effort:'medium'})];` });
  const revise = (effort: string, disallowedTools: string[], from: string) => startAndWait(core, {
    ...start, resumeFromRunId: from, code: `
      const first = await agent('A', {profile:'local', effort:'low', disallowedTools:['bash', 'write']});
      return [first, await agent('B', {effort:${JSON.stringify(effort)}, disallowedTools:${JSON.stringify(disallowedTools)}})];`,
  });
  const changedEffort = await revise('high', [], source.id);
  expect(changedEffort.result).toMatchObject({
    javascript: { output: ['A:1', 'B:3'], inherited: 1, ran: 1 },
    stages: [{ profile: 'local', reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
  });
  const changedTools = await revise('high', ['edit'], changedEffort.id);
  expect(changedTools.result).toMatchObject({ javascript: { output: ['A:1', 'B:4'], inherited: 1, ran: 1 } });
  expect(workers).toEqual(['A', 'B', 'B', 'B']);
}));

it('refuses to launch a revision when its source journal changes during approval', () => fixture(async (app, workers) => {
  const core = app.createCore(async request => {
    if (request.onceOnly) {
      const { resumeFromRunId } = request.input as { resumeFromRunId: string };
      const file = join(app.storage.paths.state, 'workflows', 'runs', `${resumeFromRunId}.json`);
      const record = JSON.parse(await readFile(file, 'utf8'));
      await writeFile(file, JSON.stringify({ ...record, title: 'Externally changed source run' }, null, 2));
    }
    return true;
  });
  const source = await startAndWait(core, { ...start, code: 'return await agent("A");' });
  const rejected = await core.invokeTool('workflow_run', {
    ...start, code: 'return await agent("Edited");', resumeFromRunId: source.id,
  });
  expect(rejected).toMatchObject({ ok: false, error: expect.stringMatching(/changed/i) });
  expect(workers).toEqual(['A']);
  expect(await core.invokeTool('workflow_run', { action: 'list' })).toMatchObject({ ok: true, output: [{ id: source.id }] });
}));
