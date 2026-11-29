import { z } from 'zod';

const optionKey = /^[A-Za-z_]\w{0,127}$/u;
const optionText = z.string().max(4096).refine(text => !text.includes('\0'));
const stringArray = z.array(optionText).max(32);
const option = z.strictObject({
  type: z.enum(['string', 'number', 'boolean', 'directory', 'file']),
  title: z.string(),
  description: z.string(),
  required: z.boolean().optional(),
  default: z.union([optionText, z.number(), z.boolean(), stringArray]).optional(),
  multiple: z.boolean().optional(),
  sensitive: z.boolean().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  options: z.array(z.string().min(1).max(64).regex(/^[^\p{Cc}\p{Cf}]+$/u)
    .refine(text => text.trim() === text)).min(1).max(64).optional(),
});
const manifestOptions = z.record(z.string().regex(optionKey), option);
const references = /\$\{user_config\.([^}]+)\}/gu;
const envName = (key: string) => `CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`;
type Option = z.infer<typeof option>;
type Value = NonNullable<Option['default']>;

function isValidValue(field: Option, value: unknown): value is Value {
  if (field.type === 'number') return typeof value === 'number' && Number.isFinite(value) &&
    (field.min === undefined || value >= field.min) && (field.max === undefined || value <= field.max);
  if (field.type === 'boolean') return typeof value === 'boolean';
  if (field.multiple) {
    const parsed = stringArray.safeParse(value);
    return parsed.success && (!field.required || parsed.data.length > 0) &&
      (!field.sensitive || parsed.data.every(text => !/[\r\n]/u.test(text)));
  }
  return typeof value === 'string' && optionText.safeParse(value).success &&
    (!(field.required || field.type === 'directory' || field.type === 'file') || value.trim().length > 0) &&
    (!field.sensitive || !/[\r\n]/u.test(value)) &&
    (!field.options || field.options.includes(value));
}

/** Only activation gets host values. Installation validates declarations without requiring them. */
export function resolveClaudeOptions(declaration: unknown, activation?: { options: unknown }) {
  const parsed = manifestOptions.optional().safeParse(declaration);
  if (!parsed.success) throw Error('Invalid Claude userConfig declaration.');
  const fields = new Map(Object.entries(parsed.data ?? {}));
  if (fields.size > 64 || new Set([...fields.keys()].map(envName)).size !== fields.size) {
    throw Error('Claude userConfig needs at most 64 options with unique environment variable names.');
  }
  const supplied = fields.size && activation ? activation.options : undefined;
  if (supplied !== undefined && (!supplied || typeof supplied !== 'object' || Array.isArray(supplied))) {
    throw Error('Expected a Claude plugin options object.');
  }
  const values = new Map<string, Value>();
  const env: NodeJS.ProcessEnv = {};
  const sensitive = new Set<string>();
  let size = 0;
  for (const [key, field] of fields) {
    if ((field.multiple && field.type !== 'string') ||
        ((field.min !== undefined || field.max !== undefined) && field.type !== 'number') ||
        (field.min !== undefined && field.max !== undefined && field.min > field.max) ||
        (field.options && (field.type !== 'string' || field.multiple || field.sensitive ||
          (!field.required && field.default === undefined) ||
          new Set(field.options.map(text => text.toLowerCase())).size !== field.options.length)) ||
        (field.default !== undefined && !isValidValue(field, field.default))) {
      throw Error(`Invalid Claude userConfig definition for "${key}".`);
    }
    const value = supplied && Object.hasOwn(supplied, key) ? (supplied as Record<string, unknown>)[key] : field.default;
    if (value === undefined) {
      if (activation && field.required) throw Error(`Required Claude userConfig option "${key}" is missing.`);
      continue;
    }
    if (!isValidValue(field, value)) throw Error(`Invalid Claude userConfig value for "${key}".`);
    values.set(key, value);
    const text = String(value);
    size += Buffer.byteLength(text);
    if (size > 32 * 1024) throw Error('Claude plugin option values exceed 32 KiB.');
    env[envName(key)] = text;
    if (field.sensitive) {
      for (const secret of Array.isArray(value) ? value : [text]) {
        if (!secret) continue;
        sensitive.add(secret);
        sensitive.add(JSON.stringify(secret).slice(1, -1));
      }
    }
  }
  const pattern = sensitive.size ? new RegExp([...sensitive].sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|'), 'gu') : undefined;
  const checkedReference = (key: string) => {
    if (!fields.has(key)) throw Error('Command references an undeclared Claude userConfig option.');
    return envName(key);
  };
  return {
    env,
    redact: (text: string) => pattern ? text.replace(pattern, '[redacted]') : text,
    // Substitution happens inside the shell's variable expansion, after it parses syntax.
    shell: (text: string) => text.replace(references, (_, key: string) => '${' + checkedReference(key) + '}'),
    checkArgs: (text: string) => { for (const [, key] of text.matchAll(references)) checkedReference(key); },
    arg: (text: string) => text.replace(references, (_, key: string) => String(values.get(key) ?? '')),
    serverValue: (key: string, reference: string, keepUnset: boolean) => {
      checkedReference(key);
      const value = values.get(key);
      if (value !== undefined) return String(value);
      if (keepUnset) return reference;
      throw Error(`Claude userConfig option "${key}" is unset in server configuration.`);
    },
    prompt: (text: string) => text.replace(references, (original, key: string) => {
      if (fields.get(key)?.sensitive) return '[sensitive option unavailable in prompt content]';
      const value = values.get(key);
      return value === undefined ? original : String(value);
    }),
  };
}

export type ClaudeOptions = ReturnType<typeof resolveClaudeOptions>;
