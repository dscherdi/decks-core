import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { localDayOfKey, offsetPeriods } from "../local-days";

// Whole-hour, half-hour and 45-minute offsets; DST north and south, a 30-minute DST, and none.
const ZONES: [string, number][] = [
  ["UTC", 0],
  ["Europe/Berlin", 120],
  ["America/New_York", -240],
  ["America/St_Johns", -150],
  ["Asia/Kolkata", 330],
  ["Asia/Kathmandu", 345],
  ["Australia/Lord_Howe", 630],
  ["Pacific/Chatham", 765],
  ["Pacific/Kiritimati", 840],
  ["Pacific/Pago_Pago", -660],
];

interface ZoneRun {
  julyOffset: number;
  rows: number;
  wrong: unknown[];
  year: [string, number][];
}

const script = buildSync({
  entryPoints: [join(__dirname, "../../__tests__/local-days-zone.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["sql.js"],
  write: false,
}).outputFiles[0].text;

function runIn(zone: string): ZoneRun {
  const out = execFileSync(process.execPath, [], {
    input: script,
    cwd: join(__dirname, "../../.."),
    env: { ...process.env, TZ: zone },
    encoding: "utf8",
  });
  return JSON.parse(out) as ZoneRun;
}

describe.each(ZONES)("local days in %s", (zone, julyOffset) => {
  it("match the day 'localtime' gives every timestamp", () => {
    const run = runIn(zone);
    expect(run.julyOffset).toBe(julyOffset);
    expect(run.wrong).toEqual([]);
    expect(run.rows).toBeGreaterThan(25_000);
  });
});

describe("offset periods", () => {
  it("start at the minute each change takes effect", () => {
    expect(runIn("Europe/Berlin").year).toEqual([
      ["2026-01-01T00:00:00.000Z", 60],
      ["2026-03-29T01:00:00.000Z", 120],
      ["2026-10-25T01:00:00.000Z", 60],
    ]);
    expect(runIn("Australia/Lord_Howe").year).toEqual([
      ["2026-01-01T00:00:00.000Z", 660],
      ["2026-04-04T15:00:00.000Z", 630],
      ["2026-10-03T15:30:00.000Z", 660],
    ]);
  });

  it("are one period where the offset never changes", () => {
    expect(runIn("Asia/Kolkata").year).toEqual([["2026-01-01T00:00:00.000Z", 330]]);
    const start = new Date("2025-06-01T10:20:30.400Z");
    expect(offsetPeriods(start, start)).toEqual([{ start: Date.parse("2025-06-01T10:20:00.000Z"), offset: expect.any(Number) }]);
  });
});

describe("keys", () => {
  it("read back as the day they shift to", () => {
    expect(localDayOfKey("2026-12-310")).toBe("2026-12-31");
    expect(localDayOfKey("2026-12-311")).toBe("2027-01-01");
    expect(localDayOfKey("2026-03-01-1")).toBe("2026-02-28");
    expect(localDayOfKey(null)).toBeNull();
  });
});
