// Run in a child process with TZ set (see local-days.test.ts): Jest's clock keeps the zone it started in.
import initSqlJs from "sql.js";
import { localDayKeySQL, localDayOfKey, offsetPeriods } from "../utils/local-days";

const FROM = new Date("2025-01-01T00:00:00.000Z");
const TO = new Date("2026-12-31T00:00:00.000Z");
const HOUR = 60 * 60 * 1000;

// Kept on 'localtime': other notations, and what isn't a time at all.
const ODD = [
  "2026-03-29 01:30:00",
  "2026-03-29T01:30:00",
  "2026-03-29T23:30:00+02:00",
  "2026-10-25",
  "2026-10-25T23:59:59Z",
  "2024-12-31T23:59:59.999Z",
  "2027-01-01T00:00:00.000Z",
  "not a time",
];

/** Every 37 minutes across the window, and around each offset change and the local midnights next to it. */
function instants(): string[] {
  const out: number[] = [];
  for (let at = FROM.getTime() - 3 * HOUR; at < TO.getTime() + 3 * HOUR; at += 37 * 60 * 1000) out.push(at);
  for (const period of offsetPeriods(FROM, TO)) {
    for (const delta of [-HOUR, -60_000, -1_000, -1, 0, 1, 1_000, 60_000, HOUR]) out.push(period.start + delta);
    const midnight = new Date(period.start);
    midnight.setHours(24, 0, 0, 0);
    for (const delta of [-1, 0, 1]) out.push(midnight.getTime() + delta);
  }
  return out.map((at) => new Date(at).toISOString());
}

void (async () => {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run("CREATE TABLE t (at TEXT)");
  const stmt = db.prepare("INSERT INTO t VALUES (?)");
  for (const at of [...instants(), ...ODD]) stmt.run([at]);
  stmt.run([null]);
  stmt.free();
  const result = db.exec(`SELECT at, DATE(at, 'localtime'), ${localDayKeySQL("at", FROM, TO)} FROM t`)[0];
  const wrong = result.values.filter(([, day, key]) => localDayOfKey(key as string | null) !== day);
  const year = offsetPeriods(new Date("2026-01-01T00:00:00Z"), new Date("2027-01-01T00:00:00Z"));
  process.stdout.write(
    JSON.stringify({
      julyOffset: -new Date("2026-07-01T12:00:00Z").getTimezoneOffset(),
      rows: result.values.length,
      wrong: wrong.slice(0, 10),
      year: year.map((p) => [new Date(p.start).toISOString(), p.offset]),
    })
  );
})();
