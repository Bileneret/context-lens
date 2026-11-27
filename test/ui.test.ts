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
  DASH,
  EN_MESSAGES,
  formatContextSummaryText,
  formatPercent,
  formatRelativeTime,
  formatTokens,
  hasDrawableBreakdown,
  isInlineSurface,
  messagesFor,
  remainingBeforeCompaction,
  RU_MESSAGES,
  scaleLimit,
  t,
  type MessageKey,
} from "../src/ui/i18n.ts";
import {
  DEFAULT_LENS_SETTINGS,
  SCHEMA_VERSION,
  type BreakdownCategory,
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
