/**
 * Unit tests for the v0.6.0 waste findings (`src/server/waste.ts`).
 *
 * The S1 gate is the important part: repeats must stay absent and `mapped`
 * must stay `false` until tool-argument paths are verified.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  REPEAT_WINDOW_STEPS,
  S1_VERIFIED,
  WASTE_LARGE_TOOL_RESULT_TOKENS,
  buildWaste,
} from "../src/server/waste.ts";
import {
  emptyTranscriptAnalysis,
  type ToolUsageEntry,
  type TranscriptAnalysis,
} from "../src/server/transcript.ts";

function usage(entry: Partial<ToolUsageEntry> & { name: string }): ToolUsageEntry {
  return {
    name: entry.name,
    calls: entry.calls ?? 1,
    chars: entry.chars ?? 0,
    tokens: entry.tokens ?? 0,
    results: entry.results ?? 0,
    resultTokens: entry.resultTokens ?? 0,
  };
}

function analysis(extra: Partial<TranscriptAnalysis> = {}): TranscriptAnalysis {
  return { ...emptyTranscriptAnalysis(), ...extra };
}

describe("buildWaste", () => {
  it("reports large tool results with their threshold as evidence", () => {
    const payload = buildWaste({
      analysis: analysis({ largeToolResults: { count: 3, tokens: 15_000 } }),
      conversationId: "conv-1",
      generatedAt: "2026-12-01T00:00:00.000Z",
    });

    const finding = payload.findings.find((row) => row.kind === "large_tool_result");
    assert.ok(finding);
    assert.equal(finding.count, 3);
    assert.equal(finding.tokens, 15_000);
    assert.equal(finding.evidence, `threshold:${WASTE_LARGE_TOOL_RESULT_TOKENS}`);
    assert.equal(WASTE_LARGE_TOOL_RESULT_TOKENS, 4_000);
  });

  it("sums tool output and media from the active window", () => {
    const payload = buildWaste({
      analysis: analysis({
        toolUsage: [
          usage({ name: "read_file", calls: 2, results: 2, resultTokens: 400 }),
          usage({ name: "grep", calls: 1, results: 1, resultTokens: 100 }),
        ],
        mediaCount: 2,
        mediaTokens: 1_120,
      }),
    });

    assert.equal(payload.findings.find((row) => row.kind === "tool_output")?.count, 3);
    assert.equal(payload.findings.find((row) => row.kind === "tool_output")?.tokens, 500);
    assert.equal(payload.findings.find((row) => row.kind === "media")?.tokens, 1_120);
    assert.equal(payload.coverage.calls, 3);
    assert.equal(payload.coverage.toolCalls, 2);
  });

  it("never emits a repeat finding while S1 is unverified", () => {
    const payload = buildWaste({
      analysis: analysis({
        toolUsage: [
          usage({ name: "read_file", calls: 5, results: 5, resultTokens: 100 }),
        ],
      }),
    });

    assert.equal(S1_VERIFIED, false);
    assert.equal(payload.repeatsAvailable, false);
    assert.equal(payload.coverage.mapped, false);
    assert.equal(
      payload.findings.some((row) => row.kind.includes("repeat")),
      false,
    );
    assert.equal(REPEAT_WINDOW_STEPS, 5);
  });

  it("returns no findings for an empty window", () => {
    const payload = buildWaste({ analysis: analysis() });
    assert.deepEqual(payload.findings, []);
    assert.equal(payload.coverage.calls, 0);
    assert.equal(payload.coverage.mapped, false);
    assert.equal(payload.repeatsAvailable, false);
  });
});
