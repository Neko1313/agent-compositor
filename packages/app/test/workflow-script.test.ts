import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { WorkflowEngine } from '../../../plugins/workflows/engine.js';
import { compileWorkflowScript, WORKFLOW_SCRIPT_MAX_LENGTH } from '../../../plugins/workflows/script.js';

const source = `
// Inventory first. Run the review lanes concurrently.
phase('Inspect')
await agent('Inventory', { label: 'Inventory', profile: 'local' });
await parallel([
    () => agent('Inspect docs'),
    agent('Inspect tests'),
]);
/* The second item of each lane waits for its own first item. */
phase('Verify');
await pipeline([
    ['Check docs', 'Review docs'],
    ['Check tests', 'Review tests'],
]);
await agent('Summarize');
`;

it('compiles phase labels, linear operations, parallel fan-out and independent pipeline lanes', () => {
    expect(compileWorkflowScript(source)).toEqual([
        { id: 'stage-1', phase: 'Inspect', title: 'Inventory', profile: 'local', prompt: 'Inventory', dependsOn: [] },
        { id: 'stage-2', phase: 'Inspect', prompt: 'Inspect docs', dependsOn: ['stage-1'] },
        { id: 'stage-3', phase: 'Inspect', prompt: 'Inspect tests', dependsOn: ['stage-1'] },
        { id: 'stage-4', phase: 'Verify', prompt: 'Check docs', dependsOn: ['stage-2', 'stage-3'] },
        { id: 'stage-5', phase: 'Verify', prompt: 'Review docs', dependsOn: ['stage-4'] },
        { id: 'stage-6', phase: 'Verify', prompt: 'Check tests', dependsOn: ['stage-2', 'stage-3'] },
        { id: 'stage-7', phase: 'Verify', prompt: 'Review tests', dependsOn: ['stage-6'] },
        { id: 'stage-8', phase: 'Verify', prompt: 'Summarize', dependsOn: ['stage-5', 'stage-7'] },
    ]);
    expect(compileWorkflowScript(String.raw`await agent('Read \u{1F9EA}\n\'fixtures\'');`)[0].prompt).toBe("Read 🧪\n'fixtures'");
    expect(compileWorkflowScript('await agent(`Check\nfixtures`)')[0].prompt).toBe('Check\nfixtures');
});

it('accepts leading literal workflow metadata without altering the compiled stages', () => {
    const meta = `// Describe the recipe for people reading its source.
export const meta = {
    name: 'fixture-audit',
    'description': 'Check that all examples are represented in the fixtures',
    title: 'Fixture audit',
    whenToUse: 'Before release',
    phases: [
        { title: 'Inspect', detail: 'Gather evidence', model: 'metadata-only' },
        'Verify',
    ],
};`;
    expect(compileWorkflowScript(`${meta}\n${source}`)).toEqual(compileWorkflowScript(source));
    expect(compileWorkflowScript(`export const meta = { name: 'example', description: 'Example' }\n${source}`))
        .toEqual(compileWorkflowScript(source));
});

it('runs the compiled graph with a join and retains normal worker result passing', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'workflow-script-'));
    const requests = new Map<string, string>();
    let release!: () => void;
    const parallelGate = new Promise<void>(resolve => { release = resolve; });
    const engine = new WorkflowEngine({
        cwd,
        async request<T>(service: string, payload: unknown) {
            expect(service).toBe('service.agent.spawn');
            const { prompt } = payload as { prompt: string };
            const title = prompt.split('\n')[0];
            requests.set(title, prompt);
            if (['Inspect docs', 'Inspect tests'].includes(title)) await parallelGate;
            return { output: `${title} result`, tokens: 1 } as T;
        },
    });
    try {
        const started = await engine.start({ completion: 'none', stages: compileWorkflowScript(source) });
        await vi.waitFor(() => expect([...requests.keys()]).toEqual(['Inventory', 'Inspect docs', 'Inspect tests']));
        release();
        expect((await engine.wait(started.id))?.status).toBe('completed');
        expect(requests.get('Review docs')).toContain('Check docs result');
        expect(requests.get('Review tests')).toContain('Check tests result');
        expect(requests.get('Summarize')).toContain('Review docs result');
        expect(requests.get('Summarize')).toContain('Review tests result');
    } finally {
        release();
        await engine.close();
        await rm(cwd, { recursive: true, force: true });
    }
});

const branchedSource = `
phase('Inspect');
const review = await agent('Check fixtures');
if (review.includes('needs repair')) {
    phase('Repair');
    const repair = await agent('Repair fixtures');
    if (!repair.includes('tests passed')) {
        await agent('Investigate failing tests');
    } else {
        await agent('Confirm repaired fixtures');
    }
} else {
    await agent('Confirm unchanged fixtures');
}
await agent('Report outcome');
`;

it('compiles disjoint branches, scoped phases, and a common continuation', () => {
    const stages = compileWorkflowScript(branchedSource);
    const needsRepair = { stage: 'stage-1', includes: 'needs repair' };
    const testsPassed = { stage: 'stage-2', includes: 'tests passed' };
    expect(stages[1]).toMatchObject({ phase: 'Repair', dependsOn: ['stage-1'], conditions: [needsRepair] });
    expect(stages[2]).toMatchObject({ phase: 'Repair', dependsOn: ['stage-2', 'stage-1'], conditions: [needsRepair, { ...testsPassed, negate: true }] });
    expect(stages[3]).toMatchObject({ dependsOn: ['stage-2', 'stage-1'], conditions: [needsRepair, testsPassed] });
    expect(stages[4]).toMatchObject({ phase: 'Inspect', dependsOn: ['stage-1'], conditions: [{ ...needsRepair, negate: true }] });
    expect(stages[5]).toEqual({ id: 'stage-6', phase: 'Inspect', prompt: 'Report outcome', dependsOn: ['stage-3', 'stage-4', 'stage-5'] });
    const [review, branch, then] = compileWorkflowScript('const review = await agent("Inspect"); if (review.includes("repair")) { await agent("Repair") } await agent("Report")');
    expect(then.dependsOn).toEqual([branch.id, review.id]);
    const alternative = compileWorkflowScript(`
        const review = await agent('Inspect');
        if (review.includes('repair')) { await agent('Repair'); }
        else if (review.includes('retry')) { await agent('Retry'); }
    `);
    expect(alternative[2].conditions).toEqual([
        { stage: 'stage-1', includes: 'repair', negate: true },
        { stage: 'stage-1', includes: 'retry' },
    ]);
});

it.each([
    { review: 'all fixtures covered', repair: '', dispatch: ['Check fixtures', 'Confirm unchanged fixtures', 'Report outcome'] },
    { review: 'needs repair', repair: 'tests passed', dispatch: ['Check fixtures', 'Repair fixtures', 'Confirm repaired fixtures', 'Report outcome'] },
    { review: 'needs repair', repair: 'a check failed', dispatch: ['Check fixtures', 'Repair fixtures', 'Investigate failing tests', 'Report outcome'] },
])('runs just the selected branches and always joins ($dispatch)', async ({ review, repair, dispatch }) => {
    const cwd = await mkdtemp(join(tmpdir(), 'workflow-branch-script-'));
    const requests: string[] = [];
    const engine = new WorkflowEngine({
        cwd,
        async request<T>(_service: string, payload: unknown) {
            const title = (payload as { prompt: string }).prompt.split('\n')[0];
            requests.push(title);
            const output = title === 'Check fixtures' ? review : title === 'Repair fixtures' ? repair : `${title} result`;
            return { output, tokens: 1 } as T;
        },
    });
    try {
        const started = await engine.start({ completion: 'none', stages: compileWorkflowScript(branchedSource) });
        const result = await engine.wait(started.id);
        expect(result?.status).toBe('completed');
        expect(requests).toEqual(dispatch);
        expect(result?.stages.filter(stage => stage.status === 'skipped')).toHaveLength(6 - dispatch.length);
    } finally {
        await engine.close();
        await rm(cwd, { recursive: true, force: true });
    }
});

it('compiles a guarded named workflow with a literal input into a placeholder', () => {
    const stages = compileWorkflowScript(`
        const review = await agent('Inspect');
        if (review.includes('check docs')) {
            await workflow('verify-docs', 'fixtures');
        }
        await parallel([() => workflow('verify-tests',), agent('Inspect docs')]);
        await agent('Report');
    `);
    expect(stages[1]).toMatchObject({
        prompt: 'Run workflow verify-docs',
        workflow: { name: 'verify-docs', input: 'fixtures' },
        conditions: [{ stage: 'stage-1', includes: 'check docs' }],
        dependsOn: ['stage-1'],
    });
    expect(stages[2]).toMatchObject({ workflow: { name: 'verify-tests' }, dependsOn: ['stage-2', 'stage-1'] });
    expect(stages[3].dependsOn).toEqual(stages[2].dependsOn);
    expect(stages[4].dependsOn).toEqual(['stage-3', 'stage-4']);
});

it.each([
    'const result = await parallel([agent("peek")]);',
    'const result = await workflow("verify-docs");',
    'const result = await agent("one"); const result = await agent("two");',
    'if (missing.includes("ready")) { await agent("continue"); }',
    'const result = await agent("peek"); if (result.startsWith("ready")) { await agent("continue"); }',
    'const result = await agent("peek"); if (result.includes("ready") || check()) { await agent("continue"); }',
    'const result = await agent("peek"); if (result.includes("")) { await agent("continue"); }',
    'const result = await agent("peek"); if (result.includes("ready")) { const inner = await agent("check"); } if (inner.includes("done")) { await agent("report"); }',
    'await workflow("../verify-docs");',
    'await workflow("verify-docs", process.env.AC_PATH);',
    'await agent(require("node:fs").readFileSync("secret.txt"));',
    'await import("node:fs");',
    'await agent(`Check ${process.env.AGENT_HOME}`);',
    'await agent("Read", { get label() { return "script"; } });',
    'await agent("Read", { ["label"]: "script" });',
    'await agent("Read", { __proto__: "script" });',
    'await parallel([() => { return agent("Run"); }]);',
    'await parallel([() => agent("Run") || console.log("side effect")]);',
    'await pipeline([...["Run"]]);',
    'for (const request of requests) await agent(request);',
    'await agent("Run"); eval("side effect");',
    'await agent("One") await agent("Two")',
    'export const meta = { name: makeName(), description: "Example" }; await agent("Check");',
    'export const meta = { name: "example", description: "Example", ...extras }; await agent("Check");',
    'export const meta = { ["name"]: "example", description: "Example" }; await agent("Check");',
    'export const meta = { get name() { return "example"; }, description: "Example" }; await agent("Check");',
    'export const meta = { name: "example", description: "Example", phases: [{ title: call() }] }; await agent("Check");',
    'export const meta = { name: "example", description: "Example", phases: [{ ...stage }] }; await agent("Check");',
    'export const meta = { name: "example", description: "Example", phases: [ ...stages ] }; await agent("Check");',
    'await agent("Check"); export const meta = { name: "example", description: "Example" };',
    'export { name } from "example"; await agent("Check");',
])('rejects unsupported executable syntax in %s', invalid => {
    expect(() => compileWorkflowScript(invalid)).toThrow(/^Workflow script at \d+:\d+:/);
});

it('reports malformed syntax locations and enforces source, prompt, and stage bounds', () => {
    expect(() => compileWorkflowScript('phase("Inspect");\nawait task("Check")')).toThrow('at 2:11:');
    expect(() => compileWorkflowScript('await agent("Check", { label: "one", label: "two" });')).toThrow('duplicate agent option label');
    expect(() => compileWorkflowScript('await agent("Check"); /* open')).toThrow('unterminated block comment');
    expect(() => compileWorkflowScript('await pipeline([[]]);')).toThrow('each pipeline chain needs');
    expect(() => compileWorkflowScript(' '.repeat(WORKFLOW_SCRIPT_MAX_LENGTH + 1))).toThrow('at most 64000 characters');
    expect(() => compileWorkflowScript(`await agent("${'a'.repeat(16001)}")`)).toThrow('1 to 16000 characters');
    expect(() => compileWorkflowScript(source, 7)).toThrow('exceeds the 7-stage limit');
    expect(() => compileWorkflowScript('await parallel([]);')).toThrow('at least one agent stage');
    expect(() => compileWorkflowScript('export const meta = { name: "example" }; await agent("Check");')).toThrow('metadata requires name and description');
    expect(() => compileWorkflowScript('export const meta = { name: "example", description: "Example", phases: [{ detail: "Steps" }] }; await agent("Check");')).toThrow('metadata phase requires a title');
    const condition = 'if (review.includes("repair")) {';
    expect(() => compileWorkflowScript(`const review = await agent("Inspect"); ${condition.repeat(33)} await agent("Repair"); ${'}'.repeat(33)}`)).toThrow('branches may nest up to 32 levels');
});
