/**
 * Unit tests for the pure diagnostics engine (`src/server/diagnostics.ts`).
 *
 * The fixture helpers are copied locally from `test/breakdown.test.ts` style so
 * this file stays independent of the other test suites.
 */

import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ConfigScanResult } from "../src/server/config_reader.ts";
import {
  TOKEN_GROUP,
  type DbConversationSnapshot,
  type DbTokenGroup,
} from "../src/server/db_reader.ts";
import {
  buildBurnRate,
  buildCacheDiagnostics,
  buildCategoryDrilldown,
  buildSessionTotals,
  buildStepDelta,
  type CategoryDrilldownInput,
} from "../src/server/diagnostics.ts";
import type { PlannerStepInfo, TranscriptAnalysis } from "../src/server/transcript.ts";
import { SCHEMA_VERSION } from "../src/shared/types.ts";
import type {
  BurnRateMetrics,
  CacheDiagnosticsPayload,
  CacheDropEvent,
  CategoryDrilldownPayload,
  CategoryId,
  DrilldownItem,
  SessionTotals,
  StepDelta,
} from "../src/shared/types.ts";

const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);
const GENERATED_AT = new Date(BASE_TIME).toISOString();
const TEMP_DIR = path.join(tmpdir(), "context-lens-diag-fixture");

function isoAt(offsetMs: number): string {
  return new Date(BASE_TIME + offsetMs).toISOString();
}

function makeAnalysis(overrides: Partial<TranscriptAnalysis> = {}): TranscriptAnalysis {
  return {
    generation: "gen3",
    isPartial: false,
    hasCheckpoint: false,
    checkpointStepIndex: null,
    model: "gemini-4-neon",
    modelInheritedBeforeCheckpoint: false,
    lastUsage: null,
    lastTurnHitRate: null,
    activePlannerSteps: [],
    userTextChars: 0,
    assistantTextChars: 0,
    thinkingChars: 0,
    toolCallChars: 0,
    toolResultChars: 0,
    systemMessageChars: 0,
    checkpointContentChars: 0,
    skillReadChars: 0,
    mediaCount: 0,
    mediaTokens: 0,
    firstStep: null,
    firstActiveStep: null,
    firstActiveUserTextChars: 0,
    firstActiveUserMediaTokens: 0,
    compactionCount: 0,
    lastCompactionBeforeTokens: null,
    lastCompactionAfterTokens: null,
    totalCompactionSavedTokens: 0,
    isPostCompaction: false,
    topHeavySteps: [],
    activeUserTurns: 0,
    activeUserTurnSnapshots: [],
    lastStepDriver: null,
    systemMessageStepIndices: [],
    postCheckpointStepIndex: null,
    sessionInputTokens: 0,
    sessionCacheReadTokens: 0,
    sessionOutputTokens: 0,
    sessionPlannerSteps: 0,
    sessionTotalsPartial: false,
    detectedWorkspaceDir: null,
    ...overrides,
  };
}

function makeConfig(overrides: Partial<ConfigScanResult> = {}): ConfigScanResult {
  return {
    metaContextChars: 0,
    skillCount: 0,
    skillIndexChars: 0,
    skillIndexTokens: 0,
    mcpServers: [],
    mcpTokens: 0,
    configFingerprint: "config-v1",
    maxConfigMtimeMs: 0,
    metaFiles: [],
    skills: [],
    ...overrides,
  };
}

function makeDb(
  groups: DbTokenGroup[],
  overrides: Partial<DbConversationSnapshot> = {},
): DbConversationSnapshot {
  return {
    model: "gemini-4-neon",
    requestBudgetTokens: 512_000,
    checkpointerLimitTokens: null,
    groups,
    usage: null,
    stat: { mtimeMs: 1, size: 100, walMtimeMs: null, walSize: null },
    ...overrides,
  };
}

function makeStep(overrides: Partial<PlannerStepInfo> = {}): PlannerStepInfo {
  return {
    stepIndex: 1,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 10,
    model: null,
    createdAt: null,
    ...overrides,
  };
}

/** One step per prompt total, so the deltas are exactly the differences. */
function makeStepsFromTotals(totals: readonly number[]): PlannerStepInfo[] {
  return totals.map((total, index) =>
    makeStep({ stepIndex: index + 1, inputTokens: total, cacheReadTokens: 0 }),
  );
}

function makeCategoryInput(
  categoryId: CategoryId,
  overrides: Partial<Omit<CategoryDrilldownInput, "categoryId">> = {},
): CategoryDrilldownInput {
  return {
    categoryId,
    analysis: makeAnalysis(),
    db: null,
    config: makeConfig(),
    breakdownSource: "estimated",
    categoryTokens: 0,
    generatedAt: GENERATED_AT,
    ...overrides,
  };
}

function buildCategory(
  categoryId: CategoryId,
  overrides: Partial<Omit<CategoryDrilldownInput, "categoryId">> = {},
): CategoryDrilldownPayload {
  return buildCategoryDrilldown(makeCategoryInput(categoryId, overrides));
}

function buildCache(
  analysis: TranscriptAnalysis,
  config: ConfigScanResult = makeConfig(),
): CacheDiagnosticsPayload {
  return buildCacheDiagnostics({ analysis, config, generatedAt: GENERATED_AT });
}

function itemByLabel(items: readonly DrilldownItem[], label: string): DrilldownItem {
  const found = items.find((item) => item.label === label);
  if (found === undefined) assert.fail(`missing drilldown row: ${label}`);
  return found;
}

function firstDrop(payload: CacheDiagnosticsPayload): CacheDropEvent {
  if (payload.drops.length === 0) assert.fail("expected at least one cache drop");
  return payload.drops[0];
}

function expectDelta(analysis: TranscriptAnalysis): StepDelta {
  const delta = buildStepDelta(analysis);
  if (delta === null) assert.fail("expected a step delta");
  return delta;
}

function expectBurnRate(
  analysis: TranscriptAnalysis,
  effectiveLimitTokens: number | null,
): BurnRateMetrics {
  const metrics = buildBurnRate(analysis, effectiveLimitTokens);
  if (metrics === null) assert.fail("expected burn-rate metrics");
  return metrics;
}

function expectSessionTotals(analysis: TranscriptAnalysis): SessionTotals {
  const totals = buildSessionTotals(analysis);
  if (totals === null) assert.fail("expected session totals");
  return totals;
}

/* -------------------------------------------------------------------------- */
/* buildStepDelta                                                             */
/* -------------------------------------------------------------------------- */

describe("buildStepDelta", () => {
  it("reports the growth of the newest step over the previous one", () => {
    const analysis = makeAnalysis({
      activePlannerSteps: [
        makeStep({ stepIndex: 5, inputTokens: 1000, cacheReadTokens: 200 }),
        makeStep({ stepIndex: 6, inputTokens: 1500, cacheReadTokens: 300 }),
      ],
      lastStepDriver: { label: "Result: read_file", kind: "tool_result", tokens: 500 },
    });

    const delta = expectDelta(analysis);

    // (1500 + 300) - (1000 + 200)
    assert.equal(delta.tokens, 600);
    assert.equal(delta.stepIndex, 6);
    assert.equal(delta.driverLabel, "Result: read_file");
    assert.equal(delta.driverKind, "tool_result");
  });

  it("redacts secrets and collapses whitespace in the driver label", () => {
    const secret = "sk-ABCDEFGH12345678";
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc12345";
    const analysis = makeAnalysis({
      activePlannerSteps: [
        makeStep({ stepIndex: 1, inputTokens: 1000 }),
        makeStep({ stepIndex: 2, inputTokens: 1100 }),
      ],
      lastStepDriver: {
        label: `Result: ${secret}\n${jwt}`,
        kind: "tool_result",
        tokens: 10,
      },
    });

    const label = expectDelta(analysis).driverLabel ?? "";
    assert.ok(label.includes("[redacted]"));
    assert.ok(label.includes("[redacted] [redacted]"));
    assert.equal(label.includes(secret), false);
    assert.equal(label.includes("eyJhbGciOiJIUzI1NiJ9"), false);
    assert.equal(label.includes("\n"), false);
    assert.equal(label.includes("\t"), false);

    // Benign newlines/tabs are collapsed even when nothing is redacted.
    const collapsed = makeAnalysis({
      activePlannerSteps: [
        makeStep({ stepIndex: 1, inputTokens: 1000 }),
        makeStep({ stepIndex: 2, inputTokens: 1100 }),
      ],
      lastStepDriver: {
        label: "Result:\n\tread_file   foo",
        kind: "tool_result",
        tokens: 10,
      },
    });
    assert.equal(expectDelta(collapsed).driverLabel, "Result: read_file foo");
  });

  it("reports a shrinking prefix as a negative delta instead of clamping it", () => {
    const analysis = makeAnalysis({
      activePlannerSteps: [
        makeStep({ stepIndex: 3, inputTokens: 2000, cacheReadTokens: 0 }),
        makeStep({ stepIndex: 4, inputTokens: 1400, cacheReadTokens: 100 }),
      ],
    });

    // 1500 - 2000, deliberately not clamped to zero.
    assert.equal(expectDelta(analysis).tokens, -500);
  });

  it("returns null with fewer than two active steps", () => {
    assert.equal(buildStepDelta(makeAnalysis({ activePlannerSteps: [] })), null);
    assert.equal(
      buildStepDelta(
        makeAnalysis({ activePlannerSteps: [makeStep({ inputTokens: 100 })] }),
      ),
      null,
    );
  });

  it("leaves the driver fields null when no driver was recorded", () => {
    const delta = expectDelta(
      makeAnalysis({
        activePlannerSteps: [
          makeStep({ stepIndex: 1, inputTokens: 100 }),
          makeStep({ stepIndex: 2, inputTokens: 200 }),
        ],
      }),
    );

    assert.equal(delta.driverLabel, null);
    assert.equal(delta.driverKind, null);
  });
});

/* -------------------------------------------------------------------------- */
/* buildBurnRate                                                              */
/* -------------------------------------------------------------------------- */

describe("buildBurnRate", () => {
  it("returns null with fewer than two steps", () => {
    assert.equal(buildBurnRate(makeAnalysis(), null), null);
    assert.equal(
      buildBurnRate(
        makeAnalysis({ activePlannerSteps: [makeStep({ inputTokens: 100 })] }),
        null,
      ),
      null,
    );
  });

  it("uses the median of the last eight transitions, immune to one huge spike", () => {
    // Last eight transitions: seven x100 plus one x100000.
    const totals = [1000, 1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 101_800];
    const metrics = expectBurnRate(
      makeAnalysis({ activePlannerSteps: makeStepsFromTotals(totals) }),
      null,
    );

    assert.equal(metrics.tokensPerAgentStep, 100);
    assert.equal(metrics.tokensPerUserTurn, null);
    assert.equal(metrics.estAgentStepsLeft, null);
    assert.equal(metrics.estUserTurnsLeft, null);
  });

  it("caps the series at 40 points but keeps the real transition of its first point", () => {
    const totals = Array.from({ length: 50 }, (_, index) => (index + 1) * 1000);
    const metrics = expectBurnRate(
      makeAnalysis({ activePlannerSteps: makeStepsFromTotals(totals) }),
      null,
    );

    assert.equal(metrics.series.length, 40);
    // The window starts at steps[10], whose delta is still measured against
    // steps[9] outside the window (not reset to zero).
    assert.equal(metrics.series[0].stepIndex, 11);
    assert.equal(metrics.series[0].totalTokens, 11_000);
    assert.equal(metrics.series[0].deltaTokens, 1000);
    assert.equal(metrics.series[39].stepIndex, 50);
    assert.equal(metrics.series[39].deltaTokens, 1000);
    assert.equal(metrics.tokensPerAgentStep, 1000);
  });

  it("derives the per-turn median from positive user-turn snapshot deltas only", () => {
    const metrics = expectBurnRate(
      makeAnalysis({
        activePlannerSteps: makeStepsFromTotals([1000, 1100]),
        // Deltas: 0 (ignored), 300, 200 -> median 250.
        activeUserTurnSnapshots: [1000, 1000, 1300, 1500],
      }),
      null,
    );

    assert.equal(metrics.tokensPerAgentStep, 100);
    assert.equal(metrics.tokensPerUserTurn, 250);
  });

  it("forecasts agent steps and user turns from a finite positive limit", () => {
    const totals = [1000, 1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 101_800];
    const metrics = expectBurnRate(
      makeAnalysis({
        activePlannerSteps: makeStepsFromTotals(totals),
        activeUserTurnSnapshots: [1000, 1500],
      }),
      200_000,
    );

    assert.equal(metrics.tokensPerAgentStep, 100);
    assert.equal(metrics.tokensPerUserTurn, 500);
    // (200000 - 101800) / 100 and / 500.
    assert.equal(metrics.estAgentStepsLeft, 982);
    assert.equal(metrics.estUserTurnsLeft, 196);
  });

  it("omits both forecasts when the effective limit is missing or non-positive", () => {
    const totals = [1000, 1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 101_800];
    const analysis = makeAnalysis({
      activePlannerSteps: makeStepsFromTotals(totals),
      activeUserTurnSnapshots: [1000, 1500],
    });

    for (const limit of [null, 0, -100]) {
      const metrics = expectBurnRate(analysis, limit);
      assert.equal(metrics.estAgentStepsLeft, null);
      assert.equal(metrics.estUserTurnsLeft, null);
      // The rates themselves are still reported.
      assert.equal(metrics.tokensPerAgentStep, 100);
      assert.equal(metrics.tokensPerUserTurn, 500);
    }
  });

  it("reports no growth rate and no forecasts when the prompt never grows", () => {
    const flat = expectBurnRate(
      makeAnalysis({
        activePlannerSteps: makeStepsFromTotals([1000, 1000, 1000]),
        activeUserTurnSnapshots: [1000, 1000],
      }),
      50_000,
    );
    assert.equal(flat.tokensPerAgentStep, null);
    assert.equal(flat.tokensPerUserTurn, null);
    assert.equal(flat.estAgentStepsLeft, null);
    assert.equal(flat.estUserTurnsLeft, null);

    const shrinking = expectBurnRate(
      makeAnalysis({ activePlannerSteps: makeStepsFromTotals([1200, 1000, 900]) }),
      50_000,
    );
    assert.equal(shrinking.tokensPerAgentStep, null);
    assert.equal(shrinking.estAgentStepsLeft, null);
  });
});

/* -------------------------------------------------------------------------- */
/* buildSessionTotals                                                         */
/* -------------------------------------------------------------------------- */

describe("buildSessionTotals", () => {
  it("returns null when no planner step was counted", () => {
    assert.equal(buildSessionTotals(makeAnalysis()), null);
    assert.equal(
      buildSessionTotals(
        makeAnalysis({ sessionPlannerSteps: 0, sessionInputTokens: 500 }),
      ),
      null,
    );
  });

  it("accumulates across a checkpoint and mirrors cache reads as saved tokens", () => {
    const analysis = makeAnalysis({
      // Simulated CHECKPOINT: the accumulators already include the steps from
      // before it, while activePlannerSteps only covers the new window.
      activePlannerSteps: makeStepsFromTotals([2000, 2200]),
      sessionInputTokens: 5000,
      sessionCacheReadTokens: 3000,
      sessionOutputTokens: 700,
      sessionPlannerSteps: 12,
    });

    assert.deepEqual(expectSessionTotals(analysis), {
      inputTokens: 5000,
      cacheReadTokens: 3000,
      outputTokens: 700,
      cacheSavedTokens: 3000,
      plannerSteps: 12,
      partial: false,
    });
  });

  it("marks the totals partial when either partial flag is set", () => {
    const fromSession = expectSessionTotals(
      makeAnalysis({ sessionPlannerSteps: 1, sessionTotalsPartial: true }),
    );
    assert.equal(fromSession.partial, true);

    const fromTranscript = expectSessionTotals(
      makeAnalysis({ sessionPlannerSteps: 1, isPartial: true }),
    );
    assert.equal(fromTranscript.partial, true);
  });
});

/* -------------------------------------------------------------------------- */
/* Drill-down: messages                                                       */
/* -------------------------------------------------------------------------- */

describe("buildCategoryDrilldown – messages", () => {
  function messagesAnalysis(): TranscriptAnalysis {
    return makeAnalysis({
      userTextChars: 400,
      assistantTextChars: 800,
      thinkingChars: 40,
      toolCallChars: 80,
      toolResultChars: 400,
      skillReadChars: 40,
      checkpointContentChars: 200,
      mediaCount: 3,
      mediaTokens: 560,
    });
  }

  it("estimates every message row identically in both breakdown modes", () => {
    for (const breakdownSource of ["exact_db", "estimated"] as const) {
      const payload = buildCategory("messages", {
        analysis: messagesAnalysis(),
        breakdownSource,
        categoryTokens: 1030,
      });

      assert.equal(payload.schemaVersion, SCHEMA_VERSION);
      assert.equal(payload.kind, "category");
      assert.equal(payload.categoryId, "messages");
      assert.equal(payload.breakdownSource, breakdownSource);
      assert.equal(payload.totalTokens, 1030);
      assert.equal(payload.generatedAt, GENERATED_AT);
      assert.ok(payload.items.every((item) => item.estimated));
      assert.ok(payload.items.every((item) => item.group === "steps"));

      assert.deepEqual(
        payload.items.map((item) => [item.label, item.tokens]),
        [
          ["Media attachments", 560],
          ["Assistant replies", 200],
          ["User messages", 100],
          ["Tool results", 90], // (400 - 40) chars
          ["Checkpoint summary", 50],
          ["Tool calls", 20],
          ["Thinking", 10],
        ],
      );
      assert.equal(payload.items[0].meta, "3 items");

      // In `exact_db` mode, per-step rows are transcript estimates while the
      // parent category total comes from SQLite, so the mismatch note applies.
      assert.equal(payload.hasEstimatedMismatchNote, breakdownSource === "exact_db");
    }
  });

  it("labels one media attachment as '1 item' and pluralises larger counts", () => {
    const single = buildCategory("messages", {
      analysis: makeAnalysis({ mediaCount: 1, mediaTokens: 560 }),
      categoryTokens: 560,
    });
    assert.equal(itemByLabel(single.items, "Media attachments").meta, "1 item");

    const many = buildCategory("messages", {
      analysis: makeAnalysis({ mediaCount: 4, mediaTokens: 2240 }),
      categoryTokens: 2240,
    });
    assert.equal(itemByLabel(many.items, "Media attachments").meta, "4 items");
  });

  it("subtracts SKILL.md reads from tool results and omits the empty row", () => {
    const partial = buildCategory("messages", {
      analysis: makeAnalysis({
        userTextChars: 400,
        toolResultChars: 400,
        skillReadChars: 40,
      }),
      categoryTokens: 190,
    });
    assert.equal(itemByLabel(partial.items, "Tool results").tokens, 90);

    const fullySkill = buildCategory("messages", {
      analysis: makeAnalysis({
        userTextChars: 400,
        toolResultChars: 40,
        skillReadChars: 40,
      }),
      categoryTokens: 100,
    });
    assert.equal(
      fullySkill.items.some((item) => item.label === "Tool results"),
      false,
    );
  });

  it("never leaks raw text from the analysis into the payload", () => {
    const analysis = makeAnalysis({
      userTextChars: 400,
      topHeavySteps: [
        {
          stepIndex: 1,
          kind: "user",
          label: "RAW_USER_TEXT_SENTINEL",
          tokens: 10,
          estimated: true,
        },
      ],
    });
    const payload = buildCategory("messages", { analysis, categoryTokens: 100 });

    assert.equal(JSON.stringify(payload).includes("RAW_USER_TEXT_SENTINEL"), false);

    const allowedKeys = new Set(["label", "tokens", "estimated", "meta", "fileUri", "group"]);
    for (const item of payload.items) {
      for (const key of Object.keys(item)) {
        assert.ok(allowedKeys.has(key), `unexpected drilldown key: ${key}`);
      }
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Drill-down: MCP tools                                                      */
/* -------------------------------------------------------------------------- */

describe("buildCategoryDrilldown – mcp_tools", () => {
  it("sorts servers by tokens and tags them Lazy/Eager with a file URI", () => {
    const absoluteConfig = path.resolve(TEMP_DIR, "mcp_config.json");
    const config = makeConfig({
      mcpServers: [
        { name: "light", eager: false, toolCount: 2, tokens: 18, configPath: null },
        {
          name: "eager-one",
          eager: true,
          toolCount: 1,
          tokens: 500,
          configPath: absoluteConfig,
        },
        {
          name: "relative",
          eager: true,
          toolCount: 3,
          tokens: 250,
          configPath: "config/mcp.json",
        },
        { name: "heavy", eager: true, toolCount: 2, tokens: 900, configPath: absoluteConfig },
      ],
      mcpTokens: 1668,
    });

    for (const breakdownSource of ["exact_db", "estimated"] as const) {
      const payload = buildCategory("mcp_tools", {
        config,
        breakdownSource,
        categoryTokens: 1668,
      });

      assert.deepEqual(
        payload.items.map((item) => item.label),
        ["heavy", "eager-one", "relative", "light"],
      );
      assert.equal(itemByLabel(payload.items, "heavy").meta, "Eager · 2 tools");
      assert.equal(itemByLabel(payload.items, "eager-one").meta, "Eager · 1 tool");
      assert.equal(itemByLabel(payload.items, "relative").meta, "Eager · 3 tools");
      assert.equal(itemByLabel(payload.items, "light").meta, "Lazy · 2 tools");
      assert.ok(payload.items.every((item) => item.estimated));
      assert.ok(payload.items.every((item) => item.group === "servers"));
      assert.equal(payload.generatedAt, GENERATED_AT);
    }
  });

  it("omits the file URI for null, missing and relative config paths", () => {
    const config = makeConfig({
      mcpServers: [
        { name: "null-path", eager: false, toolCount: 1, tokens: 9, configPath: null },
        { name: "no-path", eager: false, toolCount: 1, tokens: 9 },
        { name: "relative-path", eager: false, toolCount: 1, tokens: 9, configPath: "mcp.json" },
        {
          name: "absolute-path",
          eager: false,
          toolCount: 1,
          tokens: 9,
          configPath: path.resolve(TEMP_DIR, "ok.json"),
        },
      ],
    });

    const payload = buildCategory("mcp_tools", { config, categoryTokens: 36 });

    for (const name of ["null-path", "no-path", "relative-path"]) {
      assert.equal(itemByLabel(payload.items, name).fileUri, undefined);
    }
    assert.ok(
      itemByLabel(payload.items, "absolute-path").fileUri?.startsWith("file:///"),
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Drill-down: skills                                                         */
/* -------------------------------------------------------------------------- */

describe("buildCategoryDrilldown – skills", () => {
  it("puts database rows first, then runtime reads, then config skill rows", () => {
    const db = makeDb([
      { type: TOKEN_GROUP.SKILLS, tokens: 300, children: [] },
      {
        type: TOKEN_GROUP.SYSTEM_PROMPT,
        tokens: 1000,
        children: [
          { name: "skills", tokens: 200 },
          { name: "identity", tokens: 500 },
        ],
      },
    ]);
    const config = makeConfig({
      skills: [
        {
          name: "alpha",
          path: path.resolve(TEMP_DIR, "alpha", "SKILL.md"),
          chars: 40,
          tokens: 10,
          source: "builtin",
        },
        {
          name: "beta",
          path: path.resolve(TEMP_DIR, "beta", "SKILL.md"),
          chars: 80,
          tokens: 20,
          source: "global",
        },
        { name: "gamma", path: "", chars: 20, tokens: 5, source: "" },
      ],
    });

    const payload = buildCategory("skills", {
      analysis: makeAnalysis({ skillReadChars: 80 }),
      db,
      config,
      breakdownSource: "exact_db",
      categoryTokens: 535,
    });

    assert.deepEqual(
      payload.items.map((item) => item.label),
      [
        "Skills (database)",
        "System prompt: skills",
        "Loaded SKILL.md reads",
        "beta",
        "alpha",
        "gamma",
      ],
    );

    const database = itemByLabel(payload.items, "Skills (database)");
    assert.equal(database.tokens, 300);
    assert.equal(database.estimated, false);

    const promptSkills = itemByLabel(payload.items, "System prompt: skills");
    assert.equal(promptSkills.tokens, 200);
    assert.equal(promptSkills.estimated, false);

    const loaded = itemByLabel(payload.items, "Loaded SKILL.md reads");
    assert.equal(loaded.tokens, 20);
    assert.equal(loaded.estimated, true);
    assert.equal(loaded.group, "steps");

    assert.equal(itemByLabel(payload.items, "beta").meta, "global");
    assert.equal(itemByLabel(payload.items, "alpha").meta, "builtin");
    assert.equal(itemByLabel(payload.items, "gamma").meta, undefined);
    assert.ok(itemByLabel(payload.items, "beta").fileUri?.startsWith("file:///"));
    assert.equal(itemByLabel(payload.items, "gamma").fileUri, undefined);
    assert.equal(payload.items.filter((item) => item.group === "skills").length, 3);
    assert.equal(payload.hasEstimatedMismatchNote, true);
    assert.equal(payload.generatedAt, GENERATED_AT);
  });

  it("ignores database rows in estimated mode", () => {
    const db = makeDb([{ type: TOKEN_GROUP.SKILLS, tokens: 300, children: [] }]);
    const payload = buildCategory("skills", {
      analysis: makeAnalysis({ skillReadChars: 80 }),
      db,
      breakdownSource: "estimated",
      categoryTokens: 20,
    });

    assert.deepEqual(
      payload.items.map((item) => item.label),
      ["Loaded SKILL.md reads"],
    );
    assert.equal(payload.hasEstimatedMismatchNote, false);
  });

  it("caps the config skill rows at 100 items", () => {
    const skills = Array.from({ length: 101 }, (_, index) => ({
      name: `skill-${String(index).padStart(3, "0")}`,
      path: "",
      chars: 4,
      tokens: index + 1,
      source: "global",
    }));

    const payload = buildCategory("skills", {
      config: makeConfig({ skills }),
      breakdownSource: "exact_db",
      categoryTokens: 1,
    });

    assert.equal(payload.items.length, 100);
    // The lightest skill (tokens = 1) is the one dropped by the cap.
    assert.equal(
      payload.items.some((item) => item.label === "skill-000"),
      false,
    );
    assert.ok(payload.items.every((item) => item.group === "skills"));
    assert.equal(payload.items[0].label, "skill-100");
  });
});

/* -------------------------------------------------------------------------- */
/* Drill-down: meta context                                                   */
/* -------------------------------------------------------------------------- */

describe("buildCategoryDrilldown – meta_context", () => {
  function metaDb(): DbConversationSnapshot {
    return makeDb([
      { type: TOKEN_GROUP.RULES, tokens: 50, children: [] },
      { type: TOKEN_GROUP.SUBAGENTS, tokens: 100, children: [] },
      { type: TOKEN_GROUP.WORKFLOWS, tokens: 200, children: [] },
      { type: TOKEN_GROUP.PLUGINS, tokens: 60, children: [] },
      { type: TOKEN_GROUP.FLOWS, tokens: 70, children: [] },
      {
        type: TOKEN_GROUP.SYSTEM_PROMPT,
        tokens: 300,
        children: [
          { name: "subagents", tokens: 20 },
          { name: "workflows", tokens: 30 },
          { name: "flows", tokens: 40 },
          { name: "skills", tokens: 210 },
        ],
      },
    ]);
  }

  function metaConfig(): ConfigScanResult {
    return makeConfig({
      metaFiles: [
        {
          label: "GEMINI.md",
          path: path.resolve(TEMP_DIR, "global", "GEMINI.md"),
          chars: 400,
          tokens: 100,
          scope: "global",
        },
        {
          label: "AGENTS.md",
          path: path.resolve(TEMP_DIR, "workspace", "AGENTS.md"),
          chars: 200,
          tokens: 50,
          scope: "workspace",
        },
      ],
    });
  }

  it("lists exact database subgroups before the estimated file rows", () => {
    const payload = buildCategory("meta_context", {
      analysis: makeAnalysis({ systemMessageChars: 40 }),
      db: metaDb(),
      config: metaConfig(),
      breakdownSource: "exact_db",
      categoryTokens: 570,
    });

    assert.deepEqual(
      payload.items.map((item) => item.label),
      [
        "Workflows",
        "Subagents",
        "Flows",
        "Plugins",
        "Rules",
        "GEMINI.md",
        "AGENTS.md",
        "System messages",
      ],
    );

    assert.equal(itemByLabel(payload.items, "Workflows").tokens, 230); // 200 + 30
    assert.equal(itemByLabel(payload.items, "Subagents").tokens, 120); // 100 + 20
    assert.equal(itemByLabel(payload.items, "Flows").tokens, 110); // 70 + 40
    assert.equal(itemByLabel(payload.items, "Plugins").tokens, 60);
    assert.equal(itemByLabel(payload.items, "Rules").tokens, 50);

    for (const label of ["Workflows", "Subagents", "Flows", "Plugins", "Rules"]) {
      assert.equal(itemByLabel(payload.items, label).estimated, false);
      assert.equal(itemByLabel(payload.items, label).group, "db");
    }

    const gemini = itemByLabel(payload.items, "GEMINI.md");
    assert.equal(gemini.tokens, 100);
    assert.equal(gemini.estimated, true);
    assert.equal(gemini.meta, "global");
    assert.equal(gemini.group, "files");
    assert.ok(gemini.fileUri?.startsWith("file:///"));

    const agents = itemByLabel(payload.items, "AGENTS.md");
    assert.equal(agents.meta, "workspace");
    assert.ok(agents.fileUri?.startsWith("file:///"));

    const systemMessages = itemByLabel(payload.items, "System messages");
    assert.equal(systemMessages.tokens, 10);
    assert.equal(systemMessages.group, "steps");

    const firstFileIndex = payload.items.findIndex((item) => item.group === "files");
    const lastDbIndex = payload.items.reduce(
      (last, item, index) => (item.group === "db" ? index : last),
      -1,
    );
    assert.ok(lastDbIndex < firstFileIndex);
    assert.equal(payload.generatedAt, GENERATED_AT);
  });

  it("has only file/step rows in estimated mode", () => {
    const payload = buildCategory("meta_context", {
      analysis: makeAnalysis({ systemMessageChars: 40 }),
      db: metaDb(),
      config: metaConfig(),
      breakdownSource: "estimated",
      categoryTokens: 160,
    });

    assert.deepEqual(
      payload.items.map((item) => item.label),
      ["GEMINI.md", "AGENTS.md", "System messages"],
    );
    assert.ok(payload.items.every((item) => item.estimated));
    assert.equal(payload.items.some((item) => item.group === "db"), false);
  });
});

/* -------------------------------------------------------------------------- */
/* Drill-down: system base                                                    */
/* -------------------------------------------------------------------------- */

describe("buildCategoryDrilldown – system_base", () => {
  /** Mirrors the `exactCategories` arithmetic of `breakdown.ts`. */
  function baseCategoryTokens(groups: readonly DbTokenGroup[]): number {
    let base = 0;
    let hasSystemPrompt = false;
    let hasSystemTools = false;

    for (const group of groups) {
      if (group.type === TOKEN_GROUP.SYSTEM_PROMPT) {
        hasSystemPrompt = true;
        let remaining = group.tokens;
        for (const child of group.children) {
          const name = child.name.toLowerCase();
          if (
            name === "skills" ||
            name === "subagents" ||
            name === "flows" ||
            name === "workflows"
          ) {
            remaining -= child.tokens;
          }
        }
        base += Math.max(0, remaining);
      } else if (group.type === TOKEN_GROUP.SYSTEM_TOOLS) {
        hasSystemTools = true;
        base += group.tokens;
      }
    }

    return hasSystemPrompt || hasSystemTools ? Math.max(0, base) : 0;
  }

  it("splits the base without double counting, so the rows sum to the category", () => {
    const groups: DbTokenGroup[] = [
      {
        type: TOKEN_GROUP.SYSTEM_PROMPT,
        tokens: 1000,
        children: [
          { name: "identity", tokens: 500 },
          { name: "skills", tokens: 200 },
          { name: "subagents", tokens: 100 },
        ],
      },
      { type: TOKEN_GROUP.SYSTEM_TOOLS, tokens: 500, children: [] },
    ];
    const categoryTokens = baseCategoryTokens(groups);
    assert.equal(categoryTokens, 1200);

    const payload = buildCategory("system_base", {
      db: makeDb(groups),
      breakdownSource: "exact_db",
      categoryTokens,
    });

    assert.deepEqual(
      payload.items.map((item) => [item.label, item.tokens]),
      [
        ["Built-in tools", 500],
        ["System prompt: identity", 500],
        ["System prompt", 200],
      ],
    );

    const sum = payload.items.reduce((acc, item) => acc + item.tokens, 0);
    assert.equal(sum, categoryTokens);
    assert.ok(payload.items.every((item) => item.estimated === false));
    assert.ok(payload.items.every((item) => item.group === "db"));
    assert.equal(payload.hasEstimatedMismatchNote, false);
  });

  it("does not emit negative rows when children consume the whole group", () => {
    const groups: DbTokenGroup[] = [
      {
        type: TOKEN_GROUP.SYSTEM_PROMPT,
        tokens: 100,
        children: [
          { name: "skills", tokens: 60 },
          { name: "subagents", tokens: 60 },
        ],
      },
    ];
    const categoryTokens = baseCategoryTokens(groups);
    assert.equal(categoryTokens, 0);

    const payload = buildCategory("system_base", {
      db: makeDb(groups),
      breakdownSource: "exact_db",
      categoryTokens,
    });

    assert.deepEqual(payload.items, []);
  });

  it("falls back to the calibrated remainder when no system groups exist", () => {
    const groups: DbTokenGroup[] = [
      { type: TOKEN_GROUP.CHAT_MESSAGES, tokens: 4000, children: [] },
      { type: TOKEN_GROUP.MCP_TOOLS, tokens: 500, children: [] },
    ];

    const payload = buildCategory("system_base", {
      db: makeDb(groups),
      breakdownSource: "exact_db",
      categoryTokens: 5500,
    });

    assert.equal(payload.items.length, 1);
    const remainder = payload.items[0];
    assert.equal(remainder.label, "System base (remainder)");
    assert.equal(remainder.tokens, 5500);
    assert.equal(remainder.estimated, false);
    assert.equal(remainder.group, "db");
  });

  it("returns one estimated calibrated row in estimated mode", () => {
    const payload = buildCategory("system_base", {
      breakdownSource: "estimated",
      categoryTokens: 1480,
    });

    assert.equal(payload.items.length, 1);
    assert.deepEqual(payload.items[0], {
      label: "System base (calibrated)",
      tokens: 1480,
      estimated: true,
      group: "steps",
    });
    assert.equal(payload.hasEstimatedMismatchNote, false);
    assert.equal(payload.generatedAt, GENERATED_AT);
  });

  it("returns no rows in estimated mode when the category total is zero", () => {
    const payload = buildCategory("system_base", {
      breakdownSource: "estimated",
      categoryTokens: 0,
    });
    assert.deepEqual(payload.items, []);
  });
});

/* -------------------------------------------------------------------------- */
/* buildCacheDiagnostics                                                      */
/* -------------------------------------------------------------------------- */

describe("buildCacheDiagnostics", () => {
  it("reports no drops for a stable window and the active step count", () => {
    const analysis = makeAnalysis({
      activePlannerSteps: [
        makeStep({ stepIndex: 1, inputTokens: 100, cacheReadTokens: 900, model: "m", createdAt: isoAt(0) }),
        makeStep({ stepIndex: 2, inputTokens: 100, cacheReadTokens: 900, model: "m", createdAt: isoAt(60_000) }),
        makeStep({ stepIndex: 3, inputTokens: 100, cacheReadTokens: 900, model: "m", createdAt: isoAt(120_000) }),
      ],
    });

    const payload = buildCache(analysis);

    assert.equal(payload.schemaVersion, SCHEMA_VERSION);
    assert.equal(payload.kind, "cache");
    assert.equal(payload.activeSteps, 3);
    assert.deepEqual(payload.drops, []);
    assert.equal(payload.generatedAt, GENERATED_AT);
  });

  it("flags the first post-checkpoint step below 50% with an exact checkpoint reason", () => {
    const analysis = makeAnalysis({
      hasCheckpoint: true,
      postCheckpointStepIndex: 7,
      activePlannerSteps: [
        makeStep({ stepIndex: 7, inputTokens: 800, cacheReadTokens: 100 }),
      ],
    });

    const payload = buildCache(analysis);

    assert.equal(payload.drops.length, 1);
    const drop = firstDrop(payload);
    assert.equal(drop.stepIndex, 7);
    assert.equal(drop.fromHitRate, null);
    assert.equal(drop.toHitRate, 100 / 900);
    assert.equal(drop.dropPoints, 0);
    assert.deepEqual(drop.reasons, [{ kind: "checkpoint", confidence: "exact" }]);
  });

  it("keeps the first post-checkpoint step when its hit rate is at least 50%", () => {
    const analysis = makeAnalysis({
      hasCheckpoint: true,
      postCheckpointStepIndex: 7,
      // 500 / 1000 is exactly the 0.50 boundary, which is not "below".
      activePlannerSteps: [
        makeStep({ stepIndex: 7, inputTokens: 500, cacheReadTokens: 500 }),
      ],
    });

    assert.deepEqual(buildCache(analysis).drops, []);
  });

  it("explains a model switch with a sanitized prev -> curr detail", () => {
    const analysis = makeAnalysis({
      activePlannerSteps: [
        makeStep({ stepIndex: 10, inputTokens: 100, cacheReadTokens: 900, model: "model-a" }),
        makeStep({ stepIndex: 20, inputTokens: 600, cacheReadTokens: 400, model: "model-b" }),
      ],
    });

    const drop = firstDrop(buildCache(analysis));

    assert.equal(drop.stepIndex, 20);
    assert.equal(drop.fromHitRate, 0.9);
    assert.equal(drop.toHitRate, 0.4);
    assert.equal(drop.dropPoints, 50);
    assert.deepEqual(drop.reasons, [
      { kind: "model_switch", confidence: "exact", detail: "model-a -> model-b" },
    ]);
  });

  it("adds an exact ttl_pause reason for a five-minute gap", () => {
    const analysis = makeAnalysis({
      activePlannerSteps: [
        makeStep({ stepIndex: 1, inputTokens: 100, cacheReadTokens: 900, createdAt: isoAt(0) }),
        makeStep({
          stepIndex: 2,
          inputTokens: 500,
          cacheReadTokens: 500,
          createdAt: isoAt(5 * 60 * 1000),
        }),
      ],
    });

    assert.deepEqual(firstDrop(buildCache(analysis)).reasons, [
      { kind: "ttl_pause", confidence: "exact", detail: "5m" },
    ]);
  });

  it("does not add ttl_pause for a gap just below five minutes", () => {
    const analysis = makeAnalysis({
      activePlannerSteps: [
        makeStep({ stepIndex: 1, inputTokens: 100, cacheReadTokens: 900, createdAt: isoAt(0) }),
        makeStep({
          stepIndex: 2,
          inputTokens: 500,
          cacheReadTokens: 500,
          createdAt: isoAt(4 * 60 * 1000 + 59 * 1000),
        }),
      ],
    });

    assert.deepEqual(
      firstDrop(buildCache(analysis)).reasons.map((reason) => reason.kind),
      ["prefix_shift"],
    );
  });

  it("adds a heuristic config_changed reason for an mtime inside the step window", () => {
    const steps = (): PlannerStepInfo[] => [
      makeStep({ stepIndex: 1, inputTokens: 100, cacheReadTokens: 900, createdAt: isoAt(0) }),
      makeStep({ stepIndex: 2, inputTokens: 500, cacheReadTokens: 500, createdAt: isoAt(60_000) }),
    ];

    const inside = buildCache(
      makeAnalysis({ activePlannerSteps: steps() }),
      makeConfig({ maxConfigMtimeMs: BASE_TIME + 30_000 }),
    );
    assert.deepEqual(firstDrop(inside).reasons, [
      { kind: "config_changed", confidence: "heuristic" },
    ]);

    // Upper bound is inclusive: a config written at the newer step counts.
    const atCurrent = buildCache(
      makeAnalysis({ activePlannerSteps: steps() }),
      makeConfig({ maxConfigMtimeMs: BASE_TIME + 60_000 }),
    );
    assert.deepEqual(
      firstDrop(atCurrent).reasons.map((reason) => reason.kind),
      ["config_changed"],
    );

    // Lower bound is exclusive: the previous step's own mtime does not count.
    const atPrevious = buildCache(
      makeAnalysis({ activePlannerSteps: steps() }),
      makeConfig({ maxConfigMtimeMs: BASE_TIME }),
    );
    assert.deepEqual(
      firstDrop(atPrevious).reasons.map((reason) => reason.kind),
      ["prefix_shift"],
    );
  });

  it("adds a heuristic system_message reason for an index strictly between the steps", () => {
    const steps = (): PlannerStepInfo[] => [
      makeStep({ stepIndex: 10, inputTokens: 100, cacheReadTokens: 900 }),
      makeStep({ stepIndex: 20, inputTokens: 500, cacheReadTokens: 500 }),
    ];

    const between = buildCache(
      makeAnalysis({ activePlannerSteps: steps(), systemMessageStepIndices: [15] }),
    );
    assert.deepEqual(firstDrop(between).reasons, [
      { kind: "system_message", confidence: "heuristic" },
    ]);

    const boundaries = buildCache(
      makeAnalysis({ activePlannerSteps: steps(), systemMessageStepIndices: [10, 20] }),
    );
    assert.deepEqual(
      firstDrop(boundaries).reasons.map((reason) => reason.kind),
      ["prefix_shift"],
    );
  });

  it("falls back to prefix_shift and keeps the 15-point IEEE-754 boundary", () => {
    const plain = buildCache(
      makeAnalysis({
        activePlannerSteps: [
          makeStep({ stepIndex: 1, inputTokens: 10, cacheReadTokens: 90 }),
          makeStep({ stepIndex: 2, inputTokens: 40, cacheReadTokens: 60 }),
        ],
      }),
    );
    const plainDrop = firstDrop(plain);
    assert.deepEqual(plainDrop.reasons, [
      { kind: "prefix_shift", confidence: "heuristic" },
    ]);
    assert.equal(plainDrop.dropPoints, 30);

    // 0.35 - 0.20 is 0.14999999999999997 in IEEE-754, but the 1e-9 tolerance
    // still counts it as the documented minimum drop.
    const boundary = buildCache(
      makeAnalysis({
        activePlannerSteps: [
          makeStep({ stepIndex: 1, inputTokens: 65, cacheReadTokens: 35 }),
          makeStep({ stepIndex: 2, inputTokens: 80, cacheReadTokens: 20 }),
        ],
      }),
    );
    assert.equal(boundary.drops.length, 1);
    const boundaryDrop = firstDrop(boundary);
    assert.equal(boundaryDrop.dropPoints, 15);
    assert.deepEqual(
      boundaryDrop.reasons.map((reason) => reason.kind),
      ["prefix_shift"],
    );
  });

  it("keeps every simultaneous reason with checkpoint first", () => {
    const analysis = makeAnalysis({
      hasCheckpoint: true,
      postCheckpointStepIndex: 20,
      systemMessageStepIndices: [15],
      activePlannerSteps: [
        makeStep({
          stepIndex: 10,
          inputTokens: 100,
          cacheReadTokens: 900,
          model: "model-a",
          createdAt: isoAt(0),
        }),
        makeStep({
          stepIndex: 20,
          inputTokens: 600,
          cacheReadTokens: 400,
          model: "model-b",
          createdAt: isoAt(10 * 60 * 1000),
        }),
      ],
    });

    const payload = buildCache(
      analysis,
      makeConfig({ maxConfigMtimeMs: BASE_TIME + 5 * 60 * 1000 }),
    );
    const drop = firstDrop(payload);

    assert.deepEqual(
      drop.reasons.map((reason) => reason.kind),
      ["checkpoint", "model_switch", "ttl_pause", "config_changed", "system_message"],
    );
    assert.deepEqual(
      drop.reasons.map((reason) => reason.confidence),
      ["exact", "exact", "exact", "heuristic", "heuristic"],
    );
    assert.equal(drop.reasons[0]?.kind, "checkpoint");
    assert.equal(
      drop.reasons.find((reason) => reason.kind === "ttl_pause")?.detail,
      "10m",
    );
    assert.equal(drop.dropPoints, 50);
  });
});
