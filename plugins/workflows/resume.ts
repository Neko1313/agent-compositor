import { isDeepStrictEqual } from 'node:util';
import type { Run, Stage } from './engine.js';
import type { WorkflowPlan, WorkflowStagePlan } from './plan.js';

function stageDefinition(stage: WorkflowStagePlan) {
    return {
        id: stage.id,
        title: stage.title,
        phase: stage.phase,
        prompt: stage.prompt,
        dependsOn: [...new Set(stage.dependsOn)],
        profile: stage.profile,
        expand: stage.expand ?? false,
        workerPrompt: stage.workerPrompt,
        when: stage.when && { stage: stage.when.stage, includes: stage.when.includes },
        conditions: (stage.conditions ?? []).map(condition => ({
            stage: condition.stage, includes: condition.includes, negate: condition.negate ?? false,
        })),
        workflow: stage.workflow,
    };
}

export function reuseCompletedStages(source: Run & { initialPlan: WorkflowPlan }, target: Run): number {
    if (source.maxTokensPerStage !== target.maxTokensPerStage || source.stageTimeoutMs !== target.stageTimeoutMs) return 0;

    const sourcePlan = new Map(source.initialPlan.stages.map(stage => [stage.id, stage]));
    const sourceStages = new Map(source.stages.map(stage => [stage.id, stage]));
    const targetStages = new Map(target.stages.map(stage => [stage.id, stage]));
    const verified = new Map<string, Stage | undefined>();
    const checkpoint = (stage: Stage): Stage | undefined => {
        if (verified.has(stage.id)) return verified.get(stage.id);
        const original = sourcePlan.get(stage.id);
        const completed = sourceStages.get(stage.id);
        // Expansion changes the materialized DAG. Recalculate its fan-out and the stages that depend on it.
        const reusable = !stage.expand && !stage.workflow && original && completed?.status === 'completed'
            && typeof completed.output === 'string' && typeof completed.finishedAt === 'string'
            && isDeepStrictEqual(stageDefinition(stage), stageDefinition(original))
            && isDeepStrictEqual(stageDefinition(completed), stageDefinition(original))
            && (stage.dependsOn ?? []).every(id => checkpoint(targetStages.get(id)!))
            ? completed : undefined;
        verified.set(stage.id, reusable);
        return reusable;
    };

    let reused = 0;
    for (const stage of target.stages) {
        const completed = checkpoint(stage);
        if (!completed) continue;
        stage.status = 'completed';
        stage.output = completed.output;
        stage.finishedAt = completed.finishedAt;
        stage.reusedFromRunId = source.id;
        reused++;
    }
    return reused;
}
