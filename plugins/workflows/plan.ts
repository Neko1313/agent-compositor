import { readableWorkflowPhase } from '@agent-compositor/events';

export const maxWorkflowWorkerTokens = 120_000;

export interface WorkflowCondition {
  stage: string;
  includes: string;
  negate?: boolean;
}

export interface WorkflowStagePlan {
  id: string;
  title?: string;
  phase?: string;
  prompt: string;
  dependsOn?: string[];
  profile?: string;
  expand?: boolean;
  workerPrompt?: string;
  when?: { stage: string; includes: string };
  conditions?: WorkflowCondition[];
  workflow?: { name: string; input?: string };
}

export interface WorkflowPlan {
  title?: string;
  stages: WorkflowStagePlan[];
  concurrency?: number;
  maxStages?: number;
  maxTokensPerStage?: number;
  maxTokensTotal?: number;
  stageTimeoutMs?: number;
  completion?: 'wake' | 'notify' | 'none';
}

export const workflowDefaults = {
  title: 'Workflow',
  concurrency: 2,
  maxStages: 100,
  maxTokensPerStage: 60000,
  maxTokensTotal: 120000,
  stageTimeoutMs: 600000,
  completion: 'wake',
} as const;

export const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);

export { readableWorkflowPhase };

/** Copy only the fields that are persisted and used by the worker scheduler. */
export function workflowStageSnapshot(stages: WorkflowStagePlan[]): WorkflowStagePlan[] {
  return structuredClone(stages.map(stage => ({
    id: stage.id, title: stage.title, phase: stage.phase, prompt: stage.prompt,
    dependsOn: stage.dependsOn ?? [], profile: stage.profile, expand: stage.expand,
    workerPrompt: stage.workerPrompt, when: stage.when, conditions: stage.conditions,
  })));
}

export function validateWorkflowStages(stages: WorkflowStagePlan[], max = 100): void {
  if (!Array.isArray(stages) || !stages.length || stages.length > max || !Number.isInteger(max) || max > 500 || max < 1) {
    throw Error('Workflow requires 1..maxStages stages (max 500)');
  }

  const byId = new Map<string, WorkflowStagePlan>();
  for (const stage of stages) {
    if (!stage || !identifier(stage.id) || byId.has(stage.id) || typeof stage.prompt !== 'string' || !stage.prompt.trim() || stage.prompt.length > 16000) {
      throw Error('Invalid/duplicate workflow stage');
    }
    const { phase } = stage;
    if (phase !== undefined && !readableWorkflowPhase(phase)) {
      throw Error('Workflow stage phase must be a readable single-line label of 1 to 64 characters');
    }
    const reference = stage.workflow;
    if (reference !== undefined && (!reference || typeof reference !== 'object' || Array.isArray(reference) ||
      typeof reference.name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(reference.name) ||
      (reference.input !== undefined && (typeof reference.input !== 'string' || reference.input.length > 2000)) ||
      Object.keys(reference).some(key => key !== 'name' && key !== 'input') ||
      stage.profile !== undefined || stage.expand !== undefined || stage.workerPrompt !== undefined)) {
      throw Error('Nested workflow stage requires a template name and optional input, with no worker options');
    }
    byId.set(stage.id, stage);
  }

  for (const stage of stages) {
    if (stage.dependsOn !== undefined && (!Array.isArray(stage.dependsOn) || stage.dependsOn.some(id => !byId.has(id)))) {
      throw Error('Unknown dependency');
    }
    if (stage.when && (!stage.dependsOn?.includes(stage.when.stage) || typeof stage.when.includes !== 'string')) {
      throw Error('Conditional stage requires its dependency');
    }
    if (stage.conditions !== undefined && (!Array.isArray(stage.conditions) || stage.conditions.length > 32 ||
      stage.conditions.some(condition => !condition || !stage.dependsOn?.includes(condition.stage) ||
        typeof condition.includes !== 'string' || (condition.negate !== undefined && typeof condition.negate !== 'boolean')))) {
      throw Error('Workflow conditions require a dependency, text to match, and an optional negate flag');
    }
  }

  const visited = new Set<string>(), active = new Set<string>();
  const visit = (stage: WorkflowStagePlan): void => {
    if (active.has(stage.id)) throw Error('Workflow dependency cycle');
    if (visited.has(stage.id)) return;
    active.add(stage.id);
    for (const id of stage.dependsOn ?? []) visit(byId.get(id)!);
    active.delete(stage.id);
    visited.add(stage.id);
  };
  for (const stage of stages) visit(stage);
}
