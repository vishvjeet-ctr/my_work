/**
 * Parses a single 5-field cron token against [min, max].
 */
function expandCronField(field: string, min: number, max: number): Set<number> {
  const result = new Set<number>();
  for (const part of field.split(',')) {
    const [base, stepStr] = part.split('/');
    const step = stepStr ? Number(stepStr) : 1;
    let start = min;
    let end = max;
    if (base && base !== '*') {
      const [s, e] = base.split('-');
      start = Number(s);
      end = e !== undefined ? Number(e) : start;
    }
    for (let v = start; v <= end; v += step) {
      result.add(v);
    }
  }
  return result;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getZonedComponents(date: Date, timeZone: string): {
  minute: number;
  hour: number;
  day: number;
  month: number;
  weekday: number;
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
    hour12: false,
  }).formatToParts(date);

  const getNum = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const rawHour = getNum('hour');
  const wdStr = parts.find((p) => p.type === 'weekday')?.value ?? 'Sun';
  return {
    minute: getNum('minute'),
    hour: rawHour === 24 ? 0 : rawHour,
    day: getNum('day'),
    month: getNum('month'),
    weekday: WEEKDAY_MAP[wdStr] ?? 0,
  };
}

/**
 * Computes the next Date matching a 5-field cron expression in the given IANA timezone.
 * Returns null if the expression is invalid or no match exists within 366 days.
 */
export function computeNextCronRun(
  cronExpr: string,
  timeZone: string,
  fromDate: Date = new Date()
): Date | null {
  const fields = cronExpr.trim().split(/\s+/);
  if (fields.length !== 5) return null;

  try {
    const minutes = expandCronField(fields[0]!, 0, 59);
    const hours = expandCronField(fields[1]!, 0, 23);
    const days = expandCronField(fields[2]!, 1, 31);
    const months = expandCronField(fields[3]!, 1, 12);
    const rawWeekdays = expandCronField(fields[4]!, 0, 7);
    const weekdays = new Set<number>(Array.from(rawWeekdays).map((d) => (d === 7 ? 0 : d)));

    const domWildcard = fields[2] === '*';
    const dowWildcard = fields[4] === '*';

    // Start at next whole minute
    let cursorMs = Math.ceil((fromDate.getTime() + 1000) / 60_000) * 60_000;
    const maxCursorMs = cursorMs + 366 * 24 * 60 * 60 * 1000;

    while (cursorMs <= maxCursorMs) {
      const candidate = new Date(cursorMs);
      const z = getZonedComponents(candidate, timeZone);

      if (!months.has(z.month)) {
        cursorMs += 24 * 60 * 60 * 1000;
        continue;
      }

      const dayMatch = domWildcard && dowWildcard
        ? true
        : domWildcard
          ? weekdays.has(z.weekday)
          : dowWildcard
            ? days.has(z.day)
            : days.has(z.day) || weekdays.has(z.weekday);

      if (!dayMatch) {
        cursorMs += 60 * 60 * 1000;
        continue;
      }

      if (!hours.has(z.hour)) {
        cursorMs += 60 * 60 * 1000 - z.minute * 60 * 1000;
        continue;
      }

      if (minutes.has(z.minute)) {
        return candidate;
      }

      cursorMs += 60_000;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Formats a Date in the configured IANA timezone for human display.
 */
export function formatInTimeZone(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone,
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZoneName: 'short',
  }).format(date);
}
