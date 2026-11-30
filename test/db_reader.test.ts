import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  clearDbCache,
  decodeConversationMetadata,
  decodeWireFields,
  inspectConversationDb,
  readConversationDb,
  readConversationDbDetailed,
  statConversationDb,
  type DbReadResult,
  type SqliteModuleLike,
  TOKEN_GROUP,
} from "../src/server/db_reader.ts";

const temporaryDirectories: string[] = [];

function makeTempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "context-tally-db-"));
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

/* -------------------------------------------------------------------------- */
/* Protobuf encoders (mirroring the fields Antigravity writes)                */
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

function fieldFixed32(field: number, value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value, 0);
  return Buffer.concat([tag(field, 5), buffer]);
}

function utf8(value: string): Buffer {
  return Buffer.from(value, "utf8");
}

type GroupSpec = {
  type: number;
  tokens: number;
  children?: Array<{ name: string; tokens: number }>;
};

function encodeGroup(group: GroupSpec): Buffer {
  const parts: Buffer[] = [fieldVarint(2, group.type), fieldVarint(4, group.tokens)];
  for (const child of group.children ?? []) {
    parts.push(
      fieldBytes(5, Buffer.concat([fieldBytes(1, utf8(child.name)), fieldVarint(3, child.tokens)])),
    );
  }
  return Buffer.concat(parts);
}

function encodeBreakdown(groups: readonly GroupSpec[]): Buffer {
  return Buffer.concat(groups.map((group) => fieldBytes(1, encodeGroup(group))));
}

type GenSpec = {
  model?: string;
  responseModel?: string;
  displayModel?: string;
  budget?: number;
  contextUsed?: number;
  groups?: GroupSpec[];
  usage?: { input?: number; cache?: number; output?: number };
};

function encodeGenMetadata(spec: GenSpec): Buffer {
  const parts: Buffer[] = [];

  if (spec.model !== undefined) {
    parts.push(fieldBytes(3, fieldBytes(28, utf8(spec.model))));
  }

  const contextWindow = Buffer.concat([
    ...(spec.contextUsed === undefined ? [] : [fieldVarint(1, spec.contextUsed)]),
    ...(spec.budget === undefined ? [] : [fieldVarint(4, spec.budget)]),
    ...(spec.groups === undefined ? [] : [fieldBytes(3, encodeBreakdown(spec.groups))]),
  ]);

  const chat = Buffer.concat([
    fieldBytes(9, fieldBytes(10, contextWindow)),
    ...(spec.usage === undefined
      ? []
      : [
          fieldBytes(
            4,
            Buffer.concat([
              ...(spec.usage.input === undefined ? [] : [fieldVarint(2, spec.usage.input)]),
              ...(spec.usage.output === undefined ? [] : [fieldVarint(3, spec.usage.output)]),
              ...(spec.usage.cache === undefined ? [] : [fieldVarint(5, spec.usage.cache)]),
            ]),
          ),
        ]),
    ...(spec.responseModel === undefined
      ? []
      : [fieldBytes(19, utf8(spec.responseModel))]),
    ...(spec.displayModel === undefined ? [] : [fieldBytes(21, utf8(spec.displayModel))]),
  ]);

  parts.push(fieldBytes(1, chat));
  return Buffer.concat(parts);
}

function encodeExecutorMetadata(checkpointerLimit: number): Buffer {
  const nested = fieldBytes(2, fieldVarint(5, checkpointerLimit));
  return fieldBytes(10, nested);
}

const SAMPLE_GROUPS: GroupSpec[] = [
  {
    type: TOKEN_GROUP.SYSTEM_PROMPT,
    tokens: 10_000,
    children: [
      { name: "identity", tokens: 500 },
      { name: "skills", tokens: 2_000 },
      { name: "subagents", tokens: 1_000 },
    ],
  },
  { type: TOKEN_GROUP.SYSTEM_TOOLS, tokens: 5_000 },
  { type: TOKEN_GROUP.RULES, tokens: 300 },
  { type: TOKEN_GROUP.MCP_TOOLS, tokens: 700 },
  { type: TOKEN_GROUP.CHAT_MESSAGES, tokens: 20_000 },
];

/* -------------------------------------------------------------------------- */
/* Pure decoding                                                              */
/* -------------------------------------------------------------------------- */

describe("decodeConversationMetadata", () => {
  it("decodes the model, request budget, groups, usage and checkpointer limit", () => {
    const gen = encodeGenMetadata({
      model: "gemini-4-neon-high",
      budget: 512_000,
      groups: SAMPLE_GROUPS,
      usage: { input: 1234, cache: 56_789, output: 77 },
    });
    const executor = encodeExecutorMetadata(500_000);

    const decoded = decodeConversationMetadata(gen, executor);
    assert.ok(decoded);
    assert.equal(decoded.model, "gemini-4-neon-high");
    assert.equal(decoded.requestBudgetTokens, 512_000);
    assert.equal(decoded.checkpointerLimitTokens, 500_000);
    assert.deepEqual(decoded.usage, {
      inputTokens: 1234,
      cacheReadTokens: 56_789,
      outputTokens: 77,
    });

    assert.equal(decoded.groups.length, SAMPLE_GROUPS.length);
    assert.deepEqual(decoded.groups[0], {
      type: TOKEN_GROUP.SYSTEM_PROMPT,
      tokens: 10_000,
      children: [
        { name: "identity", tokens: 500 },
        { name: "skills", tokens: 2_000 },
        { name: "subagents", tokens: 1_000 },
      ],
    });
    assert.equal(decoded.groups[4]?.tokens, 20_000);
  });

  it("falls back to response_model then model_display_name", () => {
    const response = decodeConversationMetadata(
      encodeGenMetadata({ responseModel: "claude-opus-4-6", groups: SAMPLE_GROUPS }),
      null,
    );
    assert.equal(response?.model, "claude-opus-4-6");

    const display = decodeConversationMetadata(
      encodeGenMetadata({ displayModel: "Gemini 4 Neon (High)", groups: SAMPLE_GROUPS }),
      null,
    );
    assert.equal(display?.model, "Gemini 4 Neon (High)");
  });

  it("prefers the response model over the planner config model", () => {
    const decoded = decodeConversationMetadata(
      encodeGenMetadata({
        model: "gemini-4-neon",
        responseModel: "claude-sonnet-4-6",
        groups: SAMPLE_GROUPS,
      }),
      null,
    );
    assert.equal(decoded?.model, "claude-sonnet-4-6");
    assert.equal(decoded?.modelSource, "db_response");
  });

  it("records where the model name came from", () => {
    const planner = decodeConversationMetadata(
      encodeGenMetadata({ model: "gemini-4-neon", groups: SAMPLE_GROUPS }),
      null,
    );
    assert.equal(planner?.modelSource, "db_planner");

    const display = decodeConversationMetadata(
      encodeGenMetadata({ displayModel: "Gemini 4 Neon", groups: SAMPLE_GROUPS }),
      null,
    );
    assert.equal(display?.modelSource, "db_display");
  });

  it("decodes the context window used/limit pair", () => {
    const decoded = decodeConversationMetadata(
      encodeGenMetadata({ contextUsed: 93_970, budget: 160_000, groups: SAMPLE_GROUPS }),
      null,
    );
    assert.equal(decoded?.contextUsedTokens, 93_970);
    assert.equal(decoded?.requestBudgetTokens, 160_000);
  });

  it("redacts secrets that end up in the model field", () => {
    const decoded = decodeConversationMetadata(
      encodeGenMetadata({ model: "sk-ABCDEFGH12345678", groups: SAMPLE_GROUPS }),
      null,
    );
    assert.equal(decoded?.model, "[redacted]");
  });

  it("ignores zero budgets and malformed lengths", () => {
    const zeroBudget = decodeConversationMetadata(
      encodeGenMetadata({ budget: 0, groups: SAMPLE_GROUPS }),
      null,
    );
    assert.equal(zeroBudget?.requestBudgetTokens, null);

    // A length that exceeds the remaining buffer must not throw.
    const valid = encodeGenMetadata({ groups: SAMPLE_GROUPS });
    const truncated = Buffer.concat([valid, Buffer.from([0x8a, 0x01, 0xff])]);
    const decoded = decodeConversationMetadata(truncated, null);
    assert.equal(decoded?.groups.length, SAMPLE_GROUPS.length);
  });

  it("returns null when no relevant field is present", () => {
    assert.equal(decodeConversationMetadata(Buffer.alloc(0), null), null);
    assert.equal(decodeConversationMetadata(Buffer.from("not protobuf"), null), null);
    assert.equal(
      decodeConversationMetadata(Buffer.concat([fieldFixed32(99, 1)]), null),
      null,
    );
  });

  it("skips fixed-width and unknown fields", () => {
    const gen = Buffer.concat([
      fieldFixed32(2, 42),
      encodeGenMetadata({ model: "gemini-4-neon", groups: SAMPLE_GROUPS }),
    ]);
    const decoded = decodeConversationMetadata(gen, null);
    assert.equal(decoded?.model, "gemini-4-neon");
  });

  it("decodes wire fields without losing varint precision", () => {
    const buffer = Buffer.concat([
      fieldVarint(1, 300),
      fieldBytes(2, Buffer.from("hi")),
      fieldFixed32(3, 7),
    ]);
    const fields = decodeWireFields(buffer);
    assert.equal(fields.length, 3);
    assert.equal(fields[0]?.varint, 300n);
    assert.equal(fields[1]?.bytes?.toString("utf8"), "hi");
    assert.equal(fields[2]?.field, 3);
  });
});

/* -------------------------------------------------------------------------- */
/* SQLite integration (skipped when node:sqlite is unavailable)               */
/* -------------------------------------------------------------------------- */

type StatementLike = {
  run: (...params: unknown[]) => unknown;
};

type DatabaseLike = {
  exec: (sql: string) => void;
  prepare: (sql: string) => StatementLike;
  close: () => void;
};

type DatabaseCtor = new (path: string, options?: { readOnly?: boolean }) => DatabaseLike;

async function loadDatabaseCtor(): Promise<DatabaseCtor | null> {
  const specifier = "node:sqlite";
  try {
    const module = (await import(specifier)) as { DatabaseSync?: DatabaseCtor };
    return module.DatabaseSync ?? null;
  } catch {
    return null;
  }
}

function createDatabase(file: string, options: { withTables?: boolean } = {}): DatabaseLike {
  const ctor = sqliteCtor;
  if (ctor === null) throw new Error("node:sqlite is unavailable");
  const database = new ctor(file);
  if (options.withTables !== false) {
    database.exec(
      "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER)",
    );
    database.exec("CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
  }
  return database;
}

let sqliteCtor: DatabaseCtor | null = null;
const ctorProbe = await loadDatabaseCtor();
sqliteCtor = ctorProbe;

describe("readConversationDb", () => {
  it("returns null for a missing database", async () => {
    const directory = makeTempDir();
    assert.equal(await readConversationDb(path.join(directory, "missing.db")), null);
    assert.equal(statConversationDb(path.join(directory, "missing.db")), null);
  });

  it("returns null when node:sqlite is unavailable", async (context) => {
    if (sqliteCtor === null) {
      context.skip("node:sqlite is unavailable on this runtime");
      return;
    }

    const directory = makeTempDir();
    const file = path.join(directory, "chat.db");
    const database = createDatabase(file);
    database
      .prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)")
      .run(1, encodeGenMetadata({ model: "gemini-4-neon" }), 1);
    database.close();

    const snapshot = await readConversationDb(file, {
      loadSqlite: async () => null,
    });
    assert.equal(snapshot, null);

    // The real loader must still find the same file afterwards.
    clearDbCache();
    const real = await readConversationDb(file);
    assert.equal(real?.model, "gemini-4-neon");
  });

  it("never throws for a corrupt file or a database without tables", async (context) => {
    if (sqliteCtor === null) {
      context.skip("node:sqlite is unavailable on this runtime");
      return;
    }

    const directory = makeTempDir();
    const corrupt = path.join(directory, "corrupt.db");
    writeFileSync(corrupt, "this is not a database", "utf8");
    assert.equal(await readConversationDb(corrupt), null);

    const empty = path.join(directory, "empty.db");
    createDatabase(empty).close();
    assert.equal(await readConversationDb(empty), null);
  });

  it("reads a synthetic database and caches by file stats", async (context) => {
    if (sqliteCtor === null) {
      context.skip("node:sqlite is unavailable on this runtime");
      return;
    }

    const directory = makeTempDir();
    const file = path.join(directory, "chat.db");

    const database = createDatabase(file);
    database
      .prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)")
      .run(
        1,
        encodeGenMetadata({
          model: "gemini-4-neon-high",
          budget: 512_000,
          groups: SAMPLE_GROUPS,
          usage: { input: 1000, cache: 9000, output: 5 },
        }),
        1,
      );
    database
      .prepare("INSERT INTO executor_metadata (idx, data) VALUES (?, ?)")
      .run(1, encodeExecutorMetadata(480_000));
    database.close();

    const stat = statConversationDb(file);
    assert.ok(stat);
    assert.equal(stat.walMtimeMs, null);

    const snapshot = await readConversationDb(file);
    assert.ok(snapshot);
    assert.equal(snapshot.model, "gemini-4-neon-high");
    assert.equal(snapshot.requestBudgetTokens, 512_000);
    assert.equal(snapshot.checkpointerLimitTokens, 480_000);
    assert.equal(snapshot.usage?.cacheReadTokens, 9000);
    assert.deepEqual(snapshot.stat, stat);

    // Mutating the database changes its size, so the cache key changes too.
    const writer = createDatabase(file, { withTables: false });
    writer
      .prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)")
      .run(
        2,
        encodeGenMetadata({
          model: "gemini-4-neon-high",
          budget: 400_000,
          groups: SAMPLE_GROUPS,
        }),
        2,
      );
    writer.close();

    // Explicitly bump the mtime so the cache key changes even on filesystems
    // with coarse timestamps.
    const bumped = new Date(Date.now() + 1000);
    utimesSync(file, bumped, bumped);

    const refreshed = await readConversationDb(file);
    assert.equal(refreshed?.requestBudgetTokens, 400_000);

    // Returning a snapshot must not expose the cached object for mutation.
    if (refreshed) refreshed.groups.length = 0;
    const again = await readConversationDb(file);
    assert.ok((again?.groups.length ?? 0) > 0);
  });

  it("skips the SQLite path entirely when it is disabled", async (context) => {
    if (sqliteCtor === null) {
      context.skip("node:sqlite is unavailable on this runtime");
      return;
    }

    const directory = makeTempDir();
    const file = path.join(directory, "chat.db");
    const database = createDatabase(file);
    database
      .prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)")
      .run(1, encodeGenMetadata({ model: "gemini-4-neon" }), 1);
    database.close();

    assert.equal(await readConversationDb(file, { disableSqlite: true }), null);
  });
});

/* -------------------------------------------------------------------------- */
/* Detailed read results (F-01 / F-09)                                        */
/* -------------------------------------------------------------------------- */

describe("readConversationDbDetailed", () => {
  it("reports an absent database with a null stat", async () => {
    const directory = makeTempDir();
    const result = await readConversationDbDetailed(
      path.join(directory, "missing.db"),
    );
    assert.equal(result.status, "absent");
    assert.equal(result.snapshot, null);
    assert.equal(result.stat, null);
  });

  it("keeps the real stat when SQLite is unavailable (F-01)", async () => {
    const directory = makeTempDir();
    const file = path.join(directory, "chat.db");
    writeFileSync(file, "");

    const disabled = await readConversationDbDetailed(file, { disableSqlite: true });
    assert.equal(disabled.status, "sqlite_unavailable");
    assert.equal(disabled.snapshot, null);
    assert.ok(disabled.stat);

    const nullLoader = await readConversationDbDetailed(file, {
      loadSqlite: async () => null,
    });
    assert.equal(nullLoader.status, "sqlite_unavailable");
    assert.equal(nullLoader.snapshot, null);
    assert.ok(nullLoader.stat);
  });

  it("reports empty for a database without the metadata tables", async (context) => {
    if (sqliteCtor === null) {
      context.skip("node:sqlite is unavailable on this runtime");
      return;
    }

    const directory = makeTempDir();
    const file = path.join(directory, "empty.db");
    createDatabase(file, { withTables: false }).close();

    const result = await readConversationDbDetailed(file);
    assert.equal(result.status, "empty");
    assert.equal(result.snapshot, null);
    assert.ok(result.stat);
  });

  it("reports read_failed for a corrupt file while keeping the stat", async (context) => {
    if (sqliteCtor === null) {
      context.skip("node:sqlite is unavailable on this runtime");
      return;
    }

    const directory = makeTempDir();
    const file = path.join(directory, "corrupt.db");
    writeFileSync(file, "this is not a database", "utf8");

    const result = await readConversationDbDetailed(file);
    assert.equal(result.status, "read_failed");
    assert.equal(result.snapshot, null);
    assert.ok(result.stat);
  });

  it("does not stick on a transient SQLite failure (F-09)", async () => {
    const directory = makeTempDir();
    const file = path.join(directory, "chat.db");
    writeFileSync(file, "");

    const gen = encodeGenMetadata({
      model: "gemini-4-neon",
      groups: SAMPLE_GROUPS,
      usage: { input: 1 },
    });

    let calls = 0;
    const stub = makeSqliteStub(() => {
      calls += 1;
      if (calls === 1) throw new Error("database is locked");
      return {
        prepare: () => ({ get: () => ({ data: gen }) }),
        close: () => {},
      };
    });
    const loadSqlite = async () => stub.sqlite;

    const failed: DbReadResult = await readConversationDbDetailed(file, { loadSqlite });
    assert.equal(failed.status, "read_failed");
    assert.equal(failed.snapshot, null);
    assert.ok(failed.stat);

    // Retrying must perform a real read instead of replaying the failure.
    const retried = await readConversationDbDetailed(file, { loadSqlite });
    assert.equal(retried.status, "ok");
    assert.equal(retried.snapshot?.model, "gemini-4-neon");
    assert.ok(retried.stat);
    assert.equal(calls, 2);
  });

  it("does not cache read_failed on the real loader (F-09)", async (context) => {
    if (sqliteCtor === null) {
      context.skip("node:sqlite is unavailable on this runtime");
      return;
    }

    const directory = makeTempDir();
    const file = path.join(directory, "chat.db");
    const database = createDatabase(file);
    database
      .prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)")
      .run(1, encodeGenMetadata({ model: "gemini-4-neon", groups: SAMPLE_GROUPS }), 1);
    database.close();

    const originalBytes = readFileSync(file);
    const originalMtime = statSync(file).mtimeMs;

    // Same size and (restored) mtime, so the cache key stays the same.
    const corrupted = Buffer.from(originalBytes);
    for (let index = 0; index < 16; index += 1) corrupted.writeUInt8(0, index);
    writeFileSync(file, corrupted);
    utimesSync(file, new Date(originalMtime), new Date(originalMtime));

    const failed = await readConversationDbDetailed(file);
    assert.equal(failed.status, "read_failed");
    assert.equal(failed.snapshot, null);
    assert.ok(failed.stat);

    writeFileSync(file, originalBytes);
    utimesSync(file, new Date(originalMtime), new Date(originalMtime));

    const restored = await readConversationDbDetailed(file);
    assert.equal(restored.status, "ok");
    assert.equal(restored.snapshot?.model, "gemini-4-neon");
  });
});

/* -------------------------------------------------------------------------- */
/* Diagnostic inspection                                                      */
/* -------------------------------------------------------------------------- */

function makeInspectTempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "context-tally-db-inspect-"));
  temporaryDirectories.push(directory);
  return directory;
}

/** Creates a real database, runs the statements, and closes it again. */
function createRealDatabase(file: string, statements: readonly string[]): void {
  if (sqliteCtor === null) throw new Error("node:sqlite is unavailable");
  const database = new sqliteCtor(file);
  try {
    for (const statement of statements) database.exec(statement);
  } finally {
    database.close();
  }
}

/* Minimal structural stubs mirroring the optional `all()` on the statement. */

type StubStatement = {
  get: (...params: unknown[]) => unknown;
  all?: (...params: unknown[]) => unknown[];
};

type StubDatabase = {
  prepare: (sql: string) => StubStatement;
  close: () => void;
};

type StubOpen = {
  path: string;
  readOnly: boolean | undefined;
};

type StubModule = {
  sqlite: SqliteModuleLike;
  opens: StubOpen[];
  readonly closes: number;
};

/**
 * Builds a `SqliteModuleLike` stub that records constructor arguments and
 * `close()` calls. `factory` is invoked per constructed database.
 */
function makeSqliteStub(factory: () => StubDatabase): StubModule {
  const opens: StubOpen[] = [];
  const state = { closes: 0 };

  const DatabaseSync = function (
    this: unknown,
    stubPath: string,
    options?: { readOnly?: boolean },
  ): StubDatabase {
    opens.push({ path: stubPath, readOnly: options?.readOnly });
    const database = factory();
    return {
      prepare: database.prepare,
      close: () => {
        state.closes += 1;
        database.close();
      },
    };
  };

  return {
    sqlite: { DatabaseSync } as unknown as SqliteModuleLike,
    opens,
    get closes() {
      return state.closes;
    },
  };
}

/** A stub database that answers `sqlite_master` with `rows`. */
function stubDatabaseWithRows(rows: () => unknown[]): StubDatabase {
  return {
    prepare: () => ({
      get: () => undefined,
      all: rows,
    }),
    close: () => {},
  };
}

/** A stub database whose statement only implements `get`. */
function stubDatabaseWithoutAll(): StubDatabase {
  return {
    prepare: () => ({ get: () => undefined }),
    close: () => {},
  };
}

describe("inspectConversationDb (real SQLite)", () => {
  it("lists only real tables, sorted by name", async (context) => {
    if (sqliteCtor === null) {
      context.skip("node:sqlite is unavailable on this runtime");
      return;
    }

    const directory = makeInspectTempDir();
    const file = path.join(directory, "chat.db");
    createRealDatabase(file, [
      "CREATE TABLE zeta (id INTEGER)",
      "CREATE TABLE alpha (id INTEGER)",
      "CREATE INDEX zeta_by_id ON zeta (id)",
    ]);

    const inspection = await inspectConversationDb(file);
    assert.deepEqual(inspection, {
      sqliteAvailable: true,
      dbPresent: true,
      walPresent: false,
      tables: ["alpha", "zeta"],
    });
  });

  it("reports a WAL sibling and still reads tables", async (context) => {
    if (sqliteCtor === null) {
      context.skip("node:sqlite is unavailable on this runtime");
      return;
    }

    const directory = makeInspectTempDir();
    const file = path.join(directory, "chat.db");
    const wal = `${file}-wal`;

    try {
      createRealDatabase(file, [
        "CREATE TABLE beta (id INTEGER)",
        "CREATE TABLE alpha (id INTEGER)",
      ]);
      // `statConversationDb` only stats the sibling; an empty file is enough.
      writeFileSync(wal, "");

      const inspection = await inspectConversationDb(file);
      assert.equal(inspection.dbPresent, true);
      assert.equal(inspection.walPresent, true);
      assert.deepEqual(inspection.tables, ["alpha", "beta"]);
    } finally {
      rmSync(wal, { force: true });
    }
  });

  it("is strictly read-only and does not create a missing database", async (context) => {
    if (sqliteCtor === null) {
      context.skip("node:sqlite is unavailable on this runtime");
      return;
    }

    const directory = makeInspectTempDir();
    const file = path.join(directory, "chat.db");
    createRealDatabase(file, ["CREATE TABLE alpha (id INTEGER)"]);

    const sizeBefore = statSync(file).size;
    const mtimeBefore = statSync(file).mtimeMs;
    const entriesBefore = readdirSync(directory).sort();

    const inspection = await inspectConversationDb(file);

    assert.equal(statSync(file).size, sizeBefore);
    assert.equal(statSync(file).mtimeMs, mtimeBefore);
    assert.deepEqual(readdirSync(directory).sort(), entriesBefore);
    assert.deepEqual(inspection.tables, ["alpha"]);

    // A missing path is only stat'ed: nothing is created.
    const missing = path.join(directory, "missing.db");
    const absent = await inspectConversationDb(missing);
    assert.equal(absent.dbPresent, false);
    assert.equal(absent.walPresent, false);
    assert.deepEqual(absent.tables, []);
    assert.equal(existsSync(missing), false);
  });

  it("trims surrounding whitespace in the path", async (context) => {
    if (sqliteCtor === null) {
      context.skip("node:sqlite is unavailable on this runtime");
      return;
    }

    const directory = makeInspectTempDir();
    const file = path.join(directory, "chat.db");
    createRealDatabase(file, [
      "CREATE TABLE alpha (id INTEGER)",
      "CREATE TABLE zeta (id INTEGER)",
    ]);

    const inspection = await inspectConversationDb(`  ${file}  `);
    assert.equal(inspection.dbPresent, true);
    assert.deepEqual(inspection.tables, ["alpha", "zeta"]);
  });
});

describe("inspectConversationDb (stubbed SqliteModuleLike)", () => {
  it("keeps string table names in all() order and closes once with readOnly", async () => {
    const directory = makeInspectTempDir();
    const file = path.join(directory, "chat.db");
    writeFileSync(file, "");

    const stub = makeSqliteStub(() =>
      stubDatabaseWithRows(() => [
        { name: "beta" },
        { name: "alpha" },
        { other: 1 },
        "junk",
      ]),
    );

    const inspection = await inspectConversationDb(file, {
      loadSqlite: async () => stub.sqlite,
    });

    // The implementation returns rows in `all()` order; no sorting in the test.
    assert.deepEqual(inspection.tables, ["beta", "alpha"]);
    assert.equal(inspection.sqliteAvailable, true);
    assert.equal(inspection.dbPresent, true);
    assert.equal(inspection.walPresent, false);
    assert.equal(stub.closes, 1);
    assert.equal(stub.opens.length, 1);
    assert.equal(stub.opens[0]?.path, file);
    assert.equal(stub.opens[0]?.readOnly, true);
  });

  it("degrades to empty tables when the statement has no all()", async () => {
    const directory = makeInspectTempDir();
    const file = path.join(directory, "chat.db");
    writeFileSync(file, "");

    const stub = makeSqliteStub(stubDatabaseWithoutAll);
    const inspection = await inspectConversationDb(file, {
      loadSqlite: async () => stub.sqlite,
    });

    assert.deepEqual(inspection.tables, []);
    assert.equal(inspection.sqliteAvailable, true);
    assert.equal(inspection.dbPresent, true);
    assert.equal(stub.closes, 1);
  });

  it("swallows a throwing all()", async () => {
    const directory = makeInspectTempDir();
    const file = path.join(directory, "chat.db");
    writeFileSync(file, "");

    const stub = makeSqliteStub(() =>
      stubDatabaseWithRows(() => {
        throw new Error("query failed");
      }),
    );

    const inspection = await inspectConversationDb(file, {
      loadSqlite: async () => stub.sqlite,
    });

    assert.deepEqual(inspection.tables, []);
    assert.equal(inspection.sqliteAvailable, true);
    assert.equal(stub.closes, 1);
  });

  it("swallows a non-array all() result", async () => {
    const directory = makeInspectTempDir();
    const file = path.join(directory, "chat.db");
    writeFileSync(file, "");

    const stub = makeSqliteStub(() =>
      stubDatabaseWithRows(() => "not-an-array" as unknown as unknown[]),
    );

    const inspection = await inspectConversationDb(file, {
      loadSqlite: async () => stub.sqlite,
    });

    assert.deepEqual(inspection.tables, []);
    assert.equal(inspection.sqliteAvailable, true);
  });

  it("swallows a throwing DatabaseSync constructor", async () => {
    const directory = makeInspectTempDir();
    const file = path.join(directory, "chat.db");
    writeFileSync(file, "");

    const stub = makeSqliteStub(() => {
      throw new Error("database is locked");
    });

    const inspection = await inspectConversationDb(file, {
      loadSqlite: async () => stub.sqlite,
    });

    assert.equal(inspection.sqliteAvailable, true);
    assert.equal(inspection.dbPresent, true);
    assert.deepEqual(inspection.tables, []);
    assert.equal(stub.closes, 0);
  });
});

describe("inspectConversationDb (safe degradation)", () => {
  it("reports presence but skips SQLite when disabled", async () => {
    const directory = makeInspectTempDir();
    const file = path.join(directory, "chat.db");
    const wal = `${file}-wal`;
    writeFileSync(file, "");
    writeFileSync(wal, "");

    try {
      const inspection = await inspectConversationDb(file, { disableSqlite: true });
      assert.equal(inspection.sqliteAvailable, false);
      assert.deepEqual(inspection.tables, []);
      assert.equal(inspection.dbPresent, true);
      assert.equal(inspection.walPresent, true);
    } finally {
      rmSync(wal, { force: true });
    }
  });

  it("does not invoke the loader when SQLite is disabled", async () => {
    const directory = makeInspectTempDir();
    const file = path.join(directory, "chat.db");
    writeFileSync(file, "");

    let loaderCalls = 0;
    const inspection = await inspectConversationDb(file, {
      disableSqlite: true,
      loadSqlite: async () => {
        loaderCalls += 1;
        throw new Error("should not be called");
      },
    });

    assert.equal(loaderCalls, 0);
    assert.equal(inspection.sqliteAvailable, false);
  });

  it("treats a null module as unavailable", async () => {
    const directory = makeInspectTempDir();
    const file = path.join(directory, "chat.db");
    writeFileSync(file, "");

    const inspection = await inspectConversationDb(file, {
      loadSqlite: async () => null,
    });

    assert.equal(inspection.sqliteAvailable, false);
    assert.deepEqual(inspection.tables, []);
    assert.equal(inspection.dbPresent, true);
  });

  it("swallows a rejected loader promise", async () => {
    const directory = makeInspectTempDir();
    const file = path.join(directory, "chat.db");
    writeFileSync(file, "");

    const inspection = await inspectConversationDb(file, {
      loadSqlite: () => Promise.reject(new Error("boom")),
    });

    assert.equal(inspection.sqliteAvailable, false);
    assert.deepEqual(inspection.tables, []);
    assert.equal(inspection.dbPresent, true);
  });

  it("does not reject when the loaded module throws on construction", async () => {
    const directory = makeInspectTempDir();
    const file = path.join(directory, "chat.db");
    writeFileSync(file, "");

    const stub = makeSqliteStub(() => {
      throw new Error("database is locked");
    });

    await assert.doesNotReject(async () => {
      const inspection = await inspectConversationDb(file, {
        loadSqlite: async () => stub.sqlite,
      });
      assert.equal(inspection.sqliteAvailable, true);
      assert.deepEqual(inspection.tables, []);
    });
  });

  it("reports an absent database for a null path without opening anything", async () => {
    const stub = makeSqliteStub(stubDatabaseWithoutAll);
    const inspection = await inspectConversationDb(null, {
      loadSqlite: async () => stub.sqlite,
    });

    assert.deepEqual(inspection, {
      sqliteAvailable: true,
      dbPresent: false,
      walPresent: false,
      tables: [],
    });
    assert.equal(stub.opens.length, 0);
  });

  it("treats empty and blank paths as absent", async () => {
    for (const candidate of ["", "   "]) {
      const inspection = await inspectConversationDb(candidate, { disableSqlite: true });
      assert.equal(inspection.dbPresent, false);
      assert.equal(inspection.walPresent, false);
      assert.deepEqual(inspection.tables, []);
    }
  });

  it("does not construct DatabaseSync for a missing file", async () => {
    const directory = makeInspectTempDir();
    const missing = path.join(directory, "missing.db");
    const stub = makeSqliteStub(stubDatabaseWithoutAll);

    const inspection = await inspectConversationDb(missing, {
      loadSqlite: async () => stub.sqlite,
    });

    assert.equal(inspection.dbPresent, false);
    assert.deepEqual(inspection.tables, []);
    assert.equal(stub.opens.length, 0);
    assert.equal(stub.closes, 0);
    assert.equal(existsSync(missing), false);
  });
});
