import type { UiTextView } from '@agent-compositor/events';
import { hello, type RenderMessage } from '@agent-compositor/protocol';
import type { BuiltApp } from '../src/build.js';
import { AppUI } from '../src/ui.js';

export function connectInkFixture(app: BuiltApp, columns = 100, rows = 36, raster = false) {
  const ui = new AppUI(app.createCore, app.reloadPlugins, [], app.commands, app.config.config.ui, {
    resume: app.resume, bindHumanRequests: app.bindHumanRequests,
  });
  const titles = new Map<string, string>(), frames = new Map<string, RenderMessage>();
  ui.connect(message => {
    if (message.type === 'declare') for (const surface of message.surfaces) titles.set(surface.id, surface.title ?? '');
    if (message.type === 'render') frames.set(message.surface, message);
  });
  ui.receive(hello('renderer', {
    surfaces: ['terminal'], sites: [], elements: ['Text', 'Layout', ...(raster ? ['Raster' as const] : [])], encodings: ['jsonl'],
  }));
  ui.resize(columns, rows);

  const send = (text: string) => {
    ui.receive({ type: 'input', surface: 'input', data: { kind: 'key', key: 'i', modifiers: ['meta'] } });
    ui.receive({ type: 'input', surface: 'input', data: { kind: 'text', text } });
    ui.receive({ type: 'input', surface: 'input', data: { kind: 'key', key: 'enter' } });
  };
  const details = ui as unknown as {
    press: (site: string, action: string) => Promise<void>;
    panes: Map<string, { view?: UiTextView }>;
    form?: { dialog: { request: { title: string } } };
  };
  return {
    ui, frames, send,
    close: async () => { ui.close(); await ui.settled(); },
    press: (site: string, action: string) => details.press(site, action),
    view: (site: string) => details.panes.get(site)?.view,
    busy: (site: string) => titles.get(site)?.endsWith(' · Working') ?? false,
    form: () => details.form?.dialog.request.title,
  };
}
