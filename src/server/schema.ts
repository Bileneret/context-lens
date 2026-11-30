/**
 * Read-only schema drift guard for Antigravity conversation databases.
 *
 * The panel decodes protobuf blobs by field number, so an Antigravity upgrade
 * that renames a table, drops a column or bumps `user_version` would otherwise
 * produce numbers that look exact but describe a different schema. This module
 * inspects the database before the decoder runs and reports what changed.
 *
 * It never writes, never throws, and never guesses: an introspection that is
 * not supported (a test stub without `.all()`) reports `"unknown"` instead of
 * a false "changed".
 */

/** Tables every decodable generation database must have. */
export const REQUIRED_TABLES = ["gen_metadata", "steps"] as const;

/** Columns used by the decoder, per table. */
export const REQUIRED_FIELDS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    gen_metadata: Object.freeze(["data"]),
    steps: Object.freeze(["step_type", "metadata"]),
  });

/**
 * `user_version` values written by the Antigravity builds this decoder knows.
 *
 * `0` is SQLite's default for a database that never set the pragma, which is
 * common for very old conversation files; `1` is the value observed on the
 * 2026-12-01 corpus. A higher value means "do not trust the field numbers".
 */
export const KNOWN_USER_VERSIONS: readonly number[] = Object.freeze([0, 1]);

/** Step types observed on the 2026-12-01 corpus (informational only). */
export const KNOWN_STEP_TYPES: readonly number[] = Object.freeze([
  14, 15, 23, 101, 132,
]);

/** `TopLevelTokenGroup` ids the v0.5.0 mapping understands (0 = untyped). */
export const KNOWN_GROUP_TYPES: readonly number[] = Object.freeze([
  0, 1, 2, 3, 4, 5, 6, 7, 9,
]);

/** Structural subset of `node:sqlite` used for introspection. */
export type SchemaDatabase = {
  prepare: (sql: string) => {
    get?: () => unknown;
    all?: () => unknown[];
    /** Present on real databases; never required by the guard. */
    run?: (...params: unknown[]) => unknown;
  };
};

/** Verdict of one schema inspection. */
export type SchemaStatus = "ok" | "changed" | "unknown";

/** What the guard found. Every list is empty when the schema is healthy. */
export type DbSchemaReport = {
  /** `PRAGMA user_version`, or `null` when it could not be read. */
  userVersion: number | null;
  /** Tables found in `sqlite_master` (sorted). */
  tables: string[];
  /** Required tables that are absent. */
  missingTables: string[];
  /** `table.column` entries the decoder needs but cannot find. */
  missingFields: string[];
  /** `false` when a protobuf blob did not decode to its last byte. */
  wireOk: boolean;
  /** Non-zero group type ids outside {@link KNOWN_GROUP_TYPES}. */
  unknownGroupTypes: number[];
  /** Step types outside {@link KNOWN_STEP_TYPES}. */
  unknownStepTypes: number[];
};

/** Report plus the verdict derived from it. */
export type DbSchemaCheck = {
  report: DbSchemaReport;
  status: SchemaStatus;
};

type TableRow = { name?: unknown };
type ColumnRow = { name?: unknown };
type StepTypeRow = { step_type?: unknown };

function emptyReport(): DbSchemaReport {
  return {
    userVersion: null,
    tables: [],
    missingTables: [],
    missingFields: [],
    wireOk: true,
    unknownGroupTypes: [],
    unknownStepTypes: [],
  };
}

function readUserVersion(database: SchemaDatabase): number | null {
  const statement = database.prepare("PRAGMA user_version");
  if (typeof statement.get !== "function") return null;
  try {
    const row = statement.get();
    if (row === null || typeof row !== "object") return null;
    const value = (row as { user_version?: unknown }).user_version;
    const parsed =
      typeof value === "number"
        ? value
        : typeof value === "bigint" && value <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(value)
          : Number.NaN;
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** Table names plus whether introspection was supported at all. */
export function readTableNamesChecked(
  database: SchemaDatabase,
): { tables: string[]; supported: boolean } {
  let statement;
  try {
    statement = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    );
  } catch {
    return { tables: [], supported: false };
  }
  if (typeof statement.all !== "function") return { tables: [], supported: false };

  try {
    const rows = statement.all();
    if (!Array.isArray(rows)) return { tables: [], supported: false };
    const tables: string[] = [];
    for (const row of rows) {
      if (row === null || typeof row !== "object") continue;
      const name = (row as TableRow).name;
      if (typeof name === "string") tables.push(name);
    }
    return { tables, supported: true };
  } catch {
    return { tables: [], supported: false };
  }
}

function readColumnNames(database: SchemaDatabase, table: string): string[] | null {
  let statement;
  try {
    statement = database.prepare(`PRAGMA table_info(${table})`);
  } catch {
    return null;
  }
  if (typeof statement.all !== "function") return null;
  try {
    const rows = statement.all();
    if (!Array.isArray(rows)) return null;
    const columns: string[] = [];
    for (const row of rows) {
      if (row === null || typeof row !== "object") continue;
      const name = (row as ColumnRow).name;
      if (typeof name === "string") columns.push(name);
    }
    return columns;
  } catch {
    return null;
  }
}

function readStepTypes(database: SchemaDatabase): number[] | null {
  let statement;
  try {
    statement = database.prepare(
      "SELECT DISTINCT step_type FROM steps ORDER BY step_type",
    );
  } catch {
    return null;
  }
  if (typeof statement.all !== "function") return null;
  try {
    const rows = statement.all();
    if (!Array.isArray(rows)) return null;
    const types: number[] = [];
    for (const row of rows) {
      if (row === null || typeof row !== "object") continue;
      const value = (row as StepTypeRow).step_type;
      if (typeof value === "number" && Number.isInteger(value)) types.push(value);
    }
    return types;
  } catch {
    return null;
  }
}

/**
 * Inspects one open (read-only) database.
 *
 * @param database open `DatabaseSync` or a structural stub.
 * @param options `wireOk` comes from the protobuf walker; group types are
 *   filled by the decoder because they live inside the blob.
 */
export function checkSchema(
  database: SchemaDatabase,
  options: {
    wireOk?: boolean;
    unknownGroupTypes?: readonly number[];
  } = {},
): DbSchemaCheck {
  const report = emptyReport();
  report.userVersion = readUserVersion(database);
  report.wireOk = options.wireOk !== false;
  report.unknownGroupTypes = [...new Set(options.unknownGroupTypes ?? [])].sort(
    (left, right) => left - right,
  );

  const { tables, supported } = readTableNamesChecked(database);
  report.tables = tables;

  if (!supported) {
    // A stub without `all()`: the schema is not wrong, it is unobservable.
    return { report, status: "unknown" };
  }

  for (const table of REQUIRED_TABLES) {
    if (!tables.includes(table)) report.missingTables.push(table);
  }

  for (const [table, columns] of Object.entries(REQUIRED_FIELDS)) {
    if (!tables.includes(table)) continue;
    const present = readColumnNames(database, table);
    if (present === null) continue;
    for (const column of columns) {
      if (!present.includes(column)) report.missingFields.push(`${table}.${column}`);
    }
  }

  const stepTypes = tables.includes("steps") ? readStepTypes(database) : null;
  if (stepTypes !== null) {
    report.unknownStepTypes = stepTypes.filter(
      (type) => !KNOWN_STEP_TYPES.includes(type),
    );
  }

  return { report, status: schemaStatusOf(report) };
}

/** Derives the verdict from a completed report. */
export function schemaStatusOf(report: DbSchemaReport): SchemaStatus {
  if (
    report.userVersion !== null &&
    !KNOWN_USER_VERSIONS.includes(report.userVersion)
  ) {
    return "changed";
  }
  if (report.missingTables.length > 0 || report.missingFields.length > 0) {
    return "changed";
  }
  if (!report.wireOk) return "changed";
  return "ok";
}

/** `true` when the decoded numbers must not be labelled exact. */
export function isSchemaChanged(report: DbSchemaReport | null | undefined): boolean {
  if (report === null || report === undefined) return false;
  return schemaStatusOf(report) === "changed";
}
