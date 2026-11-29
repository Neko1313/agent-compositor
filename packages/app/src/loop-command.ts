const command = /^\/loop(?:\s|$)/u;
const usage = '/loop <interval> <prompt> | /loop list | /loop cancel <id>';

function scheduleResult(output: unknown): string {
  if (!output || typeof output !== 'object') throw Error('The scheduler returned no result.');
  if ('tasks' in output && Array.isArray(output.tasks)) {
    if (!output.tasks.length) return 'No scheduled tasks in this session.';
    return output.tasks.map(task => `- ${task.id} · ${task.cron} · ${new Date(task.nextAt).toISOString()}`).join('\n');
  }
  if (!('id' in output) || typeof output.id !== 'string') throw Error('The scheduler returned no task ID.');
  if ('deleted' in output) return output.deleted ? `Cancelled schedule ${output.id}.` : `No schedule found for ${output.id}.`;
  if (!('nextAt' in output) || typeof output.nextAt !== 'number') throw Error('The scheduler returned no firing time.');
  return `Scheduled task ${output.id}. Next run ${new Date(output.nextAt).toISOString()}.`;
}

export function resolveLoopCommand(submitted: string, rewritten: string, enabled: boolean) {
  if (!command.test(submitted.trimStart()) || !command.test(rewritten.trimStart())) return;
  if (!enabled) throw Error('Enable the background-jobs plugin to use /loop.');
  const input = rewritten.trim().slice('/loop'.length).trim();
  const plan = {tool:'scheduled_tasks',prompt:'Manage scheduled tasks for this session.',formatResult:scheduleResult};
  if (input === 'list') return {...plan,args:{action:'list'}};
  const remove = /^cancel\s+([a-f\d-]+)$/iu.exec(input);
  if (remove) return {...plan,args:{action:'delete',id:remove[1]}};
  const interval = /^(\d{1,2})([mh])\s+(\S[\s\S]*)$/u.exec(input);
  if (!interval) throw Error(usage);
  const count = Number(interval[1]);
  const minutes = interval[2] === 'm';
  if (!count || (minutes ? 60 : 24) % count) throw Error('Choose an interval that divides the hour or day, such as 5m or 2h.');
  const cron = minutes
    ? (count === 60 ? '0 * * * *' : `*/${count} * * * *`)
    : (count === 24 ? '0 0 * * *' : `0 */${count} * * *`);
  return {...plan,args:{action:'create',cron,prompt:interval[3],recurring:true}};
}
