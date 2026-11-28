/**
 * Unit tests for the DOM-free half of the view: the EN/RU dictionaries, the
 * number/time formatters, the copied/attached report and the 10×10 grid math.
 *
 * Components that build DOM are covered by `npm run typecheck` and the live
 * E2E pass; everything that can be asserted without a browser is asserted here.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEagerServers, readPositiveInteger } from "../src/ui/components/ControlsBar.ts";
import { sliceWidthPercent } from "../src/ui/components/StackedBar.ts";
import {
  accuracyBadge,
  allocateGridCells,
  computeSparklinePoints,
  DASH,
  EN_MESSAGES,
  formatContextSummaryText,
  formatDeltaTokens,
  formatPercent,
  formatRelativeTime,
  formatTokens,
  hasDrawableBreakdown,
  isInlineSurface,
  messagesFor,
  remainingBeforeCompaction,
  RU_MESSAGES,
  scaleLimit,
  sparklineThresholdY,
  t,
  type MessageKey,
} from "../src/ui/i18n.ts";
import {
  DEFAULT_LENS_SETTINGS,
  SCHEMA_VERSION,
  type BreakdownCategory,
  type BurnRatePoint,
  type ContextLensPayload,
  type TopHeavyStep,
} from "../src/shared/types.ts";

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

function makePayload(overrides: Partial<ContextLensPayload> = {}): ContextLensPayload {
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
      language: DEFAULT_LENS_SETTINGS.language,
      surfaces: { ...DEFAULT_LENS_SETTINGS.surfaces },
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
    // `show_context_lens_inline`; the label must not promise auto-attachment.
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
  it("trusts the payload marker set by show_context_lens_inline", () => {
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

    assert.equal(lines[0], "Context Lens — Refactor auth flow");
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
    assert.ok(text.startsWith("Context Lens — Refactor auth flow"));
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
    burnOverrides: Partial<NonNullable<ContextLensPayload["burnRate"]>> = {},
    totalsOverrides: Partial<NonNullable<ContextLensPayload["sessionTotals"]>> = {},
  ): ContextLensPayload {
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
