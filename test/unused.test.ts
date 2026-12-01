/**
 * Unit tests for the v0.6.0 declared-vs-observed view (`src/server/unused.ts`).
 *
 * The coverage/volume gate is the point: a zero-observed row is only called
 * `declared_not_observed` when the window is both long and well matched.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConfigScanResult, McpServerSummary } from "../src/server/config_reader.ts";
import {
  UNUSED_MIN_CALLS,
  UNUSED_MIN_COVERAGE,
  buildUnused,
  normalizeToolName,
} from "../src/server/unused.ts";
import {
  emptyTranscriptAnalysis,
  type ToolUsageEntry,
  type TranscriptAnalysis,
} from "../src/server/transcript.ts";

function server(overrides: Partial<McpServerSummary> = {}): McpServerSummary {
  return {
    name: "srv",
    eager: false,
    toolCount: 2,
    tokens: 20,
    toolNames: ["alpha", "beta"],
    ...overrides,
  };
}

function config(overrides: Partial<ConfigScanResult> = {}): ConfigScanResult {
  return {
    metaContextChars: 0,
    skillCount: 0,
    skillIndexChars: 0,
    skillIndexTokens: 0,
    mcpServers: [],
    mcpTokens: 0,
    configFingerprint: "",
    maxConfigMtimeMs: 0,
    metaFiles: [],
    skills: [],
    plugins: [],
    ...overrides,
  };
}

function usage(name: string, calls: number): ToolUsageEntry {
  return { name, calls, chars: 0, tokens: 0, results: 0, resultTokens: 0 };
}

function analysis(entries: ToolUsageEntry[]): TranscriptAnalysis {
  return { ...emptyTranscriptAnalysis(), toolUsage: entries };
}

describe("buildUnused", () => {
  it("normalizes namespaced tool names to their last segment", () => {
    assert.equal(normalizeToolName("  Read_File "), "read_file");
  });

  it("marks a declared tool that was called as observed", () => {
    const payload = buildUnused({
      analysis: analysis([usage("alpha", 4)]),
      config: config({ mcpServers: [server()] }),
    });

    const alpha = payload.items.find((item) => item.name === "alpha" && item.type === "tool");
    assert.equal(alpha?.status, "observed");
    assert.equal(alpha?.observedCalls, 4);
    assert.equal(alpha?.confidence, "heuristic");
    assert.equal(alpha?.costTokens, 10);
  });

  it("matches a namespaced call to the bare declared tool", () => {
    const payload = buildUnused({
      analysis: analysis([usage("mcp__srv__alpha", 3)]),
      config: config({ mcpServers: [server()] }),
    });
    const alpha = payload.items.find((item) => item.name === "alpha" && item.type === "tool");
    assert.equal(alpha?.observedCalls, 3);
  });

  it("calls a zero-observed tool unused only above both thresholds", () => {
    const declared = config({ mcpServers: [server()] });

    const unused = buildUnused({
      analysis: analysis([usage("alpha", UNUSED_MIN_CALLS)]),
      config: declared,
    });
    const beta = unused.items.find((item) => item.name === "beta");
    assert.equal(beta?.status, "declared_not_observed");

    const tooFew = buildUnused({
      analysis: analysis([usage("alpha", UNUSED_MIN_CALLS - 1)]),
      config: declared,
    });
    assert.equal(tooFew.items.find((item) => item.name === "beta")?.status, "unknown");

    const lowCoverage = buildUnused({
      analysis: analysis([usage("alpha", 10), usage("outside_tool", 90)]),
      config: declared,
    });
    assert.equal(
      lowCoverage.items.find((item) => item.name === "beta")?.status,
      "unknown",
    );
    assert.equal(lowCoverage.coverage.mappedCalls, 10);
    assert.equal(lowCoverage.coverage.totalCalls, 100);
    assert.equal(UNUSED_MIN_COVERAGE, 0.6);
  });

  it("keeps every declared skill unknown until S1 is verified", () => {
    const payload = buildUnused({
      analysis: analysis([usage("alpha", 40)]),
      config: config({
        mcpServers: [server()],
        skillCount: 1,
        skills: [
          { name: "pdf", path: "/x/SKILL.md", chars: 10, tokens: 4, source: "global" },
        ],
      }),
    });

    const skill = payload.items.find((item) => item.type === "skill");
    assert.equal(skill?.observedCalls, null);
    assert.equal(skill?.status, "unknown");
    assert.equal(skill?.confidence, "unknown");
  });

  it("reports a server row and its aggregate calls", () => {
    const payload = buildUnused({
      analysis: analysis([usage("alpha", 2), usage("beta", 5)]),
      config: config({ mcpServers: [server()] }),
    });
    const srv = payload.items.find((item) => item.type === "server");
    assert.equal(srv?.observedCalls, 7);
    assert.equal(srv?.status, "observed");
    assert.equal(srv?.costTokens, 20);
  });
});
