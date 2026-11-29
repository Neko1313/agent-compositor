import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentTurnHandler, createAgentWebInteractions, type AgentTurnEvent, type ModelProvider } from '@agent-compositor/core';
import { expect, it } from 'vitest';
import { buildAppWithPlugins } from './plugin-fixture.js';

const endpoint = 'http://localhost/conversation';
const post = (body: unknown) => new Request(endpoint, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

it('uses the loaded workflows plugin and existing approval gate from an HTTP host', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-workflow-web-'));
  const stages = [{ id: 'verify', prompt: 'CHECK_THE_WORKFLOW_FIXTURE', phase: 'Verify' }];
  let workers = 0;
  const provider: ModelProvider = {
    name: 'workflow-web-fixture',
    async *complete({ messages }) {
      const latest = messages.at(-1)!;
      if (latest.role === 'user' && latest.content.startsWith('CHECK_THE_WORKFLOW_FIXTURE\n')) {
        workers++;
        yield { type: 'text_delta', text: 'Worker verified the fixture.' };
      } else if (latest.role === 'user' && latest.content === 'Start the fixture workflow') {
        yield { type: 'tool_call', name: 'workflow_run', id: 'start-workflow', args: {
          action: 'start', completion: 'none', title: 'Fixture workflow', stages,
        } };
        yield { type: 'finish', reason: 'tool_calls' };
        return;
      } else if (latest.role === 'tool') {
        let runId: string | undefined;
        try { runId = JSON.parse(latest.content).id; } catch { /* Denied tool calls return a text explanation. */ }
        yield { type: 'text_delta', text: runId
          ? `Run ${runId} is available in /workflows. [workflow running]`
          : 'The workflow was declined.' };
      } else {
        yield { type: 'text_delta', text: 'Workflow start request handled.' };
      }
      yield { type: 'finish', reason: 'stop' };
    },
  };
  const interactions = createAgentWebInteractions({ previewApproval: request =>
    request.tool === 'workflow_run' ? JSON.stringify(request.input) : undefined });
  const app = await buildAppWithPlugins({
    cwd, env: { AGENT_HOME: join(cwd, 'state') }, provider, agentHub: false,
    pluginDirs: [join(process.cwd(), 'plugins/workflows')],
    fixedConfig: { permissions: { rules: [{ tool: 'workflow_run', readOnly: false, decision: 'ask' }] } },
  });
  try {
    const core = app.createCore(interactions.callbacks.onApproval, interactions.callbacks.onAsk);
    const handler = createAgentTurnHandler({ resolveCore: () => core, interactions });
    for (const allow of [false, true]) {
      const response = await handler(post({ text: 'Start the fixture workflow' }));
      expect(response.status).toBe(200);
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      let approvedRequest = false;
      let terminal: AgentTurnEvent | undefined;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const lines = (buffer + value).split('\n');
          buffer = lines.pop()!;
          for (const line of lines) {
            const event: AgentTurnEvent = JSON.parse(line);
            terminal = event;
            if (event.type !== 'interaction.request') continue;
            expect(event.request.kind).toBe('approval');
            if (event.request.kind !== 'approval') throw Error('Expected a workflow approval');
            expect(event.request.tool).toBe('workflow_run');
            expect(JSON.parse(event.request.preview)).toMatchObject({ action: 'start', stages });
            expect(workers).toBe(0);
            expect((await handler(post({
              type: 'interaction.response', turnId: event.turnId, requestId: event.requestId, answer: allow,
            }))).status).toBe(204);
            approvedRequest = true;
          }
        }
      } finally {
        await reader.cancel();
      }
      expect(buffer).toBe('');
      expect(approvedRequest).toBe(true);
      expect(terminal, core.failure).toMatchObject({ type: 'turn.complete' });
      const runs = await core.invokeTool('workflow_run', { action: 'list' });
      expect(runs.ok).toBe(true);
      if (!allow) {
        expect(runs.output).toEqual([]);
        expect(workers).toBe(0);
      } else {
        const [{ id }] = runs.output as { id: string }[];
        const completed = await core.invokeTool('workflow_run', { action: 'status', id, waitMs: 1000 });
        expect(completed.output).toMatchObject({
          status: 'completed', stages: [{ id: 'verify', phase: 'Verify', output: 'Worker verified the fixture.' }],
        });
        expect(workers).toBe(1);
      }
    }
  } finally {
    await app.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
