/**
 * Unit tests for the DOM-free half of the view: the EN/RU dictionaries, the
 * number/time formatters, the copied/attached report and the 10×10 grid math.
 *
 * Components that build DOM are covered by `npm run typecheck` and the live
 * E2E pass; everything that can be asserted without a browser is asserted here.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  parseEagerServers,
  readGoalPercent,
  readGoalTokens,
  readPositiveInteger,
} from "../src/ui/components/ControlsBar.ts";
import { advisorBadgeClass } from "../src/ui/components/EfficiencyPanel.ts";
import { sliceWidthPercent } from "../src/ui/components/StackedBar.ts";
import { parseBaselineInput } from "../src/ui/components/WhatIfPanel.ts";
import {
  accuracyBadge,
  allocateGridCells,
  backgroundConversationId,
  buildAiHandoffPrompt,
  buildHandoffToolArgs,
  classifyToolResult,
  computeSparklinePoints,
  computeWhatIfSavings,
  createEmptyWhatIfSimState,
  DASH,
  efficiencyAdvisorText,
  efficiencyDirectionText,
  efficiencyGoalText,
  efficiencyStatusText,
  EN_MESSAGES,
  extractBackgroundConversationId,
  formatContextSummaryText,
  formatDeltaTokens,
  formatPercent,
  formatRelativeTime,
  formatTokens,
  formatWarningCode,
  hasDrawableBreakdown,
  isInlineSurface,
  messagesFor,
  remainingBeforeCompaction,
  resolveHandoffView,
  RU_MESSAGES,
  scaleLimit,
  sparklineThresholdY,
  t,
  whatIfMetaKey,
  type MessageKey,
  type WhatIfMcpMode,
  type WhatIfSimState,
} from "../src/ui/i18n.ts";
import {
  CATEGORY_IDS,
  DEFAULT_TALLY_SETTINGS,
  SCHEMA_VERSION,
  type BreakdownCategory,
  type BurnRatePoint,
  type ContextTallyPayload,
  type ConversationSummary,
  type TopHeavyStep,
  type WarningCode,
  type WhatIfCatalogPayload,
  type WhatIfMcpServer,
  type WhatIfMetaFile,
  type WhatIfPluginGroup,
  type WhatIfSkillItem,
} from "../src/shared/types.ts";
import { APP_VERSION } from "../src/shared/version.ts";

const BASE_TIME = Date.UTC(2026, 0, 1, 12, 0, 0);

function category(
  id: BreakdownCategory["id"],
  tokens: number,
  share: number,
  estimated = false,
): BreakdownCategory {
  return { id, tokens, share, estimated };
}

function makeCategories(): BreakdownCategory[] {
  return [
    category("messages", 60_000, 60_000 / 115_200),
    category("mcp_tools", 1_000, 1_000 / 115_200),
    category("skills", 2_000, 2_000 / 115_200),
    category("meta_context", 2_200, 2_200 / 115_200),
    category("system_base", 50_000, 50_000 / 115_200),
  ];
}

function makeHeavySteps(): TopHeavyStep[] {
  return [
    {
      stepIndex: 42,
      kind: "tool_result",
      label: "Result: read_file: app.ts",
      tokens: 12_000,
      estimated: true,
    },
    { stepIndex: 41, kind: "tool_call", label: "read_file: app.ts", tokens: 4_000, estimated: true },
    { stepIndex: 39, kind: "assistant", label: "Assistant reply", tokens: 2_500, estimated: true },
  ];
}

function makePayload(overrides: Partial<ContextTallyPayload> = {}): ContextTallyPayload {
  return {
    schemaVersion: SCHEMA_VERSION,
    status: "ok",
    generatedAt: new Date(BASE_TIME).toISOString(),
    conversation: {
      id: "chat-1",
      title: "Refactor auth flow",
      updatedAt: new Date(BASE_TIME).toISOString(),
      generation: "gen3",
      model: "gemini-4-neon",
      hasAnnotation: true,
      isSubagent: false,
    },
    totalPromptTokens: 115_200,
    contextWindowTokens: 512_000,
    usedFraction: 115_200 / 512_000,
    generation: "gen3",
    categories: makeCategories(),
    cache: {
      lastTurnHitRate: 0.625,
      activeWindowHitRate: 0.55,
      cacheReadTokens: 62_500,
      inputTokens: 52_700,
    },
    warnings: [],
    effectiveLimitTokens: 512_000,
    effectiveLimitSource: "db_request_budget",
    nativeWindowTokens: 1_048_576,
    outputTokens: 1_200,
    breakdownSource: "exact_db",
    compaction: {
      count: 2,
      lastBeforeTokens: 500_000,
      lastAfterTokens: 120_000,
      lastSavedTokens: 380_000,
      totalSavedTokens: 700_000,
    },
    topHeavySteps: makeHeavySteps(),
    conversations: [],
    settings: {
      language: DEFAULT_TALLY_SETTINGS.language,
      surfaces: { ...DEFAULT_TALLY_SETTINGS.surfaces },
      windowLimitOverrides: {},
      modelWindowOverrides: {},
      eagerMcpServers: [],
      pinnedConversationId: null,
    },
    revision: "rev-1",
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* Dictionaries                                                               */
/* -------------------------------------------------------------------------- */

describe("EN/RU dictionaries", () => {
  const englishKeys = Object.keys(EN_MESSAGES) as MessageKey[];
  const russianKeys = Object.keys(RU_MESSAGES) as MessageKey[];

  it("defines the same key set in both locales", () => {
    assert.ok(englishKeys.length > 60, `only ${englishKeys.length} keys`);
    assert.deepEqual([...russianKeys].sort(), [...englishKeys].sort());
  });

  it("has no empty strings", () => {
    for (const key of englishKeys) {
      assert.ok(EN_MESSAGES[key].trim().length > 0, `empty EN value for "${key}"`);
      assert.ok(RU_MESSAGES[key].trim().length > 0, `empty RU value for "${key}"`);
    }
  });

  it("keeps placeholders in both locales", () => {
    for (const key of englishKeys) {
      const english = EN_MESSAGES[key].match(/\{(\w+)\}/g) ?? [];
      const russian = RU_MESSAGES[key].match(/\{(\w+)\}/g) ?? [];
      assert.deepEqual(russian.sort(), english.sort(), `placeholder mismatch for "${key}"`);
    }
  });

  it("falls back to English for unknown locales", () => {
    assert.equal(messagesFor("de"), EN_MESSAGES);
    assert.equal(messagesFor(null), EN_MESSAGES);
    assert.equal(messagesFor("ru"), RU_MESSAGES);
    assert.equal(t("de", "header.model"), "Model");
    assert.equal(t("ru", "header.model"), "Модель");
  });

  it("labels the auto-follow option in both locales", () => {
    assert.equal(EN_MESSAGES["controls.autoLatest"], "Auto (latest)");
    assert.equal(RU_MESSAGES["controls.autoLatest"], "Авто (последний)");
  });

  it("marks the inline card as on-request in both locales", () => {
    // The card is rendered only when the model calls
    // `show_context_inline`; the label must not promise auto-attachment.
    assert.match(EN_MESSAGES["controls.surface.inline"], /on request/);
    assert.match(RU_MESSAGES["controls.surface.inline"], /по запросу/);
    assert.match(EN_MESSAGES["controls.restartRequired"], /ask the agent to show context/);
    assert.match(RU_MESSAGES["controls.restartRequired"], /попросите агента показать контекст/);
  });

  it("interpolates known placeholders and keeps unknown ones", () => {
    assert.equal(
      t("en", "header.remaining", { tokens: "396.8K" }),
      "396.8K left before compaction",
    );
    assert.equal(t("ru", "header.remaining", { tokens: "396.8K" }), "396.8K до компакции");
    assert.equal(t("en", "heavy.step", { index: 7 }), "step 7");
    // A missing parameter leaves the raw placeholder instead of "undefined".
    assert.equal(t("en", "heavy.step", {}), "step {index}");
  });
});

/* -------------------------------------------------------------------------- */
/* Inline surface detection                                                   */
/* -------------------------------------------------------------------------- */

describe("isInlineSurface", () => {
  it("trusts the payload marker set by show_context_inline", () => {
    assert.equal(isInlineSurface({ surface: "inline" }, undefined), true);
    assert.equal(isInlineSurface({ surface: "inline" }, null), true);
    // The marker wins even when the host context claims a full dashboard.
    assert.equal(isInlineSurface({ surface: "inline" }, { containerDimensions: {} }), true);
  });

  it("does not treat a panel payload as inline", () => {
    assert.equal(isInlineSurface({ surface: "panel" }, undefined), false);
    assert.equal(isInlineSurface({ surface: "panel" }, {}), false);
    assert.equal(isInlineSurface({}, undefined), false);
    assert.equal(isInlineSurface(null, undefined), false);
    assert.equal(isInlineSurface(undefined, undefined), false);
  });

  it("never matches displayMode alone", () => {
    // Antigravity sends displayMode: "inline" on every surface, including the
    // global dashboard, so it must not be a signal on its own.
    assert.equal(isInlineSurface(undefined, { displayMode: "inline" }), false);
    assert.equal(isInlineSurface({}, { displayMode: "inline" }), false);
    assert.equal(
      isInlineSurface(undefined, { displayMode: "inline", containerDimensions: {} }),
      false,
    );
  });

  it("treats a bounded container height as the inline fallback", () => {
    assert.equal(
      isInlineSurface(undefined, {
        displayMode: "inline",
        containerDimensions: { maxHeight: 800 },
      }),
      true,
    );
    assert.equal(
      isInlineSurface(undefined, { containerDimensions: { maxHeight: 380 } }),
      true,
    );
  });

  it("rejects unusable maxHeight values", () => {
    for (const maxHeight of [0, -10, Number.NaN, "800", null]) {
      assert.equal(
        isInlineSurface(undefined, { containerDimensions: { maxHeight } }),
        false,
        `maxHeight ${String(maxHeight)} must not mark the surface inline`,
      );
    }
    assert.equal(isInlineSurface(undefined, { containerDimensions: null }), false);
    assert.equal(isInlineSurface(undefined, { containerDimensions: [] }), false);
    assert.equal(isInlineSurface(undefined, []), false);
    assert.equal(isInlineSurface(undefined, "inline"), false);
  });
});

/* -------------------------------------------------------------------------- */
/* Formatting                                                                 */
/* -------------------------------------------------------------------------- */

describe("formatTokens", () => {
  it("formats compact token counts", () => {
    assert.equal(formatTokens(0), "0");
    assert.equal(formatTokens(999), "999");
    assert.equal(formatTokens(12_345), "12.3K");
    assert.equal(formatTokens(1_048_576), "1.05M");
    assert.equal(formatTokens(512_000), "512K");
    assert.equal(formatTokens(1_000), "1K");
    assert.equal(formatTokens(-1_500), "-1.5K");
  });

  it("switches to M before the K form would render a 4-digit count", () => {
    assert.equal(formatTokens(999_949), "999.9K");
    assert.equal(formatTokens(999_950), "1M");
    assert.equal(formatTokens(999_999), "1M");
    assert.equal(formatTokens(-999_950), "-1M");
    // Lower tiers stay on K exactly as before.
    assert.equal(formatTokens(512_000), "512K");
  });

  it("renders a dash for missing values", () => {
    assert.equal(formatTokens(null), DASH);
    assert.equal(formatTokens(undefined), DASH);
    assert.equal(formatTokens(Number.NaN), DASH);
    assert.equal(formatTokens(Number.POSITIVE_INFINITY), DASH);
  });
});

describe("formatPercent", () => {
  it("formats fractions with trimmed zeroes", () => {
    assert.equal(formatPercent(0), "0%");
    assert.equal(formatPercent(0.225), "22.5%");
    assert.equal(formatPercent(1), "100%");
    assert.equal(formatPercent(0.1999), "20%");
    assert.equal(formatPercent(0.2, 0), "20%");
  });

  it("renders a dash for missing values", () => {
    assert.equal(formatPercent(null), DASH);
    assert.equal(formatPercent(undefined), DASH);
    assert.equal(formatPercent(Number.NaN), DASH);
  });
});

describe("formatRelativeTime", () => {
  it("describes recent timestamps in both locales", () => {
    const now = BASE_TIME;
    assert.equal(
      formatRelativeTime(new Date(now - 5_000).toISOString(), "en", now),
      "just now",
    );
    assert.equal(
      formatRelativeTime(new Date(now - 5 * 60_000).toISOString(), "en", now),
      "5 min ago",
    );
    assert.equal(
      formatRelativeTime(new Date(now - 3 * 3_600_000).toISOString(), "en", now),
      "3 h ago",
    );
    assert.equal(
      formatRelativeTime(new Date(now - 2 * 86_400_000).toISOString(), "en", now),
      "2 d ago",
    );
    assert.equal(
      formatRelativeTime(new Date(now - 5 * 60_000).toISOString(), "ru", now),
      "5 мин назад",
    );
  });

  it("renders a dash for invalid input", () => {
    assert.equal(formatRelativeTime(null, "en", BASE_TIME), DASH);
    assert.equal(formatRelativeTime("not-a-date", "en", BASE_TIME), DASH);
  });
});

/* -------------------------------------------------------------------------- */
/* Badges, limits                                                             */
/* -------------------------------------------------------------------------- */

describe("accuracy badges", () => {
  it("maps every payload state to a badge", () => {
    assert.equal(accuracyBadge("en", makePayload()).label, "Exact (DB)");
    assert.equal(
      accuracyBadge("en", makePayload({ breakdownSource: "estimated" })).label,
      "Estimated",
    );
    assert.equal(
      accuracyBadge("en", makePayload({ breakdownSource: "estimated", generation: "gen1" }))
        .label,
      "Legacy Gen 1",
    );
    assert.equal(accuracyBadge("en", makePayload({ status: "empty" })).label, "Empty 0%");
    assert.equal(
      accuracyBadge("en", makePayload({ status: "post_compaction" })).label,
      "Post-compaction",
    );
    assert.equal(accuracyBadge("en", makePayload({ status: "partial" })).label, "Partial");
    assert.equal(accuracyBadge("en", makePayload({ status: "no_tokens" })).label, "Legacy Gen 1");
    assert.equal(accuracyBadge("ru", makePayload()).label, "Точно (БД)");
  });
});

describe("Dual Cap helpers", () => {
  it("chooses the denominator for each scale", () => {
    const payload = makePayload();
    assert.equal(scaleLimit(payload, "compaction"), 512_000);
    assert.equal(scaleLimit(payload, "native"), 1_048_576);
    assert.equal(
      scaleLimit(
        makePayload({ nativeWindowTokens: null, effectiveLimitTokens: 256_000 }),
        "native",
      ),
      256_000,
    );
  });

  it("computes the remaining tokens before compaction", () => {
    assert.equal(remainingBeforeCompaction(makePayload()), 512_000 - 115_200);
    assert.equal(
      remainingBeforeCompaction(
        makePayload({ totalPromptTokens: 900_000, effectiveLimitTokens: 512_000 }),
      ),
      0,
    );
    assert.equal(
      remainingBeforeCompaction(makePayload({ effectiveLimitTokens: null })),
      null,
    );
    assert.equal(remainingBeforeCompaction(makePayload({ totalPromptTokens: null })), null);
  });

  it("knows when a breakdown can be drawn", () => {
    assert.equal(hasDrawableBreakdown(makePayload()), true);
    assert.equal(hasDrawableBreakdown(makePayload({ categories: [] })), false);
    assert.equal(
      hasDrawableBreakdown(makePayload({ categories: [], status: "empty" })),
      false,
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Report text                                                                */
/* -------------------------------------------------------------------------- */

describe("formatContextSummaryText", () => {
  it("reports both caps, the remainder and the heaviest steps", () => {
    const payload = makePayload();
    const text = formatContextSummaryText(payload, "en");
    const lines = text.split("\n");

    assert.equal(lines[0], "Context Tally — Refactor auth flow");
    assert.ok(lines.includes("Model: gemini-4-neon"));
    assert.ok(lines.includes("Context: 115.2K / 512K (22.5%)"));
    assert.ok(lines.includes("396.8K left before compaction"));
    assert.ok(lines.includes("Native window: 1.05M (limit from DB budget)"));

    assert.ok(lines.includes("Categories:"));
    assert.ok(lines.some((line) => line.startsWith("- Messages: 60K (52.1%, exact)")));
    assert.ok(lines.some((line) => line.startsWith("- System base: 50K (43.4%, exact)")));

    assert.ok(lines.includes("Cache: last turn 62.5% · window avg 55%"));
    assert.ok(lines.includes("Compactions: 2 · Total saved: 700K"));

    assert.ok(lines.includes("Heaviest steps:"));
    assert.ok(
      lines.some((line) =>
        line.includes('1. Tool result · "Result: read_file: app.ts" · step 42 · 12K'),
      ),
    );
    assert.ok(lines.some((line) => line.startsWith("3. Assistant")));

    assert.ok(text.length < 2_000, `report is ${text.length} characters`);
  });

  it("localises the whole report", () => {
    const text = formatContextSummaryText(makePayload(), "ru");
    assert.ok(text.startsWith("Context Tally — Refactor auth flow"));
    assert.ok(text.includes("Модель: gemini-4-neon"));
    assert.ok(text.includes("396.8K до компакции"));
    assert.ok(text.includes("Нативное окно: 1.05M (лимит: Бюджет из БД)"));
    assert.ok(text.includes("Категории:"));
    assert.ok(text.includes("Кэш: последний ход 62.5% · среднее в окне 55%"));
    assert.ok(text.includes("Самые тяжёлые шаги:"));
  });

  it("never includes free-form payload fields", () => {
    const payload = makePayload({
      // Server-side warnings are English diagnostics, not report content, and
      // must never leak through the clipboard / model-context path.
      warnings: ["Authorization: Bearer super-secret-value"],
    });
    const text = formatContextSummaryText(payload, "en");
    assert.equal(text.includes("super-secret-value"), false);
    assert.equal(text.includes("Authorization"), false);
    assert.equal(/eyJ[A-Za-z0-9_-]{4,}/.test(text), false);
  });

  it("describes an empty chat without a fabricated percentage", () => {
    const payload = makePayload({
      status: "empty",
      totalPromptTokens: 0,
      usedFraction: 0,
      categories: [],
      breakdownSource: "none",
      cache: {
        lastTurnHitRate: null,
        activeWindowHitRate: null,
        cacheReadTokens: null,
        inputTokens: null,
      },
      compaction: {
        count: 0,
        lastBeforeTokens: null,
        lastAfterTokens: null,
        lastSavedTokens: null,
        totalSavedTokens: 0,
      },
      topHeavySteps: [],
    });

    const text = formatContextSummaryText(payload, "en");
    assert.ok(text.includes("State: Empty chat (0%)"));
    assert.ok(text.includes("Context: 0 / 512K (0%)"));
    assert.ok(text.includes("Categories: No category breakdown"));
    assert.equal(text.includes("Cache:"), false);
    assert.equal(text.includes("Heaviest steps:"), false);
  });

  it("reports post-compaction, legacy and partial states", () => {
    const postCompaction = formatContextSummaryText(
      makePayload({
        status: "post_compaction",
        totalPromptTokens: null,
        usedFraction: null,
        categories: [],
        breakdownSource: "none",
      }),
      "en",
    );
    assert.ok(postCompaction.includes("State: Post-compaction, updates on the next turn"));
    assert.equal(postCompaction.includes("Context:"), false);
    assert.equal(postCompaction.includes("left before compaction"), false);

    const legacy = formatContextSummaryText(
      makePayload({
        status: "no_tokens",
        totalPromptTokens: null,
        usedFraction: null,
        categories: [],
        breakdownSource: "none",
      }),
      "en",
    );
    assert.ok(legacy.includes("State: No token data (legacy log format)"));

    const partial = formatContextSummaryText(makePayload({ status: "partial" }), "en");
    assert.ok(partial.includes("State: Partial data"));
  });

  it("keeps an exact token count when the limit is unknown", () => {
    const payload = makePayload({
      totalPromptTokens: 5_000,
      usedFraction: null,
      effectiveLimitTokens: null,
      effectiveLimitSource: "unknown",
      nativeWindowTokens: null,
      categories: [category("messages", 5_000, 1, true)],
      breakdownSource: "estimated",
      cache: {
        lastTurnHitRate: null,
        activeWindowHitRate: null,
        cacheReadTokens: null,
        inputTokens: null,
      },
    });

    const text = formatContextSummaryText(payload, "en");
    assert.ok(text.includes("Context: 5K"));
    assert.equal(text.includes("(—)"), false);
    assert.equal(text.includes("left before compaction"), false);
    assert.equal(text.includes("Native window:"), false);
  });
});

/* -------------------------------------------------------------------------- */
/* 10×10 grid                                                                 */
/* -------------------------------------------------------------------------- */

describe("allocateGridCells", () => {
  it("always accounts for exactly 100 cells", () => {
    const cases: Array<{
      name: string;
      categories: BreakdownCategory[];
      used: number | null;
    }> = [
      { name: "no categories", categories: [], used: 0.5 },
      { name: "single slice", categories: [category("messages", 1000, 1)], used: 0 },
      {
        name: "dominant and tiny",
        categories: [category("messages", 999, 0.999), category("mcp_tools", 1, 0.001)],
        used: 1,
      },
      {
        name: "five equal at 37%",
        categories: [
          category("messages", 200, 0.2),
          category("mcp_tools", 200, 0.2),
          category("skills", 200, 0.2),
          category("meta_context", 200, 0.2),
          category("system_base", 200, 0.2),
        ],
        used: 0.37,
      },
      {
        name: "sub-percent slices",
        categories: [
          category("messages", 9_964, 0.9964),
          category("mcp_tools", 9, 0.0009),
          category("skills", 9, 0.0009),
          category("meta_context", 9, 0.0009),
          category("system_base", 9, 0.0009),
        ],
        used: 0.001,
      },
      { name: "over-full usage", categories: makeCategories(), used: 1.4 },
      { name: "unknown usage", categories: makeCategories(), used: null },
      {
        name: "zero-token slice",
        categories: [category("messages", 1_000, 1), category("mcp_tools", 0, 0)],
        used: 0.8,
      },
    ];

    for (const { name, categories, used } of cases) {
      const allocation = allocateGridCells(categories, used);
      const filled = allocation.cells.reduce((acc, value) => acc + value, 0);

      assert.equal(filled, allocation.filled, `${name}: filled mismatch`);
      assert.equal(filled + allocation.empty, 100, `${name}: total is not 100`);
      assert.ok(allocation.empty >= 0, `${name}: negative free space`);

      categories.forEach((entry, index) => {
        if (entry.tokens > 0) {
          assert.ok(allocation.cells[index] >= 1, `${name}: ${entry.id} got no cell`);
        } else {
          assert.equal(allocation.cells[index], 0, `${name}: empty ${entry.id} took a cell`);
        }
      });
    }
  });

  it("honours the used fraction and proportional shares", () => {
    const categories = [category("messages", 750, 0.75), category("mcp_tools", 250, 0.25)];

    const half = allocateGridCells(categories, 0.5);
    assert.equal(half.filled, 50);
    assert.equal(half.empty, 50);
    assert.deepEqual(half.cells, [38, 12]);

    const quarter = allocateGridCells(categories, 0.25);
    assert.equal(quarter.filled, 25);
    assert.deepEqual(quarter.cells, [19, 6]);

    const full = allocateGridCells(categories, 1);
    assert.equal(full.filled, 100);
    assert.deepEqual(full.cells, [75, 25]);
  });

  it("never draws an empty grid for a non-empty breakdown", () => {
    const allocation = allocateGridCells([category("messages", 100_000, 1)], 0);
    assert.equal(allocation.filled, 1);
    assert.equal(allocation.empty, 99);
  });
});

/* -------------------------------------------------------------------------- */
/* Stacked bar widths                                                         */
/* -------------------------------------------------------------------------- */

describe("sliceWidthPercent", () => {
  it("scales every slice by the clamped fill so the bar matches the header", () => {
    const widths = makeCategories().map((entry) => sliceWidthPercent(0.225, entry.share));
    const total = widths.reduce((sum, width) => sum + width, 0);
    assert.ok(Math.abs(total - 22.5) < 1e-9, `slices add up to ${total}%`);
  });

  it("never overflows the track", () => {
    assert.equal(sliceWidthPercent(1, 1), 100);
    assert.equal(sliceWidthPercent(1.4, 1), 100);
    assert.equal(sliceWidthPercent(0.5, 3), 100);
    assert.equal(sliceWidthPercent(Number.NaN, 0.5), 0);
  });

  it("matches the filled cells of the 10×10 grid", () => {
    const categories = makeCategories();
    const fill = 0.225;
    const slicePercent = categories.reduce(
      (sum, entry) => sum + sliceWidthPercent(fill, entry.share),
      0,
    );
    const grid = allocateGridCells(categories, fill);

    assert.ok(Math.abs(slicePercent - fill * 100) < 1e-9, `bar is ${slicePercent}%`);
    assert.equal(grid.filled, Math.round(fill * 100));
  });
});

/* -------------------------------------------------------------------------- */
/* Settings input parsing                                                     */
/* -------------------------------------------------------------------------- */

describe("settings inputs", () => {
  it("accepts only positive integers for limits", () => {
    assert.equal(readPositiveInteger("512000"), 512_000);
    assert.equal(readPositiveInteger(" 1000 "), 1_000);
    assert.equal(readPositiveInteger(""), null);
    assert.equal(readPositiveInteger("0"), null);
    assert.equal(readPositiveInteger("-5"), null);
    assert.equal(readPositiveInteger("12.5"), null);
    assert.equal(readPositiveInteger("abc"), null);
    assert.equal(readPositiveInteger("1e6"), null);
  });

  it("normalises the comma-separated Eager server list", () => {
    assert.deepEqual(parseEagerServers("context7, dbhub ,, context7"), [
      "context7",
      "dbhub",
    ]);
    assert.deepEqual(parseEagerServers("   "), []);
    assert.deepEqual(parseEagerServers("alpha"), ["alpha"]);
  });

  it("converts percent goals to ratios and clears an empty field", () => {
    assert.equal(readGoalPercent("30"), 0.3);
    assert.equal(readGoalPercent(" 12.5 "), 0.125);
    assert.equal(readGoalPercent("0"), 0);
    assert.equal(readGoalPercent("100"), 1);
    assert.equal(readGoalPercent(""), null);
    assert.equal(readGoalPercent("   "), null);
    for (const invalid of ["101", "-1", "abc", "1e2", "12,5"]) {
      assert.equal(readGoalPercent(invalid), undefined, `accepted ${invalid}`);
    }
  });

  it("parses tokens-per-step goals inside the storage range", () => {
    assert.equal(readGoalTokens("50000"), 50_000);
    assert.equal(readGoalTokens("1"), 1);
    assert.equal(readGoalTokens("10000000"), 10_000_000);
    assert.equal(readGoalTokens(""), null);
    for (const invalid of ["0", "-1", "10000001", "12.5", "abc", "1e6"]) {
      assert.equal(readGoalTokens(invalid), undefined, `accepted ${invalid}`);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* v0.2.0 step deltas                                                         */
/* -------------------------------------------------------------------------- */

describe("formatDeltaTokens", () => {
  it("formats positive and negative deltas with an explicit sign", () => {
    assert.equal(formatDeltaTokens(14_200), "+14.2K");
    assert.equal(formatDeltaTokens(500), "+500");
    assert.equal(formatDeltaTokens(-1_500), "-1.5K");
    assert.equal(formatDeltaTokens(-200), "-200");
    assert.equal(formatDeltaTokens(1_050_000), "+1.05M");
  });

  it("renders a plain zero for values that round to nothing", () => {
    assert.equal(formatDeltaTokens(0), "0");
    // A negative fraction rounds to -0; the badge must never show "-0".
    assert.equal(formatDeltaTokens(-0.1), "0");
    assert.equal(formatDeltaTokens(0.4), "0");
  });

  it("renders a dash for missing values", () => {
    assert.equal(formatDeltaTokens(null), DASH);
    assert.equal(formatDeltaTokens(undefined), DASH);
    assert.equal(formatDeltaTokens(Number.NaN), DASH);
    assert.equal(formatDeltaTokens(Number.POSITIVE_INFINITY), DASH);
    assert.equal(formatDeltaTokens(Number.NEGATIVE_INFINITY), DASH);
  });
});

/* -------------------------------------------------------------------------- */
/* Sparkline threshold line                                                   */
/* -------------------------------------------------------------------------- */

describe("sparklineThresholdY", () => {
  it("rejects unusable tokens, scales and heights", () => {
    for (const tokens of [null, undefined, 0, -5, Number.NaN]) {
      assert.equal(
        sparklineThresholdY(tokens, 1_000, 50),
        null,
        `tokens ${String(tokens)} must not draw a threshold`,
      );
    }
    for (const maxYTokens of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(
        sparklineThresholdY(500, maxYTokens, 50),
        null,
        `maxY ${String(maxYTokens)} must not draw a threshold`,
      );
    }
    for (const height of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(
        sparklineThresholdY(500, 1_000, height),
        null,
        `height ${String(height)} must not draw a threshold`,
      );
    }
  });

  it("maps token counts onto the padded Y range", () => {
    const height = 50;
    // The top of the scale sits exactly on the default pad.
    assert.equal(sparklineThresholdY(1_000, 1_000, height), 6);
    // A tiny value hugs the bottom line but never crosses the pad.
    const bottom = sparklineThresholdY(1, 1_000, height);
    assert.ok(bottom !== null);
    assert.ok(bottom > height / 2, `bottom ${bottom} must be below the midline`);
    assert.ok(bottom <= height - 6, `bottom ${bottom} must stay above the pad`);
    // Half of the max is the midpoint of the padded inner range.
    const middle = sparklineThresholdY(500, 1_000, height);
    assert.ok(middle !== null);
    assert.ok(Math.abs(middle - (6 + (height - 12) / 2)) < 0.001, `middle is ${middle}`);
  });

  it("clamps values above the max to the top pad", () => {
    const top = sparklineThresholdY(2_000, 1_000, 50);
    assert.equal(top, 6);
    assert.ok(top !== null && top >= 0, "threshold must never go negative");
  });
});

/* -------------------------------------------------------------------------- */
/* Sparkline geometry                                                         */
/* -------------------------------------------------------------------------- */

describe("computeSparklinePoints", () => {
  function seriesOf(...points: Array<[number, number, number]>): BurnRatePoint[] {
    return points.map(([stepIndex, totalTokens, deltaTokens]) => ({
      stepIndex,
      totalTokens,
      deltaTokens,
    }));
  }

  function assertEmptyGeometry(geometry: ReturnType<typeof computeSparklinePoints>): void {
    assert.deepEqual(geometry.points, []);
    assert.equal(geometry.polyline, "");
    assert.equal(geometry.areaPolygon, "");
    assert.equal(geometry.maxYTokens, 0);
    assert.equal(geometry.thresholdY, null);
  }

  it("returns empty geometry for series shorter than two points", () => {
    assertEmptyGeometry(computeSparklinePoints([], 100, 50, null));
    assertEmptyGeometry(computeSparklinePoints(seriesOf([1, 10_000, 0]), 100, 50, null));
  });

  it("returns empty geometry for an unusable viewport", () => {
    const series = seriesOf([1, 10_000, 0], [2, 20_000, 10_000]);
    for (const width of [0, -10, Number.NaN]) {
      assertEmptyGeometry(computeSparklinePoints(series, width, 50, null));
    }
    for (const height of [0, -10, Number.NaN]) {
      assertEmptyGeometry(computeSparklinePoints(series, 100, height, null));
    }
  });

  it("lays a normal series out inside the padded viewBox", () => {
    const series = seriesOf(
      [1, 10_000, 0],
      [2, 20_000, 10_000],
      [3, 30_000, 10_000],
      [4, 40_000, 10_000],
    );
    const geometry = computeSparklinePoints(series, 100, 50, null);
    const first = geometry.points[0];
    const last = geometry.points[geometry.points.length - 1];

    assert.equal(geometry.points.length, series.length);
    assert.equal(first.x, 4);
    assert.equal(last.x, 96);
    for (const point of geometry.points) {
      assert.ok(point.y >= 6 && point.y <= 44, `y ${point.y} is outside the padded range`);
    }

    const pairs = geometry.polyline.split(" ");
    assert.equal(pairs.length, series.length);
    for (const pair of pairs) {
      assert.match(pair, /^\d+\.\d,\d+\.\d$/);
    }

    assert.ok(geometry.areaPolygon.startsWith(`${first.x.toFixed(1)},44.0 `));
    assert.ok(geometry.areaPolygon.endsWith(` ${last.x.toFixed(1)},44.0`));
    assert.equal(geometry.maxYTokens, 40_000);
    assert.equal(geometry.thresholdY, null);
  });

  it("widens the Y scale to the compaction cap", () => {
    const series = seriesOf(
      [1, 10_000, 0],
      [2, 20_000, 10_000],
      [3, 30_000, 10_000],
      [4, 40_000, 10_000],
    );
    const cap = 1_000_000;
    const geometry = computeSparklinePoints(series, 100, 50, cap);

    assert.equal(geometry.maxYTokens, cap);
    assert.ok(geometry.thresholdY !== null);
    const expected = sparklineThresholdY(cap, cap, 50);
    assert.ok(expected !== null);
    assert.ok(Math.abs(geometry.thresholdY - expected) < 0.001);
    // A cap equal to the scale maximum sits on the top pad.
    assert.equal(geometry.thresholdY, 6);
  });

  it("ignores a non-positive cap", () => {
    const series = seriesOf([1, 10_000, 0], [2, 20_000, 10_000]);
    for (const cap of [0, -5, Number.NaN]) {
      const geometry = computeSparklinePoints(series, 100, 50, cap);
      assert.equal(geometry.thresholdY, null, `cap ${String(cap)} must not draw a threshold`);
      assert.equal(geometry.maxYTokens, 20_000);
    }
  });

  it("flags only an interior spike above 2.5x the median delta", () => {
    // Index 0 has a huge delta but is never eligible: a spike needs a prior point.
    const series = seriesOf(
      [1, 5_000, 5_000],
      [2, 5_100, 100],
      [3, 5_200, 100],
      [4, 6_100, 900],
      [5, 6_200, 100],
    );
    const geometry = computeSparklinePoints(series, 100, 50, null);

    assert.equal(geometry.points[0].isSpike, false);
    assert.equal(geometry.points[1].isSpike, false);
    assert.equal(geometry.points[2].isSpike, false);
    assert.equal(geometry.points[3].isSpike, true);
    assert.equal(geometry.points[4].isSpike, false);
  });

  it("never flags a spike in a flat or shrinking series", () => {
    const flat = computeSparklinePoints(
      seriesOf([1, 10_000, 0], [2, 10_000, 0], [3, 10_000, 0], [4, 10_000, 0]),
      100,
      50,
      null,
    );
    assert.equal(
      flat.points.every((point) => point.isSpike === false),
      true,
    );

    const shrinking = computeSparklinePoints(
      seriesOf([1, 10_000, 0], [2, 9_000, -1_000], [3, 8_000, -1_000]),
      100,
      50,
      null,
    );
    assert.equal(
      shrinking.points.every((point) => point.isSpike === false),
      true,
    );
  });
});

/* -------------------------------------------------------------------------- */
/* v0.2.0 report lines                                                        */
/* -------------------------------------------------------------------------- */

describe("formatContextSummaryText (v0.2.0 burn rate and session)", () => {
  function withBurnAndSession(
    burnOverrides: Partial<NonNullable<ContextTallyPayload["burnRate"]>> = {},
    totalsOverrides: Partial<NonNullable<ContextTallyPayload["sessionTotals"]>> = {},
  ): ContextTallyPayload {
    return makePayload({
      burnRate: {
        series: [],
        tokensPerAgentStep: 2_000,
        tokensPerUserTurn: 7_500,
        estAgentStepsLeft: 12,
        estUserTurnsLeft: 4,
        ...burnOverrides,
      },
      sessionTotals: {
        inputTokens: 500_000,
        cacheReadTokens: 400_000,
        outputTokens: 9_000,
        cacheSavedTokens: 400_000,
        plannerSteps: 7,
        partial: false,
        ...totalsOverrides,
      },
    });
  }

  it("reports the burn rate and session totals in English", () => {
    const lines = formatContextSummaryText(withBurnAndSession(), "en").split("\n");

    const burnLine = lines.find((line) => line.startsWith("Burn rate: "));
    assert.ok(burnLine, "missing burn rate line");
    assert.ok(burnLine.includes("~2K / step"));
    assert.ok(burnLine.includes("~7.5K / turn"));
    assert.ok(burnLine.includes("~12 steps left"));
    // A step estimate wins over the turn estimate.
    assert.equal(burnLine.includes("turns left"), false);

    const sessionLine = lines.find((line) => line.startsWith("Session: "));
    assert.ok(sessionLine, "missing session line");
    assert.ok(sessionLine.includes("7 steps"));
    assert.ok(sessionLine.includes("400K saved by cache"));
  });

  it("localises the burn rate and session totals", () => {
    const lines = formatContextSummaryText(withBurnAndSession(), "ru").split("\n");

    const burnLine = lines.find((line) => line.startsWith("Скорость роста: "));
    assert.ok(burnLine, "missing burn rate line");
    assert.ok(burnLine.includes("~2K / шаг"));
    assert.ok(burnLine.includes("~7.5K / запрос"));
    assert.ok(burnLine.includes("~12 шагов до лимита"));
    assert.equal(burnLine.includes("запросов до лимита"), false);

    const sessionLine = lines.find((line) => line.startsWith("Сессия: "));
    assert.ok(sessionLine, "missing session line");
    assert.ok(sessionLine.includes("7 шагов"));
    assert.ok(sessionLine.includes("400K"));
  });

  it("falls back to turns left when no step estimate is known", () => {
    const payload = withBurnAndSession({ estAgentStepsLeft: null, estUserTurnsLeft: 4 });

    const english = formatContextSummaryText(payload, "en").split("\n");
    const englishLine = english.find((line) => line.startsWith("Burn rate: "));
    assert.ok(englishLine);
    assert.ok(englishLine.includes("~4 turns left"));

    const russian = formatContextSummaryText(payload, "ru").split("\n");
    const russianLine = russian.find((line) => line.startsWith("Скорость роста: "));
    assert.ok(russianLine);
    assert.ok(russianLine.includes("~4 запросов до лимита"));
  });

  it("marks a partial session as tail-only", () => {
    const payload = withBurnAndSession({}, { partial: true });

    const english = formatContextSummaryText(payload, "en").split("\n");
    const englishLine = english.find((line) => line.startsWith("Session: "));
    assert.ok(englishLine);
    assert.ok(englishLine.includes("7+ steps"));
    assert.ok(englishLine.includes("(tail only)"));

    const russian = formatContextSummaryText(payload, "ru").split("\n");
    const russianLine = russian.find((line) => line.startsWith("Сессия: "));
    assert.ok(russianLine);
    assert.ok(russianLine.includes("7+ шагов"));
    assert.ok(russianLine.includes("(только хвост)"));
  });

  it("omits burn rate and session lines when the data is missing", () => {
    for (const payload of [
      makePayload(),
      makePayload({ burnRate: null, sessionTotals: null }),
    ]) {
      for (const locale of ["en", "ru"] as const) {
        const lines = formatContextSummaryText(payload, locale).split("\n");
        assert.equal(
          lines.some((line) => line.startsWith("Burn rate:") || line.startsWith("Скорость роста:")),
          false,
          `${locale}: unexpected burn rate line`,
        );
        assert.equal(
          lines.some((line) => line.startsWith("Session:") || line.startsWith("Сессия:")),
          false,
          `${locale}: unexpected session line`,
        );
      }
    }
  });

  it("omits the session line when no planner steps were recorded", () => {
    const payload = withBurnAndSession({}, { plannerSteps: 0 });
    const lines = formatContextSummaryText(payload, "en").split("\n");
    assert.equal(lines.some((line) => line.startsWith("Session:")), false);
  });

  it("defines the v0.2.0 keys in both dictionaries", () => {
    const keys: MessageKey[] = [
      "header.deltaTitle",
      "header.deltaDriver",
      "sparkline.title",
      "sparkline.aria",
      "sparkline.perStep",
      "sparkline.perTurn",
      "sparkline.stepsLeft",
      "sparkline.turnsLeft",
      "sparkline.compactionLine",
      "sparkline.tierLine",
      "sparkline.spikeHint",
      "cache.diagTitle",
      "cache.diagError",
      "cache.dropPostCheckpoint",
      "cache.reason.checkpoint",
      "session.title",
      "session.line",
      "session.linePartial",
      "session.detail",
      "summary.burnRate",
      "summary.session",
    ];

    for (const key of keys) {
      assert.equal(typeof EN_MESSAGES[key], "string", `missing EN "${key}"`);
      assert.ok(EN_MESSAGES[key].length > 0, `empty EN "${key}"`);
      assert.equal(typeof RU_MESSAGES[key], "string", `missing RU "${key}"`);
      assert.ok(RU_MESSAGES[key].length > 0, `empty RU "${key}"`);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* v0.3.0 What-If simulator                                                   */
/* -------------------------------------------------------------------------- */

describe("computeWhatIfSavings", () => {
  type CatalogOverrides = Partial<Omit<WhatIfCatalogPayload, "schemaVersion" | "kind">>;

  function makePlugin(overrides: Partial<WhatIfPluginGroup> = {}): WhatIfPluginGroup {
    return {
      name: "alpha",
      skillNames: ["skill-a"],
      mcpServerNames: ["srv-a"],
      totalTokens: 4_000,
      ...overrides,
    };
  }

  function makeServer(overrides: Partial<WhatIfMcpServer> = {}): WhatIfMcpServer {
    return {
      name: "srv-a",
      pluginName: "alpha",
      toolCount: 10,
      eager: false,
      lazyTokens: 1_000,
      eagerTokens: 5_000,
      ...overrides,
    };
  }

  function makeSkill(overrides: Partial<WhatIfSkillItem> = {}): WhatIfSkillItem {
    return { name: "skill-a", source: "plugin", tokens: 3_000, ...overrides };
  }

  function makeMetaFile(overrides: Partial<WhatIfMetaFile> = {}): WhatIfMetaFile {
    return { label: "AGENTS.md", scope: "global", tokens: 2_000, ...overrides };
  }

  function makeCatalog(overrides: CatalogOverrides = {}): WhatIfCatalogPayload {
    return {
      schemaVersion: SCHEMA_VERSION,
      kind: "what_if",
      breakdownSource: "exact_db",
      baselinePromptTokens: 100_000,
      effectiveLimitTokens: 200_000,
      plugins: [makePlugin()],
      mcpServers: [
        makeServer(),
        makeServer({
          name: "srv-b",
          pluginName: null,
          eager: true,
          lazyTokens: 2_000,
          eagerTokens: 8_000,
        }),
      ],
      skills: [makeSkill(), makeSkill({ name: "skill-b", source: "workspace", tokens: 1_500 })],
      metaFiles: [makeMetaFile(), makeMetaFile({ scope: "workspace", tokens: 500 })],
      generatedAt: new Date(BASE_TIME).toISOString(),
      ...overrides,
    };
  }

  function simState(overrides: Partial<WhatIfSimState> = {}): WhatIfSimState {
    const empty = createEmptyWhatIfSimState();
    return {
      disabledPlugins: overrides.disabledPlugins ?? empty.disabledPlugins,
      disabledMcpServers: overrides.disabledMcpServers ?? empty.disabledMcpServers,
      mcpModeOverrides: overrides.mcpModeOverrides ?? empty.mcpModeOverrides,
      disabledSkills: overrides.disabledSkills ?? empty.disabledSkills,
      disabledMetaFiles: overrides.disabledMetaFiles ?? empty.disabledMetaFiles,
      baselineSource: overrides.baselineSource ?? empty.baselineSource,
      manualBaselineTokens:
        overrides.manualBaselineTokens === undefined
          ? empty.manualBaselineTokens
          : overrides.manualBaselineTokens,
    };
  }

  function modes(...entries: Array<[string, WhatIfMcpMode]>): ReadonlyMap<string, WhatIfMcpMode> {
    return new Map(entries);
  }

  it("starts from an empty simulation that changes nothing", () => {
    const empty = createEmptyWhatIfSimState();
    assert.ok(empty.disabledPlugins instanceof Set);
    assert.ok(empty.disabledMcpServers instanceof Set);
    assert.ok(empty.mcpModeOverrides instanceof Map);
    assert.ok(empty.disabledSkills instanceof Set);
    assert.ok(empty.disabledMetaFiles instanceof Set);
    assert.equal(empty.disabledPlugins.size, 0);
    assert.equal(empty.disabledMcpServers.size, 0);
    assert.equal(empty.mcpModeOverrides.size, 0);
    assert.equal(empty.disabledSkills.size, 0);
    assert.equal(empty.disabledMetaFiles.size, 0);

    const catalog = makeCatalog();
    const result = computeWhatIfSavings(catalog, empty);
    assert.equal(result.savedTokens, 0);
    assert.equal(result.activeChangesCount, 0);
    assert.equal(result.projectedPromptTokens, catalog.baselinePromptTokens);
    assert.equal(result.projectedFraction, 100_000 / 200_000);
    assert.equal(result.effectiveDisabledMcpServers.size, 0);
    assert.equal(result.effectiveDisabledSkills.size, 0);
  });

  it("disables a plugin's skills and MCP servers together", () => {
    const result = computeWhatIfSavings(
      makeCatalog(),
      simState({ disabledPlugins: new Set(["alpha"]) }),
    );

    assert.ok(result.effectiveDisabledSkills.has("skill-a"));
    assert.equal(result.effectiveDisabledSkills.has("skill-b"), false);
    assert.ok(result.effectiveDisabledMcpServers.has("srv-a"));
    assert.equal(result.effectiveDisabledMcpServers.has("srv-b"), false);
    assert.equal(result.savedTokens, 3_000 + 1_000);
    assert.equal(result.activeChangesCount, 1);
    assert.equal(result.projectedPromptTokens, 100_000 - 4_000);
  });

  it("never double counts an item disabled both directly and through its plugin", () => {
    const result = computeWhatIfSavings(
      makeCatalog(),
      simState({
        disabledPlugins: new Set(["alpha"]),
        disabledMcpServers: new Set(["srv-a"]),
        disabledSkills: new Set(["skill-a"]),
      }),
    );

    // Plugin + server + skill are three distinct catalog matches, but the
    // server and skill are charged only once.
    assert.equal(result.savedTokens, 3_000 + 1_000);
    assert.equal(result.activeChangesCount, 3);
  });

  it("matches a server to its owning plugin even when the plugin omits its name", () => {
    const catalog = makeCatalog({ plugins: [makePlugin({ mcpServerNames: [] })] });
    const result = computeWhatIfSavings(catalog, simState({ disabledPlugins: new Set(["alpha"]) }));

    // `alpha.mcpServerNames` is empty, but `srv-a.pluginName` still points at it.
    assert.ok(result.effectiveDisabledMcpServers.has("srv-a"));
    assert.ok(result.effectiveDisabledSkills.has("skill-a"));
    assert.equal(result.savedTokens, 3_000 + 1_000);
    assert.equal(result.activeChangesCount, 1);
  });

  it("saves the lazy/eager difference when switching a server to Lazy", () => {
    const result = computeWhatIfSavings(
      makeCatalog(),
      simState({ mcpModeOverrides: modes(["srv-b", "lazy"]) }),
    );

    assert.equal(result.savedTokens, 8_000 - 2_000);
    assert.equal(result.activeChangesCount, 1);
    assert.equal(result.projectedPromptTokens, 94_000);
    assert.equal(result.projectedFraction, 94_000 / 200_000);
  });

  it("reports a negative saving when switching a server to Eager", () => {
    const result = computeWhatIfSavings(
      makeCatalog(),
      simState({ mcpModeOverrides: modes(["srv-a", "eager"]) }),
    );

    assert.equal(result.savedTokens, 1_000 - 5_000);
    assert.equal(result.activeChangesCount, 1);
    // Lazy -> Eager raises the projected prompt above the baseline.
    assert.equal(result.projectedPromptTokens, 104_000);
    assert.ok((result.projectedPromptTokens ?? 0) > 100_000);
  });

  it("ignores overrides that match the server's current mode", () => {
    const result = computeWhatIfSavings(
      makeCatalog(),
      simState({
        mcpModeOverrides: modes(["srv-a", "lazy"], ["srv-b", "eager"]),
      }),
    );

    assert.equal(result.activeChangesCount, 0);
    assert.equal(result.savedTokens, 0);
  });

  it("charges each individually toggled item once", () => {
    const catalog = makeCatalog();

    const serverOnly = computeWhatIfSavings(
      catalog,
      simState({ disabledMcpServers: new Set(["srv-b"]) }),
    );
    assert.equal(serverOnly.savedTokens, 8_000);
    assert.equal(serverOnly.activeChangesCount, 1);

    const skillOnly = computeWhatIfSavings(
      catalog,
      simState({ disabledSkills: new Set(["skill-b"]) }),
    );
    assert.equal(skillOnly.savedTokens, 1_500);
    assert.equal(skillOnly.activeChangesCount, 1);
  });

  it("keys meta files by scope so same-label files stay independent", () => {
    const catalog = makeCatalog();
    const globalKey = whatIfMetaKey({ scope: "global", label: "AGENTS.md" });
    const workspaceKey = whatIfMetaKey({ scope: "workspace", label: "AGENTS.md" });

    assert.equal(globalKey, "global:AGENTS.md");
    assert.equal(workspaceKey, "workspace:AGENTS.md");
    assert.notEqual(globalKey, workspaceKey);

    const globalOnly = computeWhatIfSavings(
      catalog,
      simState({ disabledMetaFiles: new Set([globalKey]) }),
    );
    assert.equal(globalOnly.savedTokens, 2_000);
    assert.equal(globalOnly.activeChangesCount, 1);

    const workspaceOnly = computeWhatIfSavings(
      catalog,
      simState({ disabledMetaFiles: new Set([workspaceKey]) }),
    );
    assert.equal(workspaceOnly.savedTokens, 500);
    assert.equal(workspaceOnly.activeChangesCount, 1);

    // Disabling one scope must not switch off the other same-label file.
    assert.notEqual(globalOnly.savedTokens, workspaceOnly.savedTokens);
  });

  it("clamps the projected prompt at zero", () => {
    const catalog = makeCatalog({ baselinePromptTokens: 1_000 });
    const result = computeWhatIfSavings(
      catalog,
      simState({ disabledMcpServers: new Set(["srv-b"]) }),
    );

    assert.ok(result.savedTokens >= 5_000);
    assert.equal(result.projectedPromptTokens, 0);
    assert.equal(result.projectedFraction, 0);
  });

  it("returns null projections when the baseline or limit is unusable", () => {
    const noBaseline = computeWhatIfSavings(
      makeCatalog({ baselinePromptTokens: null }),
      simState(),
    );
    assert.equal(noBaseline.projectedPromptTokens, null);
    assert.equal(noBaseline.projectedFraction, null);

    for (const limit of [null, 0, -5]) {
      const result = computeWhatIfSavings(makeCatalog({ effectiveLimitTokens: limit }), simState());
      assert.equal(result.projectedPromptTokens, 100_000, `limit ${String(limit)}`);
      assert.equal(result.projectedFraction, null, `limit ${String(limit)}`);
    }
  });

  it("ignores stale identifiers that are no longer in the catalog", () => {
    const result = computeWhatIfSavings(
      makeCatalog(),
      simState({
        disabledPlugins: new Set(["ghost-plugin"]),
        disabledMcpServers: new Set(["ghost-server"]),
        disabledSkills: new Set(["ghost-skill"]),
        disabledMetaFiles: new Set(["workspace:ghost.md"]),
      }),
    );

    assert.equal(result.activeChangesCount, 0);
    assert.equal(result.savedTokens, 0);
    assert.equal(result.projectedPromptTokens, 100_000);
    assert.equal(result.effectiveDisabledMcpServers.has("srv-a"), false);
    assert.equal(result.effectiveDisabledSkills.has("skill-a"), false);
  });

  it("combines plugin, mode and meta toggles without interaction", () => {
    const result = computeWhatIfSavings(
      makeCatalog(),
      simState({
        disabledPlugins: new Set(["alpha"]),
        mcpModeOverrides: modes(["srv-b", "lazy"]),
        disabledMetaFiles: new Set([whatIfMetaKey({ scope: "workspace", label: "AGENTS.md" })]),
      }),
    );

    assert.equal(result.savedTokens, 3_000 + 1_000 + 6_000 + 500);
    assert.equal(result.activeChangesCount, 3);
    const projected = result.projectedPromptTokens;
    assert.equal(projected, 89_500);
    assert.equal(result.projectedFraction, (projected ?? 0) / 200_000);
  });

  /* v0.7.0 F-0.7.0.6: user-supplied baseline ------------------------------- */

  it("starts in the measured mode with no manual value", () => {
    const empty = createEmptyWhatIfSimState();
    assert.equal(empty.baselineSource, "measured");
    assert.equal(empty.manualBaselineTokens, null);

    // Reset is exactly `createEmptyWhatIfSimState`: it returns to measured.
    const result = computeWhatIfSavings(makeCatalog(), empty);
    assert.equal(result.projectedPromptTokens, 100_000);
  });

  it("replaces the measured baseline only when baselineSource is manual", () => {
    const manual = computeWhatIfSavings(
      makeCatalog(),
      simState({ baselineSource: "manual", manualBaselineTokens: 50_000 }),
    );
    assert.equal(manual.projectedPromptTokens, 50_000);
    assert.equal(manual.projectedFraction, 50_000 / 200_000);
    assert.equal(manual.savedTokens, 0);
    assert.equal(manual.activeChangesCount, 0);

    // Savings are subtracted from the manual base, not from the catalog one.
    const withToggle = computeWhatIfSavings(
      makeCatalog(),
      simState({
        baselineSource: "manual",
        manualBaselineTokens: 50_000,
        disabledMcpServers: new Set(["srv-b"]),
      }),
    );
    assert.equal(withToggle.projectedPromptTokens, 42_000);

    // A manual value without the manual source is inert.
    const measured = computeWhatIfSavings(
      makeCatalog(),
      simState({ manualBaselineTokens: 1 }),
    );
    assert.equal(measured.projectedPromptTokens, 100_000);
  });

  it("accepts zero as a manual baseline", () => {
    const result = computeWhatIfSavings(
      makeCatalog(),
      simState({ baselineSource: "manual", manualBaselineTokens: 0 }),
    );
    assert.equal(result.projectedPromptTokens, 0);
    assert.equal(result.projectedFraction, 0);
  });

  it("keeps the projection unavailable for unusable manual values", () => {
    const invalid = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      "50000" as unknown as number,
      null,
    ];
    for (const value of invalid) {
      const result = computeWhatIfSavings(
        makeCatalog(),
        simState({ baselineSource: "manual", manualBaselineTokens: value }),
      );
      // An active manual base that cannot be used never silently reverts to
      // the catalog baseline (the CHANGELOG promises an unavailable projection).
      assert.equal(result.projectedPromptTokens, null, `value ${String(value)}`);
      assert.equal(result.projectedFraction, null, `value ${String(value)}`);
    }
  });

  it("does not hide the toggle count behind an unavailable manual base", () => {
    const result = computeWhatIfSavings(
      makeCatalog(),
      simState({
        baselineSource: "manual",
        manualBaselineTokens: null,
        disabledMcpServers: new Set(["srv-b"]),
      }),
    );
    assert.equal(result.projectedPromptTokens, null);
    assert.equal(result.savedTokens, 8_000);
    assert.equal(result.activeChangesCount, 1);
  });

  it("projects with a manual base even when the catalog baseline is n/a", () => {
    const catalog = makeCatalog({ baselinePromptTokens: null });

    const manual = computeWhatIfSavings(
      catalog,
      simState({ baselineSource: "manual", manualBaselineTokens: 40_000 }),
    );
    assert.equal(manual.projectedPromptTokens, 40_000);
    assert.equal(manual.projectedFraction, 40_000 / 200_000);

    const broken = computeWhatIfSavings(
      catalog,
      simState({ baselineSource: "manual", manualBaselineTokens: Number.NaN }),
    );
    assert.equal(broken.projectedPromptTokens, null);
    assert.equal(broken.projectedFraction, null);
  });
});

/* -------------------------------------------------------------------------- */
/* v0.7.0 manual baseline parsing                                             */
/* -------------------------------------------------------------------------- */

describe("parseBaselineInput", () => {
  it("accepts whole non-negative token counts", () => {
    assert.equal(parseBaselineInput("50000"), 50_000);
    assert.equal(parseBaselineInput(" 0 "), 0);
    assert.equal(parseBaselineInput(""), null);
    assert.equal(parseBaselineInput("   "), null);
  });

  it("rejects exponential, hexadecimal, signed and fractional spellings", () => {
    for (const raw of ["1e5", "0x10", "-5", "+5", "1.5", "12abc"]) {
      assert.equal(parseBaselineInput(raw), null, `expected null for ${raw}`);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* v0.7.0 F-0.7.0.7 background chat id                                        */
/* -------------------------------------------------------------------------- */

describe("extractBackgroundConversationId", () => {
  const META_KEY = "com.google.antigravity/message";

  function withMeta(meta: unknown): unknown {
    return { isError: false, _meta: meta };
  }

  function withId(conversationId: unknown): unknown {
    return withMeta({ [META_KEY]: { conversationId } });
  }

  it("reads and trims the id from the Antigravity message meta", () => {
    assert.equal(extractBackgroundConversationId(withId(" conv-42 ")), "conv-42");
    assert.equal(extractBackgroundConversationId(withId("conv-42")), "conv-42");
  });

  it("returns null when the result or _meta is malformed", () => {
    const broken: unknown[] = [
      undefined,
      null,
      "result",
      42,
      {},
      { isError: false },
      { isError: false, _meta: null },
      { isError: false, _meta: "meta" },
      { isError: false, _meta: [] },
      withMeta({}),
      withMeta({ [META_KEY]: null }),
      withMeta({ [META_KEY]: [] }),
      // A different key is not the one the host documented.
      withMeta({ "com.google.antigravity/other": { conversationId: "conv-42" } }),
      withMeta({ message: { conversationId: "conv-42" } }),
    ];
    for (const value of broken) {
      assert.equal(
        extractBackgroundConversationId(value),
        null,
        `expected null for ${JSON.stringify(value) ?? String(value)}`,
      );
    }
  });

  it("rejects non-string, empty, control-bearing and overlong ids", () => {
    const invalid = [
      undefined,
      null,
      42,
      true,
      "",
      "   ",
      "conv\n42",
      "conv\u000042",
      "x".repeat(257),
    ];
    for (const value of invalid) {
      assert.equal(
        extractBackgroundConversationId(withId(value)),
        null,
        `expected null for ${String(value)}`,
      );
    }
    // 256 characters is the upper bound and still accepted.
    const maxLength = "x".repeat(256);
    assert.equal(extractBackgroundConversationId(withId(maxLength)), maxLength);
  });
});

describe("background chat copy", () => {
  it("does not promise a foreground switch in either locale", () => {
    const forbidden = /переключ|switch|foreground|передн/i;
    for (const locale of ["en", "ru"] as const) {
      const sent = t(locale, "handoff.newChatSent");
      assert.equal(forbidden.test(sent), false, sent);
      const withId = t(locale, "handoff.backgroundChatId", { id: "conv-42" });
      assert.equal(forbidden.test(withId), false, withId);
      assert.ok(withId.includes("conv-42"));
    }
  });

  it("says the handoff went to a background chat", () => {
    assert.ok(EN_MESSAGES["handoff.newChatSent"].toLowerCase().includes("background"));
    assert.ok(RU_MESSAGES["handoff.newChatSent"].includes("фонов"));
  });
});

/* -------------------------------------------------------------------------- */
/* v0.7.0 chat switch and F.7 result contract                                 */
/* -------------------------------------------------------------------------- */

describe("backgroundConversationId (F.7 contract)", () => {
  const META_KEY = "com.google.antigravity/message";

  it("reads the F.7 top-level conversationId first", () => {
    assert.equal(backgroundConversationId({ conversationId: " conv-42 " }), "conv-42");
  });

  it("falls back to the Antigravity _meta conversationId", () => {
    const withMeta = { _meta: { [META_KEY]: { conversationId: "conv-meta" } } };
    assert.equal(backgroundConversationId(withMeta), "conv-meta");
    // An unusable top-level value must not shadow a valid `_meta` one.
    assert.equal(
      backgroundConversationId({ conversationId: "   ", ...withMeta }),
      "conv-meta",
    );
  });

  it("returns null for a missing or malformed result", () => {
    assert.equal(backgroundConversationId(null), null);
    assert.equal(backgroundConversationId(undefined), null);
    assert.equal(backgroundConversationId({ conversationId: 42 as unknown as string }), null);
    assert.equal(backgroundConversationId({ _meta: "nope" }), null);
  });
});

/* -------------------------------------------------------------------------- */
/* v0.3.0 AI handoff prompt                                                   */
/* -------------------------------------------------------------------------- */

describe("buildAiHandoffPrompt", () => {
  type HandoffInput = Pick<
    ContextTallyPayload,
    "totalPromptTokens" | "effectiveLimitTokens" | "usedFraction" | "conversation"
  >;

  function handoffInput(overrides: Partial<HandoffInput> = {}): HandoffInput {
    const payload = makePayload();
    return {
      totalPromptTokens: payload.totalPromptTokens,
      effectiveLimitTokens: payload.effectiveLimitTokens,
      usedFraction: payload.usedFraction,
      conversation: payload.conversation,
      ...overrides,
    };
  }

  it("builds a two-paragraph English prompt with the fill line", () => {
    const prompt = buildAiHandoffPrompt(handoffInput(), "en");
    const base = EN_MESSAGES["handoff.aiPrompt"];

    assert.ok(prompt.startsWith(base));
    const paragraphs = prompt.split("\n\n");
    assert.equal(paragraphs.length, 2);
    assert.equal(paragraphs[0], base);
    assert.ok(paragraphs[1].includes("22.5%"));
    assert.ok(paragraphs[1].includes("115.2K"));

    for (const intent of ["Goal", "Completed work", "Key files", "Current state", "next step"]) {
      assert.ok(
        prompt.toLowerCase().includes(intent.toLowerCase()),
        `missing section intent "${intent}"`,
      );
    }
  });

  it("builds the Russian prompt with a fully localised fill line", () => {
    const input = handoffInput();
    const prompt = buildAiHandoffPrompt(input, "ru");
    const base = RU_MESSAGES["handoff.aiPrompt"];

    assert.ok(prompt.startsWith(base));
    const paragraphs = prompt.split("\n\n");
    assert.equal(paragraphs.length, 2);
    assert.equal(
      paragraphs[1],
      t("ru", "handoff.aiPromptFill", {
        percent: formatPercent(0.225),
        tokens: formatTokens(115_200),
      }),
    );
    assert.ok(prompt.includes("22.5%"));
    assert.notEqual(prompt, buildAiHandoffPrompt(input, "en"));
  });

  it("omits the fill line when the fill level is unknown", () => {
    const baseEn = EN_MESSAGES["handoff.aiPrompt"];
    const baseRu = RU_MESSAGES["handoff.aiPrompt"];

    assert.equal(buildAiHandoffPrompt(null, "en"), baseEn);
    assert.equal(buildAiHandoffPrompt(null, "ru"), baseRu);

    const noFraction = buildAiHandoffPrompt(handoffInput({ usedFraction: null }), "en");
    assert.equal(noFraction, baseEn);
    assert.equal(noFraction.includes("\n\n"), false);

    const noTokens = buildAiHandoffPrompt(handoffInput({ totalPromptTokens: null }), "en");
    assert.equal(noTokens, baseEn);
    assert.equal(noTokens.includes("\n\n"), false);
  });

  it("never leaks conversation metadata into the prompt", () => {
    const conversation: ConversationSummary = {
      id: "chat-secret-42",
      title: "SECRET TITLE should not leak",
      updatedAt: new Date(BASE_TIME).toISOString(),
      generation: "gen3",
      model: "gemini-4-neon",
      hasAnnotation: false,
      isSubagent: false,
    };
    const prompt = buildAiHandoffPrompt(handoffInput({ conversation }), "en");

    assert.equal(prompt.includes("SECRET TITLE"), false);
    assert.equal(prompt.includes("SECRET"), false);
    assert.equal(prompt.includes("chat-secret-42"), false);
    assert.equal(prompt.includes("title"), false);
    // The template itself mentions "conversation" once; no extra copy may leak in.
    const base = EN_MESSAGES["handoff.aiPrompt"];
    assert.equal(prompt.split("conversation").length, base.split("conversation").length);
  });
});

/* -------------------------------------------------------------------------- */
/* v0.3.0 i18n coverage                                                       */
/* -------------------------------------------------------------------------- */

describe("v0.3.0 i18n coverage", () => {
  const v030Controls: MessageKey[] = [
    "controls.handoff",
    "controls.whatIf",
    "controls.alertsTitle",
    "controls.alertsEnabled",
    "controls.alertsTier200k",
    "controls.alertsCompactionPercent",
    "controls.alertsHeavyStepTokens",
    "controls.alertsBrokenCachePercent",
    "controls.alertsInvalid",
  ];

  function isV030Key(key: string): boolean {
    return (
      key.startsWith("alerts.") ||
      key.startsWith("handoff.") ||
      key.startsWith("whatif.") ||
      key.startsWith("footer.") ||
      (v030Controls as readonly string[]).includes(key)
    );
  }

  it("defines every v0.3.0 key in both locales", () => {
    const keys = (Object.keys(EN_MESSAGES) as MessageKey[]).filter((key) => isV030Key(key));

    assert.ok(keys.length >= 50, `only ${keys.length} v0.3.0 keys`);
    for (const prefix of ["alerts.", "handoff.", "whatif.", "footer."]) {
      assert.ok(
        keys.some((key) => key.startsWith(prefix)),
        `no "${prefix}" keys discovered`,
      );
    }
    for (const key of [...keys, ...v030Controls]) {
      assert.equal(typeof EN_MESSAGES[key], "string", `missing EN "${key}"`);
      assert.ok(EN_MESSAGES[key].trim().length > 0, `empty EN "${key}"`);
      assert.equal(typeof RU_MESSAGES[key], "string", `missing RU "${key}"`);
      assert.ok(RU_MESSAGES[key].trim().length > 0, `empty RU "${key}"`);
    }
  });

  it("interpolates every sampled v0.3.0 placeholder without leftovers", () => {
    const sample: MessageKey[] = [
      "alerts.badgeTooltip",
      "alerts.compaction_near.title",
      "alerts.compaction_near.body",
      "alerts.broken_cache.body",
      "alerts.tier_200k.title",
      "alerts.heavy_step.bodyDriver",
      "alerts.action.handoff",
      "handoff.tokensBadge",
      "handoff.redactedBadge",
      "handoff.metaCounts",
      "handoff.aiHintRecommended",
      "handoff.aiHintHighFill",
      "handoff.aiPromptFill",
      "handoff.backgroundChatId",
      "handoff.membersBadge",
      "handoff.groupMeta",
      "whatif.savingsPositive",
      "whatif.savingsNegative",
      "whatif.projected",
      "whatif.projectedNoLimit",
      "whatif.changesCount",
      "whatif.pluginSummary",
      "whatif.modeToggleAria",
      "whatif.copiedName",
      "whatif.baseline.measured",
    ];

    for (const key of sample) {
      const english = EN_MESSAGES[key];
      const names = (english.match(/\{(\w+)\}/g) ?? []).map((token) => token.slice(1, -1));
      const params: Record<string, string> = {};
      for (const name of names) params[name] = "7";

      const en = t("en", key, params);
      const ru = t("ru", key, params);

      assert.equal(en.includes("{"), false, `EN "${key}" left a placeholder: ${en}`);
      assert.equal(en.includes("}"), false, `EN "${key}" left a placeholder: ${en}`);
      assert.equal(ru.includes("{"), false, `RU "${key}" left a placeholder: ${ru}`);
      assert.equal(ru.includes("}"), false, `RU "${key}" left a placeholder: ${ru}`);
      assert.notEqual(en, ru, `"${key}" is identical in both locales`);
    }
  });

  it("keeps locale-specific wording for badges and the simulator disclaimer", () => {
    assert.ok(EN_MESSAGES["handoff.zeroLlmBadge"].includes("0"));
    assert.ok(EN_MESSAGES["handoff.zeroLlmBadge"].includes("LLM"));

    assert.match(RU_MESSAGES["handoff.zeroLlmBadge"], /[А-Яа-яЁё]/);
    assert.equal(RU_MESSAGES["handoff.zeroLlmBadge"], "0 токенов модели");

    assert.match(EN_MESSAGES["whatif.disclaimer"], /read-only/i);
    assert.match(RU_MESSAGES["whatif.disclaimer"], /только для чтения/i);
  });
});

/* -------------------------------------------------------------------------- */
/* v0.3.1 structured tool result classification                               */
/* -------------------------------------------------------------------------- */

describe("classifyToolResult (v0.3.1)", () => {
  const generatedAt = new Date(BASE_TIME).toISOString();

  it("classifies all seven structured content shapes", () => {
    const cases: Array<{ kind: string; value: unknown }> = [
      { kind: "payload", value: makePayload() },
      {
        kind: "unchanged",
        value: {
          schemaVersion: SCHEMA_VERSION,
          unchanged: true,
          revision: "rev-1",
          generatedAt,
        },
      },
      {
        kind: "category",
        value: {
          schemaVersion: SCHEMA_VERSION,
          kind: "category",
          categoryId: "messages",
          breakdownSource: "exact_db",
          totalTokens: 10,
          items: [],
          hasEstimatedMismatchNote: false,
          generatedAt,
        },
      },
      {
        kind: "cache",
        value: {
          schemaVersion: SCHEMA_VERSION,
          kind: "cache",
          activeSteps: 1,
          drops: [],
          generatedAt,
        },
      },
      {
        kind: "what_if",
        value: {
          schemaVersion: SCHEMA_VERSION,
          kind: "what_if",
          breakdownSource: "estimated",
          baselinePromptTokens: null,
          effectiveLimitTokens: null,
          plugins: [],
          mcpServers: [],
          skills: [],
          metaFiles: [],
          generatedAt,
        },
      },
      {
        kind: "env",
        value: {
          schemaVersion: SCHEMA_VERSION,
          kind: "env",
          pluginVersion: "0.3.0",
          nodeVersion: "v20.0.0",
          platform: "win32",
          arch: "x64",
          status: "ok",
          breakdownSource: "none",
          generation: "unknown",
          effectiveLimitSource: "unknown",
          sqliteAvailable: false,
          dbPresent: false,
          walPresent: false,
          dbTables: [],
          surfaces: { auxPane: true, global: true, inline: false },
          alertsEnabled: true,
          counts: {
            conversations: 1,
            plugins: 0,
            mcpServers: 0,
            eagerMcpServers: 0,
            skills: 0,
            metaFiles: 0,
          },
          text: "dump",
          generatedAt,
        },
      },
      {
        kind: "handoff",
        value: {
          schemaVersion: SCHEMA_VERSION,
          mode: "standard",
          conversationId: null,
          title: "t",
          model: null,
          markdown: "# h",
          estimatedTokens: 1,
          redactionCount: 0,
          artifactsIncluded: [],
          filesCount: 0,
          commandsCount: 0,
          generatedAt,
        },
      },
    ];

    for (const { kind, value } of cases) {
      const classified = classifyToolResult(value);
      assert.equal(classified.kind, kind);
      if (classified.kind === "unknown") {
        assert.fail(`"${kind}" was classified as unknown`);
      }
      assert.equal(classified.payload, value);
    }
  });

  it("keeps a mismatched snapshot classified as payload", () => {
    // A future schema version must still reach applyPayload so it can show the
    // status.schemaMismatch banner instead of degrading to "no data".
    const value = makePayload({
      schemaVersion: 99 as unknown as ContextTallyPayload["schemaVersion"],
    });
    const classified = classifyToolResult(value);

    assert.equal(classified.kind, "payload");
    if (classified.kind !== "payload") {
      assert.fail("a mismatched snapshot must stay a payload");
    }
    assert.equal(classified.payload, value);
  });

  it("rejects unknown and malformed values", () => {
    const malformed: unknown[] = [
      null,
      42,
      "payload",
      [],
      {},
      { schemaVersion: 99, kind: "env", text: "x" },
      { schemaVersion: SCHEMA_VERSION, kind: "cache" },
    ];

    for (const value of malformed) {
      assert.equal(
        classifyToolResult(value).kind,
        "unknown",
        `value ${JSON.stringify(value)} must be unknown`,
      );
    }

    // The category shape is recognised from schemaVersion, kind and items
    // alone; no categoryId or other field is required by the classifier.
    const minimalCategory = { schemaVersion: SCHEMA_VERSION, kind: "category", items: [] };
    assert.equal(classifyToolResult(minimalCategory).kind, "category");
  });
});

/* -------------------------------------------------------------------------- */
/* v0.6.0 classifier coverage                                                 */
/* -------------------------------------------------------------------------- */

describe("classifyToolResult (v0.6.0 kinds)", () => {
  it("recognises every new payload kind", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["corpus", { kind: "corpus", state: "ready", totals: {} }],
      ["trace", { kind: "trace", steps: [] }],
      ["autopsy", { kind: "autopsy", status: "inferred", checkpoints: [] }],
      ["cache_dynamics", { kind: "cache_dynamics", steps: [], ttl: { confirmed: false } }],
      ["waste", { kind: "waste", findings: [] }],
      ["unused", { kind: "unused", items: [], coverage: {} }],
      ["skill_tax", { kind: "skill_tax", index: {}, tax: {} }],
      ["taxonomy", { kind: "taxonomy", rows: [], sumCheck: {} }],
      [
        "efficiency",
        {
          kind: "efficiency",
          tokensPerStep: {},
          cacheShare: {},
          tpsCoverage: {},
          advisor: {},
          goals: [],
        },
      ],
    ];

    for (const [kind, body] of cases) {
      const value = { schemaVersion: SCHEMA_VERSION, ...body };
      assert.equal(classifyToolResult(value).kind, kind, `${kind} was not classified`);
    }
  });

  it("rejects a schema mismatch or a missing discriminator", () => {
    assert.equal(
      classifyToolResult({ schemaVersion: 99, kind: "corpus", state: "ready", totals: {} }).kind,
      "unknown",
    );
    assert.equal(classifyToolResult({ schemaVersion: SCHEMA_VERSION, kind: "taxonomy", rows: [] }).kind, "unknown");
    assert.equal(
      classifyToolResult({ schemaVersion: SCHEMA_VERSION, kind: "autopsy", status: "exact", checkpoints: [] }).kind,
      "unknown",
    );
  });
});

/* -------------------------------------------------------------------------- */
/* v0.7.0 efficiency labels                                                   */
/* -------------------------------------------------------------------------- */

describe("efficiency labels (v0.7.0)", () => {
  it("localizes every advisor code in both locales", () => {
    const codes = [
      "within_goals",
      "tokens_per_step_high",
      "cache_share_low",
      "tps_coverage_low",
      "mixed",
      "insufficient_data",
    ] as const;

    for (const code of codes) {
      assert.notEqual(efficiencyAdvisorText("en", code), DASH);
      assert.notEqual(efficiencyAdvisorText("ru", code), DASH);
      assert.notEqual(efficiencyAdvisorText("ru", code), efficiencyAdvisorText("en", code));
    }
    assert.equal(efficiencyAdvisorText("ru", "cache_share_low"), "Низкая доля кэша");
  });

  it("localizes direction, goals and statuses", () => {
    assert.equal(efficiencyDirectionText("en", "more_efficient"), "More efficient");
    assert.equal(efficiencyDirectionText("ru", "less_efficient"), "Менее эффективно");
    assert.equal(efficiencyGoalText("en", "tokens_per_step_max"), "Max tokens per step");
    assert.equal(efficiencyGoalText("ru", "tps_coverage_min"), "Мин. покрытие TPS");
    assert.equal(efficiencyStatusText("en", "breach"), "breach");
    assert.equal(efficiencyStatusText("ru", "breach"), "нарушено");
    // A missing metric is displayed as an explicit placeholder, never as 0.
    assert.equal(efficiencyStatusText("en", "unavailable"), "n/a");
    assert.equal(efficiencyStatusText("ru", "unavailable"), "н/д");
  });

  it("maps the neutral verdict to a muted badge, not the danger one", () => {
    assert.equal(advisorBadgeClass("more_efficient"), "tally-report__badge--ready");
    assert.equal(advisorBadgeClass("less_efficient"), "tally-report__badge--partial");
    assert.equal(advisorBadgeClass("neutral"), "tally-report__badge--neutral");
  });
});

/* -------------------------------------------------------------------------- */
/* v0.7.0 handoff bundle: classifier, view plan and tool arguments           */
/* -------------------------------------------------------------------------- */

describe("handoff bundle (v0.7.0)", () => {
  const generatedAt = new Date(BASE_TIME).toISOString();

  function bundle(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      schemaVersion: SCHEMA_VERSION,
      kind: "handoff_bundle",
      scope: "group",
      mode: "standard",
      conversationId: "conv-root",
      generatedAt,
      estimatedTokens: 120,
      markdown: "# Handoff bundle",
      members: [],
      bundleId: "conv-root-1-1-abcd",
      sections: [],
      totalBytes: 512,
      truncated: false,
      inline: true,
      storedPath: null,
      redactionCount: 0,
      groupSource: "none",
      childrenTotal: 0,
      membersTruncated: false,
      ...overrides,
    };
  }

  it("classifies an inline and a stored bundle before the single handoff", () => {
    const inline = classifyToolResult(bundle());
    assert.equal(inline.kind, "handoff_bundle");
    if (inline.kind !== "handoff_bundle") return;
    assert.equal(inline.payload.inline, true);

    // `markdown:null` + `inline:false` + a path is the stored branch, not an
    // empty handoff and not the older single-conversation shape.
    const stored = classifyToolResult(
      bundle({
        markdown: null,
        inline: false,
        storedPath: "C:/data/handoff/bundle.json",
      }),
    );
    assert.equal(stored.kind, "handoff_bundle");
    if (stored.kind !== "handoff_bundle") return;
    assert.equal(stored.payload.markdown, null);
    assert.equal(stored.payload.inline, false);
    assert.equal(stored.payload.storedPath, "C:/data/handoff/bundle.json");
  });

  it("trusts only a matching schemaVersion and a group scope", () => {
    assert.equal(classifyToolResult(bundle({ schemaVersion: 99 })).kind, "unknown");
    // A bundle discriminator with a conversation scope is not a bundle; with no
    // Markdown it is not the older handoff either.
    assert.equal(
      classifyToolResult(bundle({ scope: "conversation", markdown: null })).kind,
      "unknown",
    );
    assert.notEqual(
      classifyToolResult(bundle({ scope: "conversation" })).kind,
      "handoff_bundle",
    );
  });

  it("keeps stored bundles out of the false-empty branch", () => {
    const stored = resolveHandoffView(
      bundle({
        markdown: null,
        inline: false,
        storedPath: "C:/data/handoff/bundle.json",
      }) as unknown as Parameters<typeof resolveHandoffView>[0],
    );
    assert.equal(stored.showEmpty, false, "markdown:null must not be reported as empty");
    assert.equal(stored.showMarkdown, false);
    assert.equal(stored.showStoredPath, true);
    assert.equal(stored.storedPath, "C:/data/handoff/bundle.json");
    assert.equal(stored.markdown, null);

    // The normal inline branch still shows the Markdown and no path.
    const inline = resolveHandoffView(
      bundle() as unknown as Parameters<typeof resolveHandoffView>[0],
    );
    assert.equal(inline.showEmpty, false);
    assert.equal(inline.showMarkdown, true);
    assert.equal(inline.showStoredPath, false);
    assert.equal(inline.storedPath, null);

    // A single-conversation handoff with an empty string *is* empty.
    const emptySummary = resolveHandoffView({
      schemaVersion: SCHEMA_VERSION,
      mode: "standard",
      conversationId: "conv-root",
      title: "t",
      model: null,
      markdown: "",
      estimatedTokens: 0,
      redactionCount: 0,
      artifactsIncluded: [],
      filesCount: 0,
      commandsCount: 0,
      totalBytes: 0,
      truncated: false,
      generatedAt,
    });
    assert.equal(emptySummary.showEmpty, true);
  });

  it("sends memberId only for a group request", () => {
    const conversation = buildHandoffToolArgs({
      mode: "standard",
      locale: "en",
      scope: "conversation",
      conversationId: "conv-root",
      memberId: "conv-child",
    });
    // Read the absent keys before `deepEqual`: its `asserts actual is T`
    // signature narrows `conversation` to the literal shape below, which has
    // no `memberId` / `includeTranscript` properties to read afterwards.
    assert.equal(conversation.memberId, undefined);
    assert.equal(conversation.includeTranscript, undefined);
    assert.deepEqual(conversation, {
      mode: "standard",
      locale: "en",
      scope: "conversation",
      conversationId: "conv-root",
    });

    const group = buildHandoffToolArgs({
      mode: "standard",
      locale: "ru",
      scope: "group",
      conversationId: "conv-root",
      memberId: "  conv-child  ",
    });
    assert.equal(group.scope, "group");
    assert.equal(group.includeTranscript, true);
    assert.equal(group.memberId, "conv-child");
    assert.equal(group.locale, "ru");

    // Structural mode never carries transcripts; a blank member id is dropped.
    const structural = buildHandoffToolArgs({
      mode: "structural",
      locale: "en",
      scope: "group",
      conversationId: null,
      memberId: "   ",
    });
    assert.equal(structural.includeTranscript, false);
    assert.equal(structural.memberId, undefined);
    assert.equal(structural.conversationId, undefined);
  });
});

/* -------------------------------------------------------------------------- */
/* v0.3.1 warning code formatting                                             */
/* -------------------------------------------------------------------------- */

describe("formatWarningCode (v0.3.1)", () => {
  // Every code in the union: a new WarningCode must gain a translation here.
  const codes: WarningCode[] = [
    "db_read_failed",
    "transcript_read_failed",
    "db_groups_unmapped",
    "db_groups_unreadable",
    "db_groups_untyped",
    "db_schema_changed",
    "cache_index_unavailable",
    "multi_session_disabled",
    "index_stale",
  ];

  it("localises every warning code in both locales", () => {
    for (const code of codes) {
      const en = formatWarningCode("en", code);
      const ru = formatWarningCode("ru", code);

      assert.ok(en.trim().length > 0, `empty EN warning for "${code}"`);
      assert.ok(ru.trim().length > 0, `empty RU warning for "${code}"`);
      assert.notEqual(en, ru, `"${code}" is identical in both locales`);
      assert.match(ru, /[А-Яа-яЁё]/, `RU "${code}" has no Cyrillic`);
    }
  });

  it("falls back to English for an unknown locale", () => {
    assert.equal(
      formatWarningCode(null, "db_read_failed"),
      formatWarningCode("en", "db_read_failed"),
    );
  });
});

/* -------------------------------------------------------------------------- */
/* v0.3.1 i18n coverage                                                       */
/* -------------------------------------------------------------------------- */

describe("v0.3.1 i18n coverage", () => {
  const keys: MessageKey[] = [
    "status.static",
    "cache.burnRateWindowed",
    "warning.db_read_failed",
    "warning.transcript_read_failed",
    "warning.db_groups_unmapped",
    "warning.db_groups_unreadable",
  ];

  it("defines every v0.3.1 key in both locales", () => {
    for (const key of keys) {
      assert.equal(typeof EN_MESSAGES[key], "string", `missing EN "${key}"`);
      assert.ok(EN_MESSAGES[key].trim().length > 0, `empty EN "${key}"`);
      assert.equal(typeof RU_MESSAGES[key], "string", `missing RU "${key}"`);
      assert.ok(RU_MESSAGES[key].trim().length > 0, `empty RU "${key}"`);
    }
  });

  it("keeps EN and RU wording distinct and placeholder-free", () => {
    for (const key of keys) {
      assert.notEqual(EN_MESSAGES[key], RU_MESSAGES[key], `"${key}" is identical in both locales`);
      assert.equal(EN_MESSAGES[key].includes("{"), false, `EN "${key}" has a placeholder`);
      assert.equal(EN_MESSAGES[key].includes("}"), false, `EN "${key}" has a placeholder`);
      assert.equal(RU_MESSAGES[key].includes("{"), false, `RU "${key}" has a placeholder`);
      assert.equal(RU_MESSAGES[key].includes("}"), false, `RU "${key}" has a placeholder`);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* v0.3.1 contract parity                                                     */
/* -------------------------------------------------------------------------- */

describe("v0.3.1 contract parity", () => {
  const stylesCss = readFileSync(
    fileURLToPath(new URL("../src/ui/styles.css", import.meta.url)),
    "utf8",
  );
  const packageJson = JSON.parse(
    readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
  ) as { version?: unknown };
  const pluginJson = JSON.parse(
    readFileSync(fileURLToPath(new URL("../plugin.json", import.meta.url)), "utf8"),
  ) as { version?: unknown };

  it("labels every shared category id in both locales", () => {
    for (const id of CATEGORY_IDS) {
      const key = `category.${id}` as MessageKey;

      assert.equal(typeof EN_MESSAGES[key], "string", `missing EN "${key}"`);
      assert.ok(EN_MESSAGES[key].trim().length > 0, `empty EN "${key}"`);
      assert.equal(typeof RU_MESSAGES[key], "string", `missing RU "${key}"`);
      assert.ok(RU_MESSAGES[key].trim().length > 0, `empty RU "${key}"`);
    }
  });

  it("ships a colour token and the three category rules per id", () => {
    for (const id of CATEGORY_IDS) {
      for (const selector of [
        `--cl-cat-${id}`,
        `.tally-dot--${id}`,
        `.tally-bar__slice--${id}`,
        `.tally-grid__cell--${id}`,
      ]) {
        assert.ok(
          stylesCss.includes(selector),
          `styles.css has no "${selector}" for category "${id}"`,
        );
      }
    }
  });

  it("styles the v0.7.0 What-If baseline and handoff sections", () => {
    for (const selector of [
      ".tally-whatif__baseline",
      ".tally-whatif__baseline-toggle",
      ".tally-whatif__baseline-input",
      ".tally-whatif__baseline-hint",
      ".tally-handoff__background",
      ".tally-handoff__stored",
      ".tally-handoff__stored-hint",
      ".tally-handoff__stored-label",
      ".tally-handoff__stored-path",
      ".tally-handoff__members",
      ".tally-report__badge--neutral",
    ]) {
      assert.ok(stylesCss.includes(selector), `styles.css has no "${selector}"`);
    }
  });

  it("keeps package.json, plugin.json and APP_VERSION in sync", () => {
    assert.equal(
      packageJson.version,
      APP_VERSION,
      "package.json version must match src/shared/version.ts",
    );
    assert.equal(
      pluginJson.version,
      APP_VERSION,
      "plugin.json version must match src/shared/version.ts",
    );
  });
});
