import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  CACHE_BUDGET_BYTES_DEFAULT,
  CACHE_BUDGET_BYTES_MAX,
  budgetBytesFor,
  createCacheBudget,
  estimateEntryBytes,
  readCacheBudget,
} from "../src/server/cache_budget.ts";
import {
  clearDbCache,
  getDbCacheStats,
  readConversationDbDetailed,
  readConversationRows,
  setDbCacheBudgetForTests,
} from "../src/server/db_reader.ts";
import { TranscriptCache } from "../src/server/transcript.ts";

const temporaryDirectories: string[] = [];

function makeTempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "context-tally-budget-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  clearDbCache();
  setDbCacheBudgetForTests(CACHE_BUDGET_BYTES_DEFAULT);
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* estimateEntryBytes                                                         */
/* -------------------------------------------------------------------------- */

describe("estimateEntryBytes", () => {
  it("measures buffers and strings by their real byte length", () => {
    assert.equal(estimateEntryBytes(Buffer.alloc(1024)), 1024);
    assert.equal(estimateEntryBytes(new Uint8Array(10)), 10);
    assert.equal(estimateEntryBytes("abc"), 3);
    assert.equal(estimateEntryBytes("привет"), 12);
    assert.equal(estimateEntryBytes(null), 0);
  });

  it("walks maps and sets instead of serializing them to '{}'", () => {
    const map = new Map<string, Buffer>([
      ["a", Buffer.alloc(500)],
      ["b", Buffer.alloc(500)],
    ]);
    // A JSON round-trip would report 2 bytes; the walk reports the payload.
    assert.ok(estimateEntryBytes(map) > 1000);

    const set = new Set([Buffer.alloc(200), Buffer.alloc(200)]);
    assert.ok(estimateEntryBytes(set) > 400);
  });

  it("survives cycles and shared objects", () => {
    type Node = { next?: Node; payload: Buffer };
    const first: Node = { payload: Buffer.alloc(100) };
    const second: Node = { payload: Buffer.alloc(100) };
    first.next = second;
    second.next = first;
    const bytes = estimateEntryBytes(first);
    assert.ok(bytes >= 200);
    assert.ok(bytes < 100_000);
  });
});

/* -------------------------------------------------------------------------- */
/* createCacheBudget                                                          */
/* -------------------------------------------------------------------------- */

describe("createCacheBudget", () => {
  it("charges, replaces and releases entries", () => {
    const budget = createCacheBudget(1000);
    assert.equal(budget.charge("a", 400), true);
    assert.equal(budget.charge("b", 400), true);
    assert.equal(budget.bytes, 800);

    // A repeated key replaces its weight instead of adding a second copy.
    assert.equal(budget.charge("a", 100), true);
    assert.equal(budget.bytes, 500);
    assert.equal(budget.stats().entries, 2);

    budget.release("a", "delete");
    assert.equal(budget.bytes, 400);
    assert.equal(budget.stats().evictions, 0);

    budget.release("b", "evict");
    assert.equal(budget.bytes, 0);
    assert.equal(budget.stats().evictions, 1);
  });

  it("skips a single entry larger than the whole budget", () => {
    const budget = createCacheBudget(100);
    assert.equal(budget.charge("huge", 101), false);
    assert.equal(budget.bytes, 0);
    assert.equal(budget.stats().skips, 1);
    assert.equal(budget.stats().entries, 0);
  });

  it("resizes a mutated entry in place and refuses an oversized one", () => {
    const budget = createCacheBudget(1000);
    budget.charge("index", 100);
    assert.equal(budget.resize("index", 300), true);
    assert.equal(budget.bytes, 300);

    // Missing keys and sizes above the budget are refused, not charged.
    assert.equal(budget.resize("missing", 500), false);
    assert.equal(budget.resize("index", 5000), false);
    assert.equal(budget.bytes, 300);
    assert.equal(budget.stats().skips, 1);
  });

  it("counts hits and misses", () => {
    const budget = createCacheBudget(1000);
    budget.hit();
    budget.miss();
    budget.miss();
    assert.deepEqual(
      { hits: budget.stats().hits, misses: budget.stats().misses },
      { hits: 1, misses: 2 },
    );
  });
});

/* -------------------------------------------------------------------------- */
/* readCacheBudget / shares                                                   */
/* -------------------------------------------------------------------------- */

describe("readCacheBudget", () => {
  it("uses the default when the variable is unset or empty", () => {
    assert.deepEqual(readCacheBudget({}), {
      totalBytes: CACHE_BUDGET_BYTES_DEFAULT,
      source: "default",
    });
    assert.deepEqual(readCacheBudget({ CONTEXT_TALLY_CACHE_MAX_BYTES: "   " }), {
      totalBytes: CACHE_BUDGET_BYTES_DEFAULT,
      source: "default",
    });
  });

  it("accepts a strict positive integer within the cap", () => {
    assert.deepEqual(readCacheBudget({ CONTEXT_TALLY_CACHE_MAX_BYTES: "1048576" }), {
      totalBytes: 1_048_576,
      source: "env",
    });
  });

  it("rejects garbage, zero, negatives and values above the cap", () => {
    for (const raw of ["64abc", "0", "-5", "1.5", String(CACHE_BUDGET_BYTES_MAX + 1)]) {
      assert.deepEqual(
        readCacheBudget({ CONTEXT_TALLY_CACHE_MAX_BYTES: raw }),
        { totalBytes: CACHE_BUDGET_BYTES_DEFAULT, source: "invalid" },
        raw,
      );
    }
  });

  it("splits the total between the four caches without exceeding it", () => {
    const total = 64 * 1024 * 1024;
    const shares = ["snapshots", "rows", "transcripts", "fullText"] as const;
    const sum = shares.reduce((acc, kind) => acc + budgetBytesFor(kind, total), 0);
    assert.equal(sum, total);
  });
});

/* -------------------------------------------------------------------------- */
/* Database cache integration                                                 */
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

function fieldBytes(field: number, value: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([(field << 3) | 2]),
    varint(value.length),
    value,
  ]);
}

function minimalGenBlob(): Buffer {
  const group = Buffer.concat([
    Buffer.from([(2 << 3) | 0, 1]),
    Buffer.from([(4 << 3) | 0, 100]),
  ]);
  const chat = fieldBytes(
    9,
    fieldBytes(10, fieldBytes(3, Buffer.concat([fieldBytes(1, group)]))),
  );
  return fieldBytes(1, chat);
}

async function makeDatabase(): Promise<string | null> {
  const specifier = "node:sqlite";
  let ctor: new (file: string) => {
    exec: (sql: string) => void;
    prepare: (sql: string) => { run: (...values: unknown[]) => unknown };
    close: () => void;
  };
  try {
    const module = (await import(specifier)) as { DatabaseSync?: typeof ctor };
    if (typeof module.DatabaseSync !== "function") return null;
    ctor = module.DatabaseSync;
  } catch {
    return null;
  }
  const file = path.join(makeTempDir(), "chat.db");
  const database = new ctor(file);
  database.exec(
    "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER)",
  );
  database.exec(
    "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)",
  );
  database.exec("PRAGMA user_version = 1");
  const blob = minimalGenBlob();
  database.prepare(
    "INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)",
  ).run(1, blob, blob.length);
  database.close();
  return file;
}

describe("database cache budget", () => {
  it("serves a warm read from the charged snapshot", async (context) => {
    const file = await makeDatabase();
    if (file === null) return context.skip("node:sqlite is unavailable");

    const first = await readConversationDbDetailed(file);
    const second = await readConversationDbDetailed(file);
    assert.equal(first.status, "ok");
    assert.equal(second.status, "ok");

    const stats = getDbCacheStats().snapshots;
    assert.equal(stats.misses, 1);
    assert.equal(stats.hits, 1);
    assert.equal(stats.entries, 1);
    assert.ok(stats.bytes > 0);
    assert.ok(stats.bytes <= stats.maxBytes);
  });

  it("serves warm rows from the charged row cache", async (context) => {
    const file = await makeDatabase();
    if (file === null) return context.skip("node:sqlite is unavailable");

    const first = await readConversationRows(file);
    const second = await readConversationRows(file);
    assert.equal(first.status, "ok");
    assert.equal(second.status, "ok");

    const stats = getDbCacheStats().rows;
    assert.equal(stats.misses, 1);
    assert.equal(stats.hits, 1);
    assert.equal(stats.entries, 1);
    assert.ok(stats.bytes > 0);
    assert.ok(stats.bytes <= stats.maxBytes);
  });

  it("evicts the oldest snapshot once the byte budget is exceeded", async (context) => {
    const files: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const file = await makeDatabase();
      if (file === null) return context.skip("node:sqlite is unavailable");
      files.push(file);
    }

    setDbCacheBudgetForTests(CACHE_BUDGET_BYTES_DEFAULT);
    await readConversationDbDetailed(files[0]);
    const oneEntry = getDbCacheStats().snapshots.bytes;
    assert.ok(oneEntry > 0);

    // Two entries must fit, four must not: the LRU has to evict.
    setDbCacheBudgetForTests(Math.ceil((oneEntry / 0.375) * 2));
    for (const file of files) await readConversationDbDetailed(file);

    const stats = getDbCacheStats().snapshots;
    assert.ok(stats.evictions > 0);
    assert.ok(stats.bytes <= stats.maxBytes);
    assert.ok(stats.entries < files.length);
  });

  it("releases the budget when a read fails", async (context) => {
    const directory = makeTempDir();
    const corrupt = path.join(directory, "corrupt.db");
    writeFileSync(corrupt, "not a database", "utf8");

    const result = await readConversationDbDetailed(corrupt);
    if (result.status === "sqlite_unavailable") {
      return context.skip("node:sqlite is unavailable");
    }
    assert.equal(result.status, "read_failed");
    assert.equal(getDbCacheStats().snapshots.bytes, 0);
    assert.equal(getDbCacheStats().snapshots.entries, 0);
  });

  it("skips entries that do not fit the budget and re-reads them", async (context) => {
    const file = await makeDatabase();
    if (file === null) return context.skip("node:sqlite is unavailable");

    setDbCacheBudgetForTests(1);
    await readConversationDbDetailed(file);
    await readConversationDbDetailed(file);

    const stats = getDbCacheStats().snapshots;
    assert.equal(stats.entries, 0);
    assert.equal(stats.misses, 2);
    assert.ok(stats.skips >= 1);
    assert.equal(stats.bytes, 0);
  });
});

/* -------------------------------------------------------------------------- */
/* Transcript cache integration                                               */
/* -------------------------------------------------------------------------- */

function writeTranscript(): string {
  const file = path.join(makeTempDir(), "transcript.jsonl");
  const lines = [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-01-01T00:00:00.000Z",
      content: "hello",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-01-01T00:00:01.000Z",
      model: "gemini-4-neon",
      input_tokens: 1000,
      cache_read_tokens: 0,
      output_tokens: 10,
      content: "hi",
    },
  ];
  writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
  return file;
}

describe("transcript cache budget", () => {
  it("charges a cached analysis and serves the second read from it", () => {
    const cache = new TranscriptCache(8 * 1024 * 1024);
    const file = writeTranscript();

    cache.analyze(file);
    cache.analyze(file);

    const stats = cache.stats().entries;
    assert.equal(cache.size, 1);
    assert.equal(stats.misses, 1);
    assert.equal(stats.hits, 1);
    assert.ok(stats.bytes > 0);
    assert.ok(stats.bytes <= stats.maxBytes);
  });

  it("does not cache an analysis larger than its share", () => {
    const cache = new TranscriptCache(8);
    const file = writeTranscript();

    cache.analyze(file);
    assert.equal(cache.size, 0);
    const stats = cache.stats().entries;
    assert.ok(stats.skips >= 1);
    assert.equal(stats.bytes, 0);
  });

  it("charges the full-text index built for a truncated record", () => {
    const directory = makeTempDir();
    const file = path.join(directory, "transcript.jsonl");
    const fullFile = path.join(directory, "transcript_full.jsonl");
    const main = {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-01-01T00:00:01.000Z",
      model: "gemini-4-neon",
      input_tokens: 1000,
      cache_read_tokens: 0,
      output_tokens: 10,
      content: "short",
      truncated_fields: ["content"],
    };
    writeFileSync(file, `${JSON.stringify(main)}\n`, "utf8");
    writeFileSync(
      fullFile,
      `${JSON.stringify({ ...main, content: "a much longer full text", truncated_fields: [] })}\n`,
      "utf8",
    );

    const cache = new TranscriptCache(64 * 1024 * 1024);
    cache.analyze(file);

    const stats = cache.stats().fullText;
    assert.equal(cache.fullTextIndexSize, 1);
    assert.equal(stats.entries, 1);
    assert.ok(stats.bytes > 0);
    assert.ok(stats.bytes <= stats.maxBytes);
  });

  it("resizes the full-text index when transcript_full.jsonl grows", () => {
    const directory = makeTempDir();
    const file = path.join(directory, "transcript.jsonl");
    const fullFile = path.join(directory, "transcript_full.jsonl");
    const planner = (step: number, content: string, truncated: string[]) => ({
      step_index: step,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: `2026-01-01T00:00:0${step}.000Z`,
      model: "gemini-4-neon",
      input_tokens: 1000,
      cache_read_tokens: 0,
      output_tokens: 10,
      content,
      truncated_fields: truncated,
    });
    const line = (value: unknown) => `${JSON.stringify(value)}
`;

    writeFileSync(file, line(planner(1, "short", ["content"])), "utf8");
    writeFileSync(fullFile, line(planner(1, "a much longer full text", [])), "utf8");

    const cache = new TranscriptCache(64 * 1024 * 1024);
    cache.analyze(file);
    const before = cache.stats().fullText.bytes;
    assert.ok(before > 0);
    assert.equal(cache.stats().fullText.misses, 1);

    // Both files grow: the index is merged in place and re-charged.
    appendFileSync(file, line(planner(2, "short2", ["content"])), "utf8");
    appendFileSync(fullFile, line(planner(2, "another much longer text", [])), "utf8");
    cache.analyze(file);

    const grown = cache.stats().fullText;
    assert.equal(cache.fullTextIndexSize, 1);
    assert.ok(grown.bytes >= before);
    assert.equal(grown.misses, 2);

    // Only the main log grows: the cached index is a hit.
    appendFileSync(file, line(planner(3, "short3", ["content"])), "utf8");
    cache.analyze(file);
    assert.ok(cache.stats().fullText.hits >= 1);
  });
});
