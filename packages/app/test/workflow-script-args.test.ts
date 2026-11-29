import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { WorkflowEngine } from '../../../plugins/workflows/engine.js';
import { compileWorkflowScript } from '../../../plugins/workflows/script.js';

it('compiles own JSON selectors in direct prompts, mapped workers, stage options and nested input', () => {
    const source = [
        'phase("Inspect");',
        'await agent(args["first-step"]);',
        'await parallel(args.inputs.map((item, index) => () => agent(`Read ${item.path} (${index}) ${item.flags[0]}`, {',
        '  label: item.label, profile: args.profile, phase: `Review ${item.label}`',
        '})));',
        'await parallel(args.inputs.map(item => async () => workflow("check-item", item.path)));',
        'await agent(`Summarize ${args.ticket}`);',
    ].join('\n');
    const input = {
        'first-step': 'Inventory',
        inputs: [
            { path: 'src/a.ts', flags: [true], label: 'A' },
            { path: '${literal} 🧪', flags: [false], label: 'B' },
        ],
        profile: 'local',
        ticket: 31,
    };
    const stages = compileWorkflowScript(source, 6, input);
    expect(stages).toEqual([
        { id: 'stage-1', phase: 'Inspect', prompt: 'Inventory', dependsOn: [] },
        { id: 'stage-2', phase: 'Review A', prompt: 'Read src/a.ts (0) true', title: 'A', profile: 'local', dependsOn: ['stage-1'] },
        { id: 'stage-3', phase: 'Review B', prompt: 'Read ${literal} 🧪 (1) false', title: 'B', profile: 'local', dependsOn: ['stage-1'] },
        { id: 'stage-4', phase: 'Inspect', prompt: 'Run workflow check-item', workflow: { name: 'check-item', input: 'src/a.ts' }, dependsOn: ['stage-2', 'stage-3'] },
        { id: 'stage-5', phase: 'Inspect', prompt: 'Run workflow check-item', workflow: { name: 'check-item', input: '${literal} 🧪' }, dependsOn: ['stage-2', 'stage-3'] },
        { id: 'stage-6', phase: 'Inspect', prompt: 'Summarize 31', dependsOn: ['stage-4', 'stage-5'] },
    ]);
    expect(compileWorkflowScript(source, 6, input)).toEqual(stages);
    expect(compileWorkflowScript('await parallel(args.map(value => agent(value)))', 5, ['One', 'Two'])
        .map(stage => stage.prompt)).toEqual(['One', 'Two']);
    expect(compileWorkflowScript('await parallel(args.map.map(value => agent(value)))', 5, { map: ['Read'] })[0].prompt)
        .toBe('Read');
});

it('keeps each pipeline lane independent and supplies only that lane’s results before a final join', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'workflow-json-pipeline-'));
    const requests = new Map<string, string>();
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const engine = new WorkflowEngine({
        cwd,
        async request<T>(_service: string, payload: unknown) {
            const { prompt } = payload as { prompt: string };
            const title = prompt.split('\n')[0];
            requests.set(title, prompt);
            if (title === 'Read B') await slow;
            return { output: `Evidence from ${title}`, tokens: 1 } as T;
        },
    });
    try {
        const stages = compileWorkflowScript([
            'await agent("Inventory");',
            'await pipeline(args.files, file => agent(`Read ${file}`),',
            '  (_result, file, index) => agent(`Verify ${file} ${index}`));',
            'await agent("Summarize");',
        ].join('\n'), 6, { files: ['A', 'B'] });
        expect(stages.map(stage => stage.dependsOn)).toEqual([
            [], ['stage-1'], ['stage-2'], ['stage-1'], ['stage-4'], ['stage-3', 'stage-5'],
        ]);
        const run = await engine.start({ completion: 'none', concurrency: 2, stages });
        await vi.waitFor(() => expect(requests.has('Verify A 0')).toBe(true));
        expect(requests.get('Verify A 0')).toContain('Evidence from Read A');
        expect(requests.get('Verify A 0')).not.toContain('Evidence from Read B');
        expect(requests.has('Verify B 1')).toBe(false);
        expect(requests.has('Summarize')).toBe(false);
        release();
        expect((await engine.wait(run.id))?.status).toBe('completed');
        expect(requests.get('Verify B 1')).toContain('Evidence from Read B');
        expect(requests.get('Summarize')).toContain('Evidence from Verify A 0');
        expect(requests.get('Summarize')).toContain('Evidence from Verify B 1');
    } finally {
        release();
        await engine.close();
        await rm(cwd, { recursive: true, force: true });
    }
});

it('retains incoming dependency and conditions across empty, selected and unselected lanes', () => {
    const source = [
        'const probe = await agent("Probe");',
        'if (probe.includes("ready")) { await parallel(args.map(item => agent(`Read ${item}`))); }',
        'else { await agent("Wait"); }',
        'await agent("Report");',
    ].join('\n');
    const stages = compileWorkflowScript(source, 5, ['A', 'B']);
    expect(stages[1]).toMatchObject({ dependsOn: ['stage-1'], conditions: [{ stage: 'stage-1', includes: 'ready' }] });
    expect(stages[2].conditions).toEqual(stages[1].conditions);
    expect(stages[3]).toMatchObject({ conditions: [{ stage: 'stage-1', includes: 'ready', negate: true }] });
    expect(stages.at(-1)?.dependsOn).toEqual(['stage-2', 'stage-3', 'stage-4']);
    expect(compileWorkflowScript(source, 3, []).at(-1)?.dependsOn).toEqual(['stage-1', 'stage-2']);
});

it.each([
    ['await parallel(args.map(item => agent(item)))', undefined, 'workflow args are required'],
    ['await parallel(args.map(item => agent(item)))', '[1,2]', 'requires a JSON array'],
    ['await parallel(args.map(item => agent(item)))', [{ prompt: 'Read' }], 'requires a scalar JSON value'],
    ['await parallel(args.map(item => agent(item.missing)))', [{}], 'no own data property'],
    ['await parallel(args.map(item => agent(item.toString)))', [{}], 'no own data property'],
    ['await parallel(args.map(item => agent(item["constructor"])))', [{}], 'unsafe JSON property'],
    ['await parallel(args.map(item => agent(item.__proto__)))', [{}], 'unsafe JSON property'],
    ['await parallel(args.map(item => agent(item[args.key])))', [], 'selector brackets require'],
    ['await parallel(args.map((item, item) => agent(item)))', [], 'parameter names must be unique'],
    ['await parallel(args.map(args => agent(args)))', [], 'cannot shadow workflow bindings'],
    ['await parallel(args.map(item => { return agent(item) }))', [], 'expected an identifier'],
    ['await parallel(args.map(item => agent(item)).filter(x => x))', [], 'expected ")"'],
    ['await pipeline(args, item => agent(item), result => agent(result))', ['A'], 'pipeline model output'],
    ['await pipeline(args)', ['A'], 'at least one stage callback'],
    ['await pipeline(args, item => agent(item), () => agent("Verify"))', ['A', 'B', 'C'], 'exceeds the 5-stage limit'],
])('rejects unsupported or excessive static inputs in %s', (source, args, error) => {
    expect(() => compileWorkflowScript(source, 5, args)).toThrow(error);
});

it('reads only JSON data without invoking accessors or proxy traps', () => {
    const source = 'await parallel(args.map(item => agent(item.prompt)))';
    const accessor = vi.fn(() => 'Should never be read');
    const trap = vi.fn(() => ['prompt']);
    const withAccessor = Object.defineProperty({}, 'prompt', { enumerable: true, get: accessor });
    const withProxy = new Proxy({ prompt: 'Should never be read' }, { ownKeys: trap });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const invalid of [withAccessor, withProxy, cyclic, new Date(), Number.NaN, [undefined]]) {
        expect(() => compileWorkflowScript(source, 1, [invalid])).toThrow('finite plain JSON');
    }
    expect(accessor).not.toHaveBeenCalled();
    expect(trap).not.toHaveBeenCalled();
    expect(() => compileWorkflowScript('await agent(`${args}${args}`)', 1, 'x'.repeat(9000)))
        .toThrow('interpolation exceeds 16000 characters');
});
