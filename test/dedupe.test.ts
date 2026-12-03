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
  const directory = mkdtempSync(path.join(tmpdir(), "context-tally-dedupe-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

type Row = Record<string, unknown>;

function planner(step: number, overrides: Row = {}): Row {
  return {
    step_index: step,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: `2026-01-01T00:00:${String(step).padStart(2, "0")}.000Z`,
    model: "gemini-4-neon",
    input_tokens: 1000 + step,
    cache_read_tokens: 0,
    output_tokens: 10,
    content: `answer ${step}`,
    ...overrides,
  };
}

function writeLogs(root: string, id: string, main: unknown[], full?: unknown[]): void {
  const logsDir = path.join(root, "brain", id, ".system_generated", "logs");
  mkdirSync(logsDir, { recursive: true });
  const line = (value: unknown) => `${JSON.stringify(value)}\n`;
  writeFileSync(path.join(logsDir, "transcript.jsonl"), main.map(line).join(""), "utf8");
  if (full !== undefined) {
    writeFileSync(path.join(logsDir, "transcript_full.jsonl"), full.map(line).join(""), "utf8");
  }
}

function runDedupe(root: string): {
  status: number | null;
  report: Record<string, unknown>;
} {
  const output = path.join(root, "report.json");
  const result = spawnSync(
    process.execPath,
    [scriptPath, "--mode", "dedupe", "--root", root, "--json", output],
    { cwd: projectRoot, encoding: "utf8" },
  );
  const report = JSON.parse(readFileSync(output, "utf8")) as Record<string, unknown>;
  return { status: result.status, report };
}

describe("dedupe mode", () => {
  it("classifies identical, truncated, conflicting and one-sided rows", () => {
    const root = makeRoot();

    // Two identical rows plus one unkeyed row.
    writeLogs(root, "chat-identical", [planner(1), planner(2), { content: "no key" }], [
      planner(1),
      planner(2),
    ]);

    // A normal truncation: the full file resolves the shortened content.
    writeLogs(
      root,
      "chat-truncated",
      [planner(3, { content: "short", truncated_fields: ["content"] })],
      [planner(3, { content: "a much longer full answer" })],
    );

    // Same key, different tokens: a real conflict.
    writeLogs(
      root,
      "chat-conflict",
      [planner(4)],
      [planner(4, { input_tokens: 999_999 })],
    );

    // Only in the main log.
    writeLogs(root, "chat-main-only", [planner(5)], []);
    // Only in the full log.
    writeLogs(root, "chat-full-only", [], [planner(6)]);
    // No full log at all.
    writeLogs(root, "chat-no-full", [planner(7)]);

    // Two records with the same type#step_index pair by occurrence.
    writeLogs(
      root,
      "chat-duplicate",
      [planner(8, { content: "first" }), planner(8, { content: "second", input_tokens: 4242 })],
      [planner(8, { content: "first" }), planner(8, { content: "second", input_tokens: 4242 })],
    );

    // A malformed line is counted, not thrown.
    const malformedRoot = makeRoot();
    writeLogs(malformedRoot, "chat-malformed", [planner(9)]);
    const logsDir = path.join(
      malformedRoot,
      "brain",
      "chat-malformed",
      ".system_generated",
      "logs",
    );
    writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      `${JSON.stringify(planner(9))}\n{not json\n`,
      "utf8",
    );

    const { status, report } = runDedupe(root);
    assert.equal(status, 0);
    assert.equal(report.mode, "dedupe");
    assert.equal(report.invariantOk, true);
    assert.equal(report.uniqueRows, report.rowsTranscript);

    assert.equal(report.identical, 5); // 2 identical + 1 truncated + 2 duplicates
    assert.equal(report.transcriptOnly, 2);
    assert.equal(report.fullOnly, 1);
    assert.equal(report.conflicts, 1);
    assert.equal((report.conflictKeys as unknown[]).length, 1);
    assert.equal(report.unkeyed, 1);
    assert.equal(report.fullAbsent, 1);
    assert.equal(report.malformed, 0);

    const malformed = runDedupe(malformedRoot);
    assert.equal(malformed.status, 0);
    assert.equal(malformed.report.malformed, 1);
    assert.equal(malformed.report.invariantOk, true);
  });

  it("does not need conversations/ or node:sqlite", () => {
    const root = makeRoot();
    writeLogs(root, "chat-1", [planner(1)], [planner(1)]);
    // `brain/` exists, `conversations/` deliberately does not.
    const { status, report } = runDedupe(root);
    assert.equal(status, 0);
    assert.equal(report.conversations, 1);
    assert.equal(report.identical, 1);
  });

  it("reports an absent brain directory with exit code 2", () => {
    const root = makeRoot();
    const result = spawnSync(process.execPath, [scriptPath, "--mode", "dedupe", "--root", root], {
      cwd: projectRoot,
      encoding: "utf8",
    });
    assert.equal(result.status, 2);
    assert.match(result.stdout, /brain directory is absent/);
  });
});
