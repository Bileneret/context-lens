import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { buildContextTallyPayload } from "../src/server/breakdown.ts";
import type { ConfigScanResult } from "../src/server/config_reader.ts";
import {
  clearDbCache,
  decodeConversationMetadata,
  readConversationDbDetailed,
} from "../src/server/db_reader.ts";
import type { ConversationEntry } from "../src/server/discovery.ts";
import {
  isSchemaChanged,
  schemaStatusOf,
  type DbSchemaReport,
} from "../src/server/schema.ts";
import { emptyTranscriptAnalysis } from "../src/server/transcript.ts";
import {
  DEFAULT_TALLY_SETTINGS,
  type TallySettings,
} from "../src/shared/types.ts";

/* -------------------------------------------------------------------------- */
/* Minimal protobuf encoders (same wire format Antigravity writes)            */
/* -------------------------------------------------------------------------- */

function varint(value: number): Buffer {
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
  return varint((field << 3) | wire);
}

function fieldVarint(field: number, value: number): Buffer {
  return Buffer.concat([tag(field, 0), varint(value)]);
}

function fieldBytes(field: number, value: Buffer): Buffer {
  return Buffer.concat([tag(field, 2), varint(value.length), value]);
}

/** One generation blob carrying arbitrary `{type, tokens}` token groups. */
function genBlob(
  groups: ReadonlyArray<{ type: number; tokens: number }>,
  model = "gemini-4-neon",
): Buffer {
  const encoded = groups.map((group) =>
    fieldBytes(
      1,
      Buffer.concat([fieldVarint(2, group.type), fieldVarint(4, group.tokens)]),
    ),
  );
  const groupsBlock = Buffer.concat(encoded);
  const chat = Buffer.concat([
    fieldBytes(19, Buffer.from(model, "utf8")),
    fieldBytes(9, fieldBytes(10, fieldBytes(3, groupsBlock))),
  ]);
  return fieldBytes(1, chat);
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
  const directory = mkdtempSync(path.join(tmpdir(), "context-tally-drift-"));
  temporaryDirectories.push(directory);
  return directory;
}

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

function writeDb(blobs: readonly Buffer[]): string {
  const file = path.join(makeTempDir(), "chat.db");
  const database = createDb(file, FULL_TABLES);
  const insert = database.prepare(
    "INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)",
  );
  blobs.forEach((blob, index) => insert.run(index + 1, blob, blob.length));
  database.close();
  return file;
}

afterEach(() => {
  clearDbCache();
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* Payload helpers                                                            */
/* -------------------------------------------------------------------------- */

function makeEntry(): ConversationEntry {
  return {
    id: "chat-1",
    title: "Conversation chat-1",
    lastUserViewMs: null,
    transcriptMtimeMs: 1_700_000_000_000,
    updatedAt: new Date(1_700_000_000_000).toISOString(),
    transcriptPath: "/tmp/chat-1/transcript.jsonl",
    annotationPath: null,
    hasAnnotation: true,
    isSubagent: false,
  };
}

function makeSettings(): TallySettings {
  return {
    language: DEFAULT_TALLY_SETTINGS.language,
    surfaces: { ...DEFAULT_TALLY_SETTINGS.surfaces },
    windowLimitOverrides: {},
    modelWindowOverrides: {},
    eagerMcpServers: [],
    pinnedConversationId: null,
  };
}

function makeConfig(): ConfigScanResult {
  return {
    metaContextChars: 0,
    skillCount: 0,
    skillIndexChars: 0,
    skillIndexTokens: 0,
    mcpServers: [],
    mcpTokens: 0,
    configFingerprint: "config-v1",
    maxConfigMtimeMs: 0,
    metaFiles: [],
    skills: [],
  };
}

function report(wireOk = true): DbSchemaReport {
  return {
    userVersion: 1,
    tables: ["gen_metadata", "steps"],
    missingTables: [],
    missingFields: [],
    wireOk,
    unknownGroupTypes: [],
    unknownStepTypes: [],
  };
}

/* -------------------------------------------------------------------------- */
/* Canary                                                                     */
/* -------------------------------------------------------------------------- */

describe("schema drift canary", () => {
  it("keeps a fully typed database on exact_db", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const file = writeDb([
      genBlob([
        { type: 1, tokens: 100 },
        { type: 2, tokens: 50 },
        { type: 7, tokens: 25 },
      ]),
    ]);

    const result = await readConversationDbDetailed(file);
    assert.equal(result.status, "ok");
    assert.ok(result.snapshot);
    assert.ok(result.schema);
    assert.equal(schemaStatusOf(result.schema), "ok");

    const payload = buildContextTallyPayload({
      conversation: makeEntry(),
      conversations: [makeEntry()],
      analysis: emptyTranscriptAnalysis(),
      db: result.snapshot,
      config: makeConfig(),
      settings: makeSettings(),
      transcriptStat: { mtimeMs: 1_700_000_000_000, size: 1234 },
      dbStatus: result.status,
    });
    assert.equal(payload.dataMode, "exact_db");
    assert.equal((payload.warningCodes ?? []).includes("db_groups_unmapped"), false);
  });

  it("falls back when a known and an unknown group arrive together", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const file = writeDb([
      genBlob([
        { type: 1, tokens: 100 },
        { type: 99, tokens: 5 },
      ]),
    ]);

    const result = await readConversationDbDetailed(file);
    assert.equal(result.status, "ok");
    assert.ok(result.snapshot);
    assert.ok(result.schema);
    assert.deepEqual(result.schema.unknownGroupTypes, [99]);
    // An unknown group type withholds exact numbers through `unmapped`, not
    // through the schema verdict: `schemaStatusOf` stays `ok`.
    assert.equal(schemaStatusOf(result.schema), "ok");
    assert.equal(result.status, "ok"); // dbStatus contract: not a read failure

    const payload = buildContextTallyPayload({
      conversation: makeEntry(),
      conversations: [makeEntry()],
      analysis: emptyTranscriptAnalysis(),
      db: result.snapshot,
      config: makeConfig(),
      settings: makeSettings(),
      transcriptStat: { mtimeMs: 1_700_000_000_000, size: 1234 },
      dbStatus: result.status,
    });
    assert.equal((payload.warningCodes ?? []).includes("db_groups_unmapped"), true);
    assert.equal(payload.dataMode, "transcript_fallback");
    assert.notEqual(payload.breakdownSource, "exact_db");
  });

  it("records an unknown type with zero tokens without failing the payload", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const file = writeDb([
      genBlob([
        { type: 1, tokens: 100 },
        { type: 99, tokens: 0 },
      ]),
    ]);

    const result = await readConversationDbDetailed(file);
    assert.ok(result.snapshot);
    assert.deepEqual(result.schema?.unknownGroupTypes, [99]);

    const payload = buildContextTallyPayload({
      conversation: makeEntry(),
      conversations: [makeEntry()],
      analysis: emptyTranscriptAnalysis(),
      db: result.snapshot,
      config: makeConfig(),
      settings: makeSettings(),
      transcriptStat: { mtimeMs: 1_700_000_000_000, size: 1234 },
      dbStatus: result.status,
    });
    // Current contract: only a non-zero unknown total withholds exact numbers.
    assert.equal((payload.warningCodes ?? []).includes("db_groups_unmapped"), false);
    assert.equal(payload.dataMode, "exact_db");
  });

  it("withholds exact numbers when the wire walk fails", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const valid = genBlob([{ type: 1, tokens: 100 }]);
    // A valid prefix followed by a truncated length field: the lenient decoder
    // still returns a snapshot, the checked walk reports `wireOk = false`.
    const file = writeDb([Buffer.concat([valid, Buffer.from([0x8a, 0x01, 0xff])])]);

    const result = await readConversationDbDetailed(file);
    assert.equal(result.status, "ok");
    assert.equal(result.schema?.wireOk, false);
    assert.equal(schemaStatusOf(result.schema), "changed");

    const payload = buildContextTallyPayload({
      conversation: makeEntry(),
      conversations: [makeEntry()],
      analysis: emptyTranscriptAnalysis(),
      db: result.snapshot,
      config: makeConfig(),
      settings: makeSettings(),
      transcriptStat: { mtimeMs: 1_700_000_000_000, size: 1234 },
      dbStatus: result.status,
    });
    assert.equal((payload.warningCodes ?? []).includes("db_schema_changed"), true);
    assert.equal(payload.dataMode, "transcript_fallback");
    assert.notEqual(payload.breakdownSource, "exact_db");
  });

  it("reports absent and read_failed without throwing", async () => {
    const missing = await readConversationDbDetailed(
      path.join(makeTempDir(), "missing.db"),
    );
    assert.equal(missing.status, "absent");

    const corruptFile = path.join(makeTempDir(), "corrupt.db");
    writeFileSync(corruptFile, "not a database", "utf8");
    const corrupt = await readConversationDbDetailed(corruptFile);
    // Without `node:sqlite` (Node 20.19) the decoder is never reached, so the
    // status is `sqlite_unavailable`; with it, a bogus file is `read_failed`.
    assert.equal(
      corrupt.status,
      sqliteCtor === null ? "sqlite_unavailable" : "read_failed",
    );
  });

  it("decodes a mixed blob without SQLite (Node 20.19 path)", () => {
    const decoded = decodeConversationMetadata(
      genBlob([
        { type: 1, tokens: 100 },
        { type: 99, tokens: 5 },
      ]),
      null,
    );
    assert.ok(decoded);
    assert.deepEqual(
      decoded.groups.filter((group) => group.type === 99).map((group) => group.tokens),
      [5],
    );

    const payload = buildContextTallyPayload({
      conversation: makeEntry(),
      conversations: [makeEntry()],
      analysis: emptyTranscriptAnalysis(),
      db: {
        ...decoded,
        stat: { mtimeMs: 1_700_000_000_000, size: 1234, walMtimeMs: null, walSize: null },
        schema: { ...report(true), unknownGroupTypes: [99] },
      },
      config: makeConfig(),
      settings: makeSettings(),
      transcriptStat: { mtimeMs: 1_700_000_000_000, size: 1234 },
      dbStatus: "ok",
    });
    assert.equal((payload.warningCodes ?? []).includes("db_groups_unmapped"), true);
    assert.equal(payload.dataMode, "transcript_fallback");
    assert.equal(isSchemaChanged(report(false)), true);
  });
});
