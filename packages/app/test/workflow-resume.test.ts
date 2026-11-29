import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { engineFor, workflowRequest, WorkflowEngine, type WorkflowStagePlan } from '../../../plugins/workflows/engine.js';
import { workflowRunTool } from '../../../plugins/workflows/tools.js';

const independent = { id: 'independent', prompt: 'Independent' };
const plan = { maxTokensPerStage: 100, completion: 'none' } as const;

it('reuses verified results from the saved graph and reruns edited and transitively affected stages', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-edited-resume-'));
  const calls: string[] = [];
  const context = {
    cwd,
    async request<T>(service: string, payload: unknown) {
      expect(service).toBe('service.agent.spawn');
      const { prompt } = payload as { prompt: string };
      calls.push(prompt);
      return { output: prompt.split('\n')[0], tokens: 20 } as T;
    },
  };
  const originalEngine = new WorkflowEngine(context);
  const resumedEngine = new WorkflowEngine(context);
  const stages: WorkflowStagePlan[] = [
    { id: 'final', prompt: 'Conclude', dependsOn: ['join', 'verified'] },
    { id: 'join', prompt: 'Join branches', dependsOn: ['edited', 'verified'] },
    { id: 'verified', prompt: 'Verify', dependsOn: ['independent'] },
    { id: 'edited', prompt: 'Original question' },
    independent,
  ];
  try {
    const source = await originalEngine.start({ ...plan, stages });
    expect((await originalEngine.wait(source.id))?.status).toBe('completed');
    await originalEngine.close();
    const sourceFile = join(cwd, '.agent-compositor', 'workflows', 'runs', source.id + '.json');
    const journal = await readFile(sourceFile, 'utf8');
    calls.length = 0;

    const resumed = await resumedEngine.start({
      ...plan, maxTokensTotal: 150, resumeFromRunId: source.id,
      stages: stages.map(stage => stage.id === 'edited' ? { ...stage, prompt: 'Revised question' } : stage),
    });
    const completed = await resumedEngine.wait(resumed.id);
    expect(completed).toMatchObject({ status: 'completed', resumedFromRunId: source.id, reusedStages: 2, tokensCharged: 60 });
    expect(resumed.id).not.toBe(source.id);
    expect(completed?.stages.find(stage => stage.id === 'verified')).toMatchObject({
      status: 'completed', output: 'Verify', attempts: 0, reusedFromRunId: source.id,
    });
    expect(calls.map(prompt => prompt.split('\n')[0])).toEqual(['Revised question', 'Join branches', 'Conclude']);
    expect(calls[1]).toContain('[{"id":"edited","output":"Revised question"},{"id":"verified","output":"Verify"}]');
    expect(await readFile(sourceFile, 'utf8')).toBe(journal);
  } finally {
    await Promise.all([originalEngine.close(), resumedEngine.close()]);
    await rm(cwd, { recursive: true, force: true });
  }
});

it('reruns fan-out and its downstream stages while preserving an independent checkpoint', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-expansion-resume-'));
  const calls: string[] = [];
  const engine = new WorkflowEngine({
    cwd,
    async request<T>(_service: string, payload: unknown) {
      const prompt = (payload as { prompt: string }).prompt.split('\n')[0];
      calls.push(prompt);
      const output = prompt === 'Expand' ? '[{"id":"worker","prompt":"Do work"}]' : prompt;
      return { output, tokens: 1 } as T;
    },
  });
  const stages: WorkflowStagePlan[] = [
    independent,
    { id: 'expand', prompt: 'Expand', expand: true },
    { id: 'join', prompt: 'Combine', dependsOn: ['expand'] },
  ];
  try {
    const source = await engine.start({ ...plan, stages });
    expect((await engine.wait(source.id))?.status).toBe('completed');
    calls.length = 0;
    const resumed = await engine.start({ ...plan, stages, resumeFromRunId: source.id });
    expect(await engine.wait(resumed.id)).toMatchObject({ status: 'completed', reusedStages: 1, tokensCharged: 3 });
    expect(calls).toEqual(['Expand', 'Do work', 'Combine']);

    const longer = await engine.start({ ...plan, stages, resumeFromRunId: source.id, stageTimeoutMs: 1200000 });
    expect(await engine.wait(longer.id)).toMatchObject({ status: 'completed', reusedStages: 0, tokensCharged: 4 });
  } finally {
    await engine.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('refuses live and externally changed source journals without admitting a new run', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-resume-lease-'));
  let release!: () => void;
  const worker = new Promise<void>(resolve => { release = resolve; });
  const context = {
    cwd,
    async request<T>() {
      await worker;
      return { output: 'Result', tokens: 1 } as T;
    },
  };
  const engine = new WorkflowEngine(context);
  const observer = new WorkflowEngine(context);
  const options = { ...plan, stages: [independent] };
  try {
    const source = await engine.start(options);
    await expect(engine.start({ ...options, resumeFromRunId: source.id })).rejects.toThrow('still active');
    await expect(observer.start({ ...options, resumeFromRunId: source.id })).rejects.toThrow('owned by a running process');
    release();
    await engine.wait(source.id);
    await expect(observer.start({ ...options, resumeFromRunId: source.id })).rejects.toThrow('changed in another process');
    await observer.refresh();

    const directory = join(cwd, '.agent-compositor', 'workflows', 'runs');
    const path = join(directory, source.id + '.json');
    const legacy = JSON.parse(await readFile(path, 'utf8'));
    delete legacy.initialPlan;
    await writeFile(path, JSON.stringify(legacy));
    await observer.refresh();
    await expect(observer.start({ ...options, resumeFromRunId: source.id })).rejects.toThrow('no initial plan');
    expect(await readdir(directory)).toEqual([source.id + '.json']);
  } finally {
    release();
    await Promise.all([engine.close(), observer.close()]);
    await rm(cwd, { recursive: true, force: true });
  }
});

it('checks changed predicates and reruns failed or skipped work when a revised branch makes it runnable', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-branch-resume-'));
  const calls: string[] = [];
  let fail = true;
  const engine = new WorkflowEngine({
    cwd,
    async request<T>(_service: string, payload: unknown) {
      const prompt = (payload as { prompt: string }).prompt.split('\n')[0];
      calls.push(prompt);
      if (prompt === 'Maybe fail' && fail) throw Error('Worker failed');
      return { output: prompt, tokens: 1 } as T;
    },
  });
  const stages: WorkflowStagePlan[] = [
    independent,
    { id: 'tested', prompt: 'Test initially active branch', dependsOn: ['independent'],
      conditions: [{ stage: 'independent', includes: 'Independent' }] },
    { id: 'skipped', prompt: 'Test initially inactive branch', dependsOn: ['independent'],
      conditions: [{ stage: 'independent', includes: 'Independent', negate: true }] },
    { id: 'failed', prompt: 'Maybe fail', dependsOn: ['independent'] },
    { id: 'join', prompt: 'Combine', dependsOn: ['tested', 'skipped', 'failed'] },
  ];
  try {
    const source = await engine.start({ ...plan, stages });
    expect((await engine.wait(source.id))?.status).toBe('failed');
    expect(engine.runs.get(source.id)?.stages.map(stage => stage.status)).toEqual([
      'completed', 'completed', 'skipped', 'failed', 'pending',
    ]);
    calls.length = 0;
    fail = false;
    const revised = stages.map(stage => stage.conditions ? {
      ...stage, conditions: [{ stage: 'independent', includes: 'Independ' }],
    } : stage);
    const resumed = await engine.start({ ...plan, stages: revised, resumeFromRunId: source.id });
    expect(await engine.wait(resumed.id)).toMatchObject({ status: 'completed', reusedStages: 1, tokensCharged: 4 });
    expect(calls).toEqual(['Test initially active branch', 'Test initially inactive branch', 'Maybe fail', 'Combine']);
  } finally {
    await engine.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('continues an edited script through the normal workflow tool and service', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-script-tool-resume-'));
  const calls: string[] = [];
  const context = {
    cwd,
    async request<T>(_service: string, payload: unknown) {
      const prompt = (payload as { prompt: string }).prompt.split('\n')[0];
      calls.push(prompt);
      return { output: prompt, tokens: 1 } as T;
    },
  };
  const service = {
    request(name: string, payload: unknown) {
      expect(name).toBe('service.workflow.run');
      return workflowRequest(context, payload);
    },
  };
  const engine = engineFor(context);
  const script = `await agent('Inventory'); await agent('Summarize');`;
  try {
    const source = await workflowRunTool.execute(service, { action: 'start', script, ...plan });
    expect(source.ok).toBe(true);
    await engine.wait(source.data.id);
    calls.length = 0;

    const result = await workflowRunTool.execute(service, {
      action: 'start', resumeFromRunId: source.data.id,
      script: script.replace('Summarize', 'Write a shorter summary'), ...plan,
    });
    expect(result).toMatchObject({ ok: true, data: { resumedFromRunId: source.data.id, reusedStages: 1 } });
    expect(await engine.wait(result.data.id)).toMatchObject({ status: 'completed', tokensCharged: 1 });
    expect(calls).toEqual(['Write a shorter summary']);
  } finally {
    await engine.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
