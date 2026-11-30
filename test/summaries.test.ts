import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  clearSummariesCache,
  conversationSummariesPath,
  parseSummaryTime,
  readConversationSummaries,
  SUMMARIES_COLUMNS,
  type SummariesSqliteModuleLike,
} from "../src/server/summaries.ts";

type DatabaseLike = {
  exec: (sql: string) => void;
  prepare: (sql: string) => { run: (...params: unknown[]) => unknown };
  close: () => void;
};
type DatabaseCtor = new (path: string, options?: { readOnly?: boolean }) => DatabaseLike;

async function loadCtor(): Promise<DatabaseCtor | null> {
  const specifier = "node:sqlite";
  try {
    const module = (await import(specifier)) as { DatabaseSync?: DatabaseCtor };
    return module.DatabaseSync ?? null;
  } catch {
    return null;
  }
}

const sqliteCtor = await loadCtor();
const temporaryDirectories: string[] = [];

function makeTempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "context-tally-summaries-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  clearSummariesCache();
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

const CREATE_TABLE = `CREATE TABLE conversation_summaries (
  conversation_id TEXT PRIMARY KEY,
  title TEXT,
  preview TEXT,
  step_count INTEGER,
  last_modified_time datetime,
  workspace_uris TEXT,
  status TEXT,
  source TEXT,
  project_id TEXT,
  agent_name TEXT,
  parent_conversation_id TEXT,
  nesting_depth INTEGER,
  battle_id TEXT,
  winning_conversation_id TEXT,
  not_fully_idle numeric,
  killed numeric,
  last_user_input_time datetime,
  last_user_input_step_index INTEGER,
  app_data_dir TEXT,
  raw_summary BLOB,
  group_id TEXT
)`;

describe("parseSummaryTime", () => {
  it("parses the Antigravity datetime form with a 7-digit fraction", () => {
    const ms = parseSummaryTime("2026-09-11 09:32:19.4108408+00:00");
    assert.equal(ms, Date.parse("2026-09-11T09:32:19.410Z"));
  });

  it("parses ISO, space-separated and numeric values", () => {
    assert.equal(parseSummaryTime("2026-09-11T09:32:19Z"), Date.parse("2026-09-11T09:32:19Z"));
    assert.equal(parseSummaryTime(1_700_000_000), 1_700_000_000_000);
    assert.equal(parseSummaryTime(1_700_000_000_000), 1_700_000_000_000);
  });

  it("returns null for unusable values", () => {
    assert.equal(parseSummaryTime(null), null);
    assert.equal(parseSummaryTime(""), null);
    assert.equal(parseSummaryTime("not a date"), null);
    assert.equal(parseSummaryTime(-5), null);
    assert.equal(parseSummaryTime(Number.NaN), null);
  });
});

describe("readConversationSummaries", () => {
  it("reads only the projection and normalizes rows", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const file = path.join(makeTempDir(), "conversation_summaries.db");
    const database = new sqliteCtor(file);
    database.exec(CREATE_TABLE);
    const insert = database.prepare(
      `INSERT INTO conversation_summaries (${SUMMARIES_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      "root-1",
      "Root conversation",
      42,
      "2026-09-11 09:32:19.4108408+00:00",
      "",
      0,
      0,
    );
    insert.run(
      "child-1",
      "",
      7,
      "2026-09-12 10:00:00.0000000+00:00",
      "root-1",
      1,
      1,
    );
    // A row with no id must be skipped instead of inventing one.
    database.exec(
      "INSERT INTO conversation_summaries (conversation_id, title) VALUES ('', 'junk')",
    );
    database.close();

    const result = await readConversationSummaries(file);
    assert.equal(result.status, "ok");
    assert.equal(result.rows.length, 2);

    const root = result.rows.find((row) => row.id === "root-1");
    assert.ok(root);
    assert.equal(root.title, "Root conversation");
    assert.equal(root.stepCount, 42);
    assert.equal(root.parentId, null);
    assert.equal(root.nestingDepth, 0);
    assert.equal(root.killed, false);
    assert.equal(root.lastModifiedMs, Date.parse("2026-09-11T09:32:19.410Z"));

    const child = result.rows.find((row) => row.id === "child-1");
    assert.ok(child);
    assert.equal(child.title, "");
    assert.equal(child.parentId, "root-1");
    assert.equal(child.nestingDepth, 1);
    assert.equal(child.killed, true);
  });

  it("redacts a secret that ends up in a title", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const file = path.join(makeTempDir(), "conversation_summaries.db");
    const database = new sqliteCtor(file);
    database.exec(CREATE_TABLE);
    database
      .prepare(
        `INSERT INTO conversation_summaries (${SUMMARIES_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("id-1", "leaked sk-ABCDEFGH12345678", 1, "2026-09-11 00:00:00+00:00", "", 0, 0);
    database.close();

    const result = await readConversationSummaries(file);
    assert.equal(result.rows[0]?.title.includes("sk-ABCDEFGH"), false);
  });

  it("reports absent, empty, corrupt and unavailable states", async (context) => {
    if (sqliteCtor === null) return context.skip("node:sqlite is unavailable");
    const directory = makeTempDir();

    const absent = await readConversationSummaries(path.join(directory, "missing.db"));
    assert.equal(absent.status, "absent");

    const emptyFile = path.join(directory, "empty.db");
    new sqliteCtor(emptyFile).close();
    const empty = await readConversationSummaries(emptyFile);
    assert.equal(empty.status, "empty");
    assert.deepEqual(empty.rows, []);

    const corrupt = path.join(directory, "corrupt.db");
    writeFileSync(corrupt, "not a database", "utf8");
    const failed = await readConversationSummaries(corrupt);
    assert.equal(failed.status, "read_failed");

    const good = path.join(directory, "good.db");
    const database = new sqliteCtor(good);
    database.exec(CREATE_TABLE);
    database.close();
    const module: SummariesSqliteModuleLike | null = null;
    const unavailable = await readConversationSummaries(good, {
      loadSqlite: async () => module,
    });
    assert.equal(unavailable.status, "sqlite_unavailable");

    const disabled = await readConversationSummaries(good, { disableSqlite: true });
    assert.equal(disabled.status, "sqlite_unavailable");
  });

  it("derives the path from the antigravity root", () => {
    assert.equal(
      conversationSummariesPath(path.join("C:", "gemini", "antigravity")),
      path.join("C:", "gemini", "antigravity", "conversation_summaries.db"),
    );
  });
});
