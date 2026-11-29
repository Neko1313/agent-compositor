const skillCommand = /^\/skill(?:\s|$)/u;

export function resolveSkillCommand(submitted: string, rewritten: string, enabled: boolean) {
  if (!skillCommand.test(submitted.trimStart()) || !skillCommand.test(rewritten.trimStart())) return;
  if (!enabled) throw Error('Skills are disabled for this project.');
  const input = rewritten.trim().slice('/skill'.length).trim();
  const match = /^(\S+)(?:\s+([\s\S]+))?$/u.exec(input);
  if (!match || match[1].length > 256 || /[\p{Cc}\p{Cf}]/u.test(match[1])) {
    throw Error('Usage: /skill <name> [instructions]');
  }
  const [, name, task] = match;
  const selection = `Apply the instructions from the selected skill ${JSON.stringify(name)} loaded for this turn.`;
  return {
    tool: 'skills', args: {name}, prompt: task ? `${selection}\n\n${task}` : selection,
    expansion: {name, args:task ?? '', source:'skill'},
  };
}
