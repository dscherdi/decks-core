/** Study streaks from reviews per study day ("YYYY-MM-DD", the day starting at the day-start hour). */
import { toLocalDateString } from "./date-utils";

export interface StudyStreak {
  current: number;
  longest: number;
  daysStudied: number;
}

function shiftDay(day: string, delta: number): string {
  const [year, month, date] = day.split("-").map(Number);
  return toLocalDateString(new Date(year, month - 1, date + delta, 12));
}

/** The streak running into `today` (a day not studied yet doesn't break it), the longest one, and the days studied. */
export function studyStreak(counts: ReadonlyMap<string, number>, today: string): StudyStreak {
  const active = new Set<string>();
  for (const [day, count] of counts) if (count > 0) active.add(day);
  if (active.size === 0) return { current: 0, longest: 0, daysStudied: 0 };

  let cursor = active.has(today) ? today : shiftDay(today, -1);
  let current = 0;
  while (active.has(cursor)) {
    current += 1;
    cursor = shiftDay(cursor, -1);
  }

  let longest = 0;
  let run = 0;
  let previous: string | null = null;
  for (const day of [...active].sort()) {
    run = previous !== null && shiftDay(previous, 1) === day ? run + 1 : 1;
    longest = Math.max(longest, run);
    previous = day;
  }
  return { current, longest, daysStudied: active.size };
}
