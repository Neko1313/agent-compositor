import { compileRules, type CompiledRule, type ToolCallDescriptor } from "@agent-compositor/permissions";
import { editTool } from "./tools/edit.js";
import { execTool, execOutputTool, execKillTool, type ExecArgs, type ExecOutcome, type ShellJobArgs, type ShellJobOutcome } from "./tools/exec.js";
import { readTool, writeTool, type ReadArgs, type ReadOutcome } from "./tools/fs.js";
import { notebookEditTool } from "./tools/notebook-edit.js";
import { todoTool, type TodoArgs, type TodoItem, type TodoOutcome } from "./tools/todo.js";
import { planTaskTools } from './tools/plan-tasks.js';
import { UndoStore, type ToolContext, type ToolResult, type ToolSpec } from "./types.js";

export { editTool,modelToolParameters } from "./tools/edit.js";
export {encodeEditAnchor,projectEditTarget,type EditAnchor} from './edit-ref.js';
export {
  execTool,
  execOutputTool,
  execKillTool,
  type ExecArgs,
  type ExecOutcome,
  type ShellJobArgs,
  type ShellJobOutcome,
} from "./tools/exec.js";
export { readTool, writeTool, type ReadArgs, type ReadOutcome, type WriteArgs } from "./tools/fs.js";
export type { NotebookWindow, NotebookReadFormat, NotebookEditArgs, NotebookCellType } from "./notebook.js";
export { validateToolImages, type ImageFileDescription, type ToolImage } from "./tool-image.js";
export { notebookEditTool } from "./tools/notebook-edit.js";
export { createLspTool, fileChangeDiagnostics, type LanguageServerConfig, type PluginLanguageServerConfig } from './lsp.js';
export { todoTool, type TodoArgs, type TodoItem, type TodoOutcome } from "./tools/todo.js";
export { registerDefaultResolvers, type ResolverBus } from "./resolvers.js";
export { UndoStore, type ToolApprovalReview, type ToolContext, type ToolProgress, type ToolResult, type ToolSpec, type UndoEntry } from "./types.js";

export const builtinTools: ToolSpec<unknown, unknown>[] = [
  execTool,
  execOutputTool,
  execKillTool,
  readTool,
  writeTool,
  editTool,
  notebookEditTool,
  todoTool,
  ...planTaskTools,
];

/** Permission rules expressing conservative defaults for the builtins —
 *  the loop feeds these (source "config" rank) under any user rules. */
export { projectFiles, confinedPath, glob, queryProject } from "./project.js";

export const builtinToolRules: Parameters<typeof compileRules>[0] = [
  { decision: "allow", tool: "tool_help", reason: "read-only tool guidance" },
  { decision: "allow", tool: "glob" },
  { decision: "allow", tool: "grep" },
  { decision: "allow", tool: "code_query", reason: "read-only project graph navigation" },
  { decision: "allow", tool: "lsp", readOnly: true, reason: "navigation through a host-configured language server" },
  { decision: "allow", tool: "run_python", reason: "bounded execution in the selected sandbox without host capabilities" },
  { decision: "allow", tool: "checkpoint_read", reason: "inspect local turn snapshots" },
  { decision: "allow", tool: "read", reason: "reads are safe; the resolver still confines paths to the project" },
  { decision: "ask", tool: "edit", reason: "file mutations need approval unless the session allows" },
  { decision: "ask", tool: "write", reason: "file mutations need approval unless the session allows" },
  { decision: "allow", tool: "agent_memory", readOnly: true, reason: "read this worker role’s memory" },
  { decision: "allow", tool: "exec", readOnly:true, reason: "verified project-local read/search command" },
  { decision: "allow", tool: "todo", reason: "task lists are session-local state" },
  ...planTaskTools.map(({name}) => ({decision:'allow' as const, tool:name, reason:'plan tasks are session-local state'})),
  { decision: "allow", tool: "exec_output", reason: "reading a shell buffer is a read" },
  { decision: "allow", tool: "background_jobs", reason: "session-local completion subscriptions; execution/output/cancellation retain separate guarded tools" },
  { decision: "allow", tool: "scheduled_tasks", readOnly: true, reason: "inspect schedules for this session" },
  { decision: "allow", tool: "monitor_control", readOnly: true, reason: "inspect monitors owned by this session" },
  { decision: "allow", tool: "workflow_run", readOnly:true, reason: "inspect existing workflow results; scheduling and retries remain guarded" },
  { decision: "ask", tool: "exec_kill", reason: "terminating processes needs approval unless rules allow" },
];

export { spawnCommand, stopProcess } from "./execution.js";
export { bubblewrapShell } from './shell-sandbox.js';

export {createToolHelp,toolUsage,type ToolUsage} from "./guidance.js";

export {isReadOnlyShell} from "./read-only-shell.js";
export { WorkspaceAccess, type WorkspaceEntry } from "./workspace.js";
