import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentAgUiHandler, createAgentWebInteractions, type ModelProvider } from '@agent-compositor/core';
import { expect, it } from 'vitest';
import { saveWorkflowJavaScriptTemplate } from '../../../plugins/workflows/saved.js';
import { buildAppWithPlugins } from './plugin-fixture.js';

const approvalDocumentPath = '/ag-ui/approval-document';
const marker = 'PRIVATE_LONG_WORKFLOW_SOURCE 🧪';
const source = [
  `// ${marker}`,
  "export const meta = { name: 'review-snapshot', title: 'Review the snapshot', description: 'Verify the reviewed input', phases: [{ title: 'Inspect', detail: 'Check the input length' }] };",
  '// Workflow fixture code.\n'.repeat(2400),
  'return { approved: true, size: args.payload.length, label: args.label };',
].join('\n');

function post(path: string, body: unknown) {
  return new Request(`http://localhost${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

function events(text: string) {
  return text.split('\n\n').filter(Boolean).map(frame => JSON.parse(frame.slice('data: '.length)));
}

it('executes the reviewed long script and large JSON inputs through an owned AG-UI approval', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-approval-document-app-'));
  const args = { payload: 'é'.repeat(120 * 1024), label: 'полный снимок' };
  const input = { action: 'start', language: 'javascript', name: 'long-review', completion: 'none', args, maxTokensTotal: 45_000 };
  const providerReads: boolean[] = [];
  let id: string | undefined;
  const provider: ModelProvider = {
    name: 'long-approval-fixture',
    async *complete({ messages }) {
      providerReads.push(JSON.stringify(messages).includes(marker));
      const last = messages.at(-1);
      if (last?.role === 'user' && last.content === 'Start the saved workflow') {
        yield { type: 'tool_call', id: 'long-workflow', name: 'workflow_run', args: input };
        yield { type: 'finish', reason: 'tool_calls' };
      } else if (last?.role === 'tool') {
        id = JSON.parse(last.content).id;
        yield { type: 'text_delta', text: 'Started the reviewed workflow.' };
        yield { type: 'finish', reason: 'stop' };
      }
    },
  };
  let app: Awaited<ReturnType<typeof buildAppWithPlugins>> | undefined;
  try {
    app = await buildAppWithPlugins({
      cwd, env: { HOME: cwd, AGENT_HOME: join(cwd, 'state') }, provider, agentHub: false,
      pluginDirs: [join(process.cwd(), 'plugins', 'workflows')],
      fixedConfig: {
        permissions: { rules: [{ tool: 'workflow_run', decision: 'allow' }] },
        compaction: { enabled: false },
        agent: { verifyCompletion: false, skills: false, projectContext: false, fileReferences: false },
      },
    });
    const file = await saveWorkflowJavaScriptTemplate(app.storage.paths, 'project', input.name, source);
    const interactions = createAgentWebInteractions({
      previewApproval: request => request.tool === 'workflow_run'
        ? { preview: 'Review the entire workflow', document: JSON.stringify(request.input) }
        : undefined,
    });
    const core = app.createCore(interactions.callbacks.onApproval, interactions.callbacks.onAsk);
    const toolFailures: unknown[] = [];
    core.subscribe(event => {
      if (event.kind === 'catalog' && (event.event === 'turn.failed' || (event.event === 'tool.result' && !event.input.ok))) {
        toolFailures.push(event.input.error);
      }
    });
    const handle = createAgentAgUiHandler({
      resolveCore: () => core, interactions, interruptMode: 'resume', approvalDocumentPath,
      resolveApprovalOwner: () => 'fixture-user',
    });
    const threadId = core.sessionId;
    const first = await handle(post('/ag-ui', {
      threadId, runId: 'start', messages: [{ id: 'prompt', role: 'user', content: 'Start the saved workflow' }],
    }));
    expect(first.status).toBe(200);
    const firstText = await first.text();
    expect(firstText.includes(marker)).toBe(false);
    const [interrupt] = events(firstText).at(-1).outcome.interrupts;
    expect(interrupt.metadata.compositor).toMatchObject({
      kind: 'approval', preview: 'Review the entire workflow',
      document: { bytes: expect.any(Number), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    expect(interrupt.metadata.compositor.document.bytes).toBeGreaterThan(300 * 1024);
    expect((await core.host.emit('service.workflow.run', { action: 'list' })).value).toEqual({ value: [] });

    await writeFile(file, 'return { approved: false };');
    const lookup = { threadId, runId: 'start', interruptId: interrupt.id };
    const document = await handle(post(approvalDocumentPath, lookup));
    expect(document.status).toBe(200);
    const receipt = document.headers.get('x-compositor-approval-receipt');
    expect(receipt).toBeTruthy();
    const text = await document.text();
    expect(Buffer.byteLength(text)).toBe(interrupt.metadata.compositor.document.bytes);
    expect(createHash('sha256').update(text).digest('hex')).toBe(interrupt.metadata.compositor.document.sha256);
    const snapshot = JSON.parse(text);
    expect(snapshot.maxTokensTotal).toBe(45_000);
    expect(snapshot.title).toBe('Review the snapshot');
    expect(snapshot.code === source).toBe(true);
    expect(snapshot.args.payload === args.payload && snapshot.args.label === args.label).toBe(true);

    const resumed = await handle(post('/ag-ui', {
      threadId, runId: 'approved', parentRunId: 'start', messages: [],
      resume: [{ interruptId: interrupt.id, status: 'resolved', payload: { approved: true, receipt } }],
    }));
    expect(resumed.status).toBe(200);
    const resumedText = await resumed.text();
    const finished = events(resumedText).at(-1);
    expect(finished, [finished?.message, finished?.outcome?.type, core.failure, ...toolFailures].filter(Boolean).join(' / ').slice(0, 700))
      .toMatchObject({ type: 'RUN_FINISHED', result: { text: 'Started the reviewed workflow.' } });
    expect(resumedText.includes(marker)).toBe(false);
    expect(id).toBeTruthy();
    const status = await core.host.emit('service.workflow.run', { action: 'status', id, waitMs: 4_000 });
    expect(status.value).toMatchObject({ value: { id, title: 'Review the snapshot', status: 'completed', maxTokensTotal: 45_000, javascript: {
      phases: ['Inspect'], metadata: { name: 'review-snapshot', phases: [{ title: 'Inspect', detail: 'Check the input length' }] }, output: {
      approved: true, size: args.payload.length, label: args.label,
    } } } });
    expect(JSON.stringify(status.value).includes(marker)).toBe(false);
    expect(providerReads).toEqual([false, false]);
    expect((await handle(post(approvalDocumentPath, lookup))).status).toBe(404);
  } finally {
    await app?.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 10_000);
