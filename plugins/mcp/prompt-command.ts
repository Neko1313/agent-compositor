import { randomUUID } from 'node:crypto';
import type { AgentTurnContext } from '@agent-compositor/core';
import type { HooksApi } from '@agent-compositor/hooks';

const usage = 'Usage: /mcp-prompt <server> <prompt> [{"argument":"value"}]';
const selectionKey = 'mcp-prompt-selection';
const resultKey = 'mcp-prompt-result';

interface Selection {
  turnId: string;
  input: { action: 'get_prompt'; server: string; prompt: string; arguments?: Record<string, string> };
}
interface Retrieval {
  callId: string;
  ok?: boolean;
  error?: string;
}

export function isMcpPromptCommand(text: string) {
  return /^\/mcp-prompt(?:\s|$)/u.test(text.trimStart());
}

function selection(text: string, turnId: string): { selected: Selection; rawArguments: string } {
  const match = /^\/mcp-prompt\s+(\S+)\s+(\S+)(?:\s+([\s\S]+))?$/u.exec(text.trim());
  if (!match) throw Error(usage);
  const [, server, prompt, suffix] = match;
  let args: Record<string, string> | undefined;
  if (suffix !== undefined) {
    let parsed: unknown;
    try { parsed = JSON.parse(suffix); }
    catch { throw Error('MCP prompt arguments must be a JSON object with string values.'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        Object.values(parsed).some(value => typeof value !== 'string')) {
      throw Error('MCP prompt arguments must be a JSON object with string values.');
    }
    args = parsed as Record<string, string>;
  }
  return {
    selected: { turnId, input: { action: 'get_prompt', server, prompt, ...(args === undefined ? {} : { arguments: args }) } },
    rawArguments: suffix ?? '',
  };
}

export async function prepareMcpPrompt(event: {text: string; source?: string; turnId?: string}, $: HooksApi) {
  if (event.source !== 'user' || !event.turnId) return;
  const downstream = await $.next() as {text?:string; drop?:string; block?:string; additionalContext?:string[]} | undefined;
  if (downstream?.drop !== undefined || downstream?.block !== undefined) return downstream;
  const text = typeof downstream?.text === 'string' ? downstream.text : event.text;
  if (!isMcpPromptCommand(text)) return downstream;
  try {
    $.signal.throwIfAborted();
    const {selected, rawArguments} = selection(text, event.turnId);
    const expansion = await $.emit('prompt.expansion.prepare', {
      kind:'mcp_prompt', source:'mcp', name:`${selected.input.server}:${selected.input.prompt}`, args:rawArguments,
      text, additionalContext:downstream?.additionalContext,
    }) as {drop?:string; block?:string; additionalContext?:string[]};
    if (expansion?.block !== undefined) return {block:expansion.block};
    if (expansion?.drop !== undefined) return {drop:expansion.drop};
    $.state.set(selectionKey, selected);
    return { text: 'Use the MCP prompt I selected for this turn. Its template messages are in the following tool result.',
      additionalContext:expansion?.additionalContext ?? downstream?.additionalContext };
  } catch (error) {
    $.signal.throwIfAborted();
    await $.ui.notify(error instanceof Error ? error.message : usage, 'warn');
    return { drop: 'Invalid MCP prompt command' };
  }
}

export async function runMcpPrompt(event: {turnId: string; context: AgentTurnContext}, $: HooksApi) {
  const selected = $.state.get<Selection>(selectionKey);
  if (!selected || selected.turnId !== event.turnId) return;
  $.state.delete(selectionKey);
  const callId = randomUUID();
  $.state.set(resultKey, { callId });
  let result: Retrieval | undefined;
  try {
    await event.context.execute([{ id: callId, name: 'mcp_call', args: selected.input }]);
    result = $.state.get<Retrieval>(resultKey);
  } finally {
    $.state.delete(resultKey);
  }
  $.signal.throwIfAborted();
  if (!result?.ok) return { value: { text: '', error: result?.error ?? 'MCP prompt retrieval failed.' } };
}

export function recordMcpPromptResult(event: {callId?: string; ok: boolean; error?: string}, $: HooksApi) {
  const active = $.state.get<Retrieval>(resultKey);
  if (active && active.callId === event.callId) {
    $.state.set(resultKey, { callId: active.callId, ok: event.ok, error: event.error });
  }
}
