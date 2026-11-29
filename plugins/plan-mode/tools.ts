import type { ToolContext, ToolResult, ToolSpec } from '@agent-compositor/tools';
import { z } from 'zod';
import { admittedEnterInput, admittedExitInput, enterInput, enterPlanMode, exitInput, exitPlanMode, maxPlanBytes,
  planInstructions, planModeTransition, type PlanTransition } from './transition.js';

type PlanMode = { planning: boolean };
const reviewInput = z.union([exitInput, admittedExitInput]);

async function transition(context: ToolContext, event: PlanTransition): Promise<ToolResult<PlanMode>> {
  try {
    context.signal.throwIfAborted();
    const result = await context.request<PlanMode>(planModeTransition.name, event);
    if (result?.planning !== (event.direction === 'enter')) return { ok: false, error: 'The planning transition was not accepted.' };
    const modelText = result.planning ? `Plan mode is active. ${planInstructions}`
      : 'Plan approved. Implement it under the existing project permissions.';
    return { ok: true, data: { planning: result.planning }, modelText };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const enter: ToolSpec<unknown, PlanMode> = {
  name: enterPlanMode,
  description: 'Enter read-only planning for a substantial implementation task. Inspect the code and prepare a plan for review.',
  usage: {
    when: 'Use before a substantial implementation with several affected files or an approach the user needs to review.',
    avoid: 'For exploration-only questions, answer with the findings. For a small, fully specified change, follow the user’s instructions.',
    examples: [{ purpose: 'Explore a multi-file change before proposing implementation', args: {} }],
  },
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  mainOnly: true,
  validate: args => enterInput.safeParse(args).success || admittedEnterInput.safeParse(args).success ? undefined : 'Enter plan mode without arguments.',
  describe: () => ({ tool: enterPlanMode, readOnly: true }),
  async execute(context, args) {
    const parsed = admittedEnterInput.safeParse(args);
    return parsed.success ? transition(context, { ...parsed.data, direction: 'enter' })
      : { ok: false, denied: true, error: 'This planning action was not admitted.' };
  },
};

const exit: ToolSpec<unknown, PlanMode> = {
  name: exitPlanMode,
  description: 'Submit the complete Markdown implementation plan for the user to review. Approval ends read-only planning.',
  usage: {
    when: 'Use after inspecting the project and resolving open requirements. Explain the intended changes and how you will verify them.',
    avoid: 'While requirements are unresolved, ask a focused question. After a rejection, revise the proposal before requesting another review.',
    examples: [{ purpose: 'Review a plan for adding keyboard navigation', args: {
      plan: '# Keyboard navigation\n\n1. Add arrow-key movement to the existing list controller.\n2. Verify focus and selection using the keyboard in the list view.',
    } }],
  },
  parameters: { type: 'object', additionalProperties: false, required: ['plan'],
    properties: { plan: { type: 'string', minLength: 1, maxLength: maxPlanBytes, description: 'The complete Markdown plan for review.' } } },
  mainOnly: true,
  validate: args => reviewInput.safeParse(args).success ? undefined : 'Provide the complete Markdown plan, up to 64 KiB.',
  describe: () => ({ tool: exitPlanMode }),
  approvalReview(args) {
    return { summary: 'Review the implementation plan.', document: reviewInput.parse(args).plan };
  },
  async execute(context, args) {
    const parsed = admittedExitInput.safeParse(args);
    return parsed.success ? transition(context, { ...parsed.data, direction: 'exit' })
      : { ok: false, denied: true, error: 'This plan review was not admitted.' };
  },
};

export default [enter, exit];
