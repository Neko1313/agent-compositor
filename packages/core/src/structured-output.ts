import { types } from 'node:util';
import type { ValidateFunction } from 'ajv';
import type { ToolSpec } from '@agent-compositor/tools';

type Json = null | boolean | number | string | Json[] | JsonObject;
type JsonObject = { [key: string]: Json };

const schemaBytes = 16 * 1024;
const outputBytes = 64 * 1024;
const schemaNodes = 128;
const jsonNodes = 4096;
const jsonDepth = 32;
const draft7 = 'http://json-schema.org/draft-07/schema';
const toolName = 'StructuredOutput';

export const structuredOutputInstruction = `Call ${toolName} once as your final action, passing the result object directly as its arguments.`;

export interface StructuredOutput {
  tool: ToolSpec;
  readonly result: JsonObject | undefined;
  reopen(): void;
}

function isObject(value: Json | undefined): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Snapshot and bound inputs before compiling or accepting them. Only read own data properties. */
function boundedObject(input: unknown, byteLimit: number): JsonObject {
  let bytes = 0, nodes = 0;
  const parts: string[] = [];
  const append = (part: string) => {
    bytes += Buffer.byteLength(part);
    if (bytes > byteLimit) throw Error(`JSON exceeds ${byteLimit} bytes`);
    parts.push(part);
  };
  const string = (value: string) => {
    if (value.length > byteLimit) throw Error(`JSON exceeds ${byteLimit} bytes`);
    append(JSON.stringify(value));
  };
  const visit = (value: unknown, depth: number) => {
    if (++nodes > jsonNodes || depth > jsonDepth) throw Error('JSON is too complex');
    if (typeof value === 'string') return string(value);
    if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      return append(JSON.stringify(value));
    }
    if (!value || typeof value !== 'object' || types.isProxy(value)) throw Error('Expected plain JSON data');
    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (array ? prototype !== Array.prototype : prototype !== null && prototype !== Object.prototype) {
      throw Error('Expected plain JSON data');
    }
    const keys = Reflect.ownKeys(value).filter(key => !array || key !== 'length');
    if (keys.length > jsonNodes || (array && keys.length !== value.length)) throw Error('Expected bounded JSON data');
    append(array ? '[' : '{');
    for (const [index, key] of keys.entries()) {
      if (typeof key !== 'string' || (array && key !== String(index))) throw Error('Expected plain JSON data');
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property?.enumerable || !Object.hasOwn(property, 'value')) throw Error('Expected plain JSON data');
      if (index) append(',');
      if (!array) {
        string(key);
        append(':');
      }
      visit(property.value, depth + 1);
    }
    append(array ? ']' : '}');
  };
  visit(input, 0);
  const value = JSON.parse(parts.join('')) as Json;
  if (!isObject(value)) throw Error('Expected a JSON object');
  return value;
}

const annotations = new Set(['title', 'description', 'default', 'examples', '$comment']);
const constraints = new Set([
  'type', 'enum', 'const', 'required', 'minProperties', 'maxProperties',
  'minItems', 'maxItems', 'minLength', 'maxLength',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
]);
const singleSchemas = new Set(['additionalProperties', 'propertyNames', 'not', 'if', 'then', 'else']);
const schemaArrays = new Set(['allOf', 'anyOf', 'oneOf']);

function schemaSubset(schema: JsonObject): void {
  const properties = schema.properties;
  if (schema.type !== 'object' || !isObject(properties)) {
    throw Error('The root must declare type "object" and a properties object');
  }
  if (Array.isArray(schema.required) && schema.required.some(key =>
    typeof key !== 'string' || !Object.hasOwn(properties, key))) {
    throw Error('Every required field must be declared in root properties');
  }
  let nodes = 0;
  const visit = (entry: Json, root = false) => {
    if (++nodes > schemaNodes) throw Error(`Schema exceeds ${schemaNodes} subschemas`);
    if (typeof entry === 'boolean') return;
    if (!isObject(entry)) throw Error('Expected an object or boolean subschema');
    for (const [key, value] of Object.entries(entry)) {
      if (annotations.has(key) || constraints.has(key)) continue;
      if (root && key === '$schema' && (value === draft7 || value === draft7 + '#')) continue;
      if (key === 'properties' && isObject(value)) {
        if (Object.hasOwn(value, '__proto__')) throw Error('Unsupported schema property name "__proto__"');
        for (const property of Object.values(value)) visit(property);
        continue;
      }
      if ((schemaArrays.has(key) || key === 'items') && Array.isArray(value)) {
        for (const item of value) visit(item);
        continue;
      }
      if (key === 'items' || key === 'additionalItems' || singleSchemas.has(key)) {
        visit(value);
        continue;
      }
      throw Error(`Unsupported structured output schema keyword ${JSON.stringify(key.slice(0, 100))}`);
    }
    const bounds = [['minLength', 'maxLength'], ['minItems', 'maxItems'], ['minProperties', 'maxProperties'], ['minimum', 'maximum']];
    for (const [min, max] of bounds) {
      const lower = entry[min], upper = entry[max];
      if (typeof lower === 'number' && typeof upper === 'number' && lower > upper) {
        throw Error(`Unsatisfiable schema with ${min} greater than ${max}`);
      }
    }
  };
  visit(schema, true);
}

export async function createStructuredOutput(input: unknown): Promise<StructuredOutput> {
  let parameters: JsonObject;
  let validator: ValidateFunction<JsonObject>;
  try {
    parameters = boundedObject(input, schemaBytes);
    schemaSubset(parameters);
    // AJV tracks generated code in a compiler-wide scope even after removeSchema.
    // Each worker owns its compiler so those references expire with the worker.
    const { Ajv } = await import('ajv');
    validator = new Ajv({ strict: true, allowUnionTypes: true, ownProperties: true })
      .compile<JsonObject>(parameters);
  } catch (error) {
    throw Error(`Invalid structured output schema: ${error instanceof Error ? error.message : String(error)}`);
  }

  const check = (args: unknown): JsonObject => {
    const value = boundedObject(args, outputBytes);
    if (!validator(value)) {
      const error = validator.errors?.[0];
      throw Error(error ? `data${error.instancePath} ${error.message ?? error.keyword}` : 'Result failed schema validation');
    }
    return value;
  };
  const message = (error: unknown) => `Structured output does not match the requested schema: ${error instanceof Error ? error.message : String(error)}`;
  let result: JsonObject | undefined;

  return {
    get result() { return result; },
    reopen() { result = undefined; },
    tool: {
      name: toolName,
      description: 'Submit the validated result object as the final action of this worker.',
      parameters,
      describe: () => ({ tool: toolName, readOnly: true }),
      validate(args) {
        try { check(args); }
        catch (error) { return message(error); }
      },
      async execute(ctx, args) {
        ctx.signal.throwIfAborted();
        if (result !== undefined) return { ok: false, error: 'Structured output was already accepted.' };
        try { result = check(args); }
        catch (error) { return { ok: false, error: message(error) }; }
        return { ok: true, data: 'Structured output accepted.' };
      },
    },
  };
}
