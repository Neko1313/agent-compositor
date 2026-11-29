import { randomUUID } from 'node:crypto';
import type { HooksApi } from '@agent-compositor/hooks';
import { admittedEnterInput, admittedExitInput, enterInput, enterPlanMode, exitInput, exitPlanMode,
  planInstructions, planModeTransition, type PlanTransition } from './transition.js';

const modeKey = 'planning';
const epochKey = 'planEpoch';
const admissionsKey = 'planAdmissions';
const admissionLimit = 16;
const planDenied = 'plan mode is active. Use read-only tools and submit a plan for review.';
const stale = 'The planning state changed before this action could run. Start a fresh plan review.';
const allowedTools = new Set([
  'read', 'glob', 'grep', 'code_query', 'tool_help', 'exec_output', 'skills',
  'todo', 'task_plan', 'task_create', 'task_get', 'task_list', 'task_update', 'ask_user', 'ask_questions',
]);
const mutatingTools = new Set(['write', 'edit', 'notebook_edit', 'exec_kill', 'task', 'workflow', 'run_python', 'mcp_call', 'agent_message']);
const inspectActions = new Set(['list', 'status']);
type ToolCall = { tool: string; callId: string; input?: unknown; isReadOnly?: boolean };
type Admission = { token: string; epoch: number; direction: PlanTransition['direction']; plan?: string };

const planning = ($: HooksApi): boolean => $.state.get(modeKey) === true;
const epoch = ($: HooksApi): number => $.state.get<number>(epochKey) ?? 0;
const admissions = ($: HooksApi): Map<string, Admission> | undefined => $.state.get(admissionsKey);

async function setPlanning($: HooksApi, active: boolean) {
  $.signal?.throwIfAborted();
  if (planning($) === active) return;
  $.state.set(modeKey, active);
  $.state.set(epochKey, epoch($) + 1);
  $.state.delete(admissionsKey);
  await $.emit('ui.reaction', { source: 'plan-mode', kind: 'planning', id: 'mode', active });
  await $.ui.notify(active ? 'Plan mode ON. Project changes are paused.' : 'Plan mode OFF. Project permissions apply.', 'info');
}

function planAdmission($: HooksApi, transition: PlanTransition): boolean {
  const entry = admissions($)?.get(transition.admission.callId);
  return entry !== undefined && entry.token === transition.admission.token && entry.epoch === epoch($) &&
    entry.direction === transition.direction && (transition.direction === 'enter' ||
      (planning($) && entry.plan === transition.plan));
}

function preparePlanTool(event: ToolCall, $: HooksApi) {
  const exit = event.tool === exitPlanMode;
  if (!exit && event.tool !== enterPlanMode) return;
  if (exit && !planning($)) return { deny: 'Plan mode is inactive. Enter plan mode before submitting a plan.' };
  const parsed = exit ? exitInput.safeParse(event.input) : enterInput.safeParse(event.input);
  if (!parsed.success) return { deny: exit ? 'Provide the complete Markdown plan, up to 64 KiB.' : 'Enter plan mode without arguments.' };
  const token = randomUUID();
  const entries = admissions($) ?? new Map<string, Admission>();
  if (!entries.has(event.callId) && entries.size >= admissionLimit) entries.delete(entries.keys().next().value!);
  entries.set(event.callId, { token, epoch: epoch($), direction: exit ? 'exit' : 'enter',
    ...('plan' in parsed.data ? { plan: parsed.data.plan } : {}) });
  $.state.set(admissionsKey, entries);
  return $.next({ ...event, input: { ...parsed.data, admission: { callId: event.callId, token } } });
}

function action(input: unknown): string {
  return input && typeof input === 'object' && 'action' in input && typeof input.action === 'string' ? input.action : '';
}

function checkTool(event: ToolCall, $: HooksApi) {
  if (event.tool === enterPlanMode || event.tool === exitPlanMode) {
    const direction = event.tool === enterPlanMode ? 'enter' : 'exit';
    const parsed = direction === 'enter' ? admittedEnterInput.safeParse(event.input) : admittedExitInput.safeParse(event.input);
    if (!parsed.success || parsed.data.admission.callId !== event.callId ||
      !planAdmission($, { ...parsed.data, direction } as PlanTransition)) return { decision: 'deny', reason: stale };
    return;
  }
  if (!planning($)) return;
  const readable = event.tool === 'workflow_run' || event.tool === 'background_jobs'
    ? inspectActions.has(action(event.input)) : !mutatingTools.has(event.tool) && (event.isReadOnly === true || allowedTools.has(event.tool));
  if (!readable) return { decision: 'deny', reason: planDenied };
}

const blockEffect = (_event: unknown, $: HooksApi) => planning($) ? { deny: planDenied } : undefined;

export const events = [planModeTransition];

export default {
  'prompt.submit': async (event: { text: string; source?: 'user' | 'agent' }, $: HooksApi) => {
    if (event.text.trim() === '/plan') {
      if (event.source !== 'user') return;
      await setPlanning($, !planning($));
      return { drop: 'plan-mode: toggled' };
    }
    if (planning($) && !event.text.startsWith('/')) {
      const text = `${event.text}\n\n[plan mode is ON. ${planInstructions}]`;
      return $.next ? $.next({ ...event, text }) : { text };
    }
  },
  'tool.call': preparePlanTool,
  'tool.check': checkTool,
  'tool.result': (event: { callId: string; tool: string }, $: HooksApi) => {
    if (event.tool === enterPlanMode || event.tool === exitPlanMode) admissions($)?.delete(event.callId);
  },
  'service.file.write': blockEffect,
  'service.file.edit': blockEffect,
  'service.exec.run': blockEffect,
  'service.shell.execKill': blockEffect,
  'service.agent.spawn': (event: { detached?: boolean }, $: HooksApi) =>
    event.detached === true ? undefined : blockEffect(event, $),
  'service.agent.task.start': blockEffect,
  'service.workflow.javascript.run': blockEffect,
  'service.workflow.javascript.start': blockEffect,
  'service.workflow.run': (event: { action: string }, $: HooksApi) =>
    ['start', 'resume', 'retry'].includes(event.action) ? blockEffect(event, $) : undefined,
  [planModeTransition.name]: async (event: PlanTransition, $: HooksApi) => {
    if (!planAdmission($, event)) return { deny: stale };
    admissions($)?.delete(event.admission.callId);
    await setPlanning($, event.direction === 'enter');
    return { value: { planning: planning($) } };
  },
};
