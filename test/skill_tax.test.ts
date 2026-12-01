/**
 * Unit tests for the v0.6.0 skill tax (`src/server/skill_tax.ts`).
 *
 * Exact (database child row) and estimated (index, body reads, rules) numbers
 * must stay separate, and a large plugin skill is reported by real bytes.
 */

import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import type { ConfigScanResult } from "../src/server/config_reader.ts";
import type { DbConversationSnapshot, DbTokenGroup } from "../src/server/db_reader.ts";
import {
  PLUGIN_SKILL_LARGE_BYTES,
  buildSkillTax,
} from "../src/server/skill_tax.ts";
import {
  emptyTranscriptAnalysis,
  type TranscriptAnalysis,
} from "../src/server/transcript.ts";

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

function snapshot(groups: DbTokenGroup[]): DbConversationSnapshot {
  return {
    model: "gemini-4",
    modelSource: "db_response",
    requestBudgetTokens: null,
    contextUsedTokens: null,
    checkpointerLimitTokens: null,
    groups,
    usage: null,
    stat: { mtimeMs: 1, size: 1, walMtimeMs: null, walSize: null },
  };
}

function analysis(skillReadChars: number): TranscriptAnalysis {
  return { ...emptyTranscriptAnalysis(), skillReadChars };
}

describe("buildSkillTax", () => {
  it("sums the exact skills child and the standalone skills group", () => {
    const payload = buildSkillTax({
      analysis: analysis(0),
      db: snapshot([
        { type: 1, tokens: 1_000, children: [{ name: "skills", tokens: 200 }] },
        { type: 5, tokens: 500, children: [] },
      ]),
      config: config(),
    });

    assert.deepEqual(payload.exact, { skillsTokens: 700, source: "db_child" });
  });

  it("keeps exact and estimated parts separate and labelled", () => {
    const payload = buildSkillTax({
      analysis: analysis(400),
      db: null,
      config: config({
        skillCount: 2,
        skillIndexTokens: 50,
        metaFiles: [
          { label: "rules/a.md", path: "/x/rules/a.md", chars: 100, bytes: 120, tokens: 25, scope: "global" },
          { label: "GEMINI.md", path: "/x/GEMINI.md", chars: 80, bytes: 80, tokens: 20, scope: "global" },
        ],
      }),
    });

    assert.equal(payload.exact, null);
    assert.deepEqual(payload.index, { skills: 2, indexTokens: 50, bodyReadTokens: 100 });
    assert.deepEqual(payload.rules, [{ label: "rules/a.md", bytes: 120, tokens: 25 }]);
    assert.deepEqual(payload.tax, { estimateTokens: 175, confidence: "heuristic" });
  });

  it("reports only plugin skills above 16 KiB as large", () => {
    const big = path.resolve("C:/plugins/demo/skills/big/SKILL.md");
    const payload = buildSkillTax({
      analysis: analysis(0),
      db: null,
      config: config({
        skills: [
          { name: "big", path: big, chars: 10, bytes: PLUGIN_SKILL_LARGE_BYTES + 1, tokens: 3, source: "demo" },
          { name: "global-big", path: big, chars: 10, bytes: 99_999, tokens: 3, source: "global" },
          { name: "small", path: big, chars: 10, bytes: 100, tokens: 3, source: "demo" },
        ],
      }),
    });

    assert.equal(payload.largePluginSkills.length, 1);
    assert.equal(payload.largePluginSkills[0]?.name, "big");
    assert.equal(payload.largePluginSkills[0]?.bytes, PLUGIN_SKILL_LARGE_BYTES + 1);
    assert.ok(payload.largePluginSkills[0]?.fileUri?.startsWith("file:///"));
    assert.equal(PLUGIN_SKILL_LARGE_BYTES, 16_384);
  });
});
