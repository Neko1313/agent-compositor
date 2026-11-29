import { workflowJavaScriptDependencyRequestsSchema, type UiForm, type WorkflowJavaScriptDependencyRequest } from '@agent-compositor/events';
import type { HooksApi } from '@agent-compositor/hooks';
import { workflowTemplateSource, type Run } from './engine.js';
import type { WorkflowPlan } from './plan.js';
import { readNamedWorkflowTemplate, readWorkflowTemplate, saveWorkflowRunTemplate, templateInvocationPlan, templateName } from './saved.js';

const scopeField: UiForm['fields'][number] = {
  id: 'scope', label: 'Location', type: 'select', value: 'user',
  options: [{ value: 'user', label: 'My templates' }, { value: 'project', label: 'This project' }],
};

function storage($: HooksApi) {
  const paths = $.storage.paths;
  if (!paths) throw Error('Workflow template storage is unavailable.');
  return paths;
}

export async function promptSaveWorkflow($: HooksApi, run: Run): Promise<void> {
  const source = workflowTemplateSource(run);
  if (!source) throw Error('This run has no source available to save as a template.');
  const result = await $.ui.form({
    title: 'Save workflow template',
    description: source.kind === 'javascript'
      ? 'Save the approved JavaScript source. Choose arguments and dependencies when starting a new run.'
      : 'Save the plan and its prompts for a new run. Check the prompts before sharing a project template.',
    fields: [
      { id: 'name', label: 'Template name', type: 'text', value: templateName(run.title), required: true },
      scopeField,
    ],
    actions: [{ id: 'save', label: 'Save template' }, { id: 'cancel', label: 'Cancel' }],
  });
  if (result?.action !== 'save') return;
  const name = String(result.values.name).trim();
  const scope = String(result.values.scope);
  const path = await saveWorkflowRunTemplate(storage($), scope, name, source, $.signal);
  const command = source.kind === 'javascript' ? 'run-js' : 'run';
  await $.ui.notify(`Saved ${name} to ${path}. Run with /workflows ${command} ${scope} ${name}.`);
}

async function startPlan($: HooksApi, name: string, plan: WorkflowPlan, input?: string) {
  await startSaved($, name, { ...templateInvocationPlan(plan, input), action: 'start' });
}

async function startSaved($: HooksApi, name: string, input: unknown) {
  const result = await $.agent.tool('workflow_run', input);
  if (!result.ok) throw Error(result.error ?? 'Could not start the workflow.');
  const output = result.output as { id?: unknown } | undefined;
  const id = typeof output?.id === 'string' ? ` · Run ${output.id}` : '';
  await $.ui.notify(`Started ${name}${id}. Open /workflows for progress.`);
}

export async function launchSavedWorkflow($: HooksApi, scope: string, name: string, input?: string): Promise<void> {
  const plan = await readWorkflowTemplate(storage($), scope, name);
  if (plan) await startPlan($, name, plan, input);
  else await launchJavaScriptWorkflow($, name, input, scope);
}

export async function launchNamedWorkflow($: HooksApi, name: string, input?: string): Promise<void> {
  if (name.includes(':')) return launchJavaScriptWorkflow($, name, input, 'plugin');
  const plan = await readNamedWorkflowTemplate(storage($), name);
  if (plan) await startPlan($, name, plan, input);
  else await launchJavaScriptWorkflow($, name, input);
}

export async function launchJavaScriptWorkflow($: HooksApi, name: string, input?: string, scope?: string,
  dependencies?: readonly WorkflowJavaScriptDependencyRequest[]) {
  let args: unknown;
  if (input?.trim()) {
    try { args = JSON.parse(input); }
    catch { throw Error('Enter valid JSON for JavaScript workflow args.'); }
  }
  await startSaved($, name, {
    action: 'start', language: 'javascript', name,
    ...(scope === undefined ? {} : { scope }), ...(args === undefined ? {} : { args }),
    ...(dependencies?.length ? { dependencies } : {}),
  });
}

export async function promptLaunchWorkflow($: HooksApi): Promise<void> {
  const result = await $.ui.form({
    title: 'Run a saved workflow',
    fields: [
      { id: 'name', label: 'Template name', type: 'text', required: true },
      scopeField,
      { id: 'kind', label: 'Workflow type', type: 'select', value: 'stages',
        options: [{ value: 'stages', label: 'Stage graph' }, { value: 'javascript', label: 'JavaScript' }] },
      { id: 'input', label: 'Input for this run', type: 'text', hint: 'Optional text for stage graphs or JSON for JavaScript.' },
      { id: 'dependencies', label: 'JavaScript dependencies', type: 'text',
        hint: 'Optional JSON list, such as [{"name":"review","scope":"project"}].' },
    ],
    actions: [{ id: 'run', label: 'Start run' }, { id: 'cancel', label: 'Cancel' }],
  });
  if (result?.action !== 'run') return;
  const scope = String(result.values.scope);
  const name = String(result.values.name).trim();
  const input = typeof result.values.input === 'string' ? result.values.input : undefined;
  const dependencyText = typeof result.values.dependencies === 'string' ? result.values.dependencies.trim() : '';
  if (result.values.kind === 'javascript') {
    let dependencies: WorkflowJavaScriptDependencyRequest[] | undefined;
    if (dependencyText) {
      try { dependencies = workflowJavaScriptDependencyRequestsSchema.parse(JSON.parse(dependencyText)); }
      catch { throw Error('Enter a JSON list of distinct JavaScript dependencies by name or scriptPath.'); }
    }
    await launchJavaScriptWorkflow($, name, input, scope, dependencies);
  } else {
    if (dependencyText) throw Error('Choose JavaScript to include workflow dependencies.');
    await launchSavedWorkflow($, scope, name, input);
  }
}
