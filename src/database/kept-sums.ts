import type { RawDatabase } from "../services/FlashcardSynchronizer";

/** Sums over the review logs that triggers keep up to date, one row per key. */
export interface KeptSumsRules {
  table: string;
  /** Bumped whenever a sum, its key or the rule behind them changes, so every database rebuilds the table. */
  version: number;
  keyColumn: string;
  /** The key of the review log aliased `row`. */
  key: (row: string) => string;
  columns: readonly string[];
  /** What one review log adds to each column, for the row named `row` (an alias, NEW or OLD). */
  contributions: (row: string) => Record<string, string>;
}

export interface SchemaEntry {
  type: string;
  name: string;
}

/** current: kept by this version; building: this version's build under way; newer: a later version's, left alone. */
export type KeptSumsState = "current" | "building" | "newer" | "rebuild";

export interface KeptSumsBuild {
  /** Logs counted per step, each its own write; without it the whole build is one step. */
  sliceRows?: number;
  /** Asked before each step; false leaves the build where it is, to go on another time. */
  wanted?: () => boolean;
}

type TriggerKind = "insert" | "update" | "delete";
const KINDS: TriggerKind[] = ["insert", "update", "delete"];

function triggerVersion(name: string): number {
  const match = /_v(\d+)$/.exec(name);
  return match ? Number(match[1]) : 0;
}

/** The SQL that builds, keeps and reads one table of kept sums. */
export function keptSums(rules: KeptSumsRules) {
  const { table, version, keyColumn, key, columns } = rules;
  const prefix = `${table}_`;
  const buildTable = `${table}_build`;
  const savepoint = `${table}_rebuild`;
  const triggerName = (kind: TriggerKind, building = false) => `${prefix}${building ? "build_" : ""}${kind}_v${version}`;
  const triggerNames = KINDS.map((kind) => triggerName(kind));
  const buildTriggerNames = KINDS.map((kind) => triggerName(kind, true));

  /** Each column summed over the review logs aliased `row`, one result column per sum. */
  const select = (row: string) => {
    const parts = rules.contributions(row);
    return columns.map((column) => `COALESCE(SUM(${parts[column]}), 0) AS ${column}`).join(",\n  ");
  };

  // Every review log column the key or a sum reads; the update trigger watches these.
  const readColumns: readonly string[] = (() => {
    const found = new Set<string>();
    const pattern = /\bentry\.(\w+)/g;
    const text = [key("entry"), ...Object.values(rules.contributions("entry"))].join(" ");
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) found.add(match[1]);
    return [...found];
  })();

  const stateSQL = `
  SELECT type, name FROM sqlite_master
  WHERE (type = 'table' AND name IN ('${table}', '${buildTable}'))
     OR (type = 'trigger' AND tbl_name = 'review_logs' AND substr(name, 1, ${prefix.length}) = '${prefix}')`;

  function state(entries: readonly SchemaEntry[]): KeptSumsState {
    const triggers = entries.filter((entry) => entry.type === "trigger").map((entry) => entry.name);
    if (triggers.some((name) => triggerVersion(name) > version)) return "newer";
    const has = (name: string) => entries.some((entry) => entry.type === "table" && entry.name === name);
    const exactly = (names: string[]) => triggers.length === names.length && names.every((name) => triggers.includes(name));
    if (!has(table)) return "rebuild";
    if (!has(buildTable) && exactly(triggerNames)) return "current";
    if (has(buildTable) && exactly(buildTriggerNames)) return "building";
    return "rebuild";
  }

  /** Adds (or with "-" takes away) the review `row` from its key's sums; a key's row exists while it has reviews. */
  function applyRow(row: "NEW" | "OLD", sign: "+" | "-"): string[] {
    const parts = rules.contributions(row);
    const set = columns.map((column) => `${column} = ${column} ${sign} (${parts[column]})`).join(", ");
    const update = `UPDATE ${table} SET ${set} WHERE ${keyColumn} = ${key(row)};`;
    if (sign === "-") return [update, `DELETE FROM ${table} WHERE ${keyColumn} = ${key(row)} AND reviews <= 0;`];
    // No conflict clause: the statement that fired the trigger would impose its own.
    const create = `INSERT INTO ${table} (${keyColumn}) SELECT ${key(row)}
    WHERE ${key(row)} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${table} WHERE ${keyColumn} = ${key(row)});`;
    return [create, update];
  }

  function triggers(building: boolean): string[] {
    // A row the build hasn't reached yet is counted when it gets there, as it is then.
    const counted = (row: "NEW" | "OLD") => (building ? ` WHEN ${row}.rowid <= (SELECT cursor FROM ${buildTable})` : "");
    const trigger = (kind: TriggerKind, event: string, row: "NEW" | "OLD", body: string[]) =>
      `CREATE TRIGGER ${triggerName(kind, building)} AFTER ${event} ON review_logs${counted(row)}\nBEGIN\n  ${body.join("\n  ")}\nEND`;
    return [
      trigger("insert", "INSERT", "NEW", applyRow("NEW", "+")),
      trigger("update", `UPDATE OF ${readColumns.join(", ")}`, "OLD", [...applyRow("OLD", "-"), ...applyRow("NEW", "+")]),
      trigger("delete", "DELETE", "OLD", applyRow("OLD", "-")),
    ];
  }

  const triggerSQL = triggers(false);
  const buildTriggerSQL = triggers(true);

  const createTableSQL = `CREATE TABLE ${table} (
  ${keyColumn} TEXT PRIMARY KEY NOT NULL,
  ${columns.map((column) => `${column} INTEGER NOT NULL DEFAULT 0`).join(",\n  ")}
) WITHOUT ROWID`;

  const keyOf = (row: string) => {
    const expression = key(row);
    return expression === `${row}.${keyColumn}` ? expression : `${expression} AS ${keyColumn}`;
  };

  /** Every key's sums as the review logs give them, in the table's row shape. */
  const fromLogsSQL = `
  SELECT ${keyOf("rl")},
  ${select("rl")}
  FROM review_logs rl NOT INDEXED
  WHERE ${key("rl")} IS NOT NULL
  GROUP BY ${key("rl")}`;

  /** Adds the sums of the logs with rowids in (cursor, `upTo`] to their keys' rows. */
  function addLogsSQL(upTo: string): string {
    const add = columns.map((column) => `${column} = ${column} + excluded.${column}`).join(", ");
    return `INSERT INTO ${table} (${keyColumn}, ${columns.join(", ")})
  SELECT ${key("rl")}, ${select("rl")}
  FROM review_logs rl
  WHERE rl.rowid > (SELECT cursor FROM ${buildTable}) AND rl.rowid <= ${upTo} AND ${key("rl")} IS NOT NULL
  GROUP BY ${key("rl")}
  ON CONFLICT(${keyColumn}) DO UPDATE SET ${add};`;
  }

  const inSavepoint = (statements: string[]) => [`SAVEPOINT ${savepoint};`, ...statements, `RELEASE ${savepoint};`].join("\n");

  /** Starts a build from nothing, dropping whatever sums there were; `entries` are what the state query found. */
  function startSQL(entries: readonly SchemaEntry[]): string {
    const old = entries.filter((entry) => entry.type === "trigger").map((entry) => `DROP TRIGGER IF EXISTS "${entry.name.replace(/"/g, '""')}";`);
    return inSavepoint([
      ...old,
      `DROP TABLE IF EXISTS ${table};`,
      `DROP TABLE IF EXISTS ${buildTable};`,
      `${createTableSQL};`,
      `CREATE TABLE ${buildTable} (cursor INTEGER NOT NULL, up_to INTEGER);`,
      `INSERT INTO ${buildTable} (cursor) VALUES (0);`,
      ...buildTriggerSQL.map((sql) => `${sql};`),
    ]);
  }

  /** Counts the next `rows` logs in storage order and moves the build past them. */
  function sliceSQL(rows: number): string {
    const next = `(SELECT MAX(rowid) FROM (SELECT rowid FROM review_logs WHERE rowid > (SELECT cursor FROM ${buildTable}) ORDER BY rowid LIMIT ${Math.max(1, Math.floor(rows))}))`;
    return inSavepoint([
      `UPDATE ${buildTable} SET up_to = ${next};`,
      addLogsSQL(`(SELECT up_to FROM ${buildTable})`),
      `UPDATE ${buildTable} SET cursor = COALESCE(up_to, cursor), up_to = NULL;`,
    ]);
  }

  /** Whether logs remain that the build hasn't counted; one row, `more`. */
  const moreSQL = `SELECT EXISTS (SELECT 1 FROM review_logs WHERE rowid > (SELECT cursor FROM ${buildTable})) AS more`;

  /** Counts every log left and switches to the plain triggers, in one step, so nothing written meanwhile is missed. */
  const finishSQL = inSavepoint([
    addLogsSQL("(SELECT MAX(rowid) FROM review_logs)"),
    ...buildTriggerNames.map((name) => `DROP TRIGGER ${name};`),
    ...triggerSQL.map((sql) => `${sql};`),
    `DROP TABLE ${buildTable};`,
  ]);

  const rollbackSQL = `ROLLBACK TO ${savepoint}; RELEASE ${savepoint};`;

  /** Builds or finishes the sums when they are missing, older or half built; never touches a later version's. */
  async function buildWith(
    query: (sql: string) => Promise<Record<string, unknown>[]>,
    execute: (sql: string) => Promise<void>,
    build: KeptSumsBuild = {}
  ): Promise<KeptSumsState> {
    const run = async (sql: string) => {
      try {
        await execute(sql);
      } catch (error) {
        await execute(rollbackSQL).catch(() => undefined);
        throw error;
      }
    };
    const entries = (await query(stateSQL)).map((row) => ({ type: String(row.type), name: String(row.name) }));
    const found = state(entries);
    if (found === "current" || found === "newer") return found;
    if (found === "rebuild") await run(startSQL(entries));
    while (build.sliceRows !== undefined) {
      const [row] = await query(moreSQL);
      if (!row?.more) break;
      if (build.wanted && !build.wanted()) return "building";
      await run(sliceSQL(build.sliceRows));
    }
    await run(finishSQL);
    return "current";
  }

  /** The whole build in one go, for a database driven synchronously, as the plugin's is. */
  function ensure(db: RawDatabase): KeptSumsState {
    const stmt = db.prepare(stateSQL);
    const entries: SchemaEntry[] = [];
    try {
      while (stmt.step()) {
        const [type, name] = stmt.get();
        entries.push({ type: String(type), name: String(name) });
      }
    } finally {
      stmt.free();
    }
    const found = state(entries);
    if (found === "current" || found === "newer") return found;
    const run = (sql: string) => {
      try {
        db.run(sql);
      } catch (error) {
        try {
          db.run(rollbackSQL);
        } catch {
          // The savepoint never opened.
        }
        throw error;
      }
    };
    if (found === "rebuild") run(startSQL(entries));
    run(finishSQL);
    return "current";
  }

  return {
    table,
    buildTable,
    select,
    readColumns,
    stateSQL,
    state,
    triggerNames,
    buildTriggerNames,
    triggerSQL,
    buildTriggerSQL,
    fromLogsSQL,
    startSQL,
    sliceSQL,
    moreSQL,
    finishSQL,
    rollbackSQL,
    buildWith,
    ensure,
  };
}

export type KeptSums = ReturnType<typeof keptSums>;
