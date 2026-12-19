/**
 * Five-field cron (minute hour day-of-month month day-of-week, UTC) for `triggers.schedule`, plus
 * @hourly, @daily, @nightly and @weekly. Supports *, lists, ranges and steps; day-of-week 0 and 7 are
 * Sunday. When both day fields are restricted, either may match, as in classic cron.
 */
const ALIASES: Record<string, string> = { "@hourly": "0 * * * *", "@daily": "0 0 * * *", "@nightly": "0 2 * * *", "@midnight": "0 0 * * *", "@weekly": "0 0 * * 0" };
const BOUNDS: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

export interface Cron {
  fields: Set<number>[];
  domStar: boolean;
  dowStar: boolean;
}

export function parseCron(expr: string): Cron {
  const parts = (ALIASES[expr.trim()] ?? expr).trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`schedule "${expr}" must have five fields: minute hour day month weekday`);
  const fields = parts.map((p, i) => {
    const [lo, hi] = BOUNDS[i]!;
    const out = new Set<number>();
    for (const item of p.split(",")) {
      const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
      if (!m) throw new Error(`schedule "${expr}": cannot read "${item}"`);
      const from = m[1] === "*" ? lo : Number(m[2]);
      const to = m[1] === "*" ? hi : m[3] !== undefined ? Number(m[3]) : m[4] ? hi : from;
      const step = m[4] ? Number(m[4]) : 1;
      if (from < lo || to > hi || from > to || step < 1) throw new Error(`schedule "${expr}": "${item}" is out of range`);
      for (let v = from; v <= to; v += step) out.add(i === 4 && v === 7 ? 0 : v);
    }
    return out;
  });
  return { fields, domStar: parts[2] === "*", dowStar: parts[4] === "*" };
}

export function cronMatches(c: Cron, d: Date): boolean {
  const [min, hour, dom, mon, dow] = c.fields;
  if (!min!.has(d.getUTCMinutes()) || !hour!.has(d.getUTCHours()) || !mon!.has(d.getUTCMonth() + 1)) return false;
  const domOk = dom!.has(d.getUTCDate());
  const dowOk = dow!.has(d.getUTCDay());
  if (c.domStar || c.dowStar) return domOk && dowOk;
  return domOk || dowOk;
}

/** The latest minute at or before `now` the schedule fires, looking back at most `lookbackMs` (default 8 days). */
export function lastDue(expr: string, now: Date, lookbackMs = 8 * 86_400_000): Date | null {
  const c = parseCron(expr);
  const t = new Date(now);
  t.setUTCSeconds(0, 0);
  const stop = now.getTime() - lookbackMs;
  for (; t.getTime() >= stop; t.setTime(t.getTime() - 60_000)) if (cronMatches(c, t)) return new Date(t);
  return null;
}
