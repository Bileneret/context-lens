/**
 * Optional, strictly read-only enrichment from
 * `~/.gemini/antigravity/conversations/<id>.db`.
 *
 * Antigravity stores an exact token breakdown and the per-conversation
 * compaction budget inside two SQLite tables whose payloads are protobuf
 * messages. This module:
 *
 * - opens the database with `readOnly: true` (never creates or modifies files);
 * - decodes only the handful of protobuf fields the panel needs, using a tiny
 *   wire-format walker instead of a generated schema;
 * - caches per `(dbMtime, dbSize, walMtime, walSize)`;
 * - never throws: `readConversationDbDetailed` reports `absent`,
 *   `sqlite_unavailable`, `read_failed`, `empty` or `ok` together with the real
 *   file stat, and transient failures are never cached;
 * - `readConversationDb` resolves to `null` on any failure — including an
 *   unavailable `node:sqlite` (Node 20.19), a missing/locked/corrupt file, or
 *   a changed schema — telling the caller to fall back to `transcript.jsonl`.
 *
 * The fallback to `transcript.jsonl` lives in `breakdown.ts`; nothing here is
 * required for the plugin to work.
 */

import { statSync } from "node:fs";
import type { Stats } from "node:fs";
import { sanitizeTitle } from "../shared/redact.ts";

/** `TopLevelTokenGroup` type ids stored by Antigravity. */
export const TOKEN_GROUP = Object.freeze({
  SYSTEM_PROMPT: 1,
  SYSTEM_TOOLS: 2,
  RULES: 3,
  MCP_TOOLS: 4,
  SKILLS: 5,
  SUBAGENTS: 6,
  CHAT_MESSAGES: 7,
  WORKFLOWS: 8,
  PLUGINS: 9,
  FLOWS: 10,
});

/** One named child of a token group (`system_prompt → skills`, ...). */
export type DbTokenGroupChild = {
  name: string;
  tokens: number;
};

/** One `TopLevelTokenGroup`. */
export type DbTokenGroup = {
  /** Group type id (see {@link TOKEN_GROUP}); `0` when the field is absent. */
  type: number;
  tokens: number;
  children: DbTokenGroupChild[];
};

/** Last generation's usage counters, when the database has them. */
export type DbUsage = {
  inputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
};

/** File identity used by the revision fingerprint and the cache key. */
export type DbStat = {
  mtimeMs: number;
  size: number;
  walMtimeMs: number | null;
  walSize: number | null;
};

/** Everything read from one conversation database. */
export type DbConversationSnapshot = {
  model: string | null;
  /** `chat_start.context_window_metadata` field 4. */
  requestBudgetTokens: number | null;
  /** `executor_metadata → field 10 → field 2 → field 5`. */
  checkpointerLimitTokens: number | null;
  groups: DbTokenGroup[];
  usage: DbUsage | null;
  stat: DbStat;
};

/** Outcome of one database read attempt. */
export type DbReadStatus =
  | "ok"
  | "absent"
  | "sqlite_unavailable"
  | "read_failed"
  | "empty";

/**
 * Detailed read result: unlike {@link DbConversationSnapshot}, it always keeps
 * the real file stat and distinguishes "no data" from a transient failure.
 */
export type DbReadResult = {
  status: DbReadStatus;
  snapshot: DbConversationSnapshot | null;
  stat: DbStat | null;
};

/* -------------------------------------------------------------------------- */
/* Protobuf wire decoding                                                     */
/* -------------------------------------------------------------------------- */

/** One decoded wire field; exactly one of `varint`/`bytes` is set. */
export type WireField = {
  field: number;
  wire: number;
  varint: bigint | null;
  bytes: Buffer | null;
};

type VarintResult = { value: bigint; pos: number };

/** Reads a protobuf varint (up to 10 bytes); `null` on truncation/overflow. */
export function readVarint(buffer: Buffer, start: number): VarintResult | null {
  let value = 0n;
  let shift = 0n;
  let position = start;

  for (let index = 0; index < 10; index += 1) {
    if (position >= buffer.length) return null;
    const byte = buffer[position] as number;
    position += 1;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, pos: position };
    shift += 7n;
  }
  return null;
}

/**
 * Walks one protobuf message and returns its top-level fields.
 *
 * Stops at the first malformed tag instead of throwing, so a schema change
 * degrades to "fields decoded so far" rather than failing the whole refresh.
 */
export function decodeWireFields(buffer: Buffer, limit = 20_000): WireField[] {
  const fields: WireField[] = [];
  let position = 0;

  while (position < buffer.length && fields.length < limit) {
    const tag = readVarint(buffer, position);
    if (tag === null) break;
    position = tag.pos;

    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (fieldNumber <= 0 || fieldNumber > 536_870_911) break;

    if (wireType === 0) {
      const value = readVarint(buffer, position);
      if (value === null) break;
      position = value.pos;
      fields.push({ field: fieldNumber, wire: 0, varint: value.value, bytes: null });
      continue;
    }

    if (wireType === 1) {
      if (position + 8 > buffer.length) break;
      fields.push({
        field: fieldNumber,
        wire: 1,
        varint: buffer.readBigUInt64LE(position),
        bytes: null,
      });
      position += 8;
      continue;
    }

    if (wireType === 2) {
      const length = readVarint(buffer, position);
      if (length === null) break;
      position = length.pos;
      if (length.value > BigInt(buffer.length - position)) break;
      const size = Number(length.value);
      fields.push({
        field: fieldNumber,
        wire: 2,
        varint: null,
        bytes: buffer.subarray(position, position + size),
      });
      position += size;
      continue;
    }

    if (wireType === 5) {
      if (position + 4 > buffer.length) break;
      fields.push({
        field: fieldNumber,
        wire: 5,
        varint: BigInt(buffer.readUInt32LE(position)),
        bytes: null,
      });
      position += 4;
      continue;
    }

    // Wire types 3/4 (deprecated groups) and 6/7 are not used here.
    break;
  }

  return fields;
}

function firstField(fields: readonly WireField[], number: number): WireField | undefined {
  return fields.find((entry) => entry.field === number);
}

function allFields(fields: readonly WireField[], number: number): WireField[] {
  return fields.filter((entry) => entry.field === number);
}

function bytesField(fields: readonly WireField[], number: number): Buffer | null {
  return firstField(fields, number)?.bytes ?? null;
}

/** Converts a varint to a JS number when it is a non-negative safe integer. */
function varintToNumber(value: bigint | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

function numberField(fields: readonly WireField[], number: number): number | null {
  return varintToNumber(firstField(fields, number)?.varint);
}

function positiveField(fields: readonly WireField[], number: number): number | null {
  const value = numberField(fields, number);
  return value !== null && value > 0 ? value : null;
}

function stringField(fields: readonly WireField[], number: number): string | null {
  const bytes = bytesField(fields, number);
  if (bytes === null || bytes.length === 0) return null;
  const text = bytes.toString("utf8").trim();
  return text.length > 0 ? text : null;
}

function sanitizeModel(value: string | null): string | null {
  if (value === null) return null;
  const clean = sanitizeTitle(value, 100);
  return clean.length > 0 ? clean : null;
}

/** Buffers coming out of `node:sqlite` may be `Uint8Array` or `Buffer`. */
function toBuffer(value: unknown): Buffer | null {
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string") return Buffer.from(value, "utf8");
  return null;
}

/* -------------------------------------------------------------------------- */
/* Extraction                                                                 */
/* -------------------------------------------------------------------------- */

function decodeUsage(chatFields: readonly WireField[]): DbUsage | null {
  const usageBlock = bytesField(chatFields, 4);
  if (usageBlock === null) return null;

  const usageFields = decodeWireFields(usageBlock);
  const inputTokens = numberField(usageFields, 2);
  const outputTokens = numberField(usageFields, 3);
  const cacheReadTokens = numberField(usageFields, 5);

  if (inputTokens === null && cacheReadTokens === null && outputTokens === null) {
    return null;
  }
  return { inputTokens, cacheReadTokens, outputTokens };
}

function decodeGroups(chatFields: readonly WireField[]): DbTokenGroup[] {
  const chatStart = bytesField(chatFields, 9);
  if (chatStart === null) return [];

  const contextWindow = bytesField(decodeWireFields(chatStart), 10);
  if (contextWindow === null) return [];

  const breakdown = bytesField(decodeWireFields(contextWindow), 3);
  if (breakdown === null) return [];

  const groups: DbTokenGroup[] = [];
  for (const entry of allFields(decodeWireFields(breakdown), 1)) {
    if (entry.bytes === null) continue;
    const groupFields = decodeWireFields(entry.bytes);

    const type = numberField(groupFields, 2) ?? 0;
    const tokens = numberField(groupFields, 4) ?? 0;
    const children: DbTokenGroupChild[] = [];

    for (const childEntry of allFields(groupFields, 5)) {
      if (childEntry.bytes === null) continue;
      const childFields = decodeWireFields(childEntry.bytes);
      const name = stringField(childFields, 1);
      const childTokens = numberField(childFields, 3);
      if (name === null || childTokens === null) continue;
      children.push({ name, tokens: childTokens });
    }

    if (type === 0 && tokens === 0 && children.length === 0) continue;
    groups.push({ type, tokens, children });
  }

  return groups;
}

/**
 * Pure decoder for the two protobuf blobs.
 *
 * Exported so the database path can be tested on runtimes without
 * `node:sqlite`, and so `db_reader` stays decoupled from process concerns.
 */
export function decodeConversationMetadata(
  genMetadata: Buffer,
  executorMetadata: Buffer | null,
): Omit<DbConversationSnapshot, "stat"> | null {
  const genFields = decodeWireFields(genMetadata);

  const plannerConfig = bytesField(genFields, 3);
  let model = plannerConfig
    ? sanitizeModel(stringField(decodeWireFields(plannerConfig), 28))
    : null;

  const chatBlock = bytesField(genFields, 1);
  const chatFields = chatBlock === null ? [] : decodeWireFields(chatBlock);

  if (model === null && chatFields.length > 0) {
    model =
      sanitizeModel(stringField(chatFields, 19)) ??
      sanitizeModel(stringField(chatFields, 21));
  }

  let requestBudgetTokens: number | null = null;
  const chatStartBlock = bytesField(chatFields, 9);
  if (chatStartBlock !== null) {
    const contextWindowBlock = bytesField(decodeWireFields(chatStartBlock), 10);
    if (contextWindowBlock !== null) {
      requestBudgetTokens = positiveField(decodeWireFields(contextWindowBlock), 4);
    }
  }

  const groups = decodeGroups(chatFields);
  const usage = decodeUsage(chatFields);

  let checkpointerLimitTokens: number | null = null;
  if (executorMetadata !== null) {
    const executorFields = decodeWireFields(executorMetadata);
    const executorBlock = bytesField(executorFields, 10);
    if (executorBlock !== null) {
      const nested = bytesField(decodeWireFields(executorBlock), 2);
      if (nested !== null) {
        checkpointerLimitTokens = positiveField(decodeWireFields(nested), 5);
      }
    }
  }

  if (
    model === null &&
    requestBudgetTokens === null &&
    checkpointerLimitTokens === null &&
    groups.length === 0 &&
    usage === null
  ) {
    return null;
  }

  return {
    model,
    requestBudgetTokens,
    checkpointerLimitTokens,
    groups,
    usage,
  };
}

/* -------------------------------------------------------------------------- */
/* SQLite access                                                              */
/* -------------------------------------------------------------------------- */

type SqliteStatementLike = {
  get: (...params: unknown[]) => unknown;
  /** Optional so minimal test stubs that only implement `get` still fit. */
  all?: (...params: unknown[]) => unknown[];
};

type SqliteDatabaseLike = {
  prepare: (sql: string) => SqliteStatementLike;
  close: () => void;
};

/** Structural subset of `node:sqlite` used by this module. */
export type SqliteModuleLike = {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean },
  ) => SqliteDatabaseLike;
};

export type DbReaderOptions = {
  /** Skip `node:sqlite` entirely (fallback path tests). */
  disableSqlite?: boolean;
  /** Replace the dynamic import (tests / unusual runtimes). */
  loadSqlite?: () => Promise<SqliteModuleLike | null>;
};

let defaultLoader: (() => Promise<SqliteModuleLike | null>) | null = null;

async function loadNodeSqlite(): Promise<SqliteModuleLike | null> {
  if (defaultLoader === null) {
    // A non-literal specifier keeps TypeScript and esbuild from resolving the
    // module at build time: it only exists on Node >= 22.5.
    defaultLoader = async () => {
      const specifier = "node:sqlite";
      try {
        const module = (await import(specifier)) as unknown as SqliteModuleLike;
        return typeof module?.DatabaseSync === "function" ? module : null;
      } catch {
        return null;
      }
    };
  }
  return defaultLoader();
}

type CacheEntry = {
  key: string;
  status: "ok" | "empty";
  snapshot: DbConversationSnapshot | null;
};

const MAX_CACHE_ENTRIES = 64;
const snapshotCache = new Map<string, CacheEntry>();

/** Clears the per-database cache (tests, or after an explicit refresh). */
export function clearDbCache(): void {
  snapshotCache.clear();
}

function statFile(file: string): Stats | null {
  try {
    const stats = statSync(file);
    return stats.isFile() ? stats : null;
  } catch {
    return null;
  }
}

/** Stats for `<id>.db` plus `<id>.db-wal`; `null` when the database is absent. */
export function statConversationDb(dbPath: string): DbStat | null {
  const db = statFile(dbPath);
  if (db === null) return null;
  const wal = statFile(`${dbPath}-wal`);
  return {
    mtimeMs: db.mtimeMs,
    size: db.size,
    walMtimeMs: wal?.mtimeMs ?? null,
    walSize: wal?.size ?? null,
  };
}

function statCacheKey(stat: DbStat): string {
  return [
    Math.trunc(stat.mtimeMs),
    stat.size,
    stat.walMtimeMs === null ? "-" : Math.trunc(stat.walMtimeMs),
    stat.walSize ?? "-",
  ].join(":");
}

function cloneSnapshot(snapshot: DbConversationSnapshot | null): DbConversationSnapshot | null {
  if (snapshot === null) return null;
  return {
    model: snapshot.model,
    requestBudgetTokens: snapshot.requestBudgetTokens,
    checkpointerLimitTokens: snapshot.checkpointerLimitTokens,
    groups: snapshot.groups.map((group) => ({
      type: group.type,
      tokens: group.tokens,
      children: group.children.map((child) => ({ ...child })),
    })),
    usage: snapshot.usage === null ? null : { ...snapshot.usage },
    stat: { ...snapshot.stat },
  };
}

type RowLike = { data?: unknown };

/**
 * Reads one row from an optional table.
 *
 * A missing table is a normal state for a fresh database and resolves to
 * `null`; any other SQLite failure (locked/busy/corrupt/not-a-database) is
 * rethrown so the caller can report a transient `read_failed` instead of
 * caching an empty result.
 */
function readLatestBlob(
  database: SqliteDatabaseLike,
  table: string,
): Buffer | null {
  try {
    const statement = database.prepare(
      `SELECT data FROM ${table} ORDER BY rowid DESC LIMIT 1`,
    );
    const row = statement.get() as RowLike | undefined;
    return row === undefined ? null : toBuffer(row.data);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return null;
    throw error;
  }
}

function readFromDatabase(
  sqlite: SqliteModuleLike,
  dbPath: string,
  stat: DbStat,
): DbReadResult {
  let database: SqliteDatabaseLike | null = null;
  try {
    database = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const genMetadata = readLatestBlob(database, "gen_metadata");
    const executorMetadata = readLatestBlob(database, "executor_metadata");

    if (genMetadata === null && executorMetadata === null) {
      return { status: "empty", snapshot: null, stat };
    }

    const decoded = decodeConversationMetadata(
      genMetadata ?? Buffer.alloc(0),
      executorMetadata,
    );
    if (decoded === null) {
      return { status: "empty", snapshot: null, stat };
    }

    return { status: "ok", snapshot: { ...decoded, stat }, stat };
  } catch {
    return { status: "read_failed", snapshot: null, stat };
  } finally {
    try {
      database?.close();
    } catch {
      // Closing a half-open database is best-effort.
    }
  }
}

/**
 * Reads the optional database for one conversation and keeps the real file
 * stat in every result (including failures).
 *
 * Never throws: every failure mode resolves to a status. Transient failures
 * (`read_failed`) are never cached, so a retry can succeed.
 */
export async function readConversationDbDetailed(
  dbPath: string,
  options: DbReaderOptions = {},
): Promise<DbReadResult> {
  const stat = statConversationDb(dbPath);
  if (stat === null) return { status: "absent", snapshot: null, stat: null };

  // Custom loaders (and the disabled path) bypass the cache: their behaviour
  // must not be masked by a cached result produced by a different option set.
  const useCache =
    options.disableSqlite !== true && options.loadSqlite === undefined;

  const key = statCacheKey(stat);
  if (useCache) {
    const cached = snapshotCache.get(dbPath);
    if (cached && cached.key === key) {
      return { status: cached.status, snapshot: cloneSnapshot(cached.snapshot), stat };
    }
  }

  const sqlite =
    options.disableSqlite === true
      ? null
      : await loadSqliteSafe(options.loadSqlite ?? loadNodeSqlite);

  // Without SQLite the file may still be perfectly valid: report its stat.
  if (sqlite === null) {
    return { status: "sqlite_unavailable", snapshot: null, stat };
  }

  const result = readFromDatabase(sqlite, dbPath, stat);

  // A transient read failure must never be cached: drop any stale entry so the
  // next refresh performs a real attempt.
  if (result.status === "read_failed") {
    snapshotCache.delete(dbPath);
    return { status: "read_failed", snapshot: null, stat };
  }

  if (useCache && (result.status === "ok" || result.status === "empty")) {
    if (snapshotCache.size >= MAX_CACHE_ENTRIES && !snapshotCache.has(dbPath)) {
      const oldest = snapshotCache.keys().next().value;
      if (typeof oldest === "string") snapshotCache.delete(oldest);
    }
    snapshotCache.set(dbPath, {
      key,
      status: result.status,
      snapshot: result.snapshot,
    });
  }

  return {
    status: result.status,
    snapshot: cloneSnapshot(result.snapshot),
    stat,
  };
}

/**
 * Reads the optional database for one conversation.
 *
 * Never throws: every failure mode resolves to `null`, which tells the caller
 * to fall back to `transcript.jsonl`.
 */
export async function readConversationDb(
  dbPath: string,
  options: DbReaderOptions = {},
): Promise<DbConversationSnapshot | null> {
  return (await readConversationDbDetailed(dbPath, options)).snapshot;
}

/* -------------------------------------------------------------------------- */
/* Diagnostic inspection                                                      */
/* -------------------------------------------------------------------------- */

/** Cheap, read-only facts about one conversation database. */
export type DbInspection = {
  sqliteAvailable: boolean;
  dbPresent: boolean;
  walPresent: boolean;
  tables: string[];
};

/** Runs a loader, treating a rejected promise as "unavailable". */
async function loadSqliteSafe(
  loader: () => Promise<SqliteModuleLike | null>,
): Promise<SqliteModuleLike | null> {
  try {
    return await loader();
  } catch {
    return null;
  }
}

type TableNameRow = { name?: unknown };

/** Table names from `sqlite_master`; `[]` when unavailable or unsupported. */
function readTableNames(database: SqliteDatabaseLike): string[] {
  try {
    const statement = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    );
    if (typeof statement.all !== "function") return [];
    const rows = statement.all();
    if (!Array.isArray(rows)) return [];
    const tables: string[] = [];
    for (const row of rows) {
      if (row === null || typeof row !== "object") continue;
      const name = (row as TableNameRow).name;
      if (typeof name === "string") tables.push(name);
    }
    return tables;
  } catch {
    return [];
  }
}

/**
 * Inspects one conversation database for the diagnostic dump.
 *
 * Strictly read-only and never throws: a missing file, a locked database, a
 * stub without `.all()`, or absent `node:sqlite` all degrade to safe values.
 */
export async function inspectConversationDb(
  dbPath: string | null,
  options: DbReaderOptions = {},
): Promise<DbInspection> {
  let sqliteAvailable = false;
  let dbPresent = false;
  let walPresent = false;
  const tables: string[] = [];

  try {
    const sqlite =
      options.disableSqlite === true
        ? null
        : await loadSqliteSafe(options.loadSqlite ?? loadNodeSqlite);
    sqliteAvailable = sqlite !== null;

    const path = typeof dbPath === "string" ? dbPath.trim() : "";
    if (path.length > 0) {
      const stat = statConversationDb(path);
      dbPresent = stat !== null;
      walPresent =
        stat !== null && stat.walMtimeMs !== null && stat.walSize !== null;
    }

    if (sqlite !== null && dbPresent) {
      let database: SqliteDatabaseLike | null = null;
      try {
        database = new sqlite.DatabaseSync(path, { readOnly: true });
        tables.push(...readTableNames(database));
      } catch {
        // Locked, corrupt, or incompatible SQLite build.
      } finally {
        try {
          database?.close();
        } catch {
          // Closing a half-open database is best-effort.
        }
      }
    }
  } catch {
    // Never throw: keep whatever safe values were gathered so far.
  }

  return { sqliteAvailable, dbPresent, walPresent, tables };
}
