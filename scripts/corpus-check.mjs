#!/usr/bin/env node
/**
 * Offline corpus check for Context Tally.
 *
 * One script for every corpus mode (`regression`, and later `quality`,
 * `acceptance`, `perf`, `dedupe`) so the repository never grows a family of
 * `corpus-*.mjs` files. v0.5.0 ships the `regression` mode.
 *
 * The corpus is live, so absolute numbers drift. A regression run therefore
 * compares against a **snapshot** that pins the conversation list
 * (`id + mtimeMs + size`) together with the metric values measured on it.
 *
 * Usage:
 *   node scripts/corpus-check.mjs --mode regression --root <antigravity> \
 *     [--expect <snapshot.json>] [--write-snapshot <snapshot.json>] [--json <out.json>]
 *   node scripts/corpus-check.mjs --mode perf --root <antigravity> [--json <out.json>]
 *
 * `perf` measures the cold decode pass and the warm stat-only pass on the same
 * corpus and reports `dbCount / apparentBytes / coldMs / warmMs / rssDelta /
 * decoded`. The 8 s / +48 MiB targets are project goals, not a gate.
 *
 * Exit codes: 0 = match (or snapshot/bench written), 1 = mismatch, 2 = corpus absent.
 *
 * Everything is strictly read-only: databases are opened with `readOnly: true`
 * and nothing is written except the explicitly requested JSON files.
 */

import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SNAPSHOT_VERSION = 1;

/* -------------------------------------------------------------------------- */
/* CLI                                                                        */
/* -------------------------------------------------------------------------- */

function parseArgs(argv) {
  const options = {
    mode: "regression",
    root: null,
    expect: null,
    writeSnapshot: null,
    json: null,
    open: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--mode") options.mode = argv[++index];
    else if (arg === "--root") options.root = argv[++index];
    else if (arg === "--expect") options.expect = argv[++index];
    else if (arg === "--write-snapshot") options.writeSnapshot = argv[++index];
    else if (arg === "--json") options.json = argv[++index];
    else if (arg === "--open") options.open = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: corpus-check.mjs --mode regression|perf|dedupe|quality [--open] --root <antigravity> [--expect f] [--write-snapshot f] [--json f]",
      );
      process.exit(0);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const antigravityRoot =
  options.root ?? path.join(os.homedir(), ".gemini", "antigravity");
const conversationsDir = path.join(antigravityRoot, "conversations");
const brainDir = path.join(antigravityRoot, "brain");
const annotationsDir = path.join(antigravityRoot, "annotations");
const summariesPath = path.join(antigravityRoot, "conversation_summaries.db");

/** Reports an absent root part with a machine-readable reason. */
function corpusAbsent(what) {
  console.log(
    JSON.stringify({ status: "not run", reason: `${what} is absent`, rootClassified: true }),
  );
  process.exit(2);
}

if (options.mode === "dedupe") {
  if (!existsSync(brainDir)) corpusAbsent("brain directory");
} else if (options.mode === "quality") {
  // Partial fixtures (no conversations/, no node:sqlite) are valid input: the
  // report degrades block by block instead of exiting.
  if (!existsSync(antigravityRoot)) corpusAbsent("corpus root");
} else if (!existsSync(conversationsDir)) {
  corpusAbsent("corpus directory");
}

/* -------------------------------------------------------------------------- */
/* Protobuf walker (same field numbers as the server)                          */
/* -------------------------------------------------------------------------- */

function readVarint(buffer, start) {
  let value = 0n;
  let shift = 0n;
  let position = start;
  for (let index = 0; index < 10; index += 1) {
    if (position >= buffer.length) return null;
    const byte = buffer[position];
    position += 1;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, pos: position };
    shift += 7n;
  }
  return null;
}

function walk(buffer, limit = 20_000) {
  const fields = [];
  let position = 0;
  let ok = true;
  while (position < buffer.length && fields.length < limit) {
    const tag = readVarint(buffer, position);
    if (tag === null) { ok = false; break; }
    position = tag.pos;
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (field <= 0) { ok = false; break; }
    if (wire === 0) {
      const value = readVarint(buffer, position);
      if (value === null) { ok = false; break; }
      position = value.pos;
      fields.push({ field, wire, num: value.value, bytes: null });
    } else if (wire === 1) {
      if (position + 8 > buffer.length) { ok = false; break; }
      fields.push({ field, wire, num: buffer.readBigUInt64LE(position), bytes: null });
      position += 8;
    } else if (wire === 2) {
      const length = readVarint(buffer, position);
      if (length === null) { ok = false; break; }
      position = length.pos;
      if (length.value > BigInt(buffer.length - position)) { ok = false; break; }
      const size = Number(length.value);
      fields.push({ field, wire, num: null, bytes: buffer.subarray(position, position + size) });
      position += size;
    } else if (wire === 5) {
      if (position + 4 > buffer.length) { ok = false; break; }
      fields.push({ field, wire, num: BigInt(buffer.readUInt32LE(position)), bytes: null });
      position += 4;
    } else { ok = false; break; }
  }
  if (fields.length >= limit && position < buffer.length) ok = false;
  return { fields, ok };
}

function first(fields, number) {
  return fields.find((entry) => entry.field === number);
}

function bytes(fields, number) {
  return first(fields, number)?.bytes ?? null;
}

function numberValue(field) {
  if (!field || field.num === null) return null;
  const value = Number(field.num);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Duration (`seconds`+`nanos`) or 100-ns Tick varint, in ms. */
function timeMs(field) {
  if (!field) return null;
  if (field.bytes !== null) {
    const inner = walk(field.bytes).fields;
    const seconds = numberValue(first(inner, 1));
    const nanos = numberValue(first(inner, 2));
    if (seconds === null && nanos === null) return null;
    return (seconds ?? 0) * 1000 + Math.floor((nanos ?? 0) / 1e6);
  }
  if (field.num !== null) return Number(field.num) / 10_000;
  return null;
}

function chatFields(genBlob) {
  const chat = bytes(walk(genBlob).fields, 1);
  return chat === null ? [] : walk(chat).fields;
}

function decodeGroups(genBlob) {
  const chat = chatFields(genBlob);
  const chatStart = bytes(chat, 9);
  if (chatStart === null) return [];
  const contextWindow = bytes(walk(chatStart).fields, 10);
  if (contextWindow === null) return [];
  const breakdown = bytes(walk(contextWindow).fields, 3);
  if (breakdown === null) return [];
  const groups = [];
  for (const entry of walk(breakdown).fields) {
    if (entry.field !== 1 || entry.bytes === null) continue;
    const groupFields = walk(entry.bytes).fields;
    const type = numberValue(first(groupFields, 2)) ?? 0;
    const tokens = numberValue(first(groupFields, 4)) ?? 0;
    if (type === 0 && tokens === 0) continue;
    groups.push({ type, tokens });
  }
  return groups;
}

/* -------------------------------------------------------------------------- */
/* SQLite                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Loads `node:sqlite` lazily. Node 20.19 does not ship the module and must be
 * able to run the modes that do not need it (`dedupe`, `perf --open`).
 */
let sqliteModule = null;
async function loadSqlite() {
  if (sqliteModule !== null) return sqliteModule;
  try {
    const specifier = "node:sqlite";
    sqliteModule = await import(specifier);
    return sqliteModule;
  } catch {
    return null;
  }
}

function open(file) {
  if (sqliteModule === null || typeof sqliteModule.DatabaseSync !== "function") {
    throw new Error("node:sqlite is unavailable");
  }
  return new sqliteModule.DatabaseSync(file, { readOnly: true });
}

function tableNames(database) {
  try {
    return database
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((row) => row.name);
  } catch {
    return [];
  }
}

function countRows(database, sql) {
  try {
    const row = database.prepare(sql).get();
    return row ? Number(Object.values(row)[0]) : 0;
  } catch {
    return 0;
  }
}

const KNOWN_GROUP_TYPES = new Set([1, 2, 3, 4, 5, 6, 7, 9]);

/* -------------------------------------------------------------------------- */
/* perf --open: server caches                                                 */
/* -------------------------------------------------------------------------- */

/** 95th percentile of a sample set; `null` for an empty set. */
function p95(samples) {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((left, right) => left - right);
  const index = Math.max(0, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[index];
}

/** Calls `globalThis.gc()` when the process was started with `--expose-gc`. */
function collectGarbage() {
  if (typeof globalThis.gc === "function") globalThis.gc();
}

/**
 * Measures the **server** caches, not the corpus index:
 *
 * 1. corpus index: two `buildCorpusOverview` passes (228 → 0 decodes);
 * 2. warm window: eight conversations that fit both LRUs; the second pass
 *    must not decode, and five repetitions give the per-open p95;
 * 3. stress: all databases with a deliberately tiny budget — the byte ceiling
 *    must hold on every step, evictions must happen, and `clear()` must return
 *    the accounting to zero.
 */
async function runPerfOpen() {
  let modules;
  try {
    modules = {
      corpus: await import("../src/server/corpus.ts"),
      db: await import("../src/server/db_reader.ts"),
      transcripts: await import("../src/server/transcript.ts"),
    };
  } catch (error) {
    console.log(
      JSON.stringify(
        {
          status: "not run",
          reason: "the --open mode needs the TypeScript loader",
          hint: "node --expose-gc --import tsx scripts/corpus-check.mjs --mode perf --open --root <antigravity>",
          detail: String(error?.message ?? error),
        },
        null,
        2,
      ),
    );
    process.exit(3);
  }

  const { corpus, db, transcripts } = modules;
  const packageVersion = JSON.parse(
    readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
  ).version;
  const geminiDir =
    path.basename(antigravityRoot) === "antigravity"
      ? path.dirname(antigravityRoot)
      : antigravityRoot;
  const dbFiles = readdirSync(conversationsDir)
    .filter((name) => name.endsWith(".db"))
    .sort()
    .map((name) => path.join(conversationsDir, name));
  const rssBefore = process.memoryUsage().rss;

  const corpusInput = {
    dataDir: null,
    geminiDir,
    conversationsDir,
    pluginVersion: packageVersion,
    nodeVersion: process.version,
    cacheIndex: "off",
    readDatabase: (dbPath) => db.readCorpusDbEntry(dbPath),
  };

  // 1. Corpus index: the second pass must be served entirely from the index.
  collectGarbage();
  const coldStarted = process.hrtime.bigint();
  const firstCorpus = await corpus.buildCorpusOverview(corpusInput);
  const coldMs = Number(process.hrtime.bigint() - coldStarted) / 1e6;
  const warmStarted = process.hrtime.bigint();
  const secondCorpus = await corpus.buildCorpusOverview(corpusInput);
  const warmMs = Number(process.hrtime.bigint() - warmStarted) / 1e6;

  // 2a. Database snapshots: the eight smallest conversations (they fit both
  // LRUs), two passes, five repetitions.
  collectGarbage();
  const warmFiles = [...dbFiles]
    .sort((left, right) => {
      try {
        return statSync(left).size - statSync(right).size;
      } catch {
        return 0;
      }
    })
    .slice(0, 8);
  const dbSamples = [];
  let dbDecodedWarm = 0;
  db.clearDbCache();
  for (let repetition = 0; repetition < 5; repetition += 1) {
    for (const file of warmFiles) await db.readConversationDbDetailed(file);
    for (const file of warmFiles) {
      const before = db.getDbCacheStats().snapshots.misses;
      const started = process.hrtime.bigint();
      await db.readConversationDbDetailed(file);
      dbSamples.push(Number(process.hrtime.bigint() - started) / 1e6);
      dbDecodedWarm += db.getDbCacheStats().snapshots.misses - before;
    }
  }
  const warmDbStats = db.getDbCacheStats().snapshots;

  // 2b. Row sets (`Buffer[]` snapshots): the same window on the row LRU.
  const rowsSamples = [];
  let rowsDecodedWarm = 0;
  for (let repetition = 0; repetition < 5; repetition += 1) {
    for (const file of warmFiles) await db.readConversationRows(file);
    for (const file of warmFiles) {
      const before = db.getDbCacheStats().rows.misses;
      const started = process.hrtime.bigint();
      await db.readConversationRows(file);
      rowsSamples.push(Number(process.hrtime.bigint() - started) / 1e6);
      rowsDecodedWarm += db.getDbCacheStats().rows.misses - before;
    }
  }
  const warmRowsStats = db.getDbCacheStats().rows;

  // 2b. Transcript analyses: the same idea on the transcript LRU.
  const transcriptFiles = dbFiles
    .map((file) =>
      path.join(
        brainDir,
        path.basename(file, ".db"),
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ),
    )
    .filter((file) => existsSync(file))
    .slice(0, 8);
  const transcriptCache = new transcripts.TranscriptCache();
  const transcriptSamples = [];
  let transcriptDecodedWarm = 0;
  for (let repetition = 0; repetition < 5; repetition += 1) {
    for (const file of transcriptFiles) transcriptCache.analyze(file);
    for (const file of transcriptFiles) {
      const before = transcriptCache.stats().entries.misses;
      const started = process.hrtime.bigint();
      transcriptCache.analyze(file);
      transcriptSamples.push(Number(process.hrtime.bigint() - started) / 1e6);
      transcriptDecodedWarm += transcriptCache.stats().entries.misses - before;
    }
  }

  // 3. Stress: a tiny budget must evict, hold the ceiling and clear cleanly.
  collectGarbage();
  const stressBudget = 256 * 1024;
  db.setDbCacheBudgetForTests(stressBudget);
  let maxObservedBytes = 0;
  let observedLimit = 0;
  for (const file of dbFiles) {
    await db.readConversationDbDetailed(file);
    const stats = db.getDbCacheStats().snapshots;
    maxObservedBytes = Math.max(maxObservedBytes, stats.bytes);
    observedLimit = stats.maxBytes;
    if (stats.bytes > stats.maxBytes) break;
  }
  const stressStats = db.getDbCacheStats().snapshots;
  db.clearDbCache();
  const bytesAfterClear = db.getDbCacheStats().snapshots.bytes;
  db.setDbCacheBudgetForTests(64 * 1024 * 1024);
  collectGarbage();
  const rssDeltaBytes = process.memoryUsage().rss - rssBefore;

  // A database with no index entry (unreadable/absent) is re-read on every
  // pass by design, so the warm pass may decode exactly those.
  const unindexed = firstCorpus.scanned - firstCorpus.totals.recorded;
  const checks = {
    corpusWarmOnlyUnindexed: secondCorpus.index.decoded === unindexed,
    warmWindowDecodedZero: dbDecodedWarm === 0,
    rowsWarmDecodedZero: rowsDecodedWarm === 0,
    warmWindowNoEvictions: warmDbStats.evictions === 0,
    transcriptWarmZero: transcriptDecodedWarm === 0,
    bytesWithinLimit: maxObservedBytes <= observedLimit,
    stressEvictions: stressStats.evictions > 0,
    clearedBytesZero: bytesAfterClear === 0,
  };

  const report = {
    version: SNAPSHOT_VERSION,
    mode: "perf-open",
    generatedAt: new Date().toISOString(),
    dbCount: dbFiles.length,
    corpus: {
      decodedCold: firstCorpus.index.decoded,
      decodedWarm: secondCorpus.index.decoded,
      unindexed,
      hits: secondCorpus.index.hits,
      coldMs: Math.round(coldMs),
      warmMs: Math.round(warmMs),
    },
    warmWindow: {
      conversations: warmFiles.length,
      decodedWarm: dbDecodedWarm,
      evictions: warmDbStats.evictions,
      p95Ms: p95(dbSamples),
      bytes: warmDbStats.bytes,
      maxBytes: warmDbStats.maxBytes,
      rows: {
        decodedWarm: rowsDecodedWarm,
        evictions: warmRowsStats.evictions,
        p95Ms: p95(rowsSamples),
        bytes: warmRowsStats.bytes,
        maxBytes: warmRowsStats.maxBytes,
      },
    },
    transcripts: {
      files: transcriptFiles.length,
      decodedWarm: transcriptDecodedWarm,
      p95Ms: p95(transcriptSamples),
    },
    stress: {
      conversations: dbFiles.length,
      budgetBytes: stressBudget,
      maxObservedBytes,
      limitBytes: observedLimit,
      evictions: stressStats.evictions,
      bytesAfterClear,
    },
    rssDeltaBytes,
    checks,
    ok: Object.values(checks).every(Boolean),
  };

  if (options.json) {
    writeFileSync(options.json, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

/* -------------------------------------------------------------------------- */
/* dedupe: transcript vs transcript_full                                      */
/* -------------------------------------------------------------------------- */

/** Reads one JSONL file; a broken line is counted, never thrown. */
function readJsonLines(file) {
  const rows = [];
  let malformed = 0;
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return { rows, malformed, missing: true };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      malformed += 1;
    }
  }
  return { rows, malformed, missing: false };
}

const TRUNCATED_TEXT_FIELDS = ["content", "thinking"];

/** Signature of `tool_calls` that ignores harmless formatting differences. */
function toolCallsSignature(value) {
  if (!Array.isArray(value)) return value ?? null;
  return value.map((call) => call?.name ?? call?.function?.name ?? null);
}

/**
 * Compares one matched pair. Numbers and `created_at` must be equal; a field
 * listed in `truncated_fields` is allowed to be shorter in `transcript.jsonl`
 * (that is the normal truncation), anything else must match.
 */
function pairMatches(main, full) {
  for (const field of ["input_tokens", "cache_read_tokens", "output_tokens", "created_at"]) {
    if ((main[field] ?? null) !== (full[field] ?? null)) return field;
  }
  const truncated = new Set(
    Array.isArray(main.truncated_fields) ? main.truncated_fields : [],
  );
  for (const field of TRUNCATED_TEXT_FIELDS) {
    const left = main[field];
    const right = full[field];
    if (truncated.has(field)) {
      const leftLength = typeof left === "string" ? left.length : 0;
      const rightLength = typeof right === "string" ? right.length : 0;
      if (rightLength < leftLength) return field;
    } else if (JSON.stringify(left ?? null) !== JSON.stringify(right ?? null)) {
      return field;
    }
  }
  const leftCalls = toolCallsSignature(main.tool_calls);
  const rightCalls = toolCallsSignature(full.tool_calls);
  if (truncated.has("tool_calls")) {
    if ((rightCalls?.length ?? 0) < (leftCalls?.length ?? 0)) return "tool_calls";
  } else if (JSON.stringify(leftCalls) !== JSON.stringify(rightCalls)) {
    return "tool_calls";
  }
  return null;
}

/** Assigns `type#step_index#occurrence` keys, mirroring the server resolver. */
function keyRows(rows, counters) {
  const keyed = [];
  let unkeyed = 0;
  for (const row of rows) {
    const type = row?.type;
    const stepIndex = row?.step_index;
    if (typeof type !== "string" || !Number.isInteger(stepIndex)) {
      unkeyed += 1;
      continue;
    }
    const base = `${type}#${stepIndex}`;
    const occurrence = counters.get(base) ?? 0;
    counters.set(base, occurrence + 1);
    keyed.push({ key: `${base}#${occurrence}`, row });
  }
  return { keyed, unkeyed };
}

function hasTokens(row) {
  return ["input_tokens", "cache_read_tokens", "output_tokens"].some(
    (field) => typeof row?.[field] === "number",
  );
}

/**
 * Dedupe report over the whole corpus. `transcript.jsonl` is the canonical
 * source; `transcript_full.jsonl` only resolves truncated fields, so a full
 * row is never added to the unique total.
 */
function runDedupe() {
  const logsRoot = brainDir;
  const conversationDirs = existsSync(logsRoot)
    ? readdirSync(logsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    : [];

  const totals = {
    conversations: 0,
    fullAbsent: 0,
    rowsTranscript: 0,
    rowsFull: 0,
    identical: 0,
    transcriptOnly: 0,
    fullOnly: 0,
    conflicts: 0,
    malformed: 0,
    unkeyed: 0,
    tokenRowsTranscript: 0,
    tokenRowsFull: 0,
  };
  const conflictKeys = [];
  const conflictFields = {};
  let invariantOk = true;

  for (const id of conversationDirs) {
    const logsDir = path.join(
      logsRoot,
      id,
      ".system_generated",
      "logs",
    );
    const mainFile = path.join(logsDir, "transcript.jsonl");
    if (!existsSync(mainFile)) continue;
    const fullFile = path.join(logsDir, "transcript_full.jsonl");
    totals.conversations += 1;

    const main = readJsonLines(mainFile);
    totals.malformed += main.malformed;
    if (!existsSync(fullFile)) {
      totals.fullAbsent += 1;
      const keyed = keyRows(main.rows, new Map());
      totals.rowsTranscript += main.rows.length;
      totals.unkeyed += keyed.unkeyed;
      // With no full log every keyed row has no counterpart: it is canonical.
      totals.transcriptOnly += keyed.keyed.length;
      totals.tokenRowsTranscript += main.rows.filter(hasTokens).length;
      continue;
    }

    const full = readJsonLines(fullFile);
    totals.malformed += full.malformed;

    const mainKeyed = keyRows(main.rows, new Map());
    const fullKeyed = keyRows(full.rows, new Map());
    totals.rowsTranscript += main.rows.length;
    totals.rowsFull += full.rows.length;
    totals.unkeyed += mainKeyed.unkeyed;
    totals.tokenRowsTranscript += main.rows.filter(hasTokens).length;
    totals.tokenRowsFull += full.rows.filter(hasTokens).length;

    const fullByKey = new Map(fullKeyed.keyed.map((entry) => [entry.key, entry.row]));
    const seen = new Set();
    for (const entry of mainKeyed.keyed) {
      const match = fullByKey.get(entry.key);
      if (match === undefined) {
        totals.transcriptOnly += 1;
        continue;
      }
      seen.add(entry.key);
      const reason = pairMatches(entry.row, match);
      if (reason === null) totals.identical += 1;
      else {
        totals.conflicts += 1;
        conflictFields[reason] = (conflictFields[reason] ?? 0) + 1;
        if (conflictKeys.length < 5) conflictKeys.push(entry.key);
      }
    }
    for (const entry of fullKeyed.keyed) {
      if (!seen.has(entry.key) && !mainKeyed.keyed.some((item) => item.key === entry.key)) {
        totals.fullOnly += 1;
      }
    }
  }

  const classified =
    totals.identical + totals.transcriptOnly + totals.conflicts + totals.unkeyed;
  invariantOk = classified === totals.rowsTranscript;

  const report = {
    version: SNAPSHOT_VERSION,
    mode: "dedupe",
    generatedAt: new Date().toISOString(),
    conversations: totals.conversations,
    fullAbsent: totals.fullAbsent,
    rowsTranscript: totals.rowsTranscript,
    rowsFull: totals.rowsFull,
    identical: totals.identical,
    transcriptOnly: totals.transcriptOnly,
    fullOnly: totals.fullOnly,
    conflicts: totals.conflicts,
    malformed: totals.malformed,
    unkeyed: totals.unkeyed,
    uniqueRows: totals.rowsTranscript,
    tokenRows: {
      transcript: totals.tokenRowsTranscript,
      full: totals.tokenRowsFull,
    },
    conflictKeys,
    conflictFields,
    invariantOk,
  };

  if (options.json) {
    writeFileSync(options.json, JSON.stringify(report, null, 2) + String.fromCharCode(10), "utf8");
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(invariantOk ? 0 : 1);
}

/* -------------------------------------------------------------------------- */
/* quality: pairs, timing gaps, f1 classes, annotations, manifests             */
/* -------------------------------------------------------------------------- */

/** Per-database bucket for the f1 classification. */
function f1Bucket(within, total) {
  const share = within / total;
  if (share === 0) return "zero";
  if (share >= 0.9) return "ninety";
  return "mid";
}

/**
 * Exact milliseconds, without `Math.floor`: a tolerance boundary of 1 ms must
 * not be reached by truncating 1.4 ms down to 1 ms.
 */
function timeMsExact(field) {
  if (!field) return null;
  if (field.bytes !== null) {
    const inner = walk(field.bytes).fields;
    const seconds = numberValue(first(inner, 1));
    const nanos = numberValue(first(inner, 2));
    if (seconds === null && nanos === null) return null;
    return (seconds ?? 0) * 1000 + (nanos ?? 0) / 1e6;
  }
  if (field.num !== null) return Number(field.num) / 10_000;
  return null;
}

/** `true` when a `steps.metadata` blob carries a parsable timestamp field. */
function fieldTime(blob, field) {
  if (!blob) return null;
  const found = first(walk(Buffer.from(blob)).fields, field);
  return timeMsExact(found);
}

/** Groups of one generation blob, decoded with the same walker as the scan. */
function blobGroupTypes(blob) {
  return decodeGroups(Buffer.from(blob));
}

/**
 * Pairs, timing gaps and untyped groups of one database. `f6` belongs to the
 * planner steps (type 15) and `f8` to the tool steps (type 132); they are never
 * summed, and `f11` is the TTFT Duration inside the generation chat block.
 */
function qualityOfDatabase(genRows, stepRows, toolRows) {
  let missingF6 = 0;
  for (const row of stepRows) {
    if (fieldTime(row.metadata, 6) === null) missingF6 += 1;
  }
  let missingF8 = 0;
  for (const row of toolRows) {
    if (fieldTime(row.metadata, 8) === null) missingF8 += 1;
  }

  let validPairs = 0;
  let paired = 0;
  let within1 = 0;
  let within5 = 0;
  const limit = Math.min(genRows.length, stepRows.length);
  for (let index = 0; index < limit; index += 1) {
    const genFields = walk(Buffer.from(genRows[index].data)).fields;
    const chat = first(genFields, 1);
    const chatFields = chat?.bytes ? walk(chat.bytes).fields : [];
    const ttft = timeMsExact(first(chatFields, 11));
    const start = fieldTime(stepRows[index].metadata, 1);
    const firstToken = fieldTime(stepRows[index].metadata, 6);
    if (ttft !== null && firstToken !== null) validPairs += 1;
    if (ttft !== null && firstToken !== null && start !== null) {
      const delta = Math.abs(ttft - (firstToken - start));
      paired += 1;
      if (delta <= 1) within1 += 1;
      if (delta <= 5) within5 += 1;
    }
  }

  const latest = genRows.length > 0 ? genRows[genRows.length - 1].data : null;
  const groups = latest === null ? [] : blobGroupTypes(latest);
  const untypedGroups = groups.filter((group) => group.type === 0).length;

  return {
    missingF6,
    missingF8,
    validPairs,
    paired,
    within1,
    within5,
    untypedGroups,
  };
}

/** Counts non-empty lines of the transcript next to a database. */
function transcriptLineCount(id) {
  const file = path.join(
    brainDir,
    id,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  if (!existsSync(file)) return null;
  try {
    const text = readFileSync(file, "utf8");
    return text.split(/\r?\n/).filter((line) => line.trim() !== "").length;
  } catch {
    return null;
  }
}

/** Annotations and manifests, relative to `conversation_summaries.db`. */
function annotationAndManifestReport(summaryRows) {
  if (summaryRows === null) {
    // A summaries file that exists but could not be read (no `node:sqlite`,
    // locked, corrupt) is `unavailable`; a missing file is `absent`.
    const status = existsSync(summariesPath) ? "unavailable" : "absent";
    return {
      annotations: { status },
      manifests: { status },
    };
  }

  const summaryIds = new Set(summaryRows.map((row) => row.conversation_id));
  const annotationFiles = existsSync(annotationsDir)
    ? readdirSync(annotationsDir)
        .filter((name) => name.endsWith(".pbtxt"))
        .map((name) => name.slice(0, -".pbtxt".length))
    : [];
  const annotationSet = new Set(annotationFiles);
  const without = summaryRows.filter((row) => !annotationSet.has(row.conversation_id)).length;
  const orphan = annotationFiles.filter((id) => !summaryIds.has(id)).length;

  let roots = 0;
  let children = 0;
  let childKilled = 0;
  let manifestFiles = 0;
  let manifestMissing = 0;
  for (const row of summaryRows) {
    // The column stores an empty string for a root conversation.
    const parentId =
      typeof row.parent_conversation_id === "string" &&
      row.parent_conversation_id.trim() !== ""
        ? row.parent_conversation_id.trim()
        : null;
    if (parentId === null) {
      roots += 1;
      continue;
    }
    children += 1;
    if (Number(row.killed) === 1) childKilled += 1;
    const manifest = path.join(
      brainDir,
      parentId,
      ".system_generated",
      "subagents",
      `${row.conversation_id}.json`,
    );
    if (existsSync(manifest)) manifestFiles += 1;
    else manifestMissing += 1;
  }

  return {
    annotations: {
      status: "ok",
      files: annotationFiles.length,
      conversations: summaryRows.length,
      without,
      orphan,
    },
    manifests: {
      status: "ok",
      roots,
      children,
      files: manifestFiles,
      missing: manifestMissing,
      byState: { active: children - childKilled, killed: childKilled },
    },
  };
}

/**
 * Quality report over the live corpus.
 *
 * Without `node:sqlite` the pairing blocks are `unavailable`, and without
 * `conversation_summaries.db` the annotation/manifest blocks are `absent`;
 * the command still exits 0 so CI can run it on the 20.19 fallback.
 */
async function runQuality() {
  const sqlite = await loadSqlite();
  const dbFiles = existsSync(conversationsDir)
    ? readdirSync(conversationsDir)
        .filter((name) => name.endsWith(".db"))
        .sort()
    : [];

  const report = {
    version: SNAPSHOT_VERSION,
    mode: "quality",
    generatedAt: new Date().toISOString(),
    dbs: dbFiles.length,
    ordinalPairs: { status: "unavailable" },
    latencyPlanner: { status: "unavailable" },
    latencyTool: { status: "unavailable" },
    validLatencyPairs: null,
    f1Deltas: { status: "unavailable" },
    corpus: {
      dbs: dbFiles.length,
      typedConversations: null,
      untypedDbs: null,
      untypedGroups: null,
      annotations: { status: "absent" },
      manifests: { status: "absent" },
      stepsVsLines: { status: "unavailable" },
    },
  };

  const summaryRows = [];
  let summariesReadable = false;
  if (sqlite !== null && existsSync(summariesPath)) {
    let summaries;
    try {
      summaries = new sqlite.DatabaseSync(summariesPath, { readOnly: true });
      const rows = summaries
        .prepare(
          "SELECT conversation_id, parent_conversation_id, killed FROM conversation_summaries",
        )
        .all();
      if (Array.isArray(rows)) {
        summaryRows.push(...rows);
        summariesReadable = true;
      }
    } catch {
      // Degraded to `unavailable` below.
    } finally {
      try {
        summaries?.close();
      } catch {
        // Best effort.
      }
    }
  }

  if (sqlite === null) {
    Object.assign(report.corpus, annotationAndManifestReport(null));
  } else {
    let ordinalPairs = 0;
    let genUnpaired = 0;
    let stepUnpaired = 0;
    let plannerSteps = 0;
    let toolSteps = 0;
    let missingF6 = 0;
    let missingF8 = 0;
    let validLatencyPairs = 0;
    let untypedDbs = 0;
    let untypedGroups = 0;
    let databasesWithPairs = 0;
    const classes = {
      tolerance1ms: { zero: 0, ninety: 0, mid: 0 },
      tolerance5ms: { zero: 0, ninety: 0, mid: 0 },
    };
    let compared = 0;
    let mismatches = 0;
    let transcriptAbsent = 0;

    for (const name of dbFiles) {
      const id = name.slice(0, -".db".length);
      const file = path.join(conversationsDir, name);
      let database;
      try {
        database = new sqlite.DatabaseSync(file, { readOnly: true });
        const genCount = countRows(database, "SELECT COUNT(*) AS n FROM gen_metadata");
        const stepCount = countRows(
          database,
          "SELECT COUNT(*) AS n FROM steps WHERE step_type = 15",
        );
        const toolCount = countRows(
          database,
          "SELECT COUNT(*) AS n FROM steps WHERE step_type = 132",
        );
        const pairs = Math.min(genCount, stepCount);
        ordinalPairs += pairs;
        genUnpaired += genCount - pairs;
        stepUnpaired += stepCount - pairs;
        plannerSteps += stepCount;
        toolSteps += toolCount;

        let genRows = [];
        try {
          genRows = database
            .prepare("SELECT data FROM gen_metadata ORDER BY rowid")
            .all();
        } catch {
          genRows = [];
        }
        let stepRows = [];
        try {
          stepRows = database
            .prepare(
              "SELECT metadata FROM steps WHERE step_type = 15 ORDER BY rowid",
            )
            .all();
        } catch {
          stepRows = [];
        }
        let toolRows = [];
        try {
          toolRows = database
            .prepare(
              "SELECT metadata FROM steps WHERE step_type = 132 ORDER BY rowid",
            )
            .all();
        } catch {
          toolRows = [];
        }

        const metrics = qualityOfDatabase(genRows, stepRows, toolRows);
        missingF6 += metrics.missingF6;
        missingF8 += metrics.missingF8;
        validLatencyPairs += metrics.validPairs;
        untypedGroups += metrics.untypedGroups;
        if (metrics.untypedGroups > 0) untypedDbs += 1;
        if (metrics.paired > 0) {
          databasesWithPairs += 1;
          classes.tolerance1ms[f1Bucket(metrics.within1, metrics.paired)] += 1;
          classes.tolerance5ms[f1Bucket(metrics.within5, metrics.paired)] += 1;
        }

        const lines = transcriptLineCount(id);
        if (lines === null) transcriptAbsent += 1;
        else {
          compared += 1;
          const steps = countRows(database, "SELECT COUNT(*) AS n FROM steps");
          if (steps !== lines) mismatches += 1;
        }
      } catch {
        // A corrupt database is skipped; the regression mode reports it.
      } finally {
        try {
          database?.close();
        } catch {
          // Best effort.
        }
      }
    }

    report.ordinalPairs = {
      status: "ok",
      value: ordinalPairs,
      genUnpaired,
      stepUnpaired,
    };
    report.latencyPlanner = { status: "ok", steps: plannerSteps, missingF6 };
    report.latencyTool = { status: "ok", steps: toolSteps, missingF8 };
    report.validLatencyPairs = validLatencyPairs;
    report.f1Deltas = {
      status: "ok",
      databasesWithPairs,
      tolerance1ms: classes.tolerance1ms,
      tolerance5ms: classes.tolerance5ms,
    };
    report.corpus.typedConversations = dbFiles.length - untypedDbs;
    report.corpus.untypedDbs = untypedDbs;
    report.corpus.untypedGroups = untypedGroups;
    report.corpus.stepsVsLines = {
      status: "ok",
      mismatch: mismatches,
      total: compared,
      transcriptAbsent,
      reason: "unconfirmed",
    };
    Object.assign(
      report.corpus,
      annotationAndManifestReport(summariesReadable ? summaryRows : null),
    );
  }

  if (options.json) {
    writeFileSync(
      options.json,
      JSON.stringify(report, null, 2) + String.fromCharCode(10),
      "utf8",
    );
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

if (options.mode === "quality") {
  await runQuality();
}

if (options.mode === "dedupe") {
  runDedupe();
}

if (options.mode === "perf" && options.open) {
  await runPerfOpen();
}

const sqlite = await loadSqlite();
if (sqlite === null) {
  console.log(
    JSON.stringify({
      status: "not run",
      reason: "node:sqlite is unavailable in this runtime",
      rootClassified: true,
    }),
  );
  process.exit(2);
}

/* -------------------------------------------------------------------------- */
/* Scan                                                                       */
/* -------------------------------------------------------------------------- */

const metrics = {
  dbs: 0,
  dbsWithGroups: 0,
  dbsWithSchema: 0,
  untypedDbs: 0,
  untypedGroups: 0,
  unmappedDbs: 0,
  generations: 0,
  steps: 0,
  generationSteps: 0,
  pairs: 0,
  ttftSamples: 0,
  toolDurationSamples: 0,
  // `toolDurationSamples` keeps its v0.5.0 meaning (f7/f8 on type-15 steps,
  // where f7 === f8). Real tool durations live on type-132 steps; the snapshot
  // predates this metric, so it is compared only when present in `--expect`.
  toolDurationSamples132: 0,
  groupsByType: {},
  summaries: 0,
  subagentRoots: 0,
  subagentChildren: 0,
  subagentManifests: 0,
  schemaUserVersions: {},
  wireFailures: 0,
  unreadableDbs: 0,
  // Perf bookkeeping: databases actually opened + decoded in this pass.
  decodedDbs: 0,
  apparentBytes: 0,
};

const snapshot = {};
const dbFiles = readdirSync(conversationsDir)
  .filter((name) => name.endsWith(".db"))
  .sort();

// Cold pass timing: stat + open + decode every database once.
const coldStarted = process.hrtime.bigint();
const rssBefore = process.memoryUsage().rss;
/** `name → "mtime:size"` recorded by the cold pass, replayed by the warm one. */
const statFingerprints = new Map();

for (const name of dbFiles) {
  const file = path.join(conversationsDir, name);
  let stats;
  try {
    stats = statSync(file);
  } catch {
    continue;
  }
  metrics.dbs += 1;
  metrics.apparentBytes += stats.size;
  statFingerprints.set(name, `${Math.trunc(stats.mtimeMs)}:${stats.size}`);
  const id = name.slice(0, -".db".length);
  snapshot[id] = {
    size: stats.size,
    mtimeMs: Math.trunc(stats.mtimeMs),
  };

  let database;
  try {
    database = open(file);
    metrics.decodedDbs += 1;
    const tables = tableNames(database);
    if (tables.length > 0) metrics.dbsWithSchema += 1;

    const userVersion = database.prepare("PRAGMA user_version").get();
    if (userVersion && Number.isInteger(userVersion.user_version)) {
      const key = String(userVersion.user_version);
      metrics.schemaUserVersions[key] = (metrics.schemaUserVersions[key] ?? 0) + 1;
    }

    metrics.generations += countRows(database, "SELECT COUNT(*) AS n FROM gen_metadata");
    metrics.steps += countRows(database, "SELECT COUNT(*) AS n FROM steps");
    metrics.generationSteps += countRows(
      database,
      "SELECT COUNT(*) AS n FROM steps WHERE step_type = 15",
    );

    const latest = database.prepare(
      "SELECT data FROM gen_metadata ORDER BY rowid DESC LIMIT 1",
    ).get();
    if (latest?.data) {
      const groups = decodeGroups(Buffer.from(latest.data));
      const typed = groups.filter((group) => group.type !== 0);
      if (typed.length > 0) metrics.dbsWithGroups += 1;
      let untyped = 0;
      let untypedRows = 0;
      let unmapped = false;
      for (const group of groups) {
        if (group.type === 0) {
          if (group.tokens > 0) {
            untyped += group.tokens;
            untypedRows += 1;
          }
          continue;
        }
        if (!KNOWN_GROUP_TYPES.has(group.type)) unmapped = true;
        const key = String(group.type);
        metrics.groupsByType[key] = (metrics.groupsByType[key] ?? 0) + 1;
      }
      metrics.untypedGroups += untypedRows;
      if (untyped > 0) metrics.untypedDbs += 1;
      if (unmapped) metrics.unmappedDbs += 1;
    }

    metrics.pairs += Math.min(
      countRows(database, "SELECT COUNT(*) AS n FROM gen_metadata"),
      countRows(database, "SELECT COUNT(*) AS n FROM steps WHERE step_type = 15"),
    );

    // TTFT lives in every generation; tool duration in every type-15 step.
    let genRows;
    try {
      genRows = database.prepare("SELECT data FROM gen_metadata ORDER BY rowid").all();
    } catch {
      genRows = [];
    }
    for (const row of genRows) {
      if (!row?.data) continue;
      const checked = walk(Buffer.from(row.data));
      if (!checked.ok) metrics.wireFailures += 1;
      if (timeMs(first(chatFields(Buffer.from(row.data)), 11)) !== null) {
        metrics.ttftSamples += 1;
      }
    }

    let stepRows;
    try {
      stepRows = database.prepare(
        "SELECT metadata FROM steps WHERE step_type = 15 ORDER BY rowid",
      ).all();
    } catch {
      stepRows = [];
    }
    for (const row of stepRows) {
      if (!row?.metadata) continue;
      const fields = walk(Buffer.from(row.metadata)).fields;
      const start = timeMs(first(fields, 7));
      const end = timeMs(first(fields, 8));
      if (start !== null && end !== null && end >= start) metrics.toolDurationSamples += 1;
    }

    // Real tool durations: type-132 steps, where f7/f8 are distinct.
    let toolRows;
    try {
      toolRows = database.prepare(
        "SELECT metadata FROM steps WHERE step_type = 132 ORDER BY rowid",
      ).all();
    } catch {
      toolRows = [];
    }
    for (const row of toolRows) {
      if (!row?.metadata) continue;
      const fields = walk(Buffer.from(row.metadata)).fields;
      const start = timeMs(first(fields, 7));
      const end = timeMs(first(fields, 8));
      if (start !== null && end !== null && end >= start) {
        metrics.toolDurationSamples132 += 1;
      }
    }
  } catch {
    metrics.unreadableDbs = (metrics.unreadableDbs ?? 0) + 1;
  } finally {
    try {
      database?.close();
    } catch {
      // Best effort.
    }
  }
}

const coldMs = Number(process.hrtime.bigint() - coldStarted) / 1e6;
const rssAfter = process.memoryUsage().rss;

// Warm pass: the index-hit path. Every file is stat'ed again and compared with
// the fingerprint the cold pass recorded, which is exactly what the server does
// when the corpus index is valid.
let warmMs = 0;
let indexHits = 0;
{
  const warmStarted = process.hrtime.bigint();
  for (const name of dbFiles) {
    try {
      const stats = statSync(path.join(conversationsDir, name));
      const key = `${Math.trunc(stats.mtimeMs)}:${stats.size}`;
      if (statFingerprints.get(name) === key) indexHits += 1;
    } catch {
      // A file that vanished between passes is simply not a hit.
    }
  }
  warmMs = Number(process.hrtime.bigint() - warmStarted) / 1e6;
}

if (options.mode === "perf") {
  const perfReport = {
    version: SNAPSHOT_VERSION,
    mode: "perf",
    generatedAt: new Date().toISOString(),
    dbCount: metrics.dbs,
    apparentBytes: metrics.apparentBytes,
    coldMs: Math.round(coldMs),
    warmMs: Math.round(warmMs),
    rssDelta: rssAfter - rssBefore,
    decoded: metrics.decodedDbs,
    indexHits,
  };
  if (options.json) {
    writeFileSync(options.json, `${JSON.stringify(perfReport, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(perfReport, null, 2));
  process.exit(0);
}

/* -------------------------------------------------------------------------- */
/* Summaries + manifests                                                      */
/* -------------------------------------------------------------------------- */

if (existsSync(summariesPath)) {
  let database;
  try {
    database = open(summariesPath);
    metrics.summaries = countRows(
      database,
      "SELECT COUNT(*) AS n FROM conversation_summaries",
    );
    const rows = database.prepare(
      "SELECT conversation_id, parent_conversation_id FROM conversation_summaries",
    ).all();
    for (const row of rows) {
      const parent =
        typeof row.parent_conversation_id === "string" &&
        row.parent_conversation_id.trim().length > 0
          ? row.parent_conversation_id.trim()
          : null;
      if (parent === null) {
        metrics.subagentRoots += 1;
      } else {
        metrics.subagentChildren += 1;
        const manifest = path.join(
          antigravityRoot,
          "brain",
          parent,
          ".system_generated",
          "subagents",
          `${row.conversation_id}.json`,
        );
        if (existsSync(manifest)) metrics.subagentManifests += 1;
      }
    }
  } catch {
    metrics.summariesError = true;
  } finally {
    try {
      database?.close();
    } catch {
      // Best effort.
    }
  }
}

function sortedObject(record) {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => left.localeCompare(right)),
  );
}

const report = {
  version: SNAPSHOT_VERSION,
  mode: options.mode,
  generatedAt: new Date().toISOString(),
  metrics: {
    ...metrics,
    groupsByType: sortedObject(metrics.groupsByType),
    schemaUserVersions: sortedObject(metrics.schemaUserVersions),
  },
  snapshot,
};

if (options.json) {
  writeFileSync(options.json, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

if (options.writeSnapshot) {
  writeFileSync(options.writeSnapshot, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`snapshot written: ${options.writeSnapshot}`);
  process.exit(0);
}

if (options.expect) {
  let expected;
  try {
    expected = JSON.parse(readFileSync(options.expect, "utf8"));
  } catch (error) {
    console.error(`cannot read snapshot ${options.expect}: ${error.message}`);
    process.exit(2);
  }

  const diffs = [];
  for (const [name, value] of Object.entries(report.metrics)) {
    const want = expected.metrics?.[name];
    if (want === undefined) continue;
    if (JSON.stringify(want) !== JSON.stringify(value)) {
      diffs.push({ name, expected: want, actual: value });
    }
  }

  const expectedIds = Object.keys(expected.snapshot ?? {});
  const actualIds = Object.keys(snapshot);
  const added = actualIds.filter((id) => !(id in (expected.snapshot ?? {})));
  const removed = expectedIds.filter((id) => !(id in snapshot));
  const changed = actualIds.filter((id) => {
    const want = expected.snapshot?.[id];
    const got = snapshot[id];
    return want && got && (want.size !== got.size || want.mtimeMs !== got.mtimeMs);
  });

  if (diffs.length > 0 || added.length > 0 || removed.length > 0 || changed.length > 0) {
    console.log("corpus regression: MISMATCH");
    for (const diff of diffs) {
      console.log(`  ${diff.name}: expected ${JSON.stringify(diff.expected)}, actual ${JSON.stringify(diff.actual)}`);
    }
    if (added.length + removed.length + changed.length > 0) {
      console.log(
        `  snapshot: +${added.length} / -${removed.length} / ~${changed.length} databases`,
      );
    }
    process.exit(1);
  }

  console.log(
    `corpus regression: OK (${metrics.dbs} databases, ${metrics.pairs} pairs, ${metrics.ttftSamples} TTFT)`,
  );
  process.exit(0);
}

console.log(JSON.stringify(report, null, 2));
process.exit(0);
