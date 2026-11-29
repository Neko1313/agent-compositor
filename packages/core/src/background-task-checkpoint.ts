import { subagentTypeNameSchema } from '@agent-compositor/events';
import type { ChatMessage } from './provider.js';

const checkpointLimit = 256 * 1024;

interface TaskCheckpoint {
  version: 1;
  messages: ChatMessage[];
  agentType?: string;
  systemPrompt?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validMessage(value: unknown): value is ChatMessage {
  if (!record(value) || typeof value.content !== 'string' ||
      !['system', 'user', 'assistant', 'tool'].includes(value.role as string)) return false;
  if (value.origin !== undefined && value.origin !== 'harness') return false;
  if (value.metadata !== undefined && !record(value.metadata)) return false;
  if ([value.name, value.toolCallId, value.userRequest].some(field => field !== undefined && typeof field !== 'string')) return false;
  if (value.images !== undefined && (!Array.isArray(value.images) || !value.images.every(image =>
    record(image) && typeof image.mimeType === 'string' && typeof image.data === 'string'))) return false;
  return value.toolCalls === undefined || Array.isArray(value.toolCalls) && value.toolCalls.every(call =>
    record(call) && typeof call.id === 'string' && typeof call.name === 'string' &&
    (call.metadata === undefined || record(call.metadata)));
}

function completeToolExchanges(messages: ChatMessage[]): boolean {
  const pending = new Set<string>();
  for (const message of messages) {
    if (message.role === 'tool') {
      if (!message.toolCallId || !pending.delete(message.toolCallId)) return false;
      continue;
    }
    if (pending.size) return false;
    for (const call of message.toolCalls ?? []) pending.add(call.id);
    if (pending.size !== (message.toolCalls?.length ?? 0)) return false;
  }
  return !pending.size;
}

export function boundedTaskCheckpoint(value: unknown): value is string {
  return typeof value === 'string' && value.length <= checkpointLimit && Buffer.byteLength(value) <= checkpointLimit;
}

export function readTaskCheckpoint(encoded: unknown): TaskCheckpoint | undefined {
  if (!boundedTaskCheckpoint(encoded)) return;
  try {
    const value: unknown = JSON.parse(encoded);
    if (!record(value) || value.version !== 1 || !Array.isArray(value.messages) || !value.messages.length ||
      !value.messages.every(validMessage) || !value.messages.some(message => message.role === 'user') ||
      !completeToolExchanges(value.messages)) return;
    const agentType = subagentTypeNameSchema.optional().safeParse(value.agentType);
    if (!agentType.success) return;
    if (value.systemPrompt !== undefined && (typeof value.systemPrompt !== 'string' || value.systemPrompt.length > 16_000)) return;
    return { version: 1, messages: value.messages, agentType: agentType.data, systemPrompt: value.systemPrompt };
  } catch { return; }
}

export function encodeTaskCheckpoint(messages: readonly ChatMessage[], agentType?: string, systemPrompt?: string): string | undefined {
  try {
    const encoded = JSON.stringify({ version: 1, messages, agentType, systemPrompt });
    if (readTaskCheckpoint(encoded)) return encoded;
  } catch { /* Unserializable provider metadata does not affect the task result. */ }
}
