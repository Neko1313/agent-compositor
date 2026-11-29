import { referenceFiles } from "./project-context.js";
import { editDraft } from "./editor.js";
import { runInkRenderer } from "@agent-compositor/renderer-ink";
import type { WireMessage } from "@agent-compositor/protocol";
import { AppUI } from "./ui.js";
import type { BuiltApp } from "./build.js";
import { MainDraftStore } from "./main-drafts.js";

export async function runTui(app: BuiltApp, stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream, startupCommand?:string): Promise<void> {
  const queue: WireMessage[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let renderer: Awaited<ReturnType<typeof runInkRenderer>>;
  const drafts = MainDraftStore.open(app.storage.paths.state);
  const ui: AppUI = new AppUI(app.createCore, app.reloadPlugins, [
    ...app.pluginErrors.map(e => `Plugin error: ${e.error}`), ...app.config.warnings,
  ], app.commands, app.config.config.ui, { save: app.savePlacement, resume: app.resume, bindHumanRequests: app.bindHumanRequests, saveLayout: app.saveLayout, files: prefix => referenceFiles(ui.core.workspace,prefix), edit: draft => editDraft(draft, callback => renderer.runExternal(callback)),
    onPluginChanges: app.onPluginChanges,
    mainDraft: {
      store: drafts,
      events: async core => (await app.store.load(core.sessionId, app.storage.paths.project)).events,
    },
  });
  const background = process.env.AGENT_TERMINAL_BACKGROUND;
  const forcedBackground = background === 'light' || background === 'dark';
  if (forcedBackground) ui.setTerminalBackground(background === 'light' ? [255,255,255] : [0,0,0]);
  const source = (async function* () {
    while (!ended || queue.length) {
      if (!queue.length) await new Promise<void>(resolve => { wake = resolve; });
      if (queue.length) yield queue.splice(0);
    }
  })();
  ui.connect(message => { queue.push(message); if (message.type === "bye") ended = true; wake?.(); wake = undefined; });
  await ui.core.start();
  await ui.restoreMainDraft(app.resumedEvents);
  await ui.offerInitialUserMessage();
  try { ui.restoreLayout(await app.loadLayout()); } catch (error) { await ui.core.host.emit("service.ui.notify", { plugin: "layout", message: `Could not restore windows: ${String(error)}`, level: "warn" }); }
  if(!startupCommand&&await app.shouldOfferSetup?.())startupCommand='/setup';
  if(startupCommand)await ui.core.submit(startupCommand);
  const resize = () => ui.resize(stdout.columns ?? 80, stdout.rows ?? 24);
  resize(); stdout.on("resize", resize);
  try {
    renderer = await runInkRenderer({ source, send: message => ui.receive(message), stdin, stdout,
      hostControlsExit: true, exit: () => {},
      terminalBackground: forcedBackground ? background : undefined,
      onTerminalBackground: forcedBackground ? undefined : color => ui.setTerminalBackground(color) });
    await renderer.waitUntilExit;
  } finally {
    stdout.off("resize", resize); ui.close();
    try { await ui.flushMainDraft(); } finally { await app.close(); await ui.settled(); }
  }
}
