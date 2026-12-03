import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../scripts/corpus-check.mjs", import.meta.url));
const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const temporaryDirectories: string[] = [];

function makeRoot(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "context-tally-quality-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* Protobuf builders (same shape the server decodes)                          */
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

function fieldVarint(field: number, value: number): Buffer {
  return Buffer.concat([Buffer.from([(field << 3) | 0]), varint(value)]);
}

function fieldBytes(field: number, value: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([(field << 3) | 2]),
    varint(value.length),
    value,
  ]);
}

/** Duration/Timestamp: seconds in field 1, nanos in field 2. */
function timeMessage(ms: number): Buffer {
  const seconds = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  const parts: Buffer[] = [];
  if (seconds > 0) parts.push(fieldVarint(1, seconds));
  if (nanos > 0) parts.push(fieldVarint(2, nanos));
  return Buffer.concat(parts);
}

function timeParts(seconds: number, nanos: number): Buffer {
  const parts: Buffer[] = [];
  if (seconds > 0) parts.push(fieldVarint(1, seconds));
  if (nanos > 0) parts.push(fieldVarint(2, nanos));
  return Buffer.concat(parts);
}

function genBlobWithDuration(
  duration: Buffer,
  groups: ReadonlyArray<{ type: number; tokens: number }>,
): Buffer {
  const encoded = groups.map((group) =>
    fieldBytes(1, Buffer.concat([fieldVarint(2, group.type), fieldVarint(4, group.tokens)])),
  );
  const chat = Buffer.concat([
    fieldBytes(9, fieldBytes(10, fieldBytes(3, Buffer.concat(encoded)))),
    fieldBytes(11, duration),
  ]);
  return fieldBytes(1, chat);
}

function genBlob(ttftMs: number, groups: ReadonlyArray<{ type: number; tokens: number }>): Buffer {
  const encoded = groups.map((group) =>
    fieldBytes(1, Buffer.concat([fieldVarint(2, group.type), fieldVarint(4, group.tokens)])),
  );
  const chat = Buffer.concat([
    fieldBytes(9, fieldBytes(10, fieldBytes(3, Buffer.concat(encoded)))),
    fieldBytes(11, timeMessage(ttftMs)),
  ]);
  return fieldBytes(1, chat);
}

function stepBlob(startMs: number, firstTokenMs: number): Buffer {
  return Buffer.concat([
    fieldBytes(1, timeMessage(startMs)),
    fieldBytes(6, timeMessage(firstTokenMs)),
  ]);
}

function toolBlob(endMs: number): Buffer {
  return fieldBytes(8, timeMessage(endMs));
}

/* -------------------------------------------------------------------------- */
/* Fixture                                                                    */
/* -------------------------------------------------------------------------- */

type DatabaseLike = {
  exec: (sql: string) => void;
  prepare: (sql: string) => { run: (...values: unknown[]) => unknown };
  close: () => void;
};
type DatabaseCtor = new (file: string, options?: { readOnly?: boolean }) => DatabaseLike;

async function loadCtor(): Promise<DatabaseCtor | null> {
  const specifier = "node:sqlite";
  try {
    const module = (await import(specifier)) as { DatabaseSync?: DatabaseCtor };
    return module.DatabaseSync ?? null;
  } catch {
    return null;
  }
}

function writeFile(file: string, contents: string | Buffer): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

function buildFixture(
  root: string,
  ctor: DatabaseCtor,
): void {
  const conversations = path.join(root, "conversations");
  mkdirSync(conversations, { recursive: true });
  const db = new ctor(path.join(conversations, "chat-1.db"));
  db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER)");
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
  db.exec("CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
  db.exec("PRAGMA user_version = 1");

  const insertGen = db.prepare(
    "INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)",
  );
  for (let index = 0; index < 2; index += 1) {
    const blob = genBlob(2000, [{ type: 1, tokens: 100 }]);
    insertGen.run(index + 1, blob, blob.length);
  }
  const insertStep = db.prepare(
    "INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)",
  );
  insertStep.run(1, 15, stepBlob(1000, 3000));
  insertStep.run(2, 15, stepBlob(5000, 7000));
  insertStep.run(3, 132, toolBlob(8000));
  db.close();

  writeFile(
    path.join(root, "brain", "chat-1", ".system_generated", "logs", "transcript.jsonl"),
    `${JSON.stringify({ type: "USER_INPUT", step_index: 0, content: "hi" })}\n`,
  );

  const summaries = new ctor(path.join(root, "conversation_summaries.db"));
  summaries.exec(
    "CREATE TABLE conversation_summaries (conversation_id TEXT, parent_conversation_id TEXT, killed INTEGER)",
  );
  const insertSummary = summaries.prepare(
    "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, killed) VALUES (?, ?, ?)",
  );
  insertSummary.run("root-1", "", 0);
  insertSummary.run("child-1", "root-1", 1);
  summaries.close();

  writeFile(path.join(root, "annotations", "root-1.pbtxt"), "title: root\n");
  writeFile(path.join(root, "annotations", "orphan-1.pbtxt"), "title: orphan\n");
  writeFile(
    path.join(root, "brain", "root-1", ".system_generated", "subagents", "child-1.json"),
    "{}",
  );
}

function runQuality(root: string): { status: number | null; report: Record<string, any> } {
  const output = path.join(root, "quality.json");
  const result = spawnSync(
    process.execPath,
    [scriptPath, "--mode", "quality", "--root", root, "--json", output],
    { cwd: projectRoot, encoding: "utf8" },
  );
  const report = JSON.parse(readFileSync(output, "utf8")) as Record<string, any>;
  return { status: result.status, report };
}

const sqliteCtor = await loadCtor();

describe("quality mode", () => {

  it("reports pairs, timing gaps, f1 buckets, annotations and manifests", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const root = makeRoot();
    buildFixture(root, sqliteCtor);

    const { status, report } = runQuality(root);
    assert.equal(status, 0);
    assert.equal(report.mode, "quality");
    assert.equal(report.dbs, 1);

    assert.deepEqual(report.ordinalPairs, {
      status: "ok",
      value: 2,
      genUnpaired: 0,
      stepUnpaired: 0,
    });
    assert.deepEqual(report.latencyPlanner, { status: "ok", steps: 2, missingF6: 0 });
    assert.deepEqual(report.latencyTool, { status: "ok", steps: 1, missingF8: 0 });
    assert.equal(report.validLatencyPairs, 2);
    assert.equal(report.f1Deltas.databasesWithPairs, 1);
    assert.deepEqual(report.f1Deltas.tolerance1ms, { zero: 0, ninety: 1, mid: 0 });
    assert.deepEqual(report.f1Deltas.tolerance5ms, { zero: 0, ninety: 1, mid: 0 });

    assert.equal(report.corpus.typedConversations, 1);
    assert.equal(report.corpus.untypedDbs, 0);
    assert.deepEqual(report.corpus.annotations, {
      status: "ok",
      files: 2,
      conversations: 2,
      without: 1,
      orphan: 1,
    });
    assert.deepEqual(report.corpus.manifests, {
      status: "ok",
      roots: 1,
      children: 1,
      files: 1,
      missing: 0,
      byState: { active: 0, killed: 1 },
    });
    assert.deepEqual(report.corpus.stepsVsLines, {
      status: "ok",
      mismatch: 1,
      total: 1,
      transcriptAbsent: 0,
      reason: "unconfirmed",
    });
  });

  it("keeps sub-millisecond precision at the 1 ms and 5 ms boundaries", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const root = makeRoot();
    const conversations = path.join(root, "conversations");
    mkdirSync(conversations, { recursive: true });

    const build = (id: string, deltas: number[]): void => {
      const db = new sqliteCtor(path.join(conversations, id));
      db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER)");
      db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
      const insertGen = db.prepare(
        "INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)",
      );
      const insertStep = db.prepare(
        "INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)",
      );
      deltas.forEach((delta, index) => {
        // f6 - f1 is 2000 ms; the TTFT carries `delta` on top of it.
        const nanos = Math.round(delta * 1_000_000);
        const blob = genBlobWithDuration(timeParts(2, nanos), [{ type: 1, tokens: 100 }]);
        insertGen.run(index + 1, blob, blob.length);
        insertStep.run(index + 1, 15, stepBlob(1000, 3000));
      });
      db.close();
    };

    build("mid.db", [0, 1.4]); // 1 ms: 1/2 pairs; 5 ms: 2/2
    build("zero.db", [2.4, 2.4]); // 1 ms: 0/2; 5 ms: 2/2

    const { status, report } = runQuality(root);
    assert.equal(status, 0);
    assert.deepEqual(report.f1Deltas.tolerance1ms, { zero: 1, ninety: 0, mid: 1 });
    assert.deepEqual(report.f1Deltas.tolerance5ms, { zero: 0, ninety: 2, mid: 0 });
    assert.equal(report.f1Deltas.databasesWithPairs, 2);
  });

  it("counts missing f6/f8 and an untyped-only database", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const root = makeRoot();
    const conversations = path.join(root, "conversations");
    mkdirSync(conversations, { recursive: true });
    const db = new sqliteCtor(path.join(conversations, "chat-2.db"));
    db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER)");
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
    const blob = genBlob(0, [{ type: 0, tokens: 10 }]);
    db.prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (1, ?, ?)").run(
      blob,
      blob.length,
    );
    // No f6 on the planner step, no f8 on the tool step.
    db.prepare("INSERT INTO steps (idx, step_type, metadata) VALUES (1, 15, ?)").run(
      Buffer.concat([fieldBytes(1, timeMessage(1000))]),
    );
    db.prepare("INSERT INTO steps (idx, step_type, metadata) VALUES (2, 132, ?)").run(
      Buffer.concat([fieldBytes(7, timeMessage(1000))]),
    );
    db.close();

    const { status, report } = runQuality(root);
    assert.equal(status, 0);
    assert.equal(report.latencyPlanner.missingF6, 1);
    assert.equal(report.latencyTool.missingF8, 1);
    assert.equal(report.validLatencyPairs, 0);
    assert.equal(report.corpus.untypedDbs, 1);
    assert.equal(report.corpus.untypedGroups, 1);
    assert.equal(report.corpus.typedConversations, 0);
    // No summaries and no annotations: the blocks degrade instead of failing.
    assert.equal(report.corpus.annotations.status, "absent");
    assert.equal(report.corpus.manifests.status, "absent");
  });

  it("does not exit 2 when conversations/ is missing", () => {
    const root = makeRoot();
    const result = spawnSync(
      process.execPath,
      [scriptPath, "--mode", "quality", "--root", root, "--json", path.join(root, "q.json")],
      { cwd: projectRoot, encoding: "utf8" },
    );
    assert.equal(result.status, 0);
  });
});
