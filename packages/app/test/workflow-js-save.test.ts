import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedProvider, type AgentCoreOptions, type CoreHumanFormHandler } from '@agent-compositor/core';
import type { UiFormResult, UiTextView } from '@agent-compositor/events';
import { expect, it, vi } from 'vitest';
import { saveWorkflowJavaScriptTemplate } from '../../../plugins/workflows/saved.js';
import { buildAppWithPlugins } from './plugin-fixture.js';

it('saves the reviewed JavaScript bytes through the Workflows pane and keeps launch inputs private', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-workflow-js-save-'));
  const sourcePath = join(cwd, 'source.js');
  const approvedSource = '/* reviewed source — проверка 🧪 */\r\n' +
    'return { result: "approved", child: await workflow("review-child", args.enabled) };\r\n';
  const dependencySource = '/* reviewed dependency 🧩 */\nreturn args === true;';
  const originalArgs = { enabled: true, note: 'private-run-input' };
  const revisedSource = 'return { result: "mutated workspace source" };\n';
  const provider = new ScriptedProvider([]);
  let app: Awaited<ReturnType<typeof buildAppWithPlugins>> | undefined;
  try {
    await writeFile(sourcePath, approvedSource);
    app = await buildAppWithPlugins({
      cwd, env: { HOME: cwd, AGENT_HOME: join(cwd, 'state') }, provider, agentHub: false,
      pluginDirs: [join(process.cwd(), 'plugins', 'workflows')],
      fixedConfig: { permissions: { rules: [
        { tool: 'workflow_run', decision: 'allow' }, { tool: 'read', decision: 'allow', path: sourcePath },
      ] } },
    });
    const dependencyPath = await saveWorkflowJavaScriptTemplate(app.storage.paths, 'project', 'review-child', dependencySource);
    let permit = true;
    const approval = vi.fn<NonNullable<AgentCoreOptions['onApproval']>>(async () => permit);
    const core = app.createCore(approval);
    const notices: string[] = [];
    let view: UiTextView | undefined;
    core.subscribe(event => {
      if (event.kind !== 'catalog') return;
      if (event.event === 'ui.notification') notices.push(String(event.input.message));
      if (event.event === 'ui.surface' && event.input.id === 'plugin-workflows-runs') view = event.input.view as UiTextView;
    });
    await core.start();

    const started = await core.invokeTool('workflow_run', {
      action: 'start', language: 'javascript', title: 'Approved review', completion: 'none',
      scriptPath: 'source.js', args: originalArgs, dependencies: [{ name: 'review-child', scope: 'project' }],
    });
    expect(started, started.error).toMatchObject({ ok: true, output: { id: expect.any(String) } });
    expect(approval).toHaveBeenCalledOnce();
    expect(approval.mock.calls[0]?.[0]).toMatchObject({ onceOnly: true, input: {
      code: approvedSource, args: originalArgs, dependencies: [{ name: 'review-child', scope: 'project', code: dependencySource }],
    } });
    await writeFile(sourcePath, revisedSource);
    await writeFile(dependencyPath, 'return false;');
    const { id } = started.output as { id: string };
    const status = await core.invokeTool('workflow_run', { action: 'status', id, waitMs: 3000 });
    expect(status, status.error).toMatchObject({ ok: true, output: {
      id, status: 'completed', kind: 'javascript', canSaveTemplate: true, javascript: { output: { result: 'approved', child: true } },
    } });
    const list = await core.invokeTool('workflow_run', { action: 'list' });
    const visible = JSON.stringify([started.output, status.output, list.output]);
    expect(visible).not.toMatch(/reviewed source|reviewed dependency|private-run-input|source\.js/);
    expect(visible).not.toMatch(/"(?:program|code|args|dependencies)":/);

    const press = async (key: string) => {
      expect((await core.host.emit('ui.press', { site: 'plugin-workflows-runs', key })).faults).toEqual([]);
    };
    await core.submit('/workflows');
    await press('run:' + id);
    expect(view?.table?.rows.find(row => row.id === id)?.details).toContainEqual(expect.objectContaining({ action: 'save:' + id }));

    let reply: UiFormResult = { action: 'cancel', values: { name: 'cancelled', scope: 'project' } };
    const form = vi.fn<CoreHumanFormHandler>(async (plugin, _request, signal, context) => {
      expect(plugin).toBe('workflows');
      expect(signal.aborted).toBe(false);
      expect(context?.host).toBe(core.host);
      return reply;
    });
    core.setHumanFormHandler(form);
    const projectDirectory = join(app.storage.paths.project, '.agent-compositor', 'workflow-templates');
    const userDirectory = join(app.storage.paths.home, 'workflow-templates');
    const projectTemplate = join(projectDirectory, 'snapshot.js');
    const userTemplate = join(userDirectory, 'snapshot.js');

    await press('save:' + id);
    expect(form).toHaveBeenCalledOnce();
    await expect(readFile(join(projectDirectory, 'cancelled.js'))).rejects.toMatchObject({ code: 'ENOENT' });
    reply = { action: 'save', values: { name: 'snapshot', scope: 'project' } };
    await press('save:' + id);
    expect(await readFile(projectTemplate)).toEqual(Buffer.from(approvedSource));
    reply = { action: 'save', values: { name: 'snapshot', scope: 'user' } };
    await press('save:' + id);
    expect(await readFile(userTemplate)).toEqual(Buffer.from(approvedSource));
    expect(await readFile(sourcePath, 'utf8')).toBe(revisedSource);
    expect(approval).toHaveBeenCalledOnce();

    const existing = 'return "existing project template";';
    await writeFile(projectTemplate, existing);
    reply = { action: 'save', values: { name: 'snapshot', scope: 'project' } };
    await press('save:' + id);
    expect(await readFile(projectTemplate, 'utf8')).toBe(existing);
    expect(notices).toEqual(expect.arrayContaining([expect.stringMatching(/already exists/i)]));
    expect(form.mock.calls.map(([, request]) => JSON.stringify(request)).join('\n'))
      .not.toMatch(/reviewed source|reviewed dependency|private-run-input/);

    permit = false;
    const freshArgs = { note: 'new review input', enabled: false };
    reply = { action: 'run', values: {
      name: 'snapshot', scope: 'user', kind: 'javascript', input: JSON.stringify(freshArgs), dependencies: '',
    } };
    await press('launch-saved');
    expect(approval).toHaveBeenCalledTimes(2);
    expect(approval.mock.calls[1]?.[0]).toMatchObject({ onceOnly: true, input: { code: approvedSource, args: freshArgs } });
    expect(approval.mock.calls[1]?.[0].input).not.toHaveProperty('dependencies');
    expect(await core.invokeTool('workflow_run', { action: 'list' })).toMatchObject({ ok: true, output: [{ id }] });
    expect(provider.requests).toEqual([]);
  } finally {
    await app?.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
