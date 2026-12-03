/**
 * Byte accounting for the in-memory caches.
 *
 * The caches historically bounded only their **entry count** (64 database
 * snapshots, 8 row sets, 32 transcript analyses, 16 full-text indexes). One
 * entry can differ from another by orders of magnitude, so a count limit says
 * nothing about the process footprint. This module adds a byte ceiling on top
 * of the existing count limits; it never replaces them.
 *
 * Sizing is deliberately simple: one environment variable sets the total
 * footprint (default 64 MiB, cap 1 GiB), and it is split between the four
 * caches by fixed shares. Separate budgets need no cross-cache coordination and
 * make the worst-case total the sum of the shares by construction.
 */

/** Total footprint of the four caches when the environment says nothing. */
export const CACHE_BUDGET_BYTES_DEFAULT = 64 * 1024 * 1024;
/** Upper bound for `CONTEXT_TALLY_CACHE_MAX_BYTES`; larger values are invalid. */
export const CACHE_BUDGET_BYTES_MAX = 1024 * 1024 * 1024;
/** Diagnostic variable that overrides the total budget. */
export const CACHE_BUDGET_ENV = "CONTEXT_TALLY_CACHE_MAX_BYTES";

export type CacheBudgetSource = "default" | "env" | "invalid";
export type CacheBudgetKind = "snapshots" | "rows" | "transcripts" | "fullText";

/** Share of the total footprint given to each cache (sums to 1). */
const CACHE_SHARES: Readonly<Record<CacheBudgetKind, number>> = Object.freeze({
  snapshots: 0.375,
  rows: 0.375,
  transcripts: 0.125,
  fullText: 0.125,
});

export type CacheBudgetSettings = {
  totalBytes: number;
  source: CacheBudgetSource;
};

/**
 * Reads the total budget from the environment.
 *
 * Unset or empty is the normal case (`default`). Only a strictly decimal
 * positive value within the cap is accepted (`env`); anything else falls back
 * to the default and is reported as `invalid`. `parseInt` is deliberately not
 * used because it would accept `"64abc"`.
 */
export function readCacheBudget(
  env: NodeJS.ProcessEnv = process.env,
): CacheBudgetSettings {
  const raw = env[CACHE_BUDGET_ENV];
  if (raw === undefined || raw.trim() === "") {
    return { totalBytes: CACHE_BUDGET_BYTES_DEFAULT, source: "default" };
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { totalBytes: CACHE_BUDGET_BYTES_DEFAULT, source: "invalid" };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0 || value > CACHE_BUDGET_BYTES_MAX) {
    return { totalBytes: CACHE_BUDGET_BYTES_DEFAULT, source: "invalid" };
  }
  return { totalBytes: value, source: "env" };
}

/** Byte allowance for one cache, derived from the total budget. */
export function budgetBytesFor(kind: CacheBudgetKind, totalBytes: number): number {
  return Math.max(1, Math.floor(totalBytes * CACHE_SHARES[kind]));
}

/** Runtime statistics of one budgeted cache. */
export type CacheBudgetStats = {
  entries: number;
  bytes: number;
  maxBytes: number;
  evictions: number;
  /** Entries that were too large to cache at all. */
  skips: number;
  hits: number;
  misses: number;
};

export type CacheBudget = {
  /** Current charged bytes. */
  readonly bytes: number;
  readonly maxBytes: number;
  /**
   * Charges one entry. A repeated key replaces its previous weight. Returns
   * `false` (and counts a skip) when a single entry exceeds the whole budget,
   * which tells the owner to serve the value without caching it.
   */
  charge(key: string, bytes: number): boolean;
  /**
   * Drops one entry. `evict` is used by LRU eviction and increments the
   * eviction counter; `delete`/`clear` do not.
   */
  release(key: string, reason: "delete" | "evict" | "clear"): void;
  /**
   * Replaces the weight of a cached entry that mutated in place. Returns
   * `false` (and counts a skip) when the new size exceeds the whole budget or
   * the key is not charged; the caller must then drop that one entry.
   */
  resize(key: string, bytes: number): boolean;
  hit(): void;
  miss(): void;
  stats(): CacheBudgetStats;
};

/** One budgeted cache's accounting. Not thread-safe; the server is single-threaded. */
export function createCacheBudget(maxBytes: number): CacheBudget {
  const sizes = new Map<string, number>();
  const safeMax = Math.max(1, Math.floor(maxBytes));
  let bytes = 0;
  let evictions = 0;
  let skips = 0;
  let hits = 0;
  let misses = 0;

  return {
    get bytes() {
      return bytes;
    },
    get maxBytes() {
      return safeMax;
    },
    charge(key, entryBytes) {
      const size = Math.max(0, Math.floor(entryBytes));
      if (size > safeMax) {
        skips += 1;
        return false;
      }
      const previous = sizes.get(key);
      if (previous !== undefined) bytes -= previous;
      sizes.set(key, size);
      bytes += size;
      return true;
    },
    release(key, reason) {
      const previous = sizes.get(key);
      if (previous === undefined) return;
      sizes.delete(key);
      bytes -= previous;
      if (reason === "evict") evictions += 1;
    },
    resize(key, entryBytes) {
      const previous = sizes.get(key);
      if (previous === undefined) return false;
      const size = Math.max(0, Math.floor(entryBytes));
      if (size > safeMax) {
        // Keep the old weight; the caller drops this entry (and releases it)
        // instead of evicting every neighbour to make room for an oversized one.
        skips += 1;
        return false;
      }
      sizes.set(key, size);
      bytes += size - previous;
      return true;
    },
    hit() {
      hits += 1;
    },
    miss() {
      misses += 1;
    },
    stats() {
      return {
        entries: sizes.size,
        bytes,
        maxBytes: safeMax,
        evictions,
        skips,
        hits,
        misses,
      };
    },
  };
}

/**
 * Estimates the resident size of a cached value without serializing it.
 *
 * `JSON.stringify` is unusable here: a `Map` becomes `"{}"` (2 bytes) and a
 * `Buffer` becomes a `{"type":"Buffer","data":[…]}` array of numbers (~4× the
 * real payload plus a huge temporary string). The estimate is intentionally
 * approximate — it only has to be monotonic and close enough for an LRU.
 */
export function estimateEntryBytes(value: unknown, seen = new WeakSet<object>()): number {
  if (value === null || value === undefined) return 0;
  const type = typeof value;
  if (type === "number" || type === "bigint") return 8;
  if (type === "boolean") return 4;
  if (type === "string") return Buffer.byteLength(value as string, "utf8");
  if (type !== "object") return 8;

  const object = value as object;
  if (seen.has(object)) return 0; // Cycles contribute no extra storage.
  seen.add(object);

  if (object instanceof Uint8Array) return object.byteLength;
  if (object instanceof ArrayBuffer) return object.byteLength;
  if (object instanceof Date) return 8;
  if (object instanceof RegExp) return 16;

  if (object instanceof Map) {
    let total = 32;
    for (const [key, entry] of object) {
      total += 64 + estimateEntryBytes(key, seen) + estimateEntryBytes(entry, seen);
    }
    return total;
  }

  if (object instanceof Set) {
    let total = 32;
    for (const entry of object) total += 64 + estimateEntryBytes(entry, seen);
    return total;
  }

  if (Array.isArray(object)) {
    let total = 32;
    for (const entry of object) total += estimateEntryBytes(entry, seen);
    return total;
  }

  let total = 64; // Object header and hidden class.
  for (const [key, entry] of Object.entries(object)) {
    total += Buffer.byteLength(key, "utf8") + estimateEntryBytes(entry, seen);
  }
  return total;
}
