import { expect, it, vi } from 'vitest';
import { handleUltracodeCommand, ultracodeApplies } from '../../../plugins/workflows/ultracode.js';

function fixture() {
  const state = new Map<string, unknown>();
  const notify = vi.fn(async (_message: string, _level?: 'info' | 'warn' | 'error') => {});
  const api: Parameters<typeof handleUltracodeCommand>[1] = {
    state: {
      get<T>(key: string) { return state.get(key) as T | undefined; },
      set(key, value) { state.set(key, value); },
      delete: key => state.delete(key),
      keys: () => [...state.keys()],
    },
    ui: { notify },
  };
  return { api, notify };
}

it('sets and inspects only the current session workflow mode', async () => {
  const current = fixture();
  const separate = fixture();
  const prompt = { text: 'Refactor two packages', source: 'user' as const };

  await handleUltracodeCommand('', current.api);
  expect(current.notify).toHaveBeenLastCalledWith('Workflow orchestration: off for this session.');
  expect(ultracodeApplies(prompt, current.api)).toBe(false);

  await handleUltracodeCommand('ultracode', current.api);
  expect(current.notify).toHaveBeenLastCalledWith('Workflow orchestration: on for this session.');
  expect(ultracodeApplies(prompt, current.api)).toBe(true);
  expect(ultracodeApplies(prompt, separate.api)).toBe(false);

  await handleUltracodeCommand('ultracode status', current.api);
  expect(current.notify).toHaveBeenLastCalledWith('Workflow orchestration: on for this session.');
  await handleUltracodeCommand('ultracode off later', current.api);
  expect(current.notify).toHaveBeenLastCalledWith('Usage: /effort ultracode [on|off|status]', 'warn');
  expect(ultracodeApplies(prompt, current.api)).toBe(true);

  await handleUltracodeCommand('ULTRACODE OFF', current.api);
  expect(ultracodeApplies(prompt, current.api)).toBe(false);
});

it('limits enabled mode to ordinary human turn submissions', async () => {
  const { api } = fixture();
  await handleUltracodeCommand('ultracode on', api);

  expect(ultracodeApplies({ text: 'Queued user request', source: 'user' }, api)).toBe(true);
  expect(ultracodeApplies({ text: 'Automated workflow completion', source: 'agent' }, api)).toBe(false);
  expect(ultracodeApplies({ text: 'Prompt with unknown provenance' }, api)).toBe(false);
  expect(ultracodeApplies({ text: '  /workflows', source: 'user' }, api)).toBe(false);
  expect(ultracodeApplies({ text: '\n\t', source: 'user' }, api)).toBe(false);
});
