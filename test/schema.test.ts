import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  checkSchema,
  isSchemaChanged,
  KNOWN_GROUP_TYPES,
  KNOWN_USER_VERSIONS,
  readTableNamesChecked,
  REQUIRED_FIELDS,
  REQUIRED_TABLES,
  schemaStatusOf,
  type DbSchemaReport,
} from "../src/server/schema.ts";
import {
  clearDbCache,
  decodeWireFields,
  decodeWireFieldsChecked,
  readConversationRows,
  type SqliteModuleLike,
} from "../src/server/db_reader.ts";

/* -------------------------------------------------------------------------- */
/* Minimal protobuf encoders (same wire format Antigravity writes)            */
/* -------------------------------------------------------------------------- */

function varint(value: number | bigint): Buffer {
  let remaining = BigInt(value);
  const bytes: number[] = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function tag(field: number, wire: number): Buffer {
  return varint((BigInt(field) << 3n) | BigInt(wire));
}

function fieldVarint(field: number, value: number | bigint): Buffer {
  return Buffer.concat([tag(field, 0), varint(value)]);
}

function fieldBytes(field: number, value: Buffer): Buffer {
  return Buffer.concat([tag(field, 2), varint(value.length), value]);
}

/** One generation blob with an optional model and chat block. */
function genBlob(options: { model?: string; groups?: number; ttftMs?: number } = {}): Buffer {
  const chatParts: Buffer[] = [];
  if (options.model !== undefined) {
    chatParts.push(fieldBytes(19, Buffer.from(options.model, "utf8")));
  }
  if (options.ttftMs !== undefined) {
    chatParts.push(
      fieldBytes(
        11,
        Buffer.concat([
          fieldVarint(1, Math.floor(options.ttftMs / 1000)),
          fieldVarint(2, (options.ttftMs % 1000) * 1_000_000),
        ]),
      ),
    );
  }
  if (options.groups !== undefined) {
    const group = Buffer.concat([fieldVarint(2, 7), fieldVarint(4, options.groups)]);
    chatParts.push(fieldBytes(9, fieldBytes(10, fieldBytes(3, fieldBytes(1, group)))));
  }
  return Buffer.concat([fieldBytes(1, Buffer.concat(chatParts))]);
}

/** One `steps` metadata blob whose f7/f8 durations differ by `toolMs`. */
function stepBlob(toolMs: number): Buffer {
  const start = Buffer.concat([fieldVarint(1, 10), fieldVarint(2, 0)]);
  const end = Buffer.concat([
    fieldVarint(1, 10 + Math.floor(toolMs / 1000)),
    fieldVarint(2, (toolMs % 1000) * 1_000_000),
  ]);
  return Buffer.concat([fieldBytes(7, start), fieldBytes(8, end)]);
}

/* -------------------------------------------------------------------------- */
/* Database fixtures                                                          */
/* -------------------------------------------------------------------------- */

type DatabaseLike = {
  exec: (sql: string) => void;
  prepare: (sql: string) => { run: (...params: unknown[]) => unknown };
  close: () => void;
};
type DatabaseCtor = new (path: string, options?: { readOnly?: boolean }) => DatabaseLike;

async function loadCtor(): Promise<DatabaseCtor | null> {
  const specifier = "node:sqlite";
  try {
    const module = (await import(specifier)) as { DatabaseSync?: DatabaseCtor };
    return module.DatabaseSync ?? null;
  } catch {
    return null;
  }
}

const sqliteCtor = await loadCtor();
const temporaryDirectories: string[] = [];

function makeTempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "context-tally-schema-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  clearDbCache();
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

const FULL_TABLES = [
  "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER)",
  "CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB)",
  "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)",
  "CREATE TABLE parent_references (idx INTEGER PRIMARY KEY)",
  "CREATE TABLE trajectory_meta (idx INTEGER PRIMARY KEY)",
  "CREATE TABLE battle_mode_infos (idx INTEGER PRIMARY KEY)",
  "CREATE TABLE trajectory_metadata_blob (idx INTEGER PRIMARY KEY)",
];

function createDb(file: string, tables: readonly string[], userVersion = 1): DatabaseLike {
  if (sqliteCtor === null) throw new Error("node:sqlite is unavailable");
  const database = new sqliteCtor(file);
  for (const statement of tables) database.exec(statement);
  database.exec(`PRAGMA user_version = ${userVersion}`);
  return database;
}

function report(overrides: Partial<DbSchemaReport> = {}): DbSchemaReport {
  return {
    userVersion: 1,
    tables: [...REQUIRED_TABLES],
    missingTables: [],
    missingFields: [],
    wireOk: true,
    unknownGroupTypes: [],
    unknownStepTypes: [],
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* checkSchema                                                                */
/* -------------------------------------------------------------------------- */

describe("checkSchema", () => {
  it("accepts the known schema", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const file = path.join(makeTempDir(), "chat.db");
    const database = createDb(file, FULL_TABLES);
    try {
      const check = checkSchema(database);
      assert.equal(check.status, "ok");
      assert.equal(check.report.userVersion, 1);
      assert.deepEqual(check.report.missingTables, []);
      assert.deepEqual(check.report.missingFields, []);
      assert.ok(check.report.tables.includes("gen_metadata"));
      assert.ok(check.report.tables.includes("steps"));
    } finally {
      database.close();
    }
  });

  it("flags an unknown user_version", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const file = path.join(makeTempDir(), "chat.db");
    const database = createDb(file, FULL_TABLES, 999);
    try {
      const check = checkSchema(database);
      assert.equal(check.status, "changed");
      assert.equal(check.report.userVersion, 999);
    } finally {
      database.close();
    }
  });

  it("flags a missing required table and column", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const directory = makeTempDir();

    const noSteps = path.join(directory, "no-steps.db");
    const first = createDb(noSteps, [
      "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)",
    ]);
    try {
      const check = checkSchema(first);
      assert.equal(check.status, "changed");
      assert.deepEqual(check.report.missingTables, ["steps"]);
    } finally {
      first.close();
    }

    const noMetadata = path.join(directory, "no-column.db");
    const second = createDb(noMetadata, [
      "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)",
      "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER)",
    ]);
    try {
      const check = checkSchema(second);
      assert.equal(check.status, "changed");
      assert.deepEqual(check.report.missingFields, ["steps.metadata"]);
    } finally {
      second.close();
    }
  });

  it("reports unknown instead of changed when introspection is unsupported", () => {
    const stub = {
      prepare: () => ({ get: () => undefined }),
    };
    const check = checkSchema(stub);
    assert.equal(check.status, "unknown");
    assert.equal(isSchemaChanged(check.report), false);
  });

  it("treats a failed wire walk as a change", () => {
    const check = checkSchema(
      { prepare: () => ({ get: () => undefined }) },
      { wireOk: false, unknownGroupTypes: [42, 42, 999] },
    );
    assert.equal(check.status, "unknown"); // no SQL introspection in the stub
    assert.equal(isSchemaChanged(check.report), true);
    assert.deepEqual(check.report.unknownGroupTypes, [42, 999]);
  });

  it("exposes the known tables, fields and versions", () => {
    assert.ok(REQUIRED_TABLES.includes("gen_metadata"));
    assert.ok(REQUIRED_FIELDS.gen_metadata?.includes("data"));
    assert.ok(KNOWN_USER_VERSIONS.includes(0));
    assert.ok(KNOWN_USER_VERSIONS.includes(1));
    assert.ok(KNOWN_GROUP_TYPES.includes(0));
    assert.equal(KNOWN_GROUP_TYPES.includes(8), false);
    assert.equal(KNOWN_GROUP_TYPES.includes(10), false);
  });

  it("reads table names and reports support", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const file = path.join(makeTempDir(), "chat.db");
    const database = createDb(file, FULL_TABLES);
    try {
      const checked = readTableNamesChecked(database);
      assert.equal(checked.supported, true);
      assert.ok(checked.tables.includes("trajectory_meta"));
    } finally {
      database.close();
    }

    const stub = { prepare: () => ({ get: () => undefined }) };
    assert.deepEqual(readTableNamesChecked(stub), { tables: [], supported: false });
  });

  it("derives the verdict from every signal", () => {
    assert.equal(schemaStatusOf(report()), "ok");
    assert.equal(schemaStatusOf(report({ userVersion: 7 })), "changed");
    assert.equal(schemaStatusOf(report({ missingTables: ["steps"] })), "changed");
    assert.equal(schemaStatusOf(report({ missingFields: ["gen_metadata.data"] })), "changed");
    assert.equal(schemaStatusOf(report({ wireOk: false })), "changed");
    assert.equal(schemaStatusOf(report({ userVersion: null })), "ok");
  });
});

/* -------------------------------------------------------------------------- */
/* decodeWireFieldsChecked                                                    */
/* -------------------------------------------------------------------------- */

describe("decodeWireFieldsChecked", () => {
  it("reports a complete walk", () => {
    const buffer = Buffer.concat([fieldVarint(1, 300), fieldBytes(2, Buffer.from("hi"))]);
    const checked = decodeWireFieldsChecked(buffer);
    assert.equal(checked.ok, true);
    assert.equal(checked.fields.length, 2);
    assert.deepEqual(decodeWireFields(buffer), checked.fields);
  });

  it("reports a truncated length instead of pretending success", () => {
    const valid = fieldBytes(1, Buffer.from("hello"));
    const truncated = Buffer.concat([valid, Buffer.from([0x8a, 0x01, 0xff])]);
    const checked = decodeWireFieldsChecked(truncated);
    assert.equal(checked.ok, false);
    assert.equal(checked.fields.length, 1);
  });

  it("accepts an empty buffer and an exact field limit", () => {
    assert.equal(decodeWireFieldsChecked(Buffer.alloc(0)).ok, true);
    const buffer = Buffer.concat([fieldVarint(1, 1), fieldVarint(2, 2)]);
    assert.equal(decodeWireFieldsChecked(buffer, 2).ok, true);
    assert.equal(decodeWireFieldsChecked(buffer, 1).ok, false);
  });
});

/* -------------------------------------------------------------------------- */
/* readConversationRows                                                       */
/* -------------------------------------------------------------------------- */

describe("readConversationRows", () => {
  it("returns gen_metadata and type-15 rows in rowid order", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const file = path.join(makeTempDir(), "chat.db");
    const database = createDb(file, FULL_TABLES);

    const insertGen = database.prepare(
      "INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)",
    );
    for (let index = 0; index < 13; index += 1) {
      insertGen.run(index + 1, genBlob({ model: `m-${index}` }), 1);
    }

    const insertStep = database.prepare(
      "INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)",
    );
    // Interleaved non-generation steps must not appear in the row list.
    insertStep.run(1, 14, stepBlob(0));
    for (let index = 0; index < 6; index += 1) {
      insertStep.run(index + 2, 15, stepBlob(index * 10));
    }
    insertStep.run(20, 101, stepBlob(0));
    database.close();

    const result = await readConversationRows(file);
    assert.equal(result.status, "ok");
    assert.ok(result.rows);
    assert.equal(result.rows.genMetadata.length, 13);
    assert.equal(result.rows.stepMetadata.length, 6);
    assert.equal(result.rows.schema.userVersion, 1);
    assert.deepEqual(result.rows.schema.missingTables, []);
    // The newest blob names its model, proving the rowid order is preserved.
    assert.equal(
      decodeWireFields(
        decodeWireFields(result.rows.genMetadata[12])[0]?.bytes ?? Buffer.alloc(0),
      ).some((field) => field.field === 19),
      true,
    );
  });

  it("reports a missing database as absent", async () => {
    const result = await readConversationRows(
      path.join(makeTempDir(), "missing.db"),
      { disableSqlite: true },
    );
    assert.equal(result.status, "absent");
    assert.equal(result.rows, null);
  });

  it("keeps the schema report when the steps table is missing", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const file = path.join(makeTempDir(), "chat.db");
    const database = createDb(file, [
      "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER)",
    ]);
    database
      .prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)")
      .run(1, genBlob({ model: "gemini-4-neon" }), 1);
    database.close();

    const result = await readConversationRows(file);
    assert.equal(result.status, "ok");
    assert.ok(result.rows);
    assert.equal(result.rows.genMetadata.length, 1);
    assert.equal(result.rows.stepMetadata.length, 0);
    assert.deepEqual(result.rows.schema.missingTables, ["steps"]);
    assert.equal(isSchemaChanged(result.rows.schema), true);
  });

  it("never throws for a corrupt file", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const file = path.join(makeTempDir(), "corrupt.db");
    writeFileSync(file, "not a database", "utf8");
    const result = await readConversationRows(file);
    assert.equal(result.status, "read_failed");
    assert.equal(result.rows, null);
  });

  it("degrades to sqlite_unavailable without the module", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const file = path.join(makeTempDir(), "chat.db");
    createDb(file, FULL_TABLES).close();
    const module: SqliteModuleLike | null = null;
    const result = await readConversationRows(file, {
      loadSqlite: async () => module,
    });
    assert.equal(result.status, "sqlite_unavailable");
    assert.equal(result.rows, null);
  });
});
