const MINUTE = 60_000;

function field(source: string, min: number, max: number, sunday = false): Set<number> {
  const values = new Set<number>();
  for (const term of source.split(',')) {
    const match = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/u.exec(term);
    if (!match) throw Error('Invalid cron field: ' + source);
    const [, range, stride] = match;
    const [from, to = from] = range === '*' ? [min, max] : range.split('-').map(Number);
    const step = stride === undefined ? 1 : Number(stride);
    if (from < min || to > max || from > to || step < 1 || step > max - min + 1 ||
        (stride !== undefined && range !== '*' && !range.includes('-'))) throw Error('Invalid cron range or step: ' + term);
    for (let value = from; value <= to; value += step) values.add(sunday && value === 7 ? 0 : value);
  }
  return values;
}

export function cronSchedule(expression: string): (after: number) => number | undefined {
  const parts = expression.trim().split(/\s+/u);
  if (parts.length !== 5) throw Error('Use five cron fields: minute hour day-of-month month day-of-week.');
  const [minutes, hours, dates, months, weekdays] = parts.map((part, index) => {
    const [min, max] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]][index];
    return field(part, min, max, index === 4);
  });
  return after => {
    const first = (Math.floor(after / MINUTE) + 1) * MINUTE;
    const day = new Date(first);
    day.setHours(0, 0, 0, 0);
    for (let checked = 0; checked < 366 * 8; checked++) {
      const start = day.getTime();
      const date = dates.has(day.getDate()), weekday = weekdays.has(day.getDay());
      const matches = parts[2] === '*' || parts[4] === '*' ? date && weekday : date || weekday;
      const inMonth = months.has(day.getMonth() + 1);
      day.setDate(day.getDate() + 1);
      day.setHours(0, 0, 0, 0);
      if (!inMonth || !matches) continue;
      // Iterate real minutes in the local day. Missing DST times are skipped and repeated ones are distinct.
      for (let time = Math.max(first, start); time < day.getTime(); time += MINUTE) {
        const at = new Date(time);
        if (hours.has(at.getHours()) && minutes.has(at.getMinutes())) return time;
      }
    }
    return undefined;
  };
}
