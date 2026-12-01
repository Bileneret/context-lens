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

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";import path from "node:path";
import os from "node:os";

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
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--mode") options.mode = argv[++index];
    else if (arg === "--root") options.root = argv[++index];
    else if (arg === "--expect") options.expect = argv[++index];
    else if (arg === "--write-snapshot") options.writeSnapshot = argv[++index];
    else if (arg === "--json") options.json = argv[++index];
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: corpus-check.mjs --mode regression|perf --root <antigravity> [--expect f] [--write-snapshot f] [--json f]",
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
const summariesPath = path.join(antigravityRoot, "conversation_summaries.db");

if (!existsSync(conversationsDir)) {
  console.log(
    JSON.stringify({ status: "not run", reason: "corpus directory is absent", rootClassified: true }),
  );
  process.exit(2);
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

const { DatabaseSync } = await import("node:sqlite");

function open(file) {
  return new DatabaseSync(file, { readOnly: true });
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
