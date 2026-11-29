import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicJson, type ProjectStorage } from '@agent-compositor/config';
import type { AdvisorRoute, CorePlugin } from '@agent-compositor/core';
import type { ProviderRouter } from '@agent-compositor/provider';

export const advisorCommand = {
  name: '/advisor', plugin: 'advisor', execution: 'immediate',
  description: 'Choose a second model for independent advice', usage: '/advisor [profile|off]',
  ui: {site:'plugin-advisor-settings'},
} as const;

export async function advisorControls(router: ProviderRouter, storage: ProjectStorage,
  settings: { configured?: string; launch?: string; warnings: string[] }) {
  const file = join(storage.paths.state, 'advisor.json');
  const resolve = (selection: string): string => {
    if (selection === 'off' || Object.hasOwn(router.profiles, selection)) return selection;
    const profiles = Object.entries(router.profiles).filter(([, profile]) => profile.model === selection);
    if (profiles.length === 1) return profiles[0][0];
    throw Error(profiles.length > 1 ? 'Several profiles use that model. Choose a provider profile.' : `Unknown advisor profile: ${selection}`);
  };
  let saved: string | undefined;
  try {
    const remembered: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (typeof remembered !== 'string' || remembered.length > 256) throw Error('Invalid advisor setting');
    saved = resolve(remembered);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      saved = 'off';
      settings.warnings.push('The saved Advisor setting is unavailable. Use /advisor to select a profile.');
    }
  }
  if (saved === undefined && settings.configured) {
    try { saved = resolve(settings.configured); }
    catch { settings.warnings.push('advisorModel does not identify a configured provider profile.'); }
  }
  let selection = settings.launch === undefined ? saved : resolve(settings.launch);
  const route = (): AdvisorRoute | undefined => {
    if (!selection || selection === 'off' || !Object.hasOwn(router.profiles, selection)) return;
    return { profile: selection, model: router.profiles[selection].model };
  };
  let saveTail = Promise.resolve();
  function saveSelection(profile: string, signal: AbortSignal): Promise<void> {
    const save = saveTail.then(async () => {
      signal.throwIfAborted();
      await atomicJson(file, profile);
      selection = profile;
    });
    saveTail = save.catch(() => {});
    return save;
  }
  const confirmation = (profile: string) => profile === 'off' ? 'Advisor is off.'
    : `Advisor set to ${profile}. Consultations send recent conversation and tool results to that provider.`;
  const plugin: CorePlugin = {
    manifest: {name:advisorCommand.plugin,version:'1.0.0',trust:'trusted',hookTimeouts:{'ui.press':300000}},
    hooks: {
      'ui.press': async (event, $) => {
        if (event.site !== advisorCommand.ui.site || event.key !== 'command:/advisor') return;
        const result = await $.ui.form({title:'Advisor',
          description:'Consultations send recent conversation and tool results to the selected provider.',
          fields:[{id:'profile',label:'Advisor model',type:'select',value:route()?.profile??'off',
            options:[{value:'off',label:'Off'},...Object.entries(router.profiles).filter(([name])=>name!=='off')
              .map(([name, profile]) => ({value:name,label:`${name} · ${profile.model}`}))],
          }],
          actions:[{id:'save',label:'Save'},{id:'cancel',label:'Cancel'}],
        });
        if (result?.action !== 'save') return;
        const profile = resolve(String(result.values.profile));
        await saveSelection(profile, $.signal);
        await $.ui.notify(confirmation(profile));
      },
      'command.invoke': async (event, $) => {
        if (event.plugin !== advisorCommand.plugin || event.name !== advisorCommand.name) return;
        const input = event.args.trim();
        if (!input || input === 'status') {
          const current = route();
          await $.ui.notify(`Advisor: ${current ? `${current.profile} (${current.model})` : 'off'}. Profiles: ${Object.keys(router.profiles).join(', ')}. Use /advisor <profile> or /advisor off.`);
          return;
        }
        try {
          if (input.length > 256) throw Error(advisorCommand.usage);
          const profile = resolve(input);
          await saveSelection(profile, $.signal);
          await $.ui.notify(confirmation(profile));
        } catch (error) {
          $.signal.throwIfAborted();
          await $.ui.notify((error as Error).message, 'error');
        }
      },
    },
  };
  return {route, plugin};
}
