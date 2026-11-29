import { workflowJavaScriptDependenciesSchema } from '@agent-compositor/events';

function hasWorkflowApprovalDependencies(tool: string, input: unknown): input is Record<string, unknown> & { dependencies: unknown[] } {
  return (tool === 'workflow' || tool === 'workflow_run') && !!input && typeof input === 'object' &&
    'language' in input && input.language === 'javascript' &&
    'dependencies' in input && Array.isArray(input.dependencies) && input.dependencies.length > 0;
}

function workflowDependencySelectors(dependencies: unknown[]) {
  return dependencies.map(dependency => {
    if (!dependency || typeof dependency !== 'object') return null;
    if ('name' in dependency && typeof dependency.name === 'string') {
      const scope = 'scope' in dependency && typeof dependency.scope === 'string' ? dependency.scope : undefined;
      return { name: dependency.name, ...(scope === undefined ? {} : { scope }) };
    }
    return 'scriptPath' in dependency && typeof dependency.scriptPath === 'string'
      ? { scriptPath: dependency.scriptPath } : null;
  });
}

/** Compare selectors independently of the resolved code or JSON key order. */
export function workflowApprovalDependencyIdentity(tool: string, input: unknown): string | undefined {
  if (!hasWorkflowApprovalDependencies(tool, input)) return;
  return JSON.stringify(workflowDependencySelectors(input.dependencies));
}

export function foregroundWorkflowSourceIdentity(tool: string, input: unknown): string | undefined {
  if (tool !== 'workflow' || !input || typeof input !== 'object' || !('language' in input) || input.language !== 'javascript') return;
  if ('name' in input && typeof input.name === 'string') {
    const scope = 'scope' in input && typeof input.scope === 'string' ? input.scope : undefined;
    return JSON.stringify(['name', input.name, scope]);
  }
  if ('scriptPath' in input && typeof input.scriptPath === 'string') return JSON.stringify(['file', input.scriptPath]);
}

/** Keep a detached version of the original call without resolved dependency source. */
export function workflowApprovalReferenceInput(tool: string, input: unknown): Record<string, unknown> | undefined {
  if (hasWorkflowApprovalDependencies(tool, input)) {
    return structuredClone({ ...input, dependencies: workflowDependencySelectors(input.dependencies) });
  }
  if (isJavaScriptStart(tool, input) && ('name' in input || 'scriptPath' in input || 'resumeFromRunId' in input)) {
    return structuredClone(input);
  }
  if (foregroundWorkflowSourceIdentity(tool, input)) return structuredClone(input) as Record<string, unknown>;
}

function isJavaScriptStart(tool: string, input: unknown): input is Record<string, unknown> {
  return tool === 'workflow_run' && !!input && typeof input === 'object' &&
    'language' in input && input.language === 'javascript' && 'action' in input && input.action === 'start';
}

export function hasResolvedWorkflowApprovalSource(tool: string, input: unknown): boolean {
  return hasWorkflowApprovalDependencies(tool, input) || foregroundWorkflowSourceIdentity(tool, input) !== undefined || isJavaScriptStart(tool, input) &&
    (input.sourceKind === 'named' || input.sourceKind === 'file' || typeof input.resumeRevision === 'string');
}

/** Serialize the resolved source or dependency snapshots for one-time review. */
export function workflowDependencyApprovalDocument(tool: string, input: unknown): string | undefined {
  if (hasWorkflowApprovalDependencies(tool, input)) workflowJavaScriptDependenciesSchema.parse(input.dependencies);
  else if (!foregroundWorkflowSourceIdentity(tool, input)) return;
  return JSON.stringify(input, null, 2).replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, character => {
    if (character === '\n') return character;
    return character.replace(/[\s\S]/g, unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'));
  });
}
