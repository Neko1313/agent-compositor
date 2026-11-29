export type WorkflowBudgetScope = 'worker' | 'run';

export const workflowBudgetMessages = {
  worker: 'JavaScript workflow worker token budget exhausted. Check its maxTokens, role limits and input size.',
  run: 'JavaScript workflow token budget exhausted.',
} as const;

export function publicWorkflowBudgetMessage(value: unknown): string | undefined {
  return Object.values(workflowBudgetMessages).find(message => message === value);
}

export class WorkflowTokenBudgetError extends Error {
  constructor(readonly scope: WorkflowBudgetScope) {
    super(workflowBudgetMessages[scope]);
  }
}

export function workflowBudgetScope(error: unknown): WorkflowBudgetScope | undefined {
  if (error instanceof WorkflowTokenBudgetError) return error.scope;
  if (!(error instanceof Error)) return;
  // The stock runtime only emits these fixed messages for host-created errors.
  const message = error.message.replace(/^denied by chain interceptor: /, '');
  if (message === workflowBudgetMessages.worker) return 'worker';
  if (message === workflowBudgetMessages.run) return 'run';
}
