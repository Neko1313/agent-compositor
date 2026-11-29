export { taskTool, type TaskArgs } from "./task.js";
export { askTool, askQuestionsTool, type AskArgs } from "./ask.js";

/** System prompt for subagents spawned without an explicit override. The
 *  last assistant message is all the orchestrator receives back. */
export const SUBAGENT_SYSTEM_PROMPT =
  "You are a subagent inside an agent-compositor session. Work on the single task in " +
  "the user's message using the session's selected tools; inherited permissions and limits apply. " +
  "Finish with a concise final report — only your last assistant message is " +
  "returned to the orchestrator, so make it self-contained.";

export function worktreeSystemPrompt(cwd: string, sourceCwd: string): string {
  return [
    `You are working in an isolated Git worktree. Your working directory is ${JSON.stringify(cwd)}.`,
    `The corresponding directory in the parent checkout is ${JSON.stringify(sourceCwd)}.`,
    'Use paths relative to your working directory. For a path under the corresponding parent directory, use the same relative path in your worktree.',
    'Read files in your worktree before editing. Edits within the worktree stay in this checkout.',
    'The host manages cleanup and may remove a clean checkout. Report any changes for the caller to review.',
  ].join(' ');
}
