import { createHash } from 'node:crypto';
import { validateWorkflowStages, type WorkflowCondition, type WorkflowPlan, type WorkflowStagePlan } from './plan.js';
import { templateInvocationPlan } from './saved.js';

export type WorkflowTemplateReader = (name: string) => Promise<WorkflowPlan | undefined>;

interface NestedWorkflowOptions {
  maxStages?: number;
  maxDepth?: number;
  signal?: AbortSignal;
}

interface StageGroup {
  stages: WorkflowStagePlan[];
  entries: string[];
  terminals: string[];
}

function assignScopeId(path: string[], taken: Set<string>): string {
  for (let attempt = 0; ; attempt++) {
    const digest = createHash('sha256').update(JSON.stringify([...path, attempt])).digest('hex');
    const id = `wf-${digest.slice(0, 16)}`;
    if (taken.has(id)) continue;
    taken.add(id);
    return id;
  }
}

/** Inline named templates into one validated execution graph and one run budget. */
export async function resolveNestedWorkflows(
  stages: WorkflowStagePlan[],
  readTemplate: WorkflowTemplateReader,
  { maxStages = 100, maxDepth = 1, signal }: NestedWorkflowOptions = {},
): Promise<WorkflowStagePlan[]> {
  if (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 8) throw Error('Invalid workflow nesting depth');
  signal?.throwIfAborted();
  validateWorkflowStages(stages, maxStages);
  if (!stages.some(stage => stage.workflow)) return stages;

  const taken = new Set(stages.filter(stage => !stage.workflow).map(stage => stage.id));
  const templates = new Map<string, WorkflowPlan>();
  let count = 0;

  async function scope(scopeStages: WorkflowStagePlan[], path: string[], ancestry: string[], phase?: string): Promise<StageGroup> {
    const groups = new Map<string, StageGroup>();
    for (const stage of scopeStages) {
      signal?.throwIfAborted();
      const { workflow, when, conditions, ...plainStage } = stage;
      if (!workflow) {
        if (++count > maxStages) throw Error(`Nested workflows exceed the ${maxStages}-stage limit`);
        const id = path.length ? assignScopeId([...path, stage.id], taken) : stage.id;
        groups.set(stage.id, {
          stages: [{ ...plainStage, id, phase: stage.phase ?? phase }], entries: [id], terminals: [id],
        });
        continue;
      }

      if (stage.profile !== undefined || stage.expand !== undefined || stage.workerPrompt !== undefined) {
        throw Error(`Workflow call ${stage.id} cannot also configure an agent`);
      }
      const { name, input } = workflow;
      if (ancestry.includes(name)) throw Error(`Nested workflow cycle: ${[...ancestry, name].join(' → ')}`);
      if (ancestry.length >= maxDepth) throw Error(`Nested workflows exceed the depth limit of ${maxDepth}`);
      let template = templates.get(name);
      if (!template) {
        template = await readTemplate(name);
        signal?.throwIfAborted();
        if (!template) throw Error(`Unknown workflow template: ${name}`);
        validateWorkflowStages(template.stages, template.maxStages ?? 100);
        templates.set(name, template);
      }
      const invocation = templateInvocationPlan(template, input);
      groups.set(stage.id, await scope(invocation.stages, [...path, stage.id, name], [...ancestry, name], stage.phase ?? name));
    }

    const referenced = new Set<string>();
    for (const stage of scopeStages) {
      const group = groups.get(stage.id)!;
      const dependencyIds = stage.dependsOn ?? [];
      for (const dependency of dependencyIds) referenced.add(dependency);
      const dependencies = dependencyIds.flatMap(id => groups.get(id)!.terminals);

      const rewriteCondition = (condition: WorkflowCondition): WorkflowCondition => {
        const terminals = groups.get(condition.stage)!.terminals;
        if (terminals.length !== 1) throw Error(`Condition source ${condition.stage} must have one terminal stage`);
        return { ...condition, stage: terminals[0] };
      };
      const guards = [...(stage.when ? [stage.when] : []), ...(stage.conditions ?? [])].map(rewriteCondition);
      const guardInputs = guards.map(guard => guard.stage);
      const entries = new Set(group.entries);
      for (const node of group.stages) {
        const nodeDependencies = stage.workflow ? (node.dependsOn ?? []) : [];
        node.dependsOn = [...new Set([...nodeDependencies, ...(entries.has(node.id) ? dependencies : []), ...guardInputs])];
        if (guards.length) node.conditions = [...(node.conditions ?? []), ...guards];
      }
    }

    return {
      stages: [...groups.values()].flatMap(group => group.stages),
      entries: scopeStages.filter(stage => !stage.dependsOn?.length).flatMap(stage => groups.get(stage.id)!.entries),
      terminals: scopeStages.filter(stage => !referenced.has(stage.id)).flatMap(stage => groups.get(stage.id)!.terminals),
    };
  }

  const resolved = await scope(stages, [], []);
  validateWorkflowStages(resolved.stages, maxStages);
  return resolved.stages;
}
