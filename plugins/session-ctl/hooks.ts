// Session commands consume failures too, so denied controls cannot reach the model.
export default {
  "prompt.submit": async (event: { text: string }, $: any) => {
    const compact = /^\/compact(?:\s+([\s\S]*))?$/u.exec(event.text);
    if (!compact && event.text !== "/clear") return;
    try {
      if (compact) await $.agent.compact("plugin /compact", compact[1]?.trim() || undefined);
      else await $.agent.clear();
    } catch (error) {
      await $.ui.notify(`${compact ? "/compact" : "/clear"} failed: ${String(error)}`, "error");
      return { drop: "session-ctl: failed" };
    }
    await $.ui.notify(compact ? "compaction requested" : "context cleared (system prompt kept)", "info");
    return { drop: compact ? "session-ctl: compacted" : "session-ctl: cleared" };
  },
};
