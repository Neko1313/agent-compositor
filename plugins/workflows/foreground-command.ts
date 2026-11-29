import { randomUUID } from 'node:crypto';
import type { AgentTurnContext } from '@agent-compositor/core';
import { matchesWorkflowJavaScriptTemplateScope, workflowJavaScriptTemplateNameSchema,
  workflowJavaScriptTemplateScopeSchema, type WorkflowJavaScriptTemplateScope } from '@agent-compositor/events';
import type { HooksApi } from '@agent-compositor/hooks';
import type { WorkflowJson } from './js-runtime.js';
import { workflowJavaScriptArgs } from './js-workflow.js';

const usage = 'Usage: /workflow-foreground [--scope project|user|plugin] <name> [JSON args]';
const selectionKey = 'foreground-workflow-selection';
const resultKey = 'foreground-workflow-result';

interface Selection {
  turnId: string;
  input: {language: 'javascript'; name: string; scope?: WorkflowJavaScriptTemplateScope; args?: WorkflowJson};
}
interface Result {
  callId: string;
  text?: string;
  error?: string;
}

export function isForegroundWorkflowCommand(text: string): boolean {
  return /^\/workflow-foreground(?:\s|$)/u.test(text.trimStart());
}

function parseSelection(text: string, turnId: string): Selection {
  const parts = /^\/workflow-foreground\s+(?:--scope\s+(\S+)\s+)?(\S+)(?:\s+([\s\S]+))?$/u.exec(text.trim());
  if (!parts) throw Error(usage);
  const [, rawScope, name, input] = parts;
  const scope = workflowJavaScriptTemplateScopeSchema.optional().safeParse(rawScope);
  if (!scope.success || !workflowJavaScriptTemplateNameSchema.safeParse(name).success ||
      !matchesWorkflowJavaScriptTemplateScope({name, scope: scope.data})) throw Error(usage);
  let args: WorkflowJson | undefined;
  if (input !== undefined) {
    try { args = workflowJavaScriptArgs(JSON.parse(input)); }
    catch { throw Error('Enter valid JSON for JavaScript workflow args (up to 256 KiB).'); }
  }
  return {turnId, input: {language: 'javascript', name,
    ...(scope.data === undefined ? {} : {scope: scope.data}), ...(args === undefined ? {} : {args})}};
}

export async function prepareForegroundWorkflowCommand(event: {text: string; source?: string; turnId?: string}, $: HooksApi) {
  if (event.source !== 'user' || !event.turnId) return;
  const downstream = await $.next();
  if (downstream && typeof downstream === 'object' && 'drop' in downstream) return downstream;
  try {
    $.signal.throwIfAborted();
    const selection = parseSelection(event.text, event.turnId);
    $.state.set(selectionKey, selection);
    return {text: `Run the JavaScript workflow ${JSON.stringify(selection.input.name)} that I selected for this turn.`};
  } catch (error) {
    $.signal.throwIfAborted();
    await $.ui.notify(error instanceof Error ? error.message : usage, 'warn');
    return {drop: 'Invalid foreground workflow command'};
  }
}

export async function runForegroundWorkflowCommand(event: {turnId: string; context: AgentTurnContext}, $: HooksApi) {
  const selected = $.state.get<Selection>(selectionKey);
  if (!selected || selected.turnId !== event.turnId) return;
  $.state.delete(selectionKey);
  const callId = randomUUID();
  $.state.set(resultKey, {callId});
  let result: Result | undefined;
  try {
    await event.context.execute([{id: callId, name: 'workflow', args: selected.input}]);
    result = $.state.get<Result>(resultKey);
  } finally { $.state.delete(resultKey); }
  $.signal.throwIfAborted();
  if (result?.text === undefined) return {value: {text: '', error: result?.error ?? 'The selected workflow returned no result.'}};
  return {value: {text: await event.context.publish(result.text)}};
}

export function recordForegroundWorkflowResult(event: {callId: string; ok: boolean; output?: unknown; error?: string}, $: HooksApi) {
  const active = $.state.get<Result>(resultKey);
  if (!active || active.callId !== event.callId) return;
  const output = event.output;
  if (event.ok && output && typeof output === 'object' && 'output' in output) {
    $.state.set(resultKey, {callId: active.callId, text: JSON.stringify(output.output)});
  } else {
    $.state.set(resultKey, {callId: active.callId, error: event.error ?? 'The selected workflow failed.'});
  }
}
