import { parse, type Expression } from 'acorn';
import { z } from 'zod';
import { readableWorkflowPhase } from '@agent-compositor/events';

const MAX_CODE = 64_000;
const displayText = (maximum: number) => z.string().trim().min(1).max(maximum)
  .refine(value => !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value));

export const workflowJavaScriptProfileSchema = z.string()
  .refine(value => !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value))
  .pipe(z.string().trim().min(1).max(128));
const workflowPhaseMetadataSchema = z.strictObject({
  title: z.string().refine(readableWorkflowPhase),
  detail: displayText(300).optional(),
  profile: workflowJavaScriptProfileSchema.optional(),
  model: workflowJavaScriptProfileSchema.optional(),
}).refine(({ profile, model }) => profile === undefined || model === undefined,
  { path: ['profile'], message: 'Specify profile or model for a phase.' })
  .transform(({ model, profile = model, ...phase }) => ({ ...phase, ...(profile === undefined ? {} : { profile }) }));

export const workflowJavaScriptMetadataSchema = z.strictObject({
  name: displayText(64),
  description: displayText(300),
  title: displayText(120).optional(),
  whenToUse: displayText(300).optional(),
  phases: z.array(workflowPhaseMetadataSchema).max(64)
    .refine(phases => new Set(phases.map(phase => phase.title)).size === phases.length).optional(),
});
export type WorkflowJavaScriptMetadata = z.infer<typeof workflowJavaScriptMetadataSchema>;

const invalidLiteral = () => Error('Workflow metadata must use literal strings, arrays and objects.');

function literal(node: Expression, depth = 0): unknown {
  if (depth > 4) throw Error('Workflow metadata is too deeply nested.');
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0]?.value.cooked;
  if (node.type === 'ArrayExpression') {
    return node.elements.map(value => {
      if (!value || value.type === 'SpreadElement') throw invalidLiteral();
      return literal(value, depth + 1);
    });
  }
  if (node.type === 'ObjectExpression') {
    const entries = new Map<string, unknown>();
    for (const field of node.properties) {
      if (field.type !== 'Property' || field.computed || field.shorthand || field.method || field.kind !== 'init') throw invalidLiteral();
      const key = field.key.type === 'Identifier' ? field.key.name :
        field.key.type === 'Literal' && typeof field.key.value === 'string' ? field.key.value : undefined;
      if (key === undefined || entries.has(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw invalidLiteral();
      }
      entries.set(key, literal(field.value, depth + 1));
    }
    return Object.fromEntries(entries);
  }
  throw invalidLiteral();
}

function validBody(body: string): boolean {
  const prefix = 'async function workflow(args, agent, parallel, pipeline, log) {\n"use strict";\n';
  const source = `${prefix}${body}\n}`;
  try {
    const program = parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
    const declaration = program.body[0];
    return program.body.length === 1 && declaration?.type === 'FunctionDeclaration' &&
      declaration.body.start === prefix.indexOf('{') && declaration.body.end === source.length;
  } catch {
    return false;
  }
}

/** Keep the reviewed source intact and pass only the validated function body to execution. */
export function prepareWorkflowJavaScriptSource(code: string): { body: string; metadata?: WorkflowJavaScriptMetadata } {
  if (typeof code !== 'string' || !code.trim() || code.length > MAX_CODE) {
    throw Error(`Workflow JavaScript must contain 1 to ${MAX_CODE} characters.`);
  }
  if (validBody(code)) return { body: code };
  let first;
  try {
    [first] = parse(code, { ecmaVersion: 'latest', sourceType: 'module', allowReturnOutsideFunction: true }).body;
  } catch {
    throw Error('Invalid workflow JavaScript.');
  }
  if (first?.type !== 'ExportNamedDeclaration' || first.declaration?.type !== 'VariableDeclaration' ||
      first.declaration.kind !== 'const' || first.declaration.declarations.length !== 1) {
    throw Error('Invalid workflow JavaScript.');
  }
  const header = first.declaration.declarations[0]!;
  if (header.id.type !== 'Identifier' || header.id.name !== 'meta' || header.init?.type !== 'ObjectExpression') {
    throw Error('Workflow header must be export const meta with an object literal.');
  }
  const metadata = workflowJavaScriptMetadataSchema.safeParse(literal(header.init));
  if (!metadata.success) {
    const field = metadata.error.issues[0]?.path.join('.');
    throw Error(field ? `Invalid workflow metadata field: ${field}.` : 'Invalid workflow metadata fields.');
  }
  const body = code.slice(first.end);
  if (!validBody(body)) throw Error('Invalid workflow JavaScript.');
  return { body, metadata: metadata.data };
}
