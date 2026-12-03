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
import {
  budgetBytesFor,
  createCacheBudget,
  estimateEntryBytes,
  readCacheBudget,
  type CacheBudget,
  type CacheBudgetSource,
  type CacheBudgetStats,
} from "./cache_budget.ts";
import { sanitizeTitle } from "../shared/redact.ts";
import {
  checkSchema,
  KNOWN_GROUP_TYPES,
  type DbSchemaReport,
} from "./schema.ts";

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
  /** Where {@link model} came from; `null` when the database did not name one. */
  modelSource?: DbModelSource | null;
  /** `chat_start.context_window_metadata` field 4. */
  requestBudgetTokens: number | null;
  /** `chat_start.context_window_metadata` field 1 (`usageLimit.used`). */
  contextUsedTokens?: number | null;
  /** `executor_metadata → field 10 → field 2 → field 5`. */
  checkpointerLimitTokens: number | null;
  groups: DbTokenGroup[];
  usage: DbUsage | null;
  stat: DbStat;
  /** Drift-guard verdict for the database this snapshot came from. */
  schema?: DbSchemaReport;
};

/** Which protobuf field supplied the model name. */
export type DbModelSource =
  | "db_response"
  | "db_planner"
  | "db_display";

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
  /** Drift-guard report, when the database could be introspected. */
  schema?: DbSchemaReport | null;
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

/** Result of a checked protobuf walk. */
export type WireDecodeResult = {
  fields: WireField[];
  /**
   * `true` when the walker consumed the whole buffer without hitting a
   * malformed tag, an out-of-range length or the field limit. A `false` value
   * is a drift signal: the field numbers after that point cannot be trusted.
   */
  ok: boolean;
};

function walkWireFields(buffer: Buffer, limit: number): WireDecodeResult {
  const fields: WireField[] = [];
  let position = 0;
  let ok = true;

  while (position < buffer.length && fields.length < limit) {
    const tag = readVarint(buffer, position);
    if (tag === null) {
      ok = false;
      break;
    }
    position = tag.pos;

    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (fieldNumber <= 0 || fieldNumber > 536_870_911) {
      ok = false;
      break;
    }

    if (wireType === 0) {
      const value = readVarint(buffer, position);
      if (value === null) {
        ok = false;
        break;
      }
      position = value.pos;
      fields.push({ field: fieldNumber, wire: 0, varint: value.value, bytes: null });
      continue;
    }

    if (wireType === 1) {
      if (position + 8 > buffer.length) {
        ok = false;
        break;
      }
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
      if (length === null) {
        ok = false;
        break;
      }
      position = length.pos;
      if (length.value > BigInt(buffer.length - position)) {
        ok = false;
        break;
      }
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
      if (position + 4 > buffer.length) {
        ok = false;
        break;
      }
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
    ok = false;
    break;
  }

  // Hitting the field limit with bytes left is also an incomplete decode.
  if (fields.length >= limit && position < buffer.length) ok = false;

  return { fields, ok };
}

/**
 * Walks one protobuf message and returns its top-level fields.
 *
 * Stops at the first malformed tag instead of throwing, so a schema change
 * degrades to "fields decoded so far" rather than failing the whole refresh.
 */
export function decodeWireFields(buffer: Buffer, limit = 20_000): WireField[] {
  return walkWireFields(buffer, limit).fields;
}

/**
 * Checked variant of {@link decodeWireFields}: also reports whether the walk
 * reached the end of the buffer (drift guard, F-0.5.0.3).
 */
export function decodeWireFieldsChecked(
  buffer: Buffer,
  limit = 20_000,
): WireDecodeResult {
  return walkWireFields(buffer, limit);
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

  const chatBlock = bytesField(genFields, 1);
  const chatFields = chatBlock === null ? [] : decodeWireFields(chatBlock);

  // Priority: response model (f19) → planner config model (f3.f28) → display
  // name (f21). The response model is what actually answered the request, so
  // it wins over the display label (F-0.5.0.4).
  let model: string | null = sanitizeModel(stringField(chatFields, 19));
  let modelSource: DbModelSource | null =
    model === null ? null : "db_response";

  if (model === null) {
    const plannerConfig = bytesField(genFields, 3);
    model = plannerConfig
      ? sanitizeModel(stringField(decodeWireFields(plannerConfig), 28))
      : null;
    if (model !== null) modelSource = "db_planner";
  }

  if (model === null) {
    model = sanitizeModel(stringField(chatFields, 21));
    if (model !== null) modelSource = "db_display";
  }

  let requestBudgetTokens: number | null = null;
  let contextUsedTokens: number | null = null;
  const chatStartBlock = bytesField(chatFields, 9);
  if (chatStartBlock !== null) {
    const contextWindowBlock = bytesField(decodeWireFields(chatStartBlock), 10);
    if (contextWindowBlock !== null) {
      const contextFields = decodeWireFields(contextWindowBlock);
      // `f9.f10.1` is the used part of the window; `f9.f10.4` its limit.
      contextUsedTokens = positiveField(contextFields, 1);
      requestBudgetTokens = positiveField(contextFields, 4);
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
    contextUsedTokens === null &&
    checkpointerLimitTokens === null &&
    groups.length === 0 &&
    usage === null
  ) {
    return null;
  }

  return {
    model,
    modelSource,
    requestBudgetTokens,
    contextUsedTokens,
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
  schema: DbSchemaReport | null;
};

const MAX_CACHE_ENTRIES = 64;
const snapshotCache = new Map<string, CacheEntry>();

/** Process-wide budget settings, read once so every cache shares one total. */
const cacheBudgetSettings = readCacheBudget();
let snapshotBudget: CacheBudget = createCacheBudget(
  budgetBytesFor("snapshots", cacheBudgetSettings.totalBytes),
);

/** Clears the per-database cache (tests, or after an explicit refresh). */
export function clearDbCache(): void {
  for (const key of snapshotCache.keys()) snapshotBudget.release(key, "clear");
  for (const key of rowsCache.keys()) rowsBudget.release(key, "clear");
  snapshotCache.clear();
  rowsCache.clear();
}

/** Where the total cache budget came from (`default`, `env` or `invalid`). */
export function cacheBudgetSource(): CacheBudgetSource {
  return cacheBudgetSettings.source;
}

/** Byte/entry accounting of both database caches (tests and `perf --open`). */
export function getDbCacheStats(): {
  snapshots: CacheBudgetStats;
  rows: CacheBudgetStats;
} {
  return { snapshots: snapshotBudget.stats(), rows: rowsBudget.stats() };
}

/**
 * Replaces both budgets for a test. `maxBytes` is the total footprint; each
 * cache still receives its normal share, so a tiny total exercises the skip
 * and eviction paths without inventing a second sizing model.
 */
export function setDbCacheBudgetForTests(maxBytes: number): void {
  clearDbCache();
  snapshotBudget = createCacheBudget(budgetBytesFor("snapshots", maxBytes));
  rowsBudget = createCacheBudget(budgetBytesFor("rows", maxBytes));
}

/**
 * Touches one Map-backed LRU key and evicts the oldest entries until both the
 * entry count and the byte budget fit.
 *
 * The v0.5.0 caches were FIFO: a hot database could be evicted by a stream of
 * cold ones. The corpus opens every database in turn, so recency is the right
 * eviction order.
 */
function touchCacheLru<K extends string, V>(
  cache: Map<K, V>,
  key: K,
  maxSize: number,
  budget: CacheBudget,
): void {
  if (!cache.has(key)) return;
  const value = cache.get(key) as V;
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxSize || budget.bytes > budget.maxBytes) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
    budget.release(oldest, "evict");
  }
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
    modelSource: snapshot.modelSource ?? null,
    requestBudgetTokens: snapshot.requestBudgetTokens,
    contextUsedTokens: snapshot.contextUsedTokens ?? null,
    checkpointerLimitTokens: snapshot.checkpointerLimitTokens,
    groups: snapshot.groups.map((group) => ({
      type: group.type,
      tokens: group.tokens,
      children: group.children.map((child) => ({ ...child })),
    })),
    usage: snapshot.usage === null ? null : { ...snapshot.usage },
    stat: { ...snapshot.stat },
    ...(snapshot.schema === undefined
      ? {}
      : {
          schema: {
            ...snapshot.schema,
            tables: [...snapshot.schema.tables],
            missingTables: [...snapshot.schema.missingTables],
            missingFields: [...snapshot.schema.missingFields],
            unknownGroupTypes: [...snapshot.schema.unknownGroupTypes],
            unknownStepTypes: [...snapshot.schema.unknownStepTypes],
          },
        }),
  };
}

/**
 * Builds the drift-guard report for one decoded generation database.
 *
 * `wireOk` comes from the checked walk of the newest `gen_metadata` blob, and
 * the unknown group types come from the decoded groups themselves (they live
 * inside the blob, so SQL introspection cannot see them).
 */
function buildSchemaReport(
  database: SqliteDatabaseLike,
  genMetadata: Buffer | null,
  groups: readonly DbTokenGroup[],
): DbSchemaReport {
  const base = checkSchema(database);
  const wireOk =
    genMetadata === null ? true : decodeWireFieldsChecked(genMetadata).ok;
  const unknownGroupTypes = [
    ...new Set(
      groups
        .map((group) => group.type)
        .filter(
          (type) => type !== 0 && !KNOWN_GROUP_TYPES.includes(type),
        ),
    ),
  ].sort((left, right) => left - right);

  return { ...base.report, wireOk, unknownGroupTypes };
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
      return {
        status: "empty",
        snapshot: null,
        stat,
        schema: buildSchemaReport(database, genMetadata, []),
      };
    }

    const decoded = decodeConversationMetadata(
      genMetadata ?? Buffer.alloc(0),
      executorMetadata,
    );
    const schema = buildSchemaReport(database, genMetadata, decoded?.groups ?? []);
    if (decoded === null) {
      return { status: "empty", snapshot: null, stat, schema };
    }

    return { status: "ok", snapshot: { ...decoded, stat, schema }, stat, schema };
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
      snapshotBudget.hit();
      touchCacheLru(snapshotCache, dbPath, MAX_CACHE_ENTRIES, snapshotBudget);
      return {
        status: cached.status,
        snapshot: cloneSnapshot(cached.snapshot),
        stat,
        schema: cached.schema,
      };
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
  if (useCache) snapshotBudget.miss();

  // A transient read failure must never be cached: drop any stale entry so the
  // next refresh performs a real attempt.
  if (result.status === "read_failed") {
    snapshotCache.delete(dbPath);
    snapshotBudget.release(dbPath, "delete");
    return { status: "read_failed", snapshot: null, stat };
  }

  if (useCache && (result.status === "ok" || result.status === "empty")) {
    const entry: CacheEntry = {
      key,
      status: result.status,
      snapshot: result.snapshot,
      schema: result.schema ?? null,
    };
    if (snapshotBudget.charge(dbPath, estimateEntryBytes(entry))) {
      snapshotCache.set(dbPath, entry);
    } else {
      snapshotCache.delete(dbPath);
      snapshotBudget.release(dbPath, "delete");
    }
    touchCacheLru(snapshotCache, dbPath, MAX_CACHE_ENTRIES, snapshotBudget);
  }

  return {
    status: result.status,
    snapshot: cloneSnapshot(result.snapshot),
    stat,
    schema: result.schema ?? null,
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
/* All rows (ordinal pairs, latency)                                          */
/* -------------------------------------------------------------------------- */

/**
 * Every `gen_metadata` blob and every `steps.step_type = 15` metadata blob of
 * one conversation, in `rowid` order.
 *
 * Ordinal pairing (F-0.5.0.3) deliberately reads rows in insertion order
 * instead of joining on `idx`: the corpus does not guarantee an index column
 * that is safe to join on, so the position is the only evidence available.
 */
export type DbConversationRows = {
  /** `gen_metadata.data`, oldest first. */
  genMetadata: Buffer[];
  /** `steps.metadata` where `step_type = 15`, oldest first. */
  stepMetadata: Buffer[];
  /** `steps.metadata` where `step_type = 132` (tool steps), oldest first. */
  toolMetadata: Buffer[];
  schema: DbSchemaReport;
};

/** Outcome of one full-row read attempt. */
export type DbRowsResult = {
  status: DbReadStatus;
  rows: DbConversationRows | null;
  stat: DbStat | null;
};

type RowsCacheEntry = {
  key: string;
  status: DbReadStatus;
  rows: DbConversationRows;
};
const MAX_ROWS_CACHE_ENTRIES = 8;
const rowsCache = new Map<string, RowsCacheEntry>();
let rowsBudget: CacheBudget = createCacheBudget(
  budgetBytesFor("rows", cacheBudgetSettings.totalBytes),
);

function readAllBlobs(
  database: SqliteDatabaseLike,
  sql: string,
): { blobs: Buffer[]; tableOk: boolean } {
  let statement: SqliteStatementLike;
  try {
    statement = database.prepare(sql);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return { blobs: [], tableOk: false };
    throw error;
  }
  if (typeof statement.all !== "function") return { blobs: [], tableOk: false };

  const rows = statement.all();
  if (!Array.isArray(rows)) return { blobs: [], tableOk: false };

  const blobs: Buffer[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const buffer = toBuffer((row as RowLike).data);
    if (buffer !== null) blobs.push(buffer);
  }
  return { blobs, tableOk: true };
}

function readRowsFromDatabase(
  sqlite: SqliteModuleLike,
  dbPath: string,
  stat: DbStat,
): DbRowsResult {
  let database: SqliteDatabaseLike | null = null;
  try {
    database = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const gen = readAllBlobs(
      database,
      "SELECT data FROM gen_metadata ORDER BY rowid",
    );
    const steps = readAllBlobs(
      database,
      "SELECT metadata AS data FROM steps WHERE step_type = 15 ORDER BY rowid",
    );
    // Tool durations live on `type 132` steps; `type 15` writes f7 === f8.
    const tools = readAllBlobs(
      database,
      "SELECT metadata AS data FROM steps WHERE step_type = 132 ORDER BY rowid",
    );

    // A single malformed blob shifts every later pair, so one failed walk
    // marks the whole read as "wire changed" and exact numbers are withheld.
    let wireOk = true;
    for (const blob of gen.blobs) {
      if (!decodeWireFieldsChecked(blob).ok) {
        wireOk = false;
        break;
      }
    }

    const base = checkSchema(database, { wireOk });
    const schema: DbSchemaReport = { ...base.report };
    const rows: DbConversationRows = {
      genMetadata: gen.blobs,
      stepMetadata: steps.blobs,
      toolMetadata: tools.blobs,
      schema,
    };
    const empty =
      gen.blobs.length === 0 && steps.blobs.length === 0 && tools.blobs.length === 0;
    return { status: empty ? "empty" : "ok", rows, stat };
  } catch {
    return { status: "read_failed", rows: null, stat };
  } finally {
    try {
      database?.close();
    } catch {
      // Closing a half-open database is best-effort.
    }
  }
}

/**
 * Reads every pairing-relevant row of one conversation database.
 *
 * Never throws. The result is cached per `(dbMtime, dbSize, walMtime, walSize)`
 * and keyed separately from the latest-row snapshot, so the ordinary snapshot
 * path does not pay for a full scan. Transient failures are never cached.
 */
export async function readConversationRows(
  dbPath: string,
  options: DbReaderOptions = {},
): Promise<DbRowsResult> {
  const stat = statConversationDb(dbPath);
  if (stat === null) return { status: "absent", rows: null, stat: null };

  const useCache =
    options.disableSqlite !== true && options.loadSqlite === undefined;
  const key = statCacheKey(stat);
  if (useCache) {
    const cached = rowsCache.get(dbPath);
    if (cached && cached.key === key) {
      rowsBudget.hit();
      touchCacheLru(rowsCache, dbPath, MAX_ROWS_CACHE_ENTRIES, rowsBudget);
      return { status: cached.status, rows: cached.rows, stat };
    }
  }

  const sqlite =
    options.disableSqlite === true
      ? null
      : await loadSqliteSafe(options.loadSqlite ?? loadNodeSqlite);
  if (sqlite === null) {
    return { status: "sqlite_unavailable", rows: null, stat };
  }

  const result = readRowsFromDatabase(sqlite, dbPath, stat);
  if (useCache) rowsBudget.miss();
  if (result.status === "read_failed") {
    rowsCache.delete(dbPath);
    rowsBudget.release(dbPath, "delete");
    return result;
  }

  if (useCache && result.rows !== null) {
    const entry: RowsCacheEntry = { key, status: result.status, rows: result.rows };
    if (rowsBudget.charge(dbPath, estimateEntryBytes(entry))) {
      rowsCache.set(dbPath, entry);
    } else {
      rowsCache.delete(dbPath);
      rowsBudget.release(dbPath, "delete");
    }
    touchCacheLru(rowsCache, dbPath, MAX_ROWS_CACHE_ENTRIES, rowsBudget);
  }

  return result;
}

/* -------------------------------------------------------------------------- */
/* Corpus entry (one open per database)                                       */
/* -------------------------------------------------------------------------- */

/** Row counts stored in the corpus index entry. */
export type CorpusDbCounts = {
  gen: number;
  steps: number;
  type15: number;
  type32: number;
};

/** One database as the corpus scan needs it: latest decode + counts. */
export type CorpusDbEntry = {
  status: DbReadStatus;
  snapshot: DbConversationSnapshot | null;
  counts: CorpusDbCounts | null;
  stat: DbStat | null;
  schema: DbSchemaReport | null;
};

const COUNT_SQL: ReadonlyArray<[keyof CorpusDbCounts, string]> = [
  ["gen", "SELECT COUNT(*) AS n FROM gen_metadata"],
  ["steps", "SELECT COUNT(*) AS n FROM steps"],
  ["type15", "SELECT COUNT(*) AS n FROM steps WHERE step_type = 15"],
  ["type32", "SELECT COUNT(*) AS n FROM steps WHERE step_type = 132"],
];

function readCount(database: SqliteDatabaseLike, sql: string): number {
  try {
    const row = database.prepare(sql).get() as { n?: unknown } | undefined;
    const value = row?.n;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return Math.floor(value);
    }
    if (typeof value === "bigint") return Number(value);
    return 0;
  } catch {
    return 0;
  }
}

function readCorpusFromDatabase(
  sqlite: SqliteModuleLike,
  dbPath: string,
  stat: DbStat,
): CorpusDbEntry {
  let database: SqliteDatabaseLike | null = null;
  try {
    database = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const genMetadata = readLatestBlob(database, "gen_metadata");
    const executorMetadata = readLatestBlob(database, "executor_metadata");

    const counts: CorpusDbCounts = {
      gen: readCount(database, COUNT_SQL[0][1]),
      steps: readCount(database, COUNT_SQL[1][1]),
      type15: readCount(database, COUNT_SQL[2][1]),
      type32: readCount(database, COUNT_SQL[3][1]),
    };

    if (genMetadata === null && executorMetadata === null) {
      return {
        status: "empty",
        snapshot: null,
        counts,
        stat,
        schema: buildSchemaReport(database, genMetadata, []),
      };
    }

    const decoded = decodeConversationMetadata(
      genMetadata ?? Buffer.alloc(0),
      executorMetadata,
    );
    const schema = buildSchemaReport(database, genMetadata, decoded?.groups ?? []);
    if (decoded === null) {
      return { status: "empty", snapshot: null, counts, stat, schema };
    }
    return {
      status: "ok",
      snapshot: { ...decoded, stat, schema },
      counts,
      stat,
      schema,
    };
  } catch {
    return { status: "read_failed", snapshot: null, counts: null, stat, schema: null };
  } finally {
    try {
      database?.close();
    } catch {
      // Closing a half-open database is best-effort.
    }
  }
}

/**
 * Reads one conversation database for the corpus scan.
 *
 * A single connection per database returns both the latest decode and the four
 * row counts the index stores, so a cold corpus pass opens every file once.
 * Never throws; transient failures are never cached (this function has no
 * cache of its own).
 */
export async function readCorpusDbEntry(
  dbPath: string,
  options: DbReaderOptions = {},
): Promise<CorpusDbEntry> {
  const stat = statConversationDb(dbPath);
  if (stat === null) {
    return { status: "absent", snapshot: null, counts: null, stat: null, schema: null };
  }

  const sqlite =
    options.disableSqlite === true
      ? null
      : await loadSqliteSafe(options.loadSqlite ?? loadNodeSqlite);
  if (sqlite === null) {
    return {
      status: "sqlite_unavailable",
      snapshot: null,
      counts: null,
      stat,
      schema: null,
    };
  }

  return readCorpusFromDatabase(sqlite, dbPath, stat);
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
