/**
 * Persistent corpus index in `${PLUGIN_DATA}` (F-0.6.0.1, S4).
 *
 * The corpus scan decodes one SQLite blob per conversation, which is far too
 * expensive to repeat on every snapshot. This module keeps the decoded result
 * of every conversation database in `corpus-index.json` and reuses it until the
 * file's `(size, mtime, wal)` fingerprint changes.
 *
 * Invariants:
 *
 * - **All writes go through `storage.ts`** (`writePluginDataFile`), never
 *   `fs` directly: `${PLUGIN_DATA}` is the only directory this plugin owns.
 * - The index is written **on demand only** (the first Corpus open); nothing
 *   here runs at startup or in the background poll.
 * - A missing, corrupt or foreign index is `null`, never a partial guess: the
 *   caller rebuilds instead of serving stale numbers.
 * - `node` in the header is informational. An index written on Node 24 is
 *   readable on Node 20.19, which is exactly how multi-session history stays
 *   available without `node:sqlite`.
 */

import { createHash } from "node:crypto";
import type { DbStat, DbTokenGroup, DbUsage } from "./db_reader.ts";
import { isSafeConversationId } from "./paths.ts";
import {
  INDEX_CACHE_FILE_NAME,
  readPluginDataFile,
  writePluginDataFile,
} from "./storage.ts";

/** Bumped on any breaking change to the entry shape. */
export const INDEX_VERSION = 1;

/** Length of the profile hash prefix stored in the header. */
export const PROFILE_HASH_LENGTH = 12;

/** Decoded state of one conversation database. */
export type IndexEntryStatus = "ok" | "empty";

/** Row counts of one conversation database. */
export type IndexEntryCounts = {
  /** `SELECT COUNT(*) FROM gen_metadata`. */
  gen: number;
  /** Every `steps` row. */
  steps: number;
  /** `steps` rows with `step_type = 15` (planner turns). */
  type15: number;
  /** `steps` rows with `step_type = 132` (tool steps). */
  type32: number;
};

/** One conversation as recorded by the corpus scan. */
export type CorpusIndexEntry = {
  id: string;
  db: {
    mtimeMs: number;
    size: number;
    walMtimeMs: number | null;
    walSize: number | null;
  };
  status: IndexEntryStatus;
  model: string | null;
  groups: DbTokenGroup[];
  usage: DbUsage | null;
  counts: IndexEntryCounts;
  /** ISO-8601 time of the decode that produced this entry. */
  decodedAt: string;
};

/** File header; `node` never invalidates an index. */
export type IndexHeader = {
  v: number;
  plugin: string;
  profileHash: string;
  node: string;
};

/** Whole on-disk index. */
export type CorpusIndex = IndexHeader & {
  entries: Record<string, CorpusIndexEntry>;
};

/** Inputs needed to validate an index against the current host. */
export type IndexExpectation = {
  plugin: string;
  profileHash: string;
};

/**
 * `sha1(geminiDir + pluginVersion)[0..12]`.
 *
 * A different Gemini root or a plugin upgrade produces a different hash, so an
 * index built elsewhere is never mistaken for this profile's data.
 */
export function computeProfileHash(geminiDir: string, pluginVersion: string): string {
  return createHash("sha1")
    .update(`${geminiDir}\0${pluginVersion}`, "utf8")
    .digest("hex")
    .slice(0, PROFILE_HASH_LENGTH);
}

/** Header for a freshly created index. */
export function createIndexHeader(
  pluginVersion: string,
  profileHash: string,
  nodeVersion: string,
): IndexHeader {
  return { v: INDEX_VERSION, plugin: pluginVersion, profileHash, node: nodeVersion };
}

/** Empty index with the given header. */
export function createEmptyIndex(header: IndexHeader): CorpusIndex {
  return { ...header, entries: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : finiteNumber(value);
}

function positiveInt(value: unknown): number | null {
  const parsed = finiteNumber(value);
  if (parsed === null || parsed < 0) return null;
  return Math.floor(parsed);
}

function normalizeGroups(value: unknown): DbTokenGroup[] | null {
  if (!Array.isArray(value)) return null;
  const groups: DbTokenGroup[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) return null;
    const type = positiveInt(raw.type);
    const tokens = positiveInt(raw.tokens);
    if (type === null || tokens === null) return null;
    const children: DbTokenGroup["children"] = [];
    if (raw.children !== undefined) {
      if (!Array.isArray(raw.children)) return null;
      for (const child of raw.children) {
        if (!isRecord(child) || typeof child.name !== "string") return null;
        const childTokens = positiveInt(child.tokens);
        if (childTokens === null) return null;
        children.push({ name: child.name, tokens: childTokens });
      }
    }
    groups.push({ type, tokens, children });
  }
  return groups;
}

function normalizeUsage(value: unknown): DbUsage | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  return {
    inputTokens: nullableNumber(value.inputTokens),
    cacheReadTokens: nullableNumber(value.cacheReadTokens),
    outputTokens: nullableNumber(value.outputTokens),
  };
}

function normalizeCounts(value: unknown): IndexEntryCounts | null {
  if (!isRecord(value)) return null;
  const gen = positiveInt(value.gen);
  const steps = positiveInt(value.steps);
  const type15 = positiveInt(value.type15);
  const type32 = positiveInt(value.type32);
  if (gen === null || steps === null || type15 === null || type32 === null) return null;
  return { gen, steps, type15, type32 };
}

function normalizeEntry(id: string, value: unknown): CorpusIndexEntry | null {
  if (!isRecord(value)) return null;
  if (value.id !== undefined && value.id !== id) return null;

  const db = value.db;
  if (!isRecord(db)) return null;
  const mtimeMs = finiteNumber(db.mtimeMs);
  const size = positiveInt(db.size);
  if (mtimeMs === null || size === null) return null;

  const status = value.status;
  if (status !== "ok" && status !== "empty") return null;

  const model = value.model === null || typeof value.model === "string" ? value.model : undefined;
  if (model === undefined) return null;

  const groups = normalizeGroups(value.groups);
  const usage = normalizeUsage(value.usage);
  const counts = normalizeCounts(value.counts);
  const decodedAt = typeof value.decodedAt === "string" ? value.decodedAt : null;
  if (groups === null || usage === undefined || counts === null || decodedAt === null) {
    return null;
  }

  const walMtimeMs = nullableNumber(db.walMtimeMs);
  const walSize = nullableNumber(db.walSize);
  if ((db.walMtimeMs !== null && db.walMtimeMs !== undefined && walMtimeMs === null) ||
      (db.walSize !== null && db.walSize !== undefined && walSize === null)) {
    return null;
  }

  return {
    id,
    db: { mtimeMs, size, walMtimeMs, walSize },
    status,
    model,
    groups,
    usage,
    counts,
    decodedAt,
  };
}

/**
 * Parses and validates an on-disk index.
 *
 * Returns `null` when the header does not match the expectation (another
 * plugin version, another Gemini root, an unknown format). Individual invalid
 * entries are dropped instead of sinking the whole file.
 */
export function parseCorpusIndex(
  text: string | null,
  expectation: IndexExpectation,
): CorpusIndex | null {
  if (text === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  if (parsed.v !== INDEX_VERSION) return null;
  if (parsed.plugin !== expectation.plugin) return null;
  if (parsed.profileHash !== expectation.profileHash) return null;
  if (typeof parsed.node !== "string") return null;
  if (!isRecord(parsed.entries)) return null;

  const entries: Record<string, CorpusIndexEntry> = {};
  for (const [id, raw] of Object.entries(parsed.entries)) {
    if (!isSafeConversationId(id)) continue;
    const entry = normalizeEntry(id, raw);
    if (entry !== null) entries[id] = entry;
  }

  return {
    v: INDEX_VERSION,
    plugin: expectation.plugin,
    profileHash: expectation.profileHash,
    node: parsed.node,
    entries,
  };
}

/** Serializes an index deterministically (keys sorted). */
export function serializeCorpusIndex(index: CorpusIndex): string {
  const entries = Object.fromEntries(
    Object.entries(index.entries).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    ),
  );
  return `${JSON.stringify({ ...index, entries }, null, 2)}\n`;
}

/** `true` when `stat` describes exactly the file the entry was decoded from. */
export function statMatchesEntry(stat: DbStat, entry: CorpusIndexEntry): boolean {
  return (
    Math.trunc(stat.mtimeMs) === Math.trunc(entry.db.mtimeMs) &&
    stat.size === entry.db.size &&
    (stat.walMtimeMs === null
      ? entry.db.walMtimeMs === null
      : entry.db.walMtimeMs !== null &&
        Math.trunc(stat.walMtimeMs) === Math.trunc(entry.db.walMtimeMs)) &&
    (stat.walSize ?? null) === (entry.db.walSize ?? null)
  );
}

/** Fresh entry for one decoded database. */
export function createIndexEntry(input: {
  id: string;
  stat: DbStat;
  status: IndexEntryStatus;
  model: string | null;
  groups: readonly DbTokenGroup[];
  usage: DbUsage | null;
  counts: IndexEntryCounts;
  decodedAt: string;
}): CorpusIndexEntry {
  return {
    id: input.id,
    db: {
      mtimeMs: Math.trunc(input.stat.mtimeMs),
      size: input.stat.size,
      walMtimeMs:
        input.stat.walMtimeMs === null ? null : Math.trunc(input.stat.walMtimeMs),
      walSize: input.stat.walSize ?? null,
    },
    status: input.status,
    model: input.model,
    groups: input.groups.map((group) => ({
      type: group.type,
      tokens: group.tokens,
      children: group.children.map((child) => ({ ...child })),
    })),
    usage: input.usage === null ? null : { ...input.usage },
    counts: { ...input.counts },
    decodedAt: input.decodedAt,
  };
}

/** Inserts or replaces one entry in place. */
export function upsertIndexEntry(
  index: CorpusIndex,
  entry: CorpusIndexEntry,
): void {
  index.entries[entry.id] = entry;
}

/** Reads and validates `<dataDir>/corpus-index.json`. */
export function readCorpusIndex(
  dataDir: string | null,
  expectation: IndexExpectation,
): CorpusIndex | null {
  return parseCorpusIndex(
    readPluginDataFile(dataDir, INDEX_CACHE_FILE_NAME),
    expectation,
  );
}

/**
 * Writes the index through `storage.ts`.
 *
 * `false` means "not persisted" (no data dir, unwritable plugin data); the
 * caller keeps the in-memory copy and reports `cache_index_unavailable`.
 */
export function writeCorpusIndex(
  dataDir: string | null,
  index: CorpusIndex,
): boolean {
  return writePluginDataFile(dataDir, INDEX_CACHE_FILE_NAME, serializeCorpusIndex(index));
}
