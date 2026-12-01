/**
 * Unit tests for the v0.6.0 compaction autopsy (`src/server/autopsy.ts`).
 *
 * The autopsy reports CHECKPOINT boundaries as `inferred` and diffs the main
 * log against `transcript_full.jsonl` by `type#step_index` keys. The fixtures
 * are tiny JSONL files in a temp dir, so the diff math is checked directly.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { buildCompactionAutopsy } from "../src/server/autopsy.ts";

const TEMP_DIRS: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "context-tally-autopsy-"));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeLog(dir: string, name: string, records: readonly unknown[]): string {
  const file = path.join(dir, name);
  writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n", "utf8");
  return file;
}

const EXACT = [
  { type: "USER_INPUT", step_index: 1 },
  { type: "PLANNER_RESPONSE", step_index: 1 },
  { type: "GENERIC", step_index: 1 },
];

describe("buildCompactionAutopsy", () => {
  it("reports checkpoints as inferred with honest deltas", () => {
    const payload = buildCompactionAutopsy({
      transcriptPath: null,
      checkpoints: [
        { stepIndex: 7, beforeTokens: 120_000, afterTokens: 30_000, savedTokens: 90_000 },
        { stepIndex: 9, beforeTokens: 80_000, afterTokens: null, savedTokens: null },
      ],
      generatedAt: "2026-12-01T00:00:00.000Z",
    });

    assert.equal(payload.kind, "autopsy");
    assert.equal(payload.status, "inferred");
    assert.equal(payload.checkpoints.length, 2);
    assert.equal(payload.checkpoints[0]?.savedTokens, 90_000);
    assert.equal(payload.checkpoints[1]?.afterTokens, null);
    assert.ok(payload.evidence.includes("checkpoints:2"));
    // Never claims a hard event.
    assert.equal("event" in payload, false);
    assert.equal(payload.diff, null);
  });

  it("diffs main against full by type and step index", () => {
    const dir = makeTempDir();
    const main = writeLog(dir, "transcript.jsonl", [
      ...EXACT,
      { type: "GENERIC", step_index: 1 },
    ]);
    writeLog(dir, "transcript_full.jsonl", [
      ...EXACT,
      { type: "PLANNER_RESPONSE", step_index: 2 },
      { type: "PLANNER_RESPONSE", step_index: 3 },
    ]);

    const payload = buildCompactionAutopsy({
      transcriptPath: main,
      checkpoints: [],
    });

    assert.equal(payload.fullAvailable, true);
    assert.deepEqual(payload.diff, {
      linesMain: 4,
      linesFull: 5,
      // Two extra GENERIC#1 in main, one extra PLANNER#2 and #3 in full.
      missingInFull: 1,
      missingInMain: 2,
    });
    assert.ok(payload.evidence.includes("missing_in_full:1"));
    assert.ok(payload.evidence.includes("missing_in_main:2"));
  });

  it("treats a missing full log as unavailable rather than empty", () => {
    const dir = makeTempDir();
    const main = writeLog(dir, "transcript.jsonl", EXACT);

    const payload = buildCompactionAutopsy({ transcriptPath: main, checkpoints: [] });

    assert.equal(payload.fullAvailable, false);
    assert.equal(payload.diff, null);
    assert.ok(payload.evidence.includes("full_unavailable:1"));
  });

  it("withholds the diff when either side is above the scan bound", () => {
    const dir = makeTempDir();
    const main = writeLog(dir, "transcript.jsonl", EXACT);

    const payload = buildCompactionAutopsy({
      transcriptPath: main,
      checkpoints: [],
      scanKeys: (filePath) =>
        filePath.endsWith("transcript_full.jsonl")
          ? null
          : { lines: 3, keys: new Map([["USER_INPUT#1", 1]]) },
    });

    assert.equal(payload.diff, null);
    assert.equal(payload.fullAvailable, false);
  });

  it("reports an absent transcript without guessing", () => {
    const payload = buildCompactionAutopsy({ transcriptPath: null });
    assert.equal(payload.diff, null);
    assert.equal(payload.fullAvailable, false);
    assert.deepEqual(payload.checkpoints, []);
    assert.ok(payload.evidence.includes("transcript_unavailable:1"));
  });

  it("returns a valid payload for a directory that disappeared", () => {
    const dir = makeTempDir();
    mkdirSync(path.join(dir, "logs"), { recursive: true });
    const payload = buildCompactionAutopsy({
      transcriptPath: path.join(dir, "logs", "transcript.jsonl"),
    });
    assert.equal(payload.diff, null);
    assert.ok(payload.evidence.includes("main_unavailable:1"));
  });
});
