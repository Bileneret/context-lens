/**
 * Unit tests for the v0.6.0 corpus index (`src/server/index_cache.ts`).
 *
 * The index is the only file the plugin writes besides `settings.json`, so the
 * tests cover the three ways it can go wrong: a foreign profile, a corrupt
 * entry, and a database that changed behind the index's back.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { DbStat, DbTokenGroup } from "../src/server/db_reader.ts";
import {
  INDEX_VERSION,
  computeProfileHash,
  createEmptyIndex,
  createIndexEntry,
  createIndexHeader,
  parseCorpusIndex,
  readCorpusIndex,
  serializeCorpusIndex,
  statMatchesEntry,
  upsertIndexEntry,
  writeCorpusIndex,
  type CorpusIndex,
  type CorpusIndexEntry,
} from "../src/server/index_cache.ts";
import { INDEX_CACHE_FILE_NAME } from "../src/server/storage.ts";

const TEMP_DIRS: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "context-tally-index-"));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const PLUGIN = "0.5.1";
const HASH = computeProfileHash("/home/u/.gemini", PLUGIN);

function header() {
  return createIndexHeader(PLUGIN, HASH, "24.16.0");
}

function group(type: number, tokens: number): DbTokenGroup {
  return { type, tokens, children: [] };
}

function stat(overrides: Partial<DbStat> = {}): DbStat {
  return { mtimeMs: 1_000.5, size: 4096, walMtimeMs: null, walSize: null, ...overrides };
}

function entry(id = "conv-1", dbStat: DbStat = stat()): CorpusIndexEntry {
  return createIndexEntry({
    id,
    stat: dbStat,
    status: "ok",
    model: "gemini-4",
    groups: [group(1, 100), group(7, 900)],
    usage: { inputTokens: 10, cacheReadTokens: 90, outputTokens: 5 },
    counts: { gen: 3, steps: 9, type15: 3, type32: 4 },
    decodedAt: "2026-12-01T10:00:00.000Z",
  });
}

describe("computeProfileHash", () => {
  it("is 12 hex chars and depends on the root and the plugin version", () => {
    assert.match(HASH, /^[0-9a-f]{12}$/);
    assert.equal(HASH, computeProfileHash("/home/u/.gemini", PLUGIN));
    assert.notEqual(HASH, computeProfileHash("/other/.gemini", PLUGIN));
    assert.notEqual(HASH, computeProfileHash("/home/u/.gemini", "0.6.0"));
  });
});

describe("parseCorpusIndex", () => {
  it("accepts a matching header and keeps valid entries", () => {
    const index = createEmptyIndex(header());
    upsertIndexEntry(index, entry());
    const parsed = parseCorpusIndex(serializeCorpusIndex(index), {
      plugin: PLUGIN,
      profileHash: HASH,
    });
    assert.ok(parsed !== null);
    assert.equal(parsed.v, INDEX_VERSION);
    assert.deepEqual(parsed.entries["conv-1"]?.counts, {
      gen: 3,
      steps: 9,
      type15: 3,
      type32: 4,
    });
  });

  it("rejects a foreign plugin version, profile hash or format version", () => {
    const text = serializeCorpusIndex(createEmptyIndex(header()));
    assert.equal(parseCorpusIndex(text, { plugin: "0.6.0", profileHash: HASH }), null);
    assert.equal(parseCorpusIndex(text, { plugin: PLUGIN, profileHash: "000000000000" }), null);
    assert.equal(parseCorpusIndex(text.replace(`"v": ${INDEX_VERSION}`, '"v": 99'), {
      plugin: PLUGIN,
      profileHash: HASH,
    }), null);
    assert.equal(parseCorpusIndex("not json", { plugin: PLUGIN, profileHash: HASH }), null);
    assert.equal(parseCorpusIndex(null, { plugin: PLUGIN, profileHash: HASH }), null);
  });

  it("drops invalid entries and unsafe ids instead of sinking the file", () => {
    const index = createEmptyIndex(header()) as CorpusIndex;
    upsertIndexEntry(index, entry());
    const raw = JSON.parse(serializeCorpusIndex(index)) as Record<string, unknown>;
    const entries = raw.entries as Record<string, unknown>;
    entries["../escape"] = entries["conv-1"];
    entries["broken"] = { id: "broken", db: { mtimeMs: "x", size: 1 } };
    entries["no-counts"] = { ...(entries["conv-1"] as object), counts: null };

    const parsed = parseCorpusIndex(JSON.stringify(raw), {
      plugin: PLUGIN,
      profileHash: HASH,
    });
    assert.ok(parsed !== null);
    assert.deepEqual(Object.keys(parsed.entries), ["conv-1"]);
  });

  it("does not invalidate an index written on another Node version", () => {
    // The whole point of the file: Node 20.19 reads what Node 24 wrote.
    const text = serializeCorpusIndex(createEmptyIndex(header()));
    const parsed = parseCorpusIndex(text, { plugin: PLUGIN, profileHash: HASH });
    assert.ok(parsed !== null);
    assert.equal(parsed.node, "24.16.0");
  });
});

describe("statMatchesEntry", () => {
  it("matches identical fingerprints and truncates sub-millisecond mtime", () => {
    const target = entry();
    assert.equal(statMatchesEntry(stat({ mtimeMs: 1_000.9 }), target), true);
    assert.equal(statMatchesEntry(stat({ mtimeMs: 1_001.0 }), target), false);
  });

  it("invalidates on size, mtime and write-ahead-log changes", () => {
    const target = entry();
    assert.equal(statMatchesEntry(stat({ size: 4097 }), target), false);
    assert.equal(
      statMatchesEntry(stat({ walMtimeMs: 2_000, walSize: 12 }), target),
      false,
    );

    const withWal = createIndexEntry({
      id: "conv-2",
      stat: stat({ walMtimeMs: 2_000, walSize: 12 }),
      status: "ok",
      model: null,
      groups: [],
      usage: null,
      counts: { gen: 0, steps: 0, type15: 0, type32: 0 },
      decodedAt: "2026-12-01T10:00:00.000Z",
    });
    assert.equal(statMatchesEntry(stat({ walMtimeMs: 2_000.4, walSize: 12 }), withWal), true);
    assert.equal(statMatchesEntry(stat(), withWal), false);
  });
});

describe("storage round-trip", () => {
  it("writes corpus-index.json through storage and reads it back", () => {
    const dir = makeTempDir();
    const index = createEmptyIndex(header());
    upsertIndexEntry(index, entry());

    assert.equal(writeCorpusIndex(dir, index), true);
    const onDisk = readFileSync(path.join(dir, INDEX_CACHE_FILE_NAME), "utf8");
    assert.match(onDisk, /"plugin": "0\.5\.1"/);

    const read = readCorpusIndex(dir, { plugin: PLUGIN, profileHash: HASH });
    assert.ok(read !== null);
    assert.equal(read.entries["conv-1"]?.model, "gemini-4");
  });

  it("returns null for a missing file and false for a missing data dir", () => {
    const dir = makeTempDir();
    assert.equal(readCorpusIndex(dir, { plugin: PLUGIN, profileHash: HASH }), null);
    assert.equal(writeCorpusIndex(null, createEmptyIndex(header())), false);
  });

  it("degrades to null when the file is corrupt", () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, INDEX_CACHE_FILE_NAME), "{broken", "utf8");
    assert.equal(readCorpusIndex(dir, { plugin: PLUGIN, profileHash: HASH }), null);
  });
});
