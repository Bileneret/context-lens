/**
 * Unit tests for the v0.6.0 corpus scan (`src/server/corpus.ts`).
 *
 * The scan is driven through its injected deps, so every case (cold, warm,
 * stale, Node 20 read-only, unwritable plugin dir, cancellation, cap) is
 * deterministic and never touches a real Antigravity directory.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  CORPUS_RETRY_AFTER_MS,
  MAX_CORPUS_DATABASES,
  buildCorpusOverview,
  type CorpusInput,
} from "../src/server/corpus.ts";
import type { CorpusDbEntry, DbStat, DbTokenGroup } from "../src/server/db_reader.ts";
import { INDEX_CACHE_FILE_NAME } from "../src/server/storage.ts";

const TEMP_DIRS: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "context-tally-corpus-"));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const PLUGIN = "0.5.1";
const GEMINI = "/fixture/.gemini";

function stat(size: number, mtimeMs = 1_000): DbStat {
  return { mtimeMs, size, walMtimeMs: null, walSize: null };
}

function groups(tokens: number): DbTokenGroup[] {
  return [
    { type: 1, tokens: Math.floor(tokens / 2), children: [] },
    { type: 7, tokens: tokens - Math.floor(tokens / 2), children: [] },
  ];
}

function okEntry(dbStat: DbStat, model = "gemini-4", tokens = 1_000): CorpusDbEntry {
  return {
    status: "ok",
    counts: { gen: 4, steps: 12, type15: 4, type32: 6 },
    stat: dbStat,
    schema: null,
    snapshot: {
      model,
      modelSource: "db_response",
      requestBudgetTokens: 100_000,
      contextUsedTokens: tokens,
      checkpointerLimitTokens: null,
      groups: groups(tokens),
      usage: { inputTokens: tokens, cacheReadTokens: null, outputTokens: 10 },
      stat: dbStat,
    },
  };
}

type Fixture = {
  input: CorpusInput;
  stats: Map<string, DbStat>;
  decoded: string[];
  writes: boolean[];
};

/**
 * Builds one corpus input over an in-memory "directory".
 *
 * `read` decides what one database returns; the default decodes a healthy
 * entry, so a test only spells out the cases it cares about.
 */
function fixture(
  ids: readonly string[],
  options: {
    dataDir?: string | null;
    cacheIndex?: "auto" | "off";
    refresh?: boolean;
    signal?: AbortSignal;
    read?: (id: string, dbStat: DbStat) => CorpusDbEntry;
    probe?: boolean;
    listThrows?: boolean;
  } = {},
): Fixture {
  const stats = new Map<string, DbStat>();
  for (const id of ids) stats.set(id, stat(1_000 + id.length));
  const decoded: string[] = [];
  const writes: boolean[] = [];

  const input: CorpusInput = {
    dataDir: options.dataDir === undefined ? null : options.dataDir,
    geminiDir: GEMINI,
    conversationsDir: "/fixture/conversations",
    pluginVersion: PLUGIN,
    nodeVersion: "v24.16.0",
    cacheIndex: options.cacheIndex ?? "auto",
    refresh: options.refresh === true,
    signal: options.signal,
    memoryIndex: null,
    onMemoryIndex: () => {},
    listDatabaseIds: () => {
      if (options.listThrows === true) throw new Error("unreadable");
      return [...ids];
    },
    statDatabase: (dbPath) => stats.get(path.basename(dbPath, ".db")) ?? null,
    readDatabase: async (dbPath) => {
      const id = path.basename(dbPath, ".db");
      decoded.push(id);
      const dbStat = stats.get(id) as DbStat;
      return options.read === undefined ? okEntry(dbStat) : options.read(id, dbStat);
    },
    probeWritable: () => options.probe ?? true,
    now: () => new Date("2026-12-01T12:00:00.000Z"),
    onWrite: (written) => writes.push(written),
  };

  return { input, stats, decoded, writes };
}

describe("buildCorpusOverview (cold scan)", () => {
  it("decodes every database once and persists the index on demand", async () => {
    const dir = makeTempDir();
    const { input, decoded, writes } = fixture(["aaa", "bbb"], { dataDir: dir });

    const payload = await buildCorpusOverview(input);

    assert.equal(payload.state, "ready");
    assert.equal(payload.totals.dbs, 2);
    assert.equal(payload.totals.recorded, 2);
    assert.equal(payload.totals.withGroups, 2);
    assert.equal(payload.totals.tokens, 2_000);
    assert.equal(payload.index.decoded, 2);
    assert.equal(payload.index.hits, 0);
    assert.equal(payload.index.written, true);
    assert.equal(payload.index.mode, "auto");
    assert.deepEqual(decoded.sort(), ["aaa", "bbb"]);
    assert.deepEqual(writes, [true]);
    assert.equal(existsSync(path.join(dir, INDEX_CACHE_FILE_NAME)), true);
    assert.equal(payload.byModel[0]?.model, "gemini-4");
    assert.equal(payload.byModel[0]?.dbs, 2);
  });

  it("reports a stable empty corpus when the directory cannot be listed", async () => {
    const { input } = fixture([], { listThrows: true });
    const payload = await buildCorpusOverview(input);
    assert.equal(payload.state, "ready");
    assert.equal(payload.totals.dbs, 0);
    assert.equal(payload.totals.tokens, null);
  });
});

describe("buildCorpusOverview (warm scan)", () => {
  it("serves the second open from the index without decoding", async () => {
    const dir = makeTempDir();
    const first = fixture(["aaa", "bbb"], { dataDir: dir });
    await buildCorpusOverview(first.input);

    const second = fixture(["aaa", "bbb"], { dataDir: dir });
    const payload = await buildCorpusOverview(second.input);

    assert.equal(payload.index.decoded, 0);
    assert.equal(payload.index.hits, 2);
    assert.equal(payload.index.written, false);
    assert.deepEqual(second.decoded, []);
    assert.equal(payload.state, "ready");
  });

  it("marks a changed database stale, re-decodes it and warns", async () => {
    const dir = makeTempDir();
    const first = fixture(["aaa", "bbb"], { dataDir: dir });
    await buildCorpusOverview(first.input);

    const second = fixture(["aaa", "bbb"], { dataDir: dir });
    // One database grew: its stat no longer matches the stored fingerprint.
    second.stats.set("aaa", stat(1_500, 2_000));
    const payload = await buildCorpusOverview(second.input);

    assert.equal(payload.index.decoded, 1);
    assert.equal(payload.index.hits, 1);
    assert.equal(payload.index.stale, 1);
    assert.deepEqual(second.decoded, ["aaa"]);
    assert.deepEqual(payload.warningCodes, ["index_stale"]);
  });

  it("refresh re-decodes even when the fingerprint matches", async () => {
    const dir = makeTempDir();
    const first = fixture(["aaa"], { dataDir: dir });
    await buildCorpusOverview(first.input);

    const second = fixture(["aaa"], { dataDir: dir, refresh: true });
    const payload = await buildCorpusOverview(second.input);

    assert.equal(payload.index.decoded, 1);
    // A manual refresh is not stale data.
    assert.equal(payload.index.stale, 0);
    assert.deepEqual(payload.warningCodes ?? [], []);
  });
});

describe("buildCorpusOverview (policy and degradation)", () => {
  it("never touches the plugin data when cacheIndex is off", async () => {
    const dir = makeTempDir();
    const { input, writes } = fixture(["aaa"], { dataDir: dir, cacheIndex: "off" });
    const payload = await buildCorpusOverview(input);

    assert.equal(payload.index.mode, "off");
    assert.equal(payload.index.written, false);
    assert.deepEqual(writes, [false]);
    assert.equal(existsSync(path.join(dir, INDEX_CACHE_FILE_NAME)), false);
    assert.equal(payload.state, "ready");
  });

  it("stays memory-only and badges an unwritable plugin dir", async () => {
    const dir = makeTempDir();
    const { input } = fixture(["aaa"], { dataDir: dir, probe: false });
    const payload = await buildCorpusOverview(input);

    assert.equal(payload.index.written, false);
    assert.equal(payload.state, "ready");
    assert.ok(payload.warningCodes?.includes("cache_index_unavailable"));
    assert.equal(existsSync(path.join(dir, INDEX_CACHE_FILE_NAME)), false);
  });

  it("reads a saved index on Node 20 and reports ready", async () => {
    const dir = makeTempDir();
    const first = fixture(["aaa", "bbb"], { dataDir: dir });
    await buildCorpusOverview(first.input);

    const second = fixture(["aaa", "bbb"], {
      dataDir: dir,
      read: () => ({
        status: "sqlite_unavailable",
        snapshot: null,
        counts: null,
        stat: null,
        schema: null,
      }),
    });
    const payload = await buildCorpusOverview(second.input);

    assert.equal(payload.state, "ready");
    assert.equal(payload.index.decoded, 0);
    assert.equal(payload.index.hits, 2);
    assert.equal(payload.warningCodes?.includes("multi_session_disabled") ?? false, false);
    assert.equal(existsSync(path.join(dir, INDEX_CACHE_FILE_NAME)), true);
  });

  it("is disabled with a badge when Node 20 has no index", async () => {
    const dir = makeTempDir();
    const { input } = fixture(["aaa"], {
      dataDir: dir,
      read: () => ({
        status: "sqlite_unavailable",
        snapshot: null,
        counts: null,
        stat: null,
        schema: null,
      }),
    });
    const payload = await buildCorpusOverview(input);

    assert.equal(payload.state, "disabled");
    assert.equal(payload.totals.recorded, 0);
    assert.deepEqual(payload.warningCodes, ["multi_session_disabled"]);
    assert.equal(existsSync(path.join(dir, INDEX_CACHE_FILE_NAME)), false);
  });

  it("stops early on cancellation and suggests a retry", async () => {
    const controller = new AbortController();
    controller.abort();
    const { input } = fixture(["aaa", "bbb"], { signal: controller.signal });
    const payload = await buildCorpusOverview(input);

    assert.equal(payload.state, "partial");
    assert.equal(payload.retryAfterMs, CORPUS_RETRY_AFTER_MS);
    assert.equal(payload.index.decoded, 0);
  });

  it("caps a corpus above the database limit and reports partial", async () => {
    const ids = Array.from({ length: MAX_CORPUS_DATABASES + 1 }, (_, index) =>
      `conv-${String(index).padStart(4, "0")}`,
    );
    const { input } = fixture(ids);
    const payload = await buildCorpusOverview(input);

    assert.equal(payload.state, "partial");
    assert.equal(payload.totals.dbs, ids.length);
    assert.equal(payload.scanned, MAX_CORPUS_DATABASES);
    assert.equal(payload.index.decoded, MAX_CORPUS_DATABASES);
  });

  it("counts untyped groups separately in the totals", async () => {
    const { input } = fixture(["aaa"], {
      read: (_id, dbStat) => ({
        ...okEntry(dbStat),
        snapshot: {
          ...(okEntry(dbStat).snapshot as NonNullable<CorpusDbEntry["snapshot"]>),
          groups: [
            { type: 0, tokens: 40, children: [] },
            ...groups(1_000),
          ],
        },
      }),
    });
    const payload = await buildCorpusOverview(input);
    assert.equal(payload.totals.untypedGroups, 1);
    assert.equal(payload.totals.tokens, 1_040);
  });
});
