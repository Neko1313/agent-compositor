import type { ToolSpec } from '@agent-compositor/tools';
import type { SubagentDefinition } from '@agent-compositor/events';

export type SubagentMemoryScope = NonNullable<SubagentDefinition['memory']>;

/** Bound to one role and scope by the host. Workers cannot choose storage paths. */
export interface SubagentMemory {
  read(signal: AbortSignal): Promise<string>;
  append(note: string, signal: AbortSignal): Promise<void>;
}

const maxNoteBytes = 4096;
const maxContextBytes = 24_000;
export const roleMemoryToolName = 'agent_memory';

export function roleMemoryTool(memory: SubagentMemory): ToolSpec {
  return {
    name: roleMemoryToolName,
    description: 'Read this role’s persistent notes or append one durable finding for later runs. Keep notes factual and omit secrets and raw tool output.',
    parameters: {type: 'object', additionalProperties: false, properties: {
      action: {type: 'string', enum: ['read', 'append']}, note: {type: 'string', maxLength: maxNoteBytes},
    }, required: ['action']},
    validate(input) {
      if (!input || typeof input !== 'object' || !('action' in input) ||
          Object.keys(input).some(key => key !== 'action' && key !== 'note')) return 'Choose read or append.';
      if (input.action === 'read' && !('note' in input)) return;
      if (input.action === 'append' && 'note' in input && typeof input.note === 'string' && input.note.trim() &&
          !input.note.includes('\0') && Buffer.byteLength(input.note, 'utf8') <= maxNoteBytes) return;
      return 'Append requires a nonempty note of at most 4096 UTF-8 bytes.';
    },
    describe: input => ({tool: roleMemoryToolName, readOnly: (input as {action?: unknown} | undefined)?.action === 'read'}),
    async execute({signal}, input) {
      try {
        const args = input as {action: 'read' | 'append'; note?: string};
        if (args.action === 'read') return {ok: true, data: {notes: await readRoleMemory(memory, signal)}};
        await memory.append(args.note!.trim(), signal);
        return {ok: true, data: {saved: true}};
      } catch {
        signal.throwIfAborted();
        return {ok: false, error: 'Role memory is unavailable.'};
      }
    },
  };
}

export async function readRoleMemory(memory: SubagentMemory, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const text = await memory.read(signal);
  signal.throwIfAborted();
  return Buffer.from(text).subarray(0, maxContextBytes).toString('utf8');
}
