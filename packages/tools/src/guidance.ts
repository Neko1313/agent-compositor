import type { ToolSpec } from './types.js';
import { modelToolParameters } from './tools/edit.js';
export interface ToolUsage {
    when: string;
    avoid?: string;
    examples: {
        purpose: string;
        args: Record<string, unknown>;
    }[];
}
const recipe = (when: string, avoid: string, purpose: string, args: Record<string, unknown>): ToolUsage => ({ when, avoid, examples: [{ purpose, args }] });
/** Retrieved on demand, rather than repeating examples in every model request. */
export const toolUsage: Record<string, ToolUsage> = {
    extension_control: recipe("Manage installed extensions and inspect installation state.", "Installation changes executable code; obtain authorization and reload explicitly.", "List installations", { action: "list" }),
    marketplace_control: recipe("Manage explicit marketplace registrations and updates.", "Do not refresh or install executable plugins as an incidental side effect.", "List registered catalogs", { action: "list" }),
    agent_control: recipe("Manage persistent independent agent sessions and optional worktrees.", "Use task for a short isolated delegation; avoid duplicate work and unbounded agent creation.", "Inspect agent states", { action: "list" }),
    tool_help: recipe("Retrieve only the guidance needed for an unfamiliar tool.", "Do not fetch the whole index repeatedly.", "Inspect one tool", { name: "edit" }),
    glob: recipe('Find paths by filename pattern.', 'Do not read every matching file.', 'Locate tests', { pattern: '**/*.test.ts', limit: 20 }),
    grep: recipe('Find literal content in a known file or narrow directory. Copy returned readArgs into read before editing.', 'Use code_query for semantic callers; page large results.', 'Find a configuration name', { pattern: 'timeoutMs', path: 'src', limit: 20, maxTokens: 1000 }),
    code_query: recipe('Resolve symbol identity, outline, callers, dependencies or impact. read_symbol returns guarded source.', 'For a known-path literal edit, narrow grep/read may cost less. Disambiguate with the returned ID.', 'Read one symbol before editing', { action: 'read_symbol', pattern: 'calculateTotal', path: 'src/total.ts', maxTokens: 1500 }),
    read: {
        when: 'Read a bounded text window or inspect a workspace PNG/JPEG. Follow nextCursor before nextOffset. Use a notebook-specific format for Jupyter source or results.',
        avoid: 'Preserve editRef for raw text edits. Stored notebook outputs are file content; verify new work separately.',
        examples: [
            { purpose: 'Inspect a relevant line range', args: { path: 'src/total.ts', offset: 20, limit: 30 } },
            { purpose: 'Inspect a workspace screenshot', args: { path: 'screenshot.png', format: 'image' } },
            { purpose: 'Inspect two notebook cells', args: { path: 'analysis.ipynb', format: 'notebook', offset: 1, limit: 2 } },
            { purpose: 'Inspect outputs from the second cell', args: { path: 'analysis.ipynb', format: 'notebook-outputs', offset: 2, limit: 1 } },
            { purpose: 'Inspect the second stored output of the first cell as an image', args: { path: 'analysis.ipynb', format: 'notebook-image', offset: 1, output: 2 } },
        ],
    },
    edit: recipe('Replace existing text. Supply target, oldText and newText.', 'For a guarded edit, copy a fresh read/read_symbol editRef verbatim into target. With an explicit anchor, use its path as target and copy expectedHash, range and strict. Re-read stale snapshots. Exact newText must differ from oldText.', 'Replace text inside the returned snapshot range', { target: '<copy editRef verbatim from the read result>', oldText: 'a - b', newText: 'a + b' }),
    notebook_edit: recipe('Change one Jupyter cell with the snapshotHash and selector returned by read in notebook format.', 'Re-read after each successful mutation. Code source changes clear that cell’s stale execution results.', 'Replace the first cell', { path: 'analysis.ipynb', expectedHash: 'a'.repeat(64), action: 'replace', cell: 1, source: 'total = sum(values)' }),
    write: recipe('Create a file or intentionally replace its complete content.', 'Use edit for focused changes. To remove all text outside an existing excerpt, explicitly set allowPartialOverwrite only if that full replacement is intended.', 'Create a small file', { path: 'notes.txt', content: 'Verified behavior\n' }),
    exec: recipe('Run project tests/builds or commands that need the host shell. cwd is already the project.', 'Prefer search/read tools for navigation. Run independent checks separately: an exact command grant does not authorize extra chained commands or redirection. Never bypass denied actions; bound output and runtime.', 'Execute project checks', { command: 'npm test', timeoutMs: 30000 }),
    exec_output: recipe('Read output from an already started background command.', 'Do not busy-poll or restart the same job.', 'Read a job buffer', { id: '<returned shellId>' }),
    exec_kill: recipe('Stop a specific background job owned by this runtime.', 'Never guess IDs or kill unrelated processes.', 'Stop a known job', { id: '<returned shellId>' }),
    scheduled_tasks: recipe('Create, list or cancel scheduled prompts for the owning session.', 'Only create a schedule when the user asks for future or repeated work. Report its ID and next firing.', 'List schedules', { action: 'list' }),
    todo: recipe('Maintain a small session task list.', 'For durable acceptance/evidence use task_plan when available.', 'Record progress', { todos: [{ content: 'Inspect failure', status: 'completed' }, { content: 'Verify fix', status: 'pending' }] }),
    task_plan: recipe('Save substantial work goals, acceptance, evidence and next action.', 'A plan is not verification. Keep it aligned with actual tool evidence.', 'Record acceptance and the next action', { goal: 'Fix rounding', tasks: [{ id: 'verify', title: 'Verify rounding cases', status: 'pending', acceptance: 'Project tests pass' }], nextAction: 'Read rounding tests' }),
    task_create: recipe('Add an item to the session plan with a clear outcome.', 'Check task_list first for an existing item.', 'Plan a verification step', {subject:'Verify rounding cases',description:'Run the affected test suite and inspect its results.'}),
    task_get: recipe('Read one plan item and its dependency IDs.', 'Use an ID returned by task_create or task_list.', 'Read the first task', {taskId:'1'}),
    task_list: recipe('Find available tasks and outstanding blockers.', 'Use task_get for requirements and the full dependency graph.', 'List the current plan', {}),
    task_update: recipe('Update progress, requirements, or dependencies of an existing plan item.', 'Verify the result before marking an item completed.', 'Make task 2 wait on task 1', {taskId:'2',addBlockedBy:['1']}),
    task: recipe('Delegate an independent bounded task to a fresh context.', 'Do simple work directly; avoid duplicating exploration across agents.', 'Delegate a focused investigation', { prompt: 'Inspect src/total.ts and its tests; report the rounding contract without editing.' }),
    ask_questions: recipe("Collect related product decisions in one reviewed questionnaire.","Inspect available context first; never fabricate answers or replace permission checks.","Choose implementation preferences",{title:"Implementation choices",questions:[{id:"language",question:"Which language?",options:[{label:"TypeScript",description:"Match the current application",recommended:true},{label:"JavaScript",description:"Use plain JavaScript"}]}]}),
    ask_user: recipe('Resolve missing user intent or essential information.', 'Do not ask for facts available in project files or repeat existing authorization.', 'Resolve a real product choice', { question: 'Should rounding happen per item or after summing?', options: ['Per item', 'After summing'] }),
    skills: recipe('Find relevant workflow instructions with query and load selected instructions by exact name.', 'Use actual available skill names.', 'Load a listed skill', { name: '<available skill name>' }),
    run_python: recipe('Perform bounded pure computation in the selected Python sandbox.', 'It is not a host shell or repository editor.', 'Calculate a value', { code: 'sum([1, 2, 3])' }),
    workflow: recipe('Execute Python/Monty task orchestration with replay journals.', 'Use workflow_run for a persistent background dependency graph. Do simple tasks directly.', 'Run isolated calculation', { code: 'result = 6 * 7' }),
    workflow_run: recipe('Start or manage durable dependency stages. Set bounded fan-out, concurrency and total tokens; reuse status/results.', 'Do not busy-poll, duplicate tasks or fan out without a clear benefit. Supply concise dependency outputs.', 'Start bounded independent investigation', { action: 'start', maxTokensTotal: 30000, maxTokensPerStage: 15000, concurrency: 1, stages: [{ id: 'inspect', prompt: 'Inspect the failing test and report a precise fix with evidence.' }] }),
    web_fetch: recipe('Read a specific HTTP(S) page as bounded text.', 'Repository facts should come from local tools. Do not send secrets in URLs.', 'Read official documentation', { url: 'https://example.com/docs' }),
    web_search: recipe('Find external information when no exact source URL is known.', 'Prefer authoritative sources; search results alone are not verified evidence.', 'Find API documentation', { query: 'official API prompt caching documentation' }),
    mcp_call: {
        when: 'Discover MCP tools, resources or prompt templates. Call tools using their actual schemas. Read resources by URI and retrieve prompts by exact name.',
        avoid: 'After a stale catalog error, discover the first page again. MCP requests require permissions.',
        examples: [
            { purpose: 'Discover configured tools', args: { action: 'list' } },
            { purpose: 'Discover resource URIs on one server', args: { action: 'list_resources', server: 'catalog' } },
            { purpose: 'Read a discovered resource', args: { action: 'read_resource', server: 'catalog', uri: 'report://daily/summary' } },
            { purpose: 'Discover prompt templates', args: { action: 'list_prompts', server: 'catalog' } },
            { purpose: 'Retrieve a named prompt with string arguments', args: { action: 'get_prompt', server: 'catalog', prompt: 'review', arguments: { topic: 'daily report' } } },
        ],
    },
    checkpoint: recipe('Inspect recorded local checkpoints; restoration is an interactive operation.', 'Restoration can overwrite work and does not undo external side effects.', 'List available checkpoints', { action: 'list' }),
};
function searchTools(tools: ToolSpec[], query: string) {
    const normalized = query.toLowerCase().trim();
    const words = normalized.split(/\s+/u);
    return tools.flatMap(tool => {
        const name = tool.name.toLowerCase();
        const when = (tool.usage ?? toolUsage[tool.name])?.when ?? tool.description;
        const description = when.toLowerCase();
        if (!words.every(word => name.includes(word) || description.includes(word))) return [];
        const rank = words.filter(word => name.includes(word)).length + Number(name === normalized) * words.length;
        return [{ name: tool.name, when: when.slice(0, 240), rank }];
    }).sort((a, b) => b.rank - a.rank || a.name.localeCompare(b.name))
        .slice(0, 10).map(({ rank: _rank, ...match }) => match);
}

export function createToolHelp(
    tools: () => ToolSpec[],
    preview?: (tool: ToolSpec, input: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>,
    select?: (tool: ToolSpec) => void,
): ToolSpec {
    return {
        name: 'tool_help',
        loopGuard: 'query',
        description: 'Get on-demand tool usage, pitfalls and argument examples. Use query to find tools by keywords or name for one tool and its schema. Omit both for the available tool index. Examples are templates, not executed calls.' + (preview ? ' Optional preview: pass name and preview containing proposed tool arguments to inspect current rules/session approvals without executing or asking for approval. This is not authorization; execution still checks plugins and review.' : ''),
        parameters: { type: 'object', properties: { name: { type: 'string' },
            query: { type: 'string', minLength: 1, maxLength: 160, description: 'Search available tool names and guidance. Returns at most ten matches.' },
            ...(preview ? { preview: { type: 'object', additionalProperties: true, description: 'Proposed arguments for the named tool. Preview rules/session approvals only; never executes the tool or grants authorization.' } } : {}) }, additionalProperties: false },
        describe: () => ({ tool: 'tool_help' }),
        async execute(ctx, args: any) {
            const available = tools();
            const wantsPreview = !!args && Object.hasOwn(args, 'preview');
            if (args && Object.hasOwn(args, 'query')) {
                if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 160 ||
                    Object.hasOwn(args, 'name') || wantsPreview) {
                    return { ok: false, error: 'Provide one non-blank query of at most 160 characters without name or preview.' };
                }
                return { ok: true, data: searchTools(available, args.query) };
            }
            if (wantsPreview && (!preview || typeof args.name !== 'string' || !args.name || !args.preview || typeof args.preview !== 'object' || Array.isArray(args.preview)))
                return { ok: false, error: 'Permission preview requires host support, a tool name and an argument object.' };
            if (!args?.name)
                return { ok: true, data: available.map(t => ({ name: t.name, when: (t.usage ?? toolUsage[t.name])?.when ?? t.description })) };
            const tool = available.find(t => t.name === args.name);
            if (!tool)
                return { ok: false, error: 'Unknown or unavailable tool' };
            ctx.signal.throwIfAborted();
            const permission = wantsPreview ? await preview!(tool, args.preview, ctx.signal) : undefined;
            ctx.signal.throwIfAborted();
            const parameters = modelToolParameters(tool);
            if (!wantsPreview) select?.(tool);
            return { ok: true, data: { name: tool.name, description: tool.description, usage: tool.usage ?? toolUsage[tool.name] ?? { when: tool.description, examples: [] }, parameters, ...(wantsPreview ? { permission } : {}) } };
        }
    };
}
