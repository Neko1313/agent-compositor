import { contained } from './paths.js';
import { readClaudeMcp } from './mcp.js';
import { readPluginClaudeAgents } from './claude-agents.js';
import { readClaudePluginLsp } from './claude-lsp.js';
import { installClaudeMonitorHooks, monitorControlTool, readClaudeMonitors } from './claude-monitors.js';
import { resolveClaudeOptions, type ClaudeOptions } from './claude-options.js';
export { contained } from './paths.js';
import { readFile, readdir, realpath } from "node:fs/promises";
import { join, basename } from "node:path";
import { spawn } from "node:child_process";
import type { HooksApi, UserHookFn } from "@agent-compositor/hooks";
import { diskManifestSchema } from "./manifest.js";
import { z } from "zod";
const updatedInputSchema = z.record(z.string(), z.json());
type CommandHookResult = {
  decision?: 'deny'; reason?: string; input?: unknown; approvalReason?: string; block?: string;
  deny?: string; notes?: string[]; stopReason?: string; replacementModelText?: string; blockingReason?: string;
  initialUserMessage?: string;
};
const readJson = async (file: string) =>
  JSON.parse(await readFile(file, "utf8"));
const names: Record<string, string> = {
  read: "Read",
  write: "Write",
  edit: "Edit",
  exec: "Bash",
  glob: "Glob",
  grep: "Grep",
  task: "Task",
  task_create: "TaskCreate",
  task_get: "TaskGet",
  task_list: "TaskList",
  task_update: "TaskUpdate",
  ask_user: "AskUserQuestion",
  todo: "TodoWrite",
};
const events: Record<string, string> = {
  SessionStart: "session.start",
  SessionEnd: "session.end",
  Notification: 'session.notification',
  UserPromptSubmit: "prompt.submit",
  UserPromptExpansion: "prompt.expansion.prepare",
  PreModelSwitch: 'model.switch.prepare',
  PostModelSwitch: 'model.switch.complete',
  PreToolUse: "tool.prepare",
  PostToolUse: "tool.result",
  PostToolUseFailure: "tool.result",
  PostToolBatch: "tool.batch.result",
  Stop: "turn.stop.prepare",
  StopFailure: "turn.failure.observe",
  SubagentStart: "subagent.start",
  SubagentStop: "subagent.stop.prepare",
  TaskCreated: "plan.task.create.prepare",
  TaskCompleted: "plan.task.complete.prepare",
  PreCompact: "context.compaction.prepare",
  PostCompact: "context.compacted",
  InstructionsLoaded: "instructions.loaded",
};

const stopFailureTypes = new Map<string, string>([
  ['authentication','authentication_failed'],
  ['billing_error','billing_error'],
  ['rate_limit','rate_limit'],
  ['overloaded','overloaded'],
  ['context_overflow','invalid_request'],
  ['request_too_large','invalid_request'],
  ['invalid_request','invalid_request'],
  ['model_not_found','model_not_found'],
  ['server_error','server_error'],
  ['max_output_tokens','max_output_tokens'],
]);

function lifecycleInput(event: string, input: any, redact: (text:string)=>string): { matcher: string; payload: Record<string, unknown> } | undefined {
  switch (event) {
    case 'Notification':
      return {matcher:input.type,payload:{notification_type:input.type,message:input.message,title:input.title}};
    case 'PreModelSwitch':
    case 'PostModelSwitch':
      return {matcher:input.toModel, payload:{from_model:input.fromModel,to_model:input.toModel,
        requested_model:input.requestedModel,source:input.source}};
    case 'UserPromptExpansion':
      return { matcher: input.name, payload: {
        expansion_type: input.kind, command_name: input.name,
        command_args: input.args, command_source: input.source, prompt: input.text,
      } };
    case 'SessionStart': {
      const source = input.source ?? 'startup';
      return { matcher: source, payload: { source, model: input.model } };
    }
    case 'SessionEnd':
      return { matcher: input.reason, payload: { reason: input.reason } };
    case 'TaskCreated':
    case 'TaskCompleted':
      return {matcher:'',payload:{task_id:input.id,task_subject:redact(input.subject),task_description:redact(input.description),
        teammate_name:input.planOwnerId ?? input.agentId}};
    case 'SubagentStart':
    case 'SubagentStop': {
      const agentType = input.agentType ?? 'general-purpose';
      return { matcher: agentType, payload: {
        agent_id: input.agentId, agent_type: agentType,
        ...(event === 'SubagentStop' ? {stop_hook_active:input.active===true,
          last_assistant_message:input.text??input.output,error:input.error} : {}),
      }};
    }
    case 'PreCompact':
    case 'PostCompact': {
      const trigger = input.trigger ?? 'manual';
      return { matcher: trigger, payload: { trigger,
        ...(event === 'PostCompact' ? { compact_summary: input.summary } : { custom_instructions: input.focus ?? null }),
      } };
    }
    case 'StopFailure': {
      const error = stopFailureTypes.get(input.errorCode) ?? 'unknown';
      return {matcher:error,payload:{
        error,
        error_details:redact(input.error),
        last_assistant_message:input.lastAssistantMessage ? redact(input.lastAssistantMessage).trim() || undefined : undefined,
      }};
    }
    case 'Stop':
      return {matcher:'',payload:{stop_hook_active:input.active===true,last_assistant_message:input.text||undefined}};
  }
}
export async function claudeManifest(root: string) {
  const raw = await readJson(join(root, ".claude-plugin/plugin.json"));
  return diskManifestSchema.parse({
    name: raw.name ?? basename(root),
    version: raw.version ?? "0.0.0",
    description: raw.description,
    trust: "trusted",
    workflows: raw.workflows,
  });
}
function markdown(raw: string) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  const fields: Record<string, string> = {};
  for (const line of (match?.[1] ?? "").split("\n")) {
    const m = line.match(/^([\w-]+):\s*(.*)$/);
    if (m) fields[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
  return { body: raw.slice(match?.[0].length ?? 0), fields };
}
function commandTimeoutMs(seconds: unknown): number {
  const timeout = typeof seconds === 'number' && Number.isFinite(seconds) ? seconds : 30;
  return Math.round(Math.min(Math.max(timeout, 1), 120) * 1000);
}

async function command(
  command: string,
  input: any,
  cwd: string,
  root: string,
  signal: AbortSignal,
  options: ClaudeOptions,
  args: readonly string[] | undefined,
  timeout?: number,
) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(
    (accept, reject) => {
      const expandArg = (text: string) => text.replace(
        /\$\{(?:CLAUDE_PLUGIN_ROOT|CLAUDE_PROJECT_DIR|user_config\.[^}]+)\}/gu,
        token => token === "${CLAUDE_PLUGIN_ROOT}" ? root :
          token === "${CLAUDE_PROJECT_DIR}" ? cwd : options.arg(token),
      );
      const env = Object.fromEntries(Object.entries(process.env)
        .filter(([key]) => !/^CLAUDE_PLUGIN_OPTION_/i.test(key)));
      const processOptions = {
        cwd,
        env: {
          ...env,
          ...options.env,
          CLAUDE_PLUGIN_ROOT: root,
          CLAUDE_PROJECT_DIR: cwd,
        },
        detached: true,
      };
      const proc = (() => {
        try {
          return spawn(args ? expandArg(command) : "/bin/sh",
            args ? args.map(expandArg) : ["-c", options.shell(command)],
            { ...processOptions, stdio: ["pipe", "pipe", "pipe"] });
        } catch {
          throw Error("Could not start Claude hook");
        }
      })();
      let out = "",
        err = "",
        stderrOverflow = false,
        failure: Error | undefined;
      const stop = () => {
        try {
          if (proc.pid) process.kill(-proc.pid, "SIGKILL");
        } catch {
          proc.kill("SIGKILL");
        }
      };
      const abort = () => {
        failure = Error("Claude hook cancelled");
        stop();
      };
      const timer = setTimeout(() => {
        failure = Error("Claude hook timed out");
        stop();
      }, commandTimeoutMs(timeout));
      proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        out += chunk;
        if (out.length > 1000000) {
          failure = Error("Claude hook output exceeds limit");
          stop();
        }
      });
      proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        if (stderrOverflow) return;
        if (err.length + chunk.length <= 1000000) err += chunk;
        else { err = ""; stderrOverflow = true; }
      });
      proc.once("error", () => { failure = Error("Could not start Claude hook"); });
      proc.once("close", (code) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        failure
          ? reject(failure)
          : accept({ code: code ?? -1, stdout: out,
            stderr: stderrOverflow ? "Claude hook stderr exceeds limit" : options.redact(err).slice(-10000) });
      });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      proc.stdin.on("error", () => {});
      proc.stdin.end(JSON.stringify(input));
    }
  );
}
/** Explicit compatibility subset. Unsupported executable components fail visibly. */
export async function loadClaudePlugin(root: string, activation?: { options: unknown }) {
  const raw = await readJson(join(root, ".claude-plugin/plugin.json")),
    manifest = await claudeManifest(root);
  if (raw.channels) throw Error("Claude component channels is not supported");
  const options = resolveClaudeOptions(raw.userConfig, activation);
  const claudeAgentSources = await readPluginClaudeAgents(root, raw.agents);
  const claudeLspServers = await readClaudePluginLsp(root, raw.lspServers, options, activation !== undefined);
  const monitors = (await readClaudeMonitors(root, raw.experimental?.monitors ?? raw.monitors))
    .map(monitor => ({ ...monitor, command: options.shell(monitor.command) }));
  const commands = new Map<
    string,
    { body: string; description: string; usage?: string; skill?: string }
  >();
  const add = async (
    name: string,
    file?: string,
    options: { inline?: string; description?: string; hint?: string; skill?: boolean } = {},
  ) => {
    if (!/^[a-z0-9][\w-]*$/.test(name))
      throw Error("Invalid Claude command name");
    const md = markdown(
      options.inline ?? (await readFile(await contained(root, file!), "utf8"))
    );
    commands.set(`/${manifest.name}:${name}`, {
      body: md.body,
      description: options.description ?? md.fields.description ?? name,
      usage: options.hint ?? md.fields["argument-hint"],
      skill: options.skill ? name : undefined,
    });
  };
  const locations = async (path: string, skills = false) => {
    if (!skills && path.endsWith(".md")) {
      await add(basename(path, ".md"), path);
      return;
    }
    let entries;
    try {
      entries = await readdir(await contained(root, path), {
        withFileTypes: true,
      });
    } catch (e) {
      if ((e as any).code === "ENOENT") return;
      throw e;
    }
    for (const entry of entries) {
      if (skills && entry.isDirectory())
        await add(entry.name, join(path, entry.name, "SKILL.md"), { skill: true });
      else if (!skills && entry.isFile() && entry.name.endsWith(".md"))
        await add(entry.name.slice(0, -3), join(path, entry.name));
    }
  };
  await locations("commands");
  await locations("skills", true);
  if (raw.commands) {
    if (typeof raw.commands === "string") await locations(raw.commands);
    else if (Array.isArray(raw.commands)) {
      for (const path of raw.commands) {
        if (path.endsWith(".md")) await add(basename(path, ".md"), path);
        else await locations(path);
      }
    } else
      for (const [name, entry] of Object.entries(raw.commands) as [
        string,
        any
      ][])
        await add(
          name,
          entry.source,
          { inline: entry.content, description: entry.description, hint: entry.argumentHint }
        );
  }
  for (const path of typeof raw.skills === "string"
    ? [raw.skills]
    : raw.skills ?? [])
    await locations(path, true);
  const hookMap: Record<string, any[]> = {};
  const absorb = (value: any) => {
    for (const [name, groups] of Object.entries(value)) {
      if (!events[name]) throw Error(`Unsupported Claude hook event: ${name}`);
      if (!Array.isArray(groups)) throw Error("Invalid Claude hook groups");
      for (const group of groups)
        for (const hook of group.hooks ?? []) {
          if (hook.type !== "command" || hook.async)
            throw Error("Only synchronous Claude command hooks are supported");
          if (typeof hook.command !== "string")
            throw Error("Invalid hook command");
          if (hook.args !== undefined) {
            if (!Array.isArray(hook.args) || hook.args.some((arg: unknown) => typeof arg !== "string"))
              throw Error("Invalid Claude hook arguments");
            options.checkArgs(hook.command);
            for (const arg of hook.args) options.checkArgs(arg);
          } else options.shell(hook.command);
          if (group.matcher && group.matcher !== "*") new RegExp(group.matcher);
        }
      (hookMap[name] ??= []).push(...groups);
    }
  };
  try {
    absorb((await readJson(await contained(root, "hooks/hooks.json"))).hooks);
  } catch (e) {
    if ((e as any).code !== "ENOENT") throw e;
  }
  for (const entry of Array.isArray(raw.hooks)
    ? raw.hooks
    : raw.hooks
    ? [raw.hooks]
    : []) {
    if (typeof entry === "string")
      absorb((await readJson(await contained(root, entry))).hooks);
    else absorb(entry);
  }
  const {mcpServers, privateMcpServers} = await readClaudeMcp(root, manifest.name, raw.mcpServers, options, activation !== undefined);
  const hooks: Record<string, UserHookFn> = {};
  let runPromptSubmit: ((input: unknown, api: HooksApi) => Promise<CommandHookResult | undefined>) | undefined;
  for (const [claude, event] of Object.entries(events))
    if (hookMap[claude]) {
      const previous = hooks[event];
      const run = async (e: any, $: HooksApi, allowRewrite = true): Promise<CommandHookResult | undefined> => {
        // Delegated workers use the parent session's SubagentStart/SubagentStop pair.
        if ($.session.subagent && (claude === 'SessionStart' || claude === 'SessionEnd' || claude === 'Stop')) return;
        if (
          (claude === "PostToolUse" && !e.ok) ||
          (claude === "PostToolUseFailure" && e.ok)
        )
          return;
        const tool = names[e.tool] ?? e.tool ?? "";
        const observesInstructions = claude === "InstructionsLoaded";
        const notification = claude === 'Notification';
        const stopFailure = claude === 'StopFailure';
        const lifecycle = lifecycleInput(claude, e, options.redact);
        const matcherValue = lifecycle?.matcher ?? (observesInstructions ? e.reason : tool);
        const preToolUse = event === "tool.prepare";
        const preCompact = event === "context.compaction.prepare";
        const taskReview = claude === 'TaskCreated' || claude === 'TaskCompleted';
        const preModelSwitch = event === 'model.switch.prepare';
        const postModelSwitch = event === 'model.switch.complete';
        const promptHook = event === "prompt.submit" || event === 'prompt.expansion.prepare';
        const sessionStart = event === "session.start";
        const subagentStart = event === 'subagent.start';
        const postToolBatch = event === "tool.batch.result";
        const resultHook = event === "tool.result" || postToolBatch;
        const stop = event === "turn.stop.prepare" || event === "subagent.stop.prepare";
        const batchCalls = postToolBatch ? (e.calls as {
          tool:string; input:unknown; callId:string; output?:string;
        }[]).map(call=>({
          tool_name:names[call.tool]??call.tool, tool_input:call.input,
          tool_use_id:call.callId, tool_response:call.output,
        })) : undefined;
        let input = e.input;
        let approvalReason: string | undefined;
        let notes: string[] | undefined;
        let initialUserMessage: string | undefined;
        let stopReason: string | undefined;
        let blockingReason: string | undefined;
        let replacementModelText: string | undefined;
        const addContext = (value: unknown) => {
          if (typeof value !== 'string' || (e.additionalContext?.length ?? 0) + (notes?.length ?? 0) >= 4) return;
          const note = options.redact(value).trim().slice(0, 2048);
          if (note) (notes ??= []).push(note);
        };
        for (const group of hookMap[claude]) {
          if (group.matcher && group.matcher !== "*") {
            const matcher = new RegExp(`^(?:${group.matcher})$`);
            if (!(batchCalls ? batchCalls.some(call=>matcher.test(call.tool_name)) : matcher.test(matcherValue)))
              continue;
          }
          for (const hook of group.hooks) {
            const result = await command(
              hook.command,
              {
                session_id: $.session.id,
                cwd: $.session.cwd,
                hook_event_name: claude,
                ...(batchCalls ? { tool_calls:batchCalls } : lifecycle?.payload ?? (observesInstructions ? {
                  file_path: e.path,
                  memory_type: e.memoryType,
                  load_reason: e.reason,
                  globs: e.globs,
                  trigger_file_path: e.triggerPath,
                  parent_file_path: e.parentPath,
                } : {
                  tool_name: tool,
                  tool_input: input,
                  tool_response: e.output,
                  prompt: e.text,
                  tool_use_id: e.callId,
                  ...(claude === "PostToolUseFailure" ? { error: e.error } : {}),
                })),
              },
              $.session.cwd,
              root,
              $.signal,
              options,
              hook.args,
              hook.timeout
            ).catch(error=>{
              if (!stopFailure || $.signal.aborted) throw error;
              return {code:-1,stdout:'',stderr:options.redact(String(error))};
            });
            if (observesInstructions) {
              if (result.code !== 0) await $.ui.notify((result.stderr || "Claude InstructionsLoaded hook failed").slice(0, 2000), "warn");
              continue;
            }
            if (notification || stopFailure) {
              if (result.code !== 0) await $.ui.notify((result.stderr || `Claude ${claude} hook failed`).slice(0,2000),'warn');
              continue;
            }
            if (taskReview) {
              if (result.code === 2)
                return {deny:result.stderr.trim().slice(0,2000) || `Claude ${claude} hook rejected the task change`};
              if (result.code !== 0) await $.ui.notify((result.stderr || `Claude ${claude} hook failed`).slice(0,2000),'warn');
              continue;
            }
            if (preCompact) {
              if (result.code === 2)
                return {deny: result.stderr.trim().slice(0, 2000) || "Claude PreCompact hook declined the fold"};
              if (result.code !== 0) {
                await $.ui.notify((result.stderr || "Claude PreCompact hook failed").slice(0, 2000), "warn");
                continue;
              }
              const note = options.redact(result.stdout).trim().slice(0, 2048);
              if (note && (e.notes?.length ?? 0) + (notes?.length ?? 0) < 4) (notes ??= []).push(note);
              continue;
            }
            if (result.code !== 0) {
              if (preModelSwitch) return {deny:result.stderr.trim().slice(0,2048) || 'Claude PreModelSwitch hook failed'};
              if (postModelSwitch || subagentStart) {
                await $.ui.notify(result.stderr.trim().slice(0,2048) || `Claude ${claude} hook failed`,'warn');
                continue;
              }
              if (stop) {
                if (result.code === 2)
                  blockingReason ??= result.stderr.trim().slice(0,2048) || `${claude} hook requested continuation`;
                else await $.ui.notify((result.stderr || `Claude ${claude} hook failed`).slice(0,2000), "warn");
                continue;
              }
              if (postToolBatch) {
                if (result.code === 2)
                  stopReason ??= result.stderr.trim().slice(0,2048) || "Execution stopped by PostToolBatch hook";
                else await $.ui.notify((result.stderr || "Claude PostToolBatch hook failed").slice(0,2000), "warn");
                continue;
              }
              if (preToolUse)
                return {
                  decision: "deny",
                  reason: result.stderr || "Claude hook failed",
                };
              if (promptHook)
                return { block: result.stderr || "Claude hook blocked prompt" };
              throw Error(result.stderr || "Claude hook failed");
            }
            let output: any;
            try {
              output = JSON.parse(result.stdout);
            } catch {
              if (promptHook || postModelSwitch) addContext(result.stdout);
              else if (result.stdout.trim())
                await $.ui.notify(options.redact(result.stdout).trim().slice(0, 2000), "info");
              continue;
            }
            const specific = output?.hookSpecificOutput ?? {};
            if (!output || typeof output !== "object") continue;
            const reason = (...values: unknown[]) => {
              const value = values.find((item): item is string => typeof item === "string");
              return value === undefined ? undefined : options.redact(value);
            };
            if (postToolBatch && (output.continue === false || output.decision === "block")) {
              stopReason ??= reason(output.stopReason,output.reason)?.trim().slice(0,2048) ||
                "Execution stopped by PostToolBatch hook";
            }
            if (stop && output.continue !== false && output.decision === "block")
              blockingReason ??= reason(output.reason)?.trim().slice(0,2048) || `${claude} hook requested continuation`;
            if (
              output.continue === false ||
              output.decision === "block" ||
              specific.permissionDecision === "deny"
            ) {
              if (preToolUse)
                return {
                  decision: "deny",
                  reason:
                    reason(specific.permissionDecisionReason, output.reason, output.stopReason) ??
                    "Claude hook denied",
                };
              if (preModelSwitch)
                return {deny:reason(specific.permissionDecisionReason, output.stopReason, output.reason)?.slice(0,2048) || 'Model switch denied by Claude hook'};
              if (promptHook)
                return { block: reason(output.continue === false ? output.stopReason : output.reason, output.reason) ?? "Claude hook blocked" };
            }
            if (preToolUse && specific.updatedInput !== undefined) {
              if (!allowRewrite)
                return { decision: "deny", reason: "Claude hooks cannot rewrite an internal policy check" };
              const updated = updatedInputSchema.safeParse(specific.updatedInput);
              if (!updated.success)
                return { decision: "deny", reason: "Invalid Claude updatedInput; expected a JSON object" };
              const serialized = JSON.stringify(updated.data);
              if (options.redact(serialized) !== serialized)
                return { decision: "deny", reason: "Claude updatedInput contains a sensitive plugin option" };
              input = updated.data;
            }
            if ((preToolUse || preModelSwitch) && specific.permissionDecision === "ask")
              approvalReason ??= reason(specific.permissionDecisionReason) || "Claude hook requested approval";
            if (claude === "PostToolUse") {
              const replacement = specific.updatedToolOutput !== undefined ? specific.updatedToolOutput :
                e.tool === 'mcp_call' && e.input?.action === 'call' ? specific.updatedMCPToolOutput : undefined;
              if (replacement !== undefined)
                replacementModelText = options.redact(typeof replacement === 'string' ? replacement : JSON.stringify(replacement));
            }
            if (promptHook || postModelSwitch || sessionStart || subagentStart || resultHook || (stop && output.continue !== false))
              addContext(specific.additionalContext);
            if(sessionStart && typeof specific.initialUserMessage==='string' && specific.initialUserMessage.trim())
              initialUserMessage=options.redact(specific.initialUserMessage).slice(0,10000);
          }
        }
        if (preToolUse && (input !== e.input || approvalReason !== undefined))
          return { input, approvalReason };
        if (preModelSwitch && approvalReason !== undefined) return {approvalReason:approvalReason.slice(0,2048)};
        if (notes || stopReason || blockingReason || replacementModelText !== undefined || initialUserMessage)
          return {notes,stopReason,blockingReason,replacementModelText,initialUserMessage};
      };
      if (event === "tool.prepare") {
        hooks[event] = async (e, $) => {
          const result = await run(e, $);
          if (!result) return;
          if (result.decision === "deny") return { deny: result.reason ?? "Claude hook denied" };
          return $.next({ ...e, input: result.input, approvalReason: e.approvalReason ?? result.approvalReason });
        };
        hooks["tool.check"] = async (e, $) => {
          if (e.prepared) return;
          const result = await run(e, $, false);
          if (result?.decision === "deny") return result;
          if (result?.approvalReason) return { decision: "ask", reason: result.approvalReason };
        };
      } else if (event === 'model.switch.prepare') {
        hooks[event] = async (e,$) => {
          let result: CommandHookResult | undefined;
          try { result = await run(e,$); }
          catch (error) {
            $.signal.throwIfAborted();
            return {deny:options.redact(error instanceof Error ? error.message : 'Claude PreModelSwitch hook failed').slice(0,2048)};
          }
          if (result?.deny !== undefined) return {deny:result.deny};
          if (result?.approvalReason !== undefined) return $.next({...e,approvalReason:e.approvalReason ?? result.approvalReason});
        };
      } else if (event === 'model.switch.complete' || event === 'subagent.start') {
        hooks[event] = async (e,$) => {
          const result = await run(e,$);
          if (result?.notes) return $.next({...e,additionalContext:[...(e.additionalContext ?? []),...result.notes]});
        };
      } else if (event === "prompt.submit") {
        runPromptSubmit = run;
      } else if (event === 'prompt.expansion.prepare') {
        hooks[event] = async (e, $) => {
          let result: CommandHookResult | undefined;
          try { result = await run(e, $); }
          catch (error) {
            $.signal.throwIfAborted();
            return {block: options.redact(error instanceof Error ? error.message : 'Claude prompt expansion hook failed')};
          }
          if (result?.block !== undefined) return {block:result.block};
          if (result?.notes) return $.next({...e, additionalContext:[...(e.additionalContext ?? []), ...result.notes]});
        };
      } else if (event === "session.start") {
        hooks[event] = async (e, $) => {
          const result = await run(e,$);
          if(result?.notes || result?.initialUserMessage)return $.next({...e,
            ...(result.notes?{additionalContext:[...(e.additionalContext??[]),...result.notes]}:{}),
            ...(result.initialUserMessage?{initialUserMessage:result.initialUserMessage}:{}),
          });
        };
      } else if (claude === 'TaskCreated' || claude === 'TaskCompleted') {
        hooks[event] = async (e,$) => {
          const result = await run(e,$);
          if (result?.deny !== undefined) return {deny:result.deny};
        };
      } else if (event === "context.compaction.prepare") {
        hooks[event] = async (e, $) => {
          const result = await run(e, $);
          if (result?.deny !== undefined) return {deny: result.deny};
          if (result?.notes) return $.next({...e, notes: [...(e.notes ?? []), ...result.notes]});
        };
      } else if (event === "turn.stop.prepare" || event === "subagent.stop.prepare") {
        hooks[event] = async (e, $) => {
          const result = await run(e, $);
          if (result?.notes || result?.blockingReason)
            return $.next({...e,
              ...(result.notes ? {additionalContext:[...(e.additionalContext ?? []),...result.notes]} : {}),
              ...(result.blockingReason ? {blockingReason:e.blockingReason ?? result.blockingReason} : {}),
            });
        };
        // Custom strategy and immediate completions still deliver an observer notification.
        const finalEvent=event==='subagent.stop.prepare'?'subagent.complete':'turn.complete';
        hooks[finalEvent] = async (e, $) => {
          if (!e.stopHooksHandled) await run(e, $);
        };
      } else if (event === "tool.result" || event === "tool.batch.result") {
        hooks[event] = async (e, $) => {
          const earlier = await previous?.(e, $);
          if (earlier) return earlier;
          const result = await run(e, $);
          if (result?.notes || result?.stopReason || result?.replacementModelText !== undefined)
            return $.next({...e,
              ...(result.notes ? {additionalContext:[...(e.additionalContext ?? []),...result.notes]} : {}),
              ...(result.stopReason ? {stopReason:e.stopReason ?? result.stopReason} : {}),
              ...(result.replacementModelText !== undefined ? {replacementModelText:result.replacementModelText} : {}),
            });
        };
      } else hooks[event] = async (e, $) => (await previous?.(e, $)) || run(e, $);
    }
  const armMonitor = installClaudeMonitorHooks(await realpath(root), monitors, hooks, options);
  hooks["prompt.submit"] = async (e: any, $) => {
    const response = await runPromptSubmit?.(e, $);
    if (response?.block !== undefined) return {block:response.block};
    const submittedNotes = response?.notes ? [...(e.additionalContext ?? []), ...response.notes] : e.additionalContext;
    const originalName = e.text.trim().split(/\s+/,1)[0];
    const ownsCommand = commands.has(originalName);
    if (!ownsCommand && !response?.notes) return;

    // A command owner must give later submit hooks the raw prompt before it expands the command.
    const result = await $.next({...e, additionalContext:submittedNotes}) as {
      text?:string; drop?:string; block?:string; additionalContext?:string[];
    } | undefined;
    if (result?.block !== undefined || result?.drop !== undefined) return result;
    const text = result?.text ?? e.text;
    const additionalContext = result?.additionalContext ?? submittedNotes;
    const [name, ...args] = text.trim().split(/\s+/);
    const cmd = ownsCommand && name === originalName ? commands.get(name) : undefined;
    if (!cmd) return {text, additionalContext};
    const expansion = await $.emit('prompt.expansion.prepare', {
      kind: 'slash_command', source: 'plugin', name: name.slice(1),
      args: text.trim().slice(name.length).trimStart(), text, additionalContext,
    }) as {drop?:string; block?:string; additionalContext?:string[]};
    if (expansion?.block !== undefined) return {block:expansion.block};
    if (expansion?.drop !== undefined) return {drop:expansion.drop};
    if (cmd.skill && e.source !== 'agent') armMonitor($, cmd.skill);
    const placeholders = /\$\{user_config\.[^}]+\}|\$\{CLAUDE_PLUGIN_ROOT\}|\$ARGUMENTS|\$(\d+)/gu;
    const body = cmd.body.replace(placeholders, (token, index: string | undefined) => {
      if (index !== undefined) return args[Number(index) - 1] ?? "";
      if (token === "$ARGUMENTS") return args.join(" ");
      if (token === "${CLAUDE_PLUGIN_ROOT}") return root;
      return options.prompt(token);
    });
    return { text: body, additionalContext: expansion?.additionalContext ?? additionalContext };
  };
  const stopFailureCommands = hookMap.StopFailure?.flatMap(group => group.hooks ?? []) ?? [];
  return {
    manifest: {
      ...manifest,
      ...(stopFailureCommands.length ? {
        hookTimeouts: { [events.StopFailure]: Math.min(600_000, stopFailureCommands.reduce(
          (total, hook) => total + commandTimeoutMs(hook.timeout), 1000)) },
      } : {}),
      commands: [...commands].map(([name, cmd]) => ({
        name,
        description: cmd.description,
        usage: cmd.usage ? `${name} ${cmd.usage}` : name,
      })),
    },
    hooks,
    tools: monitors.length ? [monitorControlTool] : [],
    mcpServers,
    privateMcpServers,
    claudeAgentSources,
    claudeLspServers,
    expandClaudePrompt: raw.userConfig === undefined ? undefined : options.prompt,
  };
}
