import type { HooksApi } from '@agent-compositor/hooks';

const stateKey = 'ultracodeEnabled';
const usage = 'Usage: /effort ultracode [on|off|status]';

type CommandApi = Pick<HooksApi, 'state'> & { ui: Pick<HooksApi['ui'], 'notify'> };

export async function handleUltracodeCommand(args: string, $: CommandApi): Promise<void> {
  const input = args.trim().toLowerCase();
  const command = /^ultracode(?:\s+(on|off|status))?$/.exec(input);
  if (input && !command) {
    await $.ui.notify(usage, 'warn');
    return;
  }
  const action = command ? command[1] ?? 'on' : 'status';
  if (action === 'on') $.state.set(stateKey, true);
  if (action === 'off') $.state.delete(stateKey);
  await $.ui.notify(`Workflow orchestration: ${$.state.get(stateKey) === true ? 'on' : 'off'} for this session.`);
}

export function ultracodeApplies(
  event: { text: string; source?: 'user' | 'agent' },
  $: Pick<HooksApi, 'state'>,
): boolean {
  const text = event.text.trim();
  return event.source === 'user' && text.length > 0 && !text.startsWith('/') && $.state.get(stateKey) === true;
}
