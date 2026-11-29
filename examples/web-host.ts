import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ProjectStorage } from '@agent-compositor/config';
import { AgentCore, createAgentAgUiHandler, createAgentTurnHandler, createAgentWebInteractions, type ModelProvider } from '@agent-compositor/core';
import { workflowJavaScriptDependencyRequestsSchema, type WorkflowJavaScriptDependencyRequest } from '@agent-compositor/events';
import { builtinTools, type ToolSpec } from '@agent-compositor/tools';
import { createWorkerWorktrees } from '../packages/app/src/worker-worktrees.js';
import workflowHooks, { dispose as disposeWorkflows, engineFor } from '../plugins/workflows/hooks.js';
import { workflowResult, workflowTemplateSource } from '../plugins/workflows/engine.js';
import workflowManifest from '../plugins/workflows/plugin.json' with { type: 'json' };
import type { WorkflowPlan } from '../plugins/workflows/plan.js';
import {
  listWorkflowJavaScriptTemplates, listWorkflowTemplates, readWorkflowJavaScriptTemplate,
  readWorkflowTemplate, saveWorkflowJavaScriptTemplate, saveWorkflowRunTemplate, saveWorkflowTemplate, templateInvocationPlan,
} from '../plugins/workflows/saved.js';
import { workflowRunTool, workflowTool } from '../plugins/workflows/tools.js';
import { createWorkflowAgUiHandler, createWorkflowHttpHandler, WorkflowWebError, type WorkflowWebAccess, type WorkflowWebRunSource } from '../plugins/workflows/web.js';

interface LoopbackServer {
  port: number;
  timeout(request: Request, seconds: number): void;
  stop(closeConnections?: boolean): Promise<void>;
}

declare const Bun: {
  build(options: { entrypoints: string[]; target: 'browser'; minify: boolean }): Promise<{
    success: boolean; outputs: Blob[]; logs: unknown[];
  }>;
  file(path: URL): Blob & { exists(): Promise<boolean> };
  serve(options: {
    hostname: string;
    port: number;
    fetch(request: Request, listener: LoopbackServer): Response | Promise<Response>;
  }): LoopbackServer;
};

async function loadBrowserAgUi(): Promise<Blob> {
  const compiled = Bun.file(new URL('./web/ag-ui-client.bundle.js', import.meta.url));
  if (await compiled.exists()) return compiled;
  const build = await Bun.build({
    entrypoints: [fileURLToPath(new URL('./web/ag-ui-client.js', import.meta.url))],
    target: 'browser', minify: true,
  });
  if (!build.success || build.outputs.length !== 1) {
    throw new Error('Could not build the browser AG-UI client.', { cause: build.logs });
  }
  return build.outputs[0]!;
}

const browserAgUi = await loadBrowserAgUi();

const git = promisify(execFile);
const demoBaseline = 'Committed baseline for the worktree demo.';
const demoEvidence = 'Review evidence from the isolated worker.\n';
async function prepareDemoWorkerRepository(root: string): Promise<string> {
  const repository = join(root, 'worker-fixture');
  const marker = '.git/compositor-demo-repository';
  if (await readFile(join(repository, marker), 'utf8').catch(() => undefined) === 'worker-fixture\n') return repository;
  const existing = await lstat(repository).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
  if (existing) throw Error('The demo worker repository path already exists without its fixture marker.');

  const staging = await mkdtemp(join(root, '.worker-fixture-'));
  const options = {
    cwd: staging, timeout: 10_000, maxBuffer: 128 * 1024,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  };
  try {
    await git('git', ['init', '--quiet'], options);
    await writeFile(join(staging, 'baseline.txt'), demoBaseline + '\n');
    await git('git', ['add', '--', 'baseline.txt'], options);
    await git('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Workflow Demo',
      '-c', 'user.email=demo@example.invalid', 'commit', '--quiet', '-m', 'Seed workflow fixture'], options);
    await writeFile(join(staging, marker), 'worker-fixture\n');
    try { await rename(staging, repository); }
    catch (error) {
      if (await readFile(join(repository, marker), 'utf8').catch(() => undefined) !== 'worker-fixture\n') throw error;
    }
    return repository;
  } finally { await rm(staging, { force: true, recursive: true }); }
}

const demoPlan: WorkflowPlan = {
  title: 'Demo workflow',
  completion: 'none',
  concurrency: 2,
  stages: [
    { id: 'source', title: 'Review source changes', phase: 'Inspect', prompt: 'DEMO_INSPECT_SOURCE' },
    { id: 'tests', title: 'Check the test plan', phase: 'Inspect', prompt: 'DEMO_INSPECT_TESTS' },
    { id: 'verify', title: 'Summarize release readiness', phase: 'Verify', prompt: 'DEMO_VERIFY', dependsOn: ['source', 'tests'] },
  ],
};

const demoWorkers = new Map([
  ['DEMO_INSPECT_SOURCE', { duration: 3500, result: 'The source changes are ready for a final review.' }],
  ['DEMO_INSPECT_TESTS', { duration: 6000, result: 'The test plan covers approvals and workflow recovery.' }],
  ['DEMO_VERIFY', { duration: 4500, result: 'Source and test reviews are complete. The demo release is ready.' }],
  ['DEMO_BACKGROUND_BASELINE', { duration: 200, result: 'Baseline collected.' }],
  ['DEMO_BACKGROUND_CHANGES', { duration: 4000, result: 'Changes reviewed.' }],
  ['DEMO_NAMED_REVIEW', { duration: 300, result: 'Release evidence collected.' }],
  ['DEMO_REVISION_BASELINE', { duration: 100, result: 'Baseline reviewed.' }],
  ['DEMO_REVISION_TESTS', { duration: 100, result: 'Tests reviewed.' }],
  ['DEMO_REVISION_SUMMARY', { duration: 180, result: 'Initial summary ready.' }],
  ['DEMO_REVISION_SUMMARY_EDITED', { duration: 180, result: 'Revised summary ready.' }],
]);

const demoScript = [
  'phase("Inspect");',
  'await parallel(args.inspect.map(item => () => agent(item.prompt, {label:item.title})));',
  'phase("Verify");',
  'await agent(args.verify.prompt, {label:args.verify.title});',
].join('\n');

const demoJavaScript = [
  'const schema = {type:"object", properties:{report:{type:"string"}}, required:["report"], additionalProperties:false};',
  'const reviews = await parallel(args.items.map(item => ({ agent }) => agent(item.prompt,{schema})));',
  'log("Reviews collected");',
  'return { reviews };',
].join('\n');

const backgroundJavaScript = [
  'const schema = {type:"object", properties:{report:{type:"string"}}, required:["report"], additionalProperties:false};',
  'const baseline = await agent("DEMO_BACKGROUND_BASELINE", {label:"Collect baseline", schema});',
  'log("Baseline collected");',
  'const changes = await agent("DEMO_BACKGROUND_CHANGES\\n" + baseline.report, {label:"Review changes", schema});',
  'return { reports: [baseline, changes] };',
].join('\n');

const namedJavaScript = [
  'const schema = {type:"object", properties:{report:{type:"string"}}, required:["report"], additionalProperties:false};',
  'const review = await agent("DEMO_NAMED_REVIEW\\n" + JSON.stringify(args), {label:"Collect release evidence", schema});',
  'return { request: args, report: review.report };',
].join('\n');

const childReviewJavaScript = [
  'const schema = {type:"object", properties:{report:{type:"string"}}, required:["report"], additionalProperties:false};',
  'const review = await agent("DEMO_NESTED_CHILD_REVIEW\\n" + args.item, {label:"Review " + args.item, schema});',
  'return { item: args.item, report: review.report };',
].join('\n');

const parentReviewJavaScript = [
  'const reviews = await parallel(args.items.map(item => ({workflow}) => workflow("javascript-child-review", {item})));',
  'return { reviews };',
].join('\n');

const workerInputJavaScript = [
  'const schema = {type:"object", properties:{report:{type:"string"}}, required:["report"], additionalProperties:false};',
  'const results = await parallel([',
  '  ({agent}) => agent("DEMO_WORKER_QUESTION", {label:"Choose review scope", schema}),',
  '  ({agent}) => agent("DEMO_WORKER_APPROVAL", {label:"Record review note", schema}),',
  ']);',
  'return { results };',
].join('\n');

const workerActionsJavaScript = [
  'const schema = {type:"object", properties:{report:{type:"string"}}, required:["report"], additionalProperties:false};',
  'const [scope, note] = await parallel([',
  '  ({agent}) => agent("DEMO_WORKER_QUESTION", {label:"Collect scope", schema}),',
  '  ({agent}) => agent("DEMO_WORKER_APPROVAL", {label:"Record note", schema}),',
  ']);',
  'return {scope, note};',
].join('\n');

const liveProgressJavaScript = [
  'const schema = {type:"object", properties:{report:{type:"string"}}, required:["report"], additionalProperties:false};',
  'phase("Plan");',
  'log("Preparing live review");',
  'phase("Inspect");',
  'const scope = await agent("DEMO_WORKER_QUESTION", {label:"Collect review scope", schema});',
  'phase("Summarize");',
  'log("Review scope received");',
  'const note = await agent("DEMO_WORKER_APPROVAL", {label:"Publish review note", schema});',
  'log("Live review complete");',
  'return { scope, note };',
].join('\n');

const workerOptionsJavaScript = [
  'const schema = {type:"object", properties:{profile:{type:"string"},reasoningEffort:{type:"string"},recorder:{type:"boolean"}}, required:["profile","reasoningEffort","recorder"], additionalProperties:false};',
  'return await parallel([',
  '  ({agent}) => agent("DEMO_WORKER_OPTIONS", {label:"Inspect source", profile:"review", effort:"low", disallowedTools:["record_demo_note"], schema}),',
  '  ({agent}) => agent("DEMO_WORKER_OPTIONS", {label:"Check result", profile:"verify", effort:"high", schema}),',
  ']);',
].join('\n');

const demoWorkerTypes = {
  reader: {
    description: 'Inspect committed source metadata.',
    instructions: 'Use the read tool to inspect source metadata. Summarize read-only evidence.',
    profile: 'review', reasoningEffort: 'low', allowedTools: ['read'],
  },
  writer: {
    description: 'Record a short review note after approval.',
    instructions: 'Record a short review note after approval. Keep its content tied to the requested review.',
    profile: 'verify', reasoningEffort: 'high', allowedTools: ['record_demo_note'],
  },
};
const workerTypesJavaScript = [
  'const schema = {type:"object", properties:{role:{type:"string"},profile:{type:"string"},reasoningEffort:{type:"string"},read:{type:"boolean"},recorder:{type:"boolean"}}, required:["role","profile","reasoningEffort","read","recorder"], additionalProperties:false};',
  'return await parallel([',
  '  ({agent}) => agent("DEMO_WORKER_TYPE", {label:"Inspect as reader", agentType:"reader", schema}),',
  '  ({agent}) => agent("DEMO_WORKER_TYPE", {label:"Inspect as writer", agentType:"writer", schema}),',
  ']);',
].join('\n');

const workerTelemetryJavaScript = 'return await agent("DEMO_WORKER_TELEMETRY", {label:"Observe worker activity"});';

const workerWorktreeJavaScript = [
  'const [baseline, evidence] = await parallel([',
  '  ({agent}) => agent("DEMO_WORKTREE_BASELINE", {label:"Read committed baseline", isolation:"worktree"}),',
  '  ({agent}) => agent("DEMO_WORKTREE_EVIDENCE", {label:"Save review evidence", isolation:"worktree"}),',
  ']);',
  'return {baseline, evidence};',
].join('\n');

const longReviewJavaScript = [
  '// LONG_REVIEW_SNAPSHOT_START · Полный исходник 🧪',
  '// Review fixture line.\n'.repeat(2450),
  '// LONG_REVIEW_SNAPSHOT_END',
  'return { reviewed: true, input: args };',
].join('\n');

function revisionJavaScript(summary: string) {
  return [
    'const schema = {type:"object", properties:{report:{type:"string"}}, required:["report"], additionalProperties:false};',
    'const baseline = await agent("DEMO_REVISION_BASELINE", {key:"baseline", label:"Review baseline", schema});',
    'const tests = await agent("DEMO_REVISION_TESTS\\n" + baseline.report, {key:"tests", label:"Review tests", schema});',
    `const summary = await agent(${JSON.stringify(summary + '\n')} + tests.report, {key:"summary", label:"Summarize findings", schema});`,
    'return { baseline: baseline.report, tests: tests.report, summary: summary.report };',
  ].join('\n');
}

const provider: ModelProvider = {
  name: 'local-demo',
  async *complete({ messages, signal, tools, profile, reasoningEffort }) {
    const prompts = messages.filter(message => message.role === 'user');
    const fullPrompt = prompts.at(-1)?.content ?? '';
    const prompt = fullPrompt.slice(0, 1200);
    const last = messages.at(-1);
    const childReview = /^DEMO_NESTED_CHILD_REVIEW\n(tests|docs)$/.exec(prompt);
    if (childReview && last?.role === 'user') {
      yield { type: 'tool_call', id: 'demo-child-review', name: 'StructuredOutput', args: { report: `Reviewed ${childReview[1]}.` } };
      yield { type: 'finish', reason: 'tool_calls' };
      return;
    }
    if (prompt === 'DEMO_WORKER_TYPE' && last?.role === 'user') {
      const role = Object.entries(demoWorkerTypes).find(([, definition]) =>
        messages.some(message => message.role === 'system' && message.content.includes(definition.instructions)))?.[0];
      yield { type: 'tool_call', id: 'observed-worker-type', name: 'StructuredOutput', args: {
        role: role ?? 'missing', profile: profile ?? 'default', reasoningEffort: reasoningEffort ?? 'default',
        read: tools.some(tool => tool.name === 'read'), recorder: tools.some(tool => tool.name === 'record_demo_note'),
      } };
      yield { type: 'finish', reason: 'tool_calls' };
      return;
    }
    if (prompt === 'DEMO_WORKTREE_BASELINE' || prompt === 'DEMO_WORKTREE_EVIDENCE') {
      const reading = prompt === 'DEMO_WORKTREE_BASELINE';
      if (last?.role === 'user') {
        while (core.getState() === 'running') await delay(25, undefined, { signal });
        yield reading
          ? { type: 'tool_call', id: 'worktree-read', name: 'read', args: { path: 'baseline.txt' } }
          : { type: 'tool_call', id: 'worktree-write', name: 'write', args: { path: 'review-evidence.txt', content: demoEvidence } };
        yield { type: 'finish', reason: 'tool_calls' };
        return;
      }
      if (last?.role === 'tool') {
        let written = false;
        try { written = JSON.parse(last.content)?.bytes === Buffer.byteLength(demoEvidence); } catch { /* Tool denial is text. */ }
        yield { type: 'text_delta', text: reading
          ? last.content.includes(demoBaseline) ? 'Committed baseline found.' : 'Baseline unavailable.'
          : written ? 'Evidence written.' : 'Evidence not written.' };
        yield { type: 'finish', reason: 'stop' };
        return;
      }
    }
    if (prompt === 'DEMO_WORKER_TELEMETRY') {
      if (last?.role === 'user') {
        while (core.getState() === 'running') await delay(25, undefined, { signal });
        yield { type: 'usage', inputTokens: 18, outputTokens: 5 };
        yield { type: 'tool_call', id: 'telemetry-note', name: 'record_demo_note', args: { text: 'Worker activity captured' } };
        yield { type: 'finish', reason: 'tool_calls' };
        return;
      }
      if (last?.role === 'tool') {
        yield { type: 'usage', inputTokens: 7, outputTokens: 2 };
        yield { type: 'text_delta', text: 'Worker activity recorded.' };
        yield { type: 'finish', reason: 'stop' };
        return;
      }
    }
    if (prompt === 'DEMO_WORKER_OPTIONS' && last?.role === 'user') {
      yield { type: 'tool_call', id: 'observed-worker-options', name: 'StructuredOutput', args: {
        profile: profile ?? 'default', reasoningEffort: reasoningEffort ?? 'default',
        recorder: tools.some(tool => tool.name === 'record_demo_note'),
      } };
      yield { type: 'finish', reason: 'tool_calls' };
      return;
    }
    if (prompt === 'DEMO_WORKER_QUESTION' || prompt === 'DEMO_WORKER_APPROVAL') {
      const question = prompt === 'DEMO_WORKER_QUESTION';
      if (last?.role === 'user') {
        // The fixture asks after the launching turn releases the conversation.
        while (core.getState() === 'running') await delay(25, undefined, { signal });
        if (question) yield { type: 'tool_call', id: 'review-scope', name: 'ask_questions', args: {
          title: 'Choose review scope', questions: [
            { id: 'scope', question: 'Which checks should this worker review?', options: ['Tests', 'Docs'], allowOther: false },
          ],
        } };
        else yield { type: 'tool_call', id: 'review-note', name: 'record_demo_note', args: { text: 'Workflow review noted' } };
        yield { type: 'finish', reason: 'tool_calls' };
        return;
      }
      if (last?.role === 'tool') {
        let report = question ? 'Scope not selected' : 'Note denied';
        try {
          const output = JSON.parse(last.content);
          if (question && typeof output?.answers?.[0]?.selected?.[0] === 'string') {
            report = `Scope: ${output.answers[0].selected[0]}`;
          } else if (!question && typeof output === 'string' && output.startsWith('Saved note ')) {
            report = 'Note saved';
          }
        } catch { /* Declined or skipped calls can return text. */ }
        yield { type: 'tool_call', id: 'review-result', name: 'StructuredOutput', args: { report } };
        yield { type: 'finish', reason: 'tool_calls' };
        return;
      }
    }
    const worker = last?.role === 'user' ? demoWorkers.get(prompt.split('\n', 1)[0]) : undefined;
    if (worker) {
      await delay(worker.duration, undefined, { signal });
      if (tools?.some(tool => tool.name === 'StructuredOutput')) {
        yield { type: 'tool_call', id: 'demo-structured-review', name: 'StructuredOutput', args: { report: worker.result } };
        yield { type: 'finish', reason: 'tool_calls' };
        return;
      }
      yield { type: 'text_delta', text: worker.result };
      yield { type: 'finish', reason: 'stop' };
      return;
    }
    const save = /^save a demo note:\s*([\s\S]+)$/i.exec(prompt);
    const questions = /^ask me a question[.!]?$/i.test(prompt);
    const runWorkflow = /^run a demo workflow[.!]?$/i.test(prompt);
    const runJavaScript = /^run a javascript workflow[.!]?$/i.test(prompt);
    const startBackgroundJavaScript = /^start a background javascript workflow[.!]?$/i.test(prompt);
    const named = /^Start saved JavaScript workflow (project|user)\/([a-z0-9][a-z0-9-]{0,63})(?: from ([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}))?(?:\r?\n([\s\S]+))?$/.exec(fullPrompt);
    if (last?.role === 'user' && (save || questions || runWorkflow || runJavaScript || startBackgroundJavaScript || named)) {
      if (save) yield { type: 'tool_call', id: `note-${prompts.length}`, name: 'record_demo_note', args: { text: save[1] } };
      else if (runWorkflow) yield {
        type: 'tool_call', id: `workflow-${prompts.length}`, name: 'workflow_run',
        args: {
          action: 'start', title: demoPlan.title, completion: demoPlan.completion, concurrency: demoPlan.concurrency,
          script: demoScript,
          args: { inspect: demoPlan.stages.slice(0, 2), verify: demoPlan.stages[2] },
        },
      };
      else if (runJavaScript) yield {
        type: 'tool_call', id: `workflow-js-${prompts.length}`, name: 'workflow',
        args: { language: 'javascript', code: demoJavaScript, args: { items: demoPlan.stages.slice(0, 2) } },
      };
      else if (startBackgroundJavaScript) yield {
        type: 'tool_call', id: `workflow-bg-js-${prompts.length}`, name: 'workflow_run',
        args: {
          action: 'start', language: 'javascript', code: backgroundJavaScript,
          title: 'Background JavaScript review', completion: 'none',
        },
      };
      else if (named) {
        const [, scope, name, resumeFromRunId, body] = named;
        const dependencyPrefix = 'Workflow dependencies: ';
        let json: string | undefined = body;
        let dependencies: WorkflowJavaScriptDependencyRequest[] | undefined;
        if (body?.startsWith(dependencyPrefix)) {
          const lineBreak = body.indexOf('\n');
          const line = lineBreak === -1 ? body : body.slice(0, lineBreak);
          json = lineBreak === -1 ? undefined : body.slice(lineBreak + 1);
          try {
            dependencies = workflowJavaScriptDependencyRequestsSchema.parse(JSON.parse(line.slice(dependencyPrefix.length)));
          } catch {
            yield { type: 'text_delta', text: 'Enter valid workflow dependencies for the saved workflow.' };
            yield { type: 'finish', reason: 'stop' };
            return;
          }
        }
        let args: unknown;
        try {
          if (json !== undefined) args = JSON.parse(json);
        } catch {
          yield { type: 'text_delta', text: 'Enter valid JSON arguments for the saved workflow.' };
          yield { type: 'finish', reason: 'stop' };
          return;
        }
        yield { type: 'tool_call', id: `workflow-named-js-${prompts.length}`, name: 'workflow_run', args: {
          action: 'start', language: 'javascript', scope, name, completion: 'none',
          ...(args === undefined ? {} : { args }),
          ...(dependencies?.length ? { dependencies } : {}),
          ...(resumeFromRunId ? { resumeFromRunId } : {}),
        } };
      }
      else yield { type: 'tool_call', id: `questions-${prompts.length}`, name: 'ask_questions', args: {
        title: 'Plan the next demo', questions: [
          { id: 'topic', question: 'Choose a topic', options: ['Streaming', 'Workflows'], allowOther: false },
          { id: 'details', question: 'Which details should it cover?', options: ['Setup', 'Examples'], multi: true },
        ],
      } };
      yield { type: 'finish', reason: 'tool_calls' };
      return;
    }

    let text = `I received your prompt:\n\n${prompt}\n\n` +
      `This is prompt ${prompts.length} in the current conversation. The local demo provider streams this reply through AgentCore.`;
    if (save && last?.role === 'tool') {
      try {
        const result: unknown = JSON.parse(last.content);
        text = typeof result === 'string' && result.startsWith('Saved note ') ? result : 'No note was saved.';
      } catch { text = 'No note was saved.'; }
    } else if ((runWorkflow || startBackgroundJavaScript || named) && last?.role === 'tool') {
      text = 'The demo workflow could not start.';
      try {
        const run = JSON.parse(last.content) as { id?: string };
        if (run.id) {
          const kind = startBackgroundJavaScript || named ? 'background JavaScript workflow' : 'workflow';
          text = `Started ${kind} ${run.id}. Track its progress in Workflows.`;
        }
      } catch { /* Tool denials use a text explanation. */ }
    } else if (runJavaScript && last?.role === 'tool') {
      text = 'The JavaScript workflow could not finish.';
      try {
        const result = JSON.parse(last.content) as { ran?: number; replayed?: number; output?: { reviews?: { report?: string }[] } };
        const reviews = result.output?.reviews;
        if (typeof result.ran === 'number' && typeof result.replayed === 'number' &&
          reviews?.length === 2 && reviews.every(review => typeof review?.report === 'string')) {
          text = `JavaScript workflow finished. Worker calls: ${result.ran}. Replayed results: ${result.replayed}.`;
        }
      } catch { /* Tool denials use a text explanation. */ }
    } else if (questions && last?.role === 'tool') {
      try {
        const { answers } = JSON.parse(last.content) as { answers: { selected: string[]; text?: string }[] };
        if (!Array.isArray(answers) || !answers.length) throw Error('Missing answers');
        text = `Your choices: ${answers.flatMap(answer => [...answer.selected, ...(answer.text ? [answer.text] : [])]).join(', ')}.`;
      } catch { text = 'The questionnaire was skipped.'; }
    }
    for (const chunk of text.match(/\S+\s*|\s+/gu) ?? []) {
      await delay(70, undefined, { signal });
      yield { type: 'text_delta', text: chunk };
    }
    yield { type: 'finish', reason: 'stop' };
  },
};

const notes: string[] = [];
const noteTool: ToolSpec = {
  name: 'record_demo_note',
  description: 'Save a note for this demo process.',
  parameters: { type: 'object', properties: { text: { type: 'string', maxLength: 1200 } }, required: ['text'] },
  describe: () => ({ tool: 'record_demo_note' }),
  async execute(_context, input) {
    const { text } = input as { text: string };
    notes.push(text);
    return { ok: true, data: `Saved note ${notes.length} in memory: ${text}` };
  },
};
const interactions = createAgentWebInteractions({
  previewApproval(request) {
    if (['workflow', 'workflow_run'].includes(request.tool) && request.input && typeof request.input === 'object' &&
      'language' in request.input && request.input.language === 'javascript') {
      const preview = request.tool === 'workflow_run'
        ? 'Start this background JavaScript with permission-gated agents:'
        : 'Run this JavaScript with permission-gated agents:';
      // Make layout controls visible in the review without changing the parsed snapshot.
      const document = JSON.stringify(request.input).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, char =>
        char.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
      const inline = `${preview}\n${document}`;
      return inline.length <= 8_000 ? inline : { preview, document };
    }
    if (request.tool === 'write' && request.input && typeof request.input === 'object') {
      return JSON.stringify(request.input);
    }
    if (request.tool !== noteTool.name || !request.input || typeof request.input !== 'object' || !('text' in request.input)) return undefined;
    return `Save in memory: ${String(request.input.text)}`;
  },
});
const port = Number(process.env.COMPOSITOR_WEB_PORT ?? 4717);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('COMPOSITOR_WEB_PORT must be a valid port');
const persistentState = process.env.COMPOSITOR_WEB_STATE;
const root = persistentState ? resolve(persistentState) : await mkdtemp(join(tmpdir(), 'compositor-web-'));
const workspace = join(root, 'project');
const home = join(root, 'home');
await Promise.all([mkdir(workspace, { recursive: true, mode: 0o700 }), mkdir(home, { recursive: true, mode: 0o700 })]);
const storage = new ProjectStorage(workspace, { AGENT_HOME: home });
await storage.init();
if (!await readWorkflowTemplate(storage.paths, 'project', 'release-review')) {
  await saveWorkflowTemplate(storage.paths, 'project', 'release-review', { ...demoPlan, title: 'Release review' });
}
for (const [name, source] of [
  ['javascript-review', namedJavaScript],
  ['javascript-parent-review', parentReviewJavaScript],
  ['javascript-child-review', childReviewJavaScript],
  ['javascript-worker-input', workerInputJavaScript],
  ['javascript-worker-actions', workerActionsJavaScript],
  ['javascript-worker-options', workerOptionsJavaScript],
  ['javascript-worker-types', workerTypesJavaScript],
  ['javascript-worker-telemetry', workerTelemetryJavaScript],
  ['javascript-worker-worktree', workerWorktreeJavaScript],
  ['javascript-live-progress', liveProgressJavaScript],
  ['javascript-long-review', longReviewJavaScript],
  ['javascript-revision-base', revisionJavaScript('DEMO_REVISION_SUMMARY')],
  ['javascript-revision', revisionJavaScript('DEMO_REVISION_SUMMARY_EDITED')],
]) {
  if (await readWorkflowJavaScriptTemplate(storage.paths, 'project', name)) continue;
  try { await saveWorkflowJavaScriptTemplate(storage.paths, 'project', name, source); }
  catch (error) {
    if (!await readWorkflowJavaScriptTemplate(storage.paths, 'project', name)) throw error;
  }
}
const worktreeAdapter = createWorkerWorktrees(storage.paths.state);
let demoWorkerRepo: Promise<string> | undefined;
const demoFileTools = builtinTools.filter(tool => tool.name === 'read' || tool.name === 'write');
const core = new AgentCore({
  cwd: workspace, provider, tools: [noteTool, workflowRunTool, workflowTool, ...demoFileTools],
  toolNames: [noteTool.name, 'ask_questions', 'workflow_run', 'workflow', 'read', 'write'], controlTools: ['ask_questions'],
  createSubagentWorktree: async request => {
    demoWorkerRepo ??= prepareDemoWorkerRepository(root).catch(error => { demoWorkerRepo = undefined; throw error; });
    return worktreeAdapter({ ...request, cwd: await demoWorkerRepo });
  },
  subagentTypes: demoWorkerTypes,
  storage,
  plugins: [{ manifest: { ...workflowManifest, trust: 'trusted' }, hooks: workflowHooks }],
  rules: [
    { tool: noteTool.name, decision: 'ask', reason: 'The demo will append the shown note to memory.' },
    { tool: 'write', decision: 'ask', reason: 'Review the exact file and content before writing.' },
    { tool: workflowRunTool.name, decision: 'allow' },
    { tool: workflowTool.name, decision: 'ask' },
  ],
  ...interactions.callbacks,
});
await core.start();
const turn = createAgentTurnHandler({ resolveCore: () => core, interactions });
const approvalDocumentPath = '/ag-ui/approval-document';
const workflowStatePath = '/ag-ui/workflows';
// This loopback demo serves one local principal. Shared hosts use their authenticated identity.
const demoPrincipal = 'loopback-demo';
const agUi = createAgentAgUiHandler({
  resolveCore: (_request, threadId) => threadId === core.sessionId ? core
    : Response.json({ code: 'thread_not_found', error: 'This conversation is unavailable.' }, { status: 404 }),
  interactions,
  interruptMode: 'resume',
  approvalDocumentPath,
  resolveApprovalOwner: () => demoPrincipal,
});
type WorkflowAccess = Pick<WorkflowWebAccess, 'list' | 'status' | 'control'>;
type WorkflowServiceInput = { action: 'list' | 'status'; id?: string } | Parameters<WorkflowAccess['control']>[0];
async function workflowService<T>(input: WorkflowServiceInput, signal?: AbortSignal): Promise<T | undefined> {
  const result = await core.host.emit('service.workflow.run', input, signal);
  const response = result.value as { value?: T; deny?: string } | undefined;
  if (response?.deny === 'Unknown workflow') return;
  if (response?.deny) throw new WorkflowWebError('conflict');
  if (result.faults.length || response?.value === undefined) throw new WorkflowWebError('unavailable');
  return response.value;
}
function withCapabilities(run: WorkflowWebRunSource | undefined) {
  if (!run) return;
  const canInteract = interactions.backgroundInteractions(core, demoPrincipal, run.id) !== undefined;
  return {
    ...run, canRevise: run.kind === 'javascript' && run.status !== 'running' && run.canControl !== false,
    canInteract, canControlWorkers: canInteract && workflowEngine.canControlJavaScriptWorkers(run.id),
  };
}
function ownedWorkflowOperation<T>(work: () => T): T {
  return core.withBackgroundHumanOwner(interactions.backgroundOwner(core, demoPrincipal), work);
}
const workflowEngine = engineFor({ cwd: workspace, stateDir: storage.paths.state, request: async () => {
  throw Error('The workflows service owns worker dispatch.');
} });
const workflowAccess: WorkflowWebAccess = {
  async list(signal) {
    return (await workflowService<Awaited<ReturnType<WorkflowAccess['list']>>>({ action: 'list' }, signal)) ?? [];
  },
  status: (id, signal) => workflowService<WorkflowWebRunSource>({ action: 'status', id }, signal).then(withCapabilities),
  async workerActivity({ id, stageId }, signal) {
    signal.throwIfAborted();
    await workflowEngine.load();
    signal.throwIfAborted();
    const stage = workflowEngine.runs.get(id)?.stages.find(item => item.id === stageId);
    return stage && (stage.attemptHistory ?? []);
  },
  control: (input, signal) => ownedWorkflowOperation(() => workflowService<WorkflowWebRunSource>(input, signal)).then(withCapabilities),
  async controlWorker({ id, stageId, action, attempt }, signal) {
    signal.throwIfAborted();
    if (interactions.backgroundInteractions(core, demoPrincipal, id) === undefined) throw new WorkflowWebError('forbidden');
    try {
      return withCapabilities(workflowResult(await workflowEngine.controlJavaScriptWorker(id, stageId, action === 'retryWorker' ? 'retry' : 'skip', attempt, signal)));
    } catch {
      throw new WorkflowWebError('conflict');
    }
  },
  async listInteractions(id, signal) {
    const pending = interactions.backgroundInteractions(core, demoPrincipal, id);
    if (!pending?.length) return pending;
    const run = await workflowService<WorkflowWebRunSource>({ action: 'status', id }, signal);
    const labels = new Map(run?.stages.map(stage => [stage.agentId, stage.title]));
    return interactions.backgroundInteractions(core, demoPrincipal, id)?.map(entry => ({
      ...entry, agentLabel: labels.get(entry.agentId),
    }));
  },
  answerInteraction: ({ id, requestId, answer }) =>
    interactions.respondToBackgroundInteraction(core, demoPrincipal, id, requestId, answer),
  interactionDocument: ({ id, requestId }) => interactions.backgroundApprovalDocument(core, demoPrincipal, id, requestId),
  async listTemplates() {
    const [graphs, scripts] = await Promise.all([
      listWorkflowTemplates(storage.paths), listWorkflowJavaScriptTemplates(storage.paths),
    ]);
    return [...graphs, ...scripts.map(entry => ({ ...entry, kind: 'javascript' as const }))];
  },
  async startTemplate({ scope, name, input }, signal) {
    const plan = await readWorkflowTemplate(storage.paths, scope, name);
    if (!plan) return;
    const result = await ownedWorkflowOperation(() => core.invokeUserTool('workflow_run', {
      ...templateInvocationPlan(plan, input), action: 'start',
    }, { signal }));
    if (!result.ok) throw new WorkflowWebError('conflict');
    return result.output as Awaited<ReturnType<NonNullable<WorkflowWebAccess['startTemplate']>>>;
  },
  async saveTemplate({ id, scope, name }, signal) {
    signal.throwIfAborted();
    await workflowEngine.refresh();
    signal.throwIfAborted();
    const run = workflowEngine.runs.get(id);
    if (!run) return;
    const source = workflowTemplateSource(run);
    if (!source) throw new WorkflowWebError('conflict');
    try { await saveWorkflowRunTemplate(storage.paths, scope, name, source, signal); }
    catch { throw new WorkflowWebError('conflict'); }
    return { scope, name, ...(source.kind === 'javascript' ? { kind: source.kind } : {}) };
  },
};
const workflow = createWorkflowHttpHandler({ resolveWorkflow: () => workflowAccess });
const workflowState = createWorkflowAgUiHandler({
  path: workflowStatePath,
  resolveWorkflow: (_request, { threadId }) => threadId === core.sessionId
    ? {
        ...workflowAccess,
        subscribe(listener, workflowId) {
          const stopEngine = workflowEngine.onChange(listener);
          const stopInteractions = workflowId
            ? interactions.subscribeBackgroundInteractions(core, demoPrincipal, workflowId, listener) : undefined;
          return () => { stopEngine(); stopInteractions?.(); };
        },
      }
    : Response.json({ code: 'thread_not_found', error: 'This conversation is unavailable.' }, {
        status: 404, headers: { 'cache-control': 'no-store' },
      }),
});
const assets = new Map([
  ['/', 'index.html'],
  ['/demo.css', 'demo.css'],
  ['/demo.js', 'demo.js'],
  ['/workflows.js', 'workflows.js'],
]);

const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  async fetch(request, listener) {
    const origin = `http://127.0.0.1:${listener.port}`;
    const url = new URL(request.url);
    if (url.origin !== origin || request.headers.get('host') !== url.host) {
      return new Response('Invalid host.', { status: 403 });
    }
    const workflowStateRequest = url.pathname === workflowStatePath;
    const agUiRequest = url.pathname === '/ag-ui' || url.pathname === approvalDocumentPath || workflowStateRequest;
    if (url.pathname === '/turn' || agUiRequest ||
      url.pathname === '/workflows' || url.pathname.startsWith('/workflows/')) {
      const requestOrigin = request.headers.get('origin');
      const fetchSite = request.headers.get('sec-fetch-site');
      if ((request.method !== 'GET' && requestOrigin !== origin) ||
        (requestOrigin !== null && requestOrigin !== origin) ||
        (fetchSite !== null && !['same-origin', 'none'].includes(fetchSite))) {
        return Response.json({ code: 'invalid_origin', error: 'Open the demo from the local address.' }, { status: 403 });
      }
      if (url.pathname === '/ag-ui' && request.method === 'GET') return Response.json({
        protocol: 'ag-ui', protocolVersion: '1.0', interruptMode: 'resume', threadId: core.sessionId,
        features: { backgroundJavaScript: true, approvalDocuments: true, workflowInteractions: true, workflowState: true, workflowDependencies: true },
      }, { headers: { 'cache-control': 'no-store' } });
      if (url.pathname === '/workflows' || url.pathname.startsWith('/workflows/')) return workflow(request);
      const handler = workflowStateRequest ? workflowState : agUiRequest ? agUi : turn;
      const response = await handler(request);
      const contentType = response.headers.get('content-type')?.split(';', 1)[0];
      if (contentType === 'application/x-ndjson' || contentType === 'text/event-stream') listener.timeout(request, 0);
      return response;
    }
    const asset = assets.get(url.pathname);
    const body = url.pathname === '/ag-ui-client.js' ? browserAgUi
      : asset && Bun.file(new URL(`./web/${asset}`, import.meta.url));
    if (!body || !['GET', 'HEAD'].includes(request.method)) return new Response('Not found.', { status: 404 });
    return new Response(body, { headers: {
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'x-content-type-options': 'nosniff',
    } });
  },
});

console.log(`Open http://127.0.0.1:${server.port}/`);
let closing = false;
const close = async () => {
  if (closing) return;
  closing = true;
  await server.stop(true);
  await disposeWorkflows();
  await core.close();
  if (!persistentState) await rm(root, { recursive: true, force: true });
};
process.once('SIGINT', () => { void close(); });
process.once('SIGTERM', () => { void close(); });
