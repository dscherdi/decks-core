const MINUTE_MS = 60_000;
// Short enough that no zone changes its offset twice within one step.
const STEP_MS = 6 * 60 * 60 * 1000;

/** A UTC offset local time keeps from `start` (ms) until the next period's start. */
export interface OffsetPeriod {
  start: number;
  /** Minutes east of UTC. */
  offset: number;
}

const minutesEast = (at: number) => -new Date(at).getTimezoneOffset();

/** The offsets local time keeps between two instants, each found to the minute it starts. */
export function offsetPeriods(from: Date, to: Date): OffsetPeriod[] {
  const begin = Math.floor(from.getTime() / MINUTE_MS) * MINUTE_MS;
  const end = Math.max(begin, Math.ceil(to.getTime() / MINUTE_MS) * MINUTE_MS);
  const periods: OffsetPeriod[] = [{ start: begin, offset: minutesEast(begin) }];
  let at = begin;
  while (at < end) {
    const next = Math.min(at + STEP_MS, end);
    if (minutesEast(next) === minutesEast(at)) {
      at = next;
      continue;
    }
    let lo = at;
    let hi = next;
    while (hi - lo > MINUTE_MS) {
      const mid = lo + Math.floor((hi - lo) / (2 * MINUTE_MS)) * MINUTE_MS;
      if (minutesEast(mid) === minutesEast(lo)) lo = mid;
      else hi = mid;
    }
    periods.push({ start: hi, offset: minutesEast(hi) });
    at = hi;
  }
  return periods;
}

const clock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** -1, 0 or 1: how many days the local date is from the UTC one, at this offset. */
function dayShiftSQL(column: string, offset: number): string {
  if (offset > 0) return `(substr(${column}, 12, 5) >= '${clock(1440 - offset)}')`;
  if (offset < 0) return `-(substr(${column}, 12, 5) < '${clock(-offset)}')`;
  return "0";
}

function periodTreeSQL(column: string, periods: OffsetPeriod[]): string {
  if (periods.length === 1) return `substr(${column}, 1, 10) || ${dayShiftSQL(column, periods[0].offset)}`;
  const mid = Math.floor(periods.length / 2);
  const split = new Date(periods[mid].start).toISOString();
  return `CASE WHEN ${column} < '${split}' THEN ${periodTreeSQL(column, periods.slice(0, mid))} ELSE ${periodTreeSQL(column, periods.slice(mid))} END`;
}

// A group key for each UTC ISO timestamp's local calendar day, read with localDayOfKey. String comparisons stand
// in for SQLite's per-row 'localtime', which timestamps outside [from, to) or not in UTC still go through.
export function localDayKeySQL(column: string, from: Date, to: Date): string {
  const periods = offsetPeriods(from, to);
  const begin = new Date(periods[0].start).toISOString();
  const end = new Date(Math.ceil(to.getTime() / MINUTE_MS) * MINUTE_MS).toISOString();
  return `(CASE WHEN substr(${column}, -1) <> 'Z' OR ${column} < '${begin}' OR ${column} >= '${end}'
    THEN DATE(${column}, 'localtime') || '0'
    ELSE ${periodTreeSQL(column, periods)} END)`;
}

/** The local calendar day ("YYYY-MM-DD") a localDayKeySQL key stands for; null stays null. */
export function localDayOfKey(key: string | null): string | null {
  if (key === null) return null;
  const day = key.slice(0, 10);
  const shift = Number(key.slice(10));
  if (!shift) return day;
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + shift);
  return date.toISOString().slice(0, 10);
}
