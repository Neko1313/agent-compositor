import { defineEvent } from '@agent-compositor/events';
import { z } from 'zod';

export const enterPlanMode = 'enter_plan_mode';
export const exitPlanMode = 'exit_plan_mode';
export const maxPlanBytes = 64 * 1024;
export const planInstructions = 'Inspect the project and clarify requirements without changing it. When the implementation plan is ready, submit the complete plan with exit_plan_mode for review.';

const markdownPlan = z.string().min(1).max(maxPlanBytes)
  .refine(text => text.trim().length > 0 && Buffer.byteLength(text) <= maxPlanBytes);
const admission = z.strictObject({ callId: z.string(), token: z.uuid() });
export const enterInput = z.strictObject({});
export const exitInput = z.strictObject({ plan: markdownPlan });
export const admittedEnterInput = enterInput.extend({ admission });
export const admittedExitInput = exitInput.extend({ admission });

const transitionInput = z.discriminatedUnion('direction', [
  admittedEnterInput.extend({ direction: z.literal('enter') }),
  admittedExitInput.extend({ direction: z.literal('exit') }),
]);
export type PlanTransition = z.infer<typeof transitionInput>;

export const planModeTransition = defineEvent({
  name: 'plugin.plan-mode:transition', since: '0.8.0', version: 1, frozen: true,
  summary: 'Apply a session planning transition admitted by the plan mode policy.',
  input: transitionInput,
  responses: [
    { kind: 'deny', summary: 'Reject a stale or unadmitted transition', schema: z.strictObject({ deny: z.string() }) },
    { kind: 'value', summary: 'Current planning mode', schema: z.strictObject({ value: z.strictObject({ planning: z.boolean() }) }) },
  ],
});
