/**
 * Corpus overview (F-0.6.0.1): every conversation database, on demand.
 *
 * Opening the Corpus panel is the **only** trigger. Nothing here runs at
 * startup, in the settings round-trip or in the background poll: the panel is
 * an explicit click, and the index is persisted only from that click (S4).
 *
 * The scan is incremental by design:
 *
 * - `readdir` → `.db` names → `isSafeConversationId` → sort;
 * - batches of {@link CORPUS_BATCH_SIZE}; each database is `stat`ed first;
 * - a stat fingerprint identical to the index entry is a hit (no decode);
 * - a miss decodes once (latest generation + four row counts) and updates the
 *   entry;
 * - without `node:sqlite` (Node 20.19) the saved index is still readable, so
 *   multi-session history survives; without an index the payload is `disabled`.
 *
 * Everything is bounded: at most {@link MAX_CORPUS_DATABASES} files per scan,
 * cancellation is checked between databases, and a scan that stops early is
 * `partial` with a `retryAfterMs`.
 */

import { readdirSync } from "node:fs";
import path from "node:path";
import type {
  CorpusModelRow,
  CorpusPayload,
  CorpusState,
  WarningCode,
} from "../shared/types.ts";
import { SCHEMA_VERSION } from "../shared/types.ts";
import type { DbStat, CorpusDbEntry } from "./db_reader.ts";
import { readCorpusDbEntry, statConversationDb } from "./db_reader.ts";
import {
  computeProfileHash,
  createEmptyIndex,
  createIndexEntry,
  createIndexHeader,
  readCorpusIndex,
  statMatchesEntry,
  upsertIndexEntry,
  writeCorpusIndex,
  type CorpusIndex,
  type CorpusIndexEntry,
  type IndexExpectation,
} from "./index_cache.ts";
import { isSafeConversationId } from "./paths.ts";
import { probePluginDataWritable } from "./storage.ts";

/** Databases decoded per event-loop turn (keeps the stdio server responsive). */
export const CORPUS_BATCH_SIZE = 8;

/** Hard cap for one scan; a larger corpus reports `partial`. */
export const MAX_CORPUS_DATABASES = 512;

/** Retry hint attached to a `partial` payload. */
export const CORPUS_RETRY_AFTER_MS = 2_000;

/** Inputs of {@link buildCorpusOverview}. */
export type CorpusInput = {
  /** `${PLUGIN_DATA}` or `null` when the host did not pass one. */
  dataDir: string | null;
  /** `<home>/.gemini`, part of the profile hash. */
  geminiDir: string;
  /** `<antigravityDir>/conversations`. */
  conversationsDir: string;
  pluginVersion: string;
  nodeVersion: string;
  /** `settings.cacheIndex` (`auto` by default). */
  cacheIndex: "auto" | "off";
  /** Re-decode every database instead of trusting the index. */
  refresh?: boolean;
  /** Cancellation from the tool call (`extra.signal`). */
  signal?: AbortSignal;
  /** Injected for tests: directory listing. */
  listDatabaseIds?: (directory: string) => string[];
  /** Injected for tests: stat without touching the real file. */
  statDatabase?: (dbPath: string) => DbStat | null;
  /** Injected for tests: one decode. */
  readDatabase?: (dbPath: string) => Promise<CorpusDbEntry>;
  /** Injected for tests: write probe. */
  probeWritable?: () => boolean;
  /** Injected for tests: "now" for `generatedAt`. */
  now?: () => Date;
  /** Injected for tests: per-profile memory store (defaults to process-wide). */
  memoryIndex?: CorpusIndex | null;
  /** Receives the memory index after the scan (defaults to process-wide). */
  onMemoryIndex?: (index: CorpusIndex) => void;
  /** Called after a successful disk write (logging in the server). */
  onWrite?: (written: boolean) => void;
};

/** Default listing: `.db` names minus the extension. */
export function listConversationDatabaseIds(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".db"))
    .map((entry) => entry.name.slice(0, -".db".length))
    .filter((id) => isSafeConversationId(id))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/** Process-wide memory index, keyed by profile hash. */
const memoryIndexes = new Map<string, CorpusIndex>();

/** Clears the process-wide memory index (tests). */
export function clearCorpusMemory(): void {
  memoryIndexes.clear();
}

type ScanOutcome = {
  hits: number;
  decoded: number;
  stale: number;
  readFailed: number;
  sqliteUnavailable: boolean;
  aborted: boolean;
  capped: boolean;
};

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Decides the payload state and the machine-readable warnings. */
function classify(
  outcome: ScanOutcome,
  recorded: number,
  persistRequested: boolean,
  writable: boolean,
): { state: CorpusState; warningCodes: WarningCode[] } {
  const warningCodes: WarningCode[] = [];

  if (outcome.stale > 0) warningCodes.push("index_stale");

  if (outcome.sqliteUnavailable) {
    if (recorded === 0) {
      // No runtime, no index: multi-session history is genuinely unavailable.
      warningCodes.push("multi_session_disabled");
      if (persistRequested && !writable) warningCodes.push("cache_index_unavailable");
      return { state: "disabled", warningCodes };
    }
    // Node 20.19 + a saved index is a valid read-only corpus.
    if (persistRequested && !writable) warningCodes.push("cache_index_unavailable");
    return { state: outcome.aborted || outcome.capped ? "partial" : "ready", warningCodes };
  }

  if (persistRequested && !writable) warningCodes.push("cache_index_unavailable");

  if (outcome.aborted || outcome.capped || outcome.readFailed > 0) {
    return { state: "partial", warningCodes };
  }
  return { state: "ready", warningCodes };
}

function summarize(
  entries: readonly CorpusIndexEntry[],
  dbs: number,
  scanned: number,
  stats: {
    hits: number;
    decoded: number;
    stale: number;
    written: boolean;
    entriesBefore: number;
    mode: "auto" | "off";
  },
  classified: { state: CorpusState; warningCodes: WarningCode[] },
  generatedAt: string,
): CorpusPayload {
  let untypedGroups = 0;
  let withGroups = 0;
  const byModel = new Map<string, CorpusModelRow>();

  for (const entry of entries) {
    let hasGroups = false;
    let entryTokens = 0;
    for (const group of entry.groups) {
      entryTokens += group.tokens;
      if (group.tokens <= 0) continue;
      hasGroups = true;
      if (group.type === 0) untypedGroups += 1;
    }
    if (hasGroups) withGroups += 1;

    const key = entry.model ?? "";
    const row = byModel.get(key);
    if (row === undefined) {
      byModel.set(key, { model: entry.model, dbs: 1, tokens: entryTokens });
    } else {
      row.dbs += 1;
      row.tokens += entryTokens;
    }
  }

  const modelRows = [...byModel.values()]
    .sort((left, right) =>
      right.tokens !== left.tokens
        ? right.tokens - left.tokens
        : (left.model ?? "").localeCompare(right.model ?? ""),
    )
    .slice(0, 10);

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "corpus",
    state: classified.state,
    scanned,
    totals: {
      dbs,
      recorded: entries.length,
      withGroups,
      tokens: recordedTokens(entries),
      untypedGroups,
    },
    byModel: modelRows,
    index: {
      entries: stats.entriesBefore,
      hits: stats.hits,
      decoded: stats.decoded,
      stale: stats.stale,
      written: stats.written,
      mode: stats.mode,
    },
    coverage: { withGroups, total: dbs },
    ...(classified.state === "partial" ? { retryAfterMs: CORPUS_RETRY_AFTER_MS } : {}),
    ...(classified.warningCodes.length > 0
      ? { warningCodes: classified.warningCodes }
      : {}),
    generatedAt,
  };
}

/** Sum of every group token, or `null` when nothing was recorded. */
function recordedTokens(entries: readonly CorpusIndexEntry[]): number | null {
  if (entries.length === 0) return null;
  let total = 0;
  for (const entry of entries) {
    for (const group of entry.groups) total += group.tokens;
  }
  return total;
}

/**
 * Builds the corpus payload.
 *
 * Pure with respect to the filesystem except for the explicitly allowed index
 * read/write and the injected database reader, which keeps the tests offline.
 */
export async function buildCorpusOverview(input: CorpusInput): Promise<CorpusPayload> {
  const generatedAt = (input.now?.() ?? new Date()).toISOString();
  const profileHash = computeProfileHash(input.geminiDir, input.pluginVersion);
  const expectation: IndexExpectation = {
    plugin: input.pluginVersion,
    profileHash,
  };
  // `auto` always *wants* the index; whether it can be written is decided by
  // the probe below. `off` never asks, so it never badges.
  const persistRequested = input.cacheIndex === "auto";

  // The write probe runs on the first Corpus open of the process, never at
  // startup: an unwritable plugin dir is a badge, not a startup failure.
  const writable =
    input.cacheIndex === "auto"
      ? (input.probeWritable ?? (() => probePluginDataWritable(input.dataDir)))()
      : false;

  const memoryStore = input.memoryIndex !== undefined ? input.memoryIndex : memoryIndexes.get(profileHash) ?? null;
  let index: CorpusIndex;
  if (input.cacheIndex === "off") {
    index = memoryStore ?? createEmptyIndex(createIndexHeader(input.pluginVersion, profileHash, input.nodeVersion));
  } else {
    index = readCorpusIndex(input.dataDir, expectation) ?? memoryStore ??
      createEmptyIndex(createIndexHeader(input.pluginVersion, profileHash, input.nodeVersion));
  }
  const entriesBefore = Object.keys(index.entries).length;

  const listIds = input.listDatabaseIds ?? listConversationDatabaseIds;
  const statDb = input.statDatabase ?? statConversationDb;
  const readDb = input.readDatabase ?? ((dbPath: string) => readCorpusDbEntry(dbPath));

  let ids: string[];
  try {
    ids = listIds(input.conversationsDir);
  } catch {
    ids = [];
  }
  const dbs = ids.length;
  const capped = dbs > MAX_CORPUS_DATABASES;
  if (capped) ids = ids.slice(0, MAX_CORPUS_DATABASES);

  const outcome: ScanOutcome = {
    hits: 0,
    decoded: 0,
    stale: 0,
    readFailed: 0,
    sqliteUnavailable: false,
    aborted: false,
    capped,
  };

  const considered = new Map<string, CorpusIndexEntry>();
  const seen = new Set<string>();

  for (let start = 0; start < ids.length; start += CORPUS_BATCH_SIZE) {
    if (isAborted(input.signal)) {
      outcome.aborted = true;
      break;
    }

    const batch = ids.slice(start, start + CORPUS_BATCH_SIZE);
    for (const id of batch) {
      if (isAborted(input.signal)) {
        outcome.aborted = true;
        break;
      }
      if (outcome.sqliteUnavailable) break;

      const dbPath = path.join(input.conversationsDir, `${id}.db`);
      const stat = statDb(dbPath);
      if (stat === null) continue;
      seen.add(id);

      const cached = index.entries[id];
      if (!input.refresh && cached !== undefined && statMatchesEntry(stat, cached)) {
        outcome.hits += 1;
        considered.set(id, cached);
        continue;
      }

      const result = await readDb(dbPath);
      if (result.status === "sqlite_unavailable") {
        outcome.sqliteUnavailable = true;
        // Node 20.19: fall back to whatever the index already knows.
        if (cached !== undefined) considered.set(id, cached);
        break;
      }
      if (result.status === "read_failed" || result.status === "absent") {
        outcome.readFailed += 1;
        continue;
      }
      if (result.counts === null || result.stat === null) {
        outcome.readFailed += 1;
        continue;
      }

      outcome.decoded += 1;
      // An explicit refresh is not "stale data": it is the user asking again.
      if (cached !== undefined && !input.refresh) outcome.stale += 1;

      const entry = createIndexEntry({
        id,
        stat: result.stat,
        status: result.status === "ok" ? "ok" : "empty",
        model: result.snapshot?.model ?? null,
        groups: result.snapshot?.groups ?? [],
        usage: result.snapshot?.usage ?? null,
        counts: result.counts,
        decodedAt: generatedAt,
      });
      upsertIndexEntry(index, entry);
      considered.set(id, entry);
    }

    if (outcome.aborted) break;
    // Yield between batches so a large corpus cannot starve the stdio channel.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  // Node 20.19 with an index: serve every remaining database from the index
  // without touching the decoder, so `state` stays `ready`.
  if (outcome.sqliteUnavailable) {
    for (const id of ids) {
      if (seen.has(id)) continue;
      const cached = index.entries[id];
      if (cached === undefined) continue;
      seen.add(id);
      outcome.hits += 1;
      considered.set(id, cached);
    }
  }

  const scannedEntries = [...considered.values()].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );

  // Prune entries whose database disappeared, so the file does not grow forever.
  if (!outcome.sqliteUnavailable && !outcome.aborted && !capped) {
    for (const id of Object.keys(index.entries)) {
      if (!seen.has(id)) delete index.entries[id];
    }
  }

  let written = false;
  if (input.cacheIndex === "auto" && outcome.decoded > 0 && writable) {
    written = writeCorpusIndex(input.dataDir, index);
  }
  input.onWrite?.(written);

  const classified = classify(outcome, scannedEntries.length, persistRequested, writable);
  const payload = summarize(
    scannedEntries,
    dbs,
    seen.size,
    {
      hits: outcome.hits,
      decoded: outcome.decoded,
      stale: outcome.stale,
      written,
      entriesBefore,
      mode: input.cacheIndex,
    },
    classified,
    generatedAt,
  );

  // Keep the in-process copy for `off` and for a failed write.
  if (input.onMemoryIndex !== undefined) input.onMemoryIndex(index);
  else memoryIndexes.set(profileHash, index);

  return payload;
}
