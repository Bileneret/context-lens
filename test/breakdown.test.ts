import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  annotationRevisionKey,
  buildContextTallyPayload,
  computeRevision,
  type BreakdownInput,
} from "../src/server/breakdown.ts";
import type { ConfigScanResult } from "../src/server/config_reader.ts";
import {
  TOKEN_GROUP,
  type DbConversationSnapshot,
  type DbTokenGroup,
} from "../src/server/db_reader.ts";
import { BURN_RATE_SERIES_LIMIT } from "../src/server/diagnostics.ts";
import type { ConversationEntry } from "../src/server/discovery.ts";
import type { TranscriptAnalysis } from "../src/server/transcript.ts";
import {
  CATEGORY_IDS,
  DEFAULT_ALERT_SETTINGS,
  DEFAULT_TALLY_SETTINGS,
  type AlertSettings,
  type BreakdownCategory,
  type TallySettings,
  type TopHeavyStep,
} from "../src/shared/types.ts";

const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);

function makeSettings(overrides: Partial<TallySettings> = {}): TallySettings {
  return {
    language: DEFAULT_TALLY_SETTINGS.language,
    surfaces: { ...DEFAULT_TALLY_SETTINGS.surfaces },
    windowLimitOverrides: {},
    modelWindowOverrides: {},
    eagerMcpServers: [],
    pinnedConversationId: null,
    ...overrides,
  };
}

function makeEntry(
  id = "chat-1",
  overrides: Partial<ConversationEntry> = {},
): ConversationEntry {
  return {
    id,
    title: `Conversation ${id}`,
    lastUserViewMs: null,
    transcriptMtimeMs: 1_700_000_000_000,
    updatedAt: new Date(1_700_000_000_000).toISOString(),
    transcriptPath: `/tmp/${id}/transcript.jsonl`,
    annotationPath: null,
    hasAnnotation: true,
    isSubagent: false,
    ...overrides,
  };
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

function makeInput(overrides: Partial<BreakdownInput> = {}): BreakdownInput {
  return {
    conversation: makeEntry(),
    conversations: [makeEntry()],
    analysis: makeAnalysis(),
    db: null,
    config: makeConfig(),
    settings: makeSettings(),
    transcriptStat: { mtimeMs: 1_700_000_000_000, size: 1234 },
    generatedAt: new Date(BASE_TIME).toISOString(),
    ...overrides,
  };
}

function step(inputTokens: number, cacheReadTokens = 0, stepIndex = 1) {
  return {
    stepIndex,
    inputTokens,
    cacheReadTokens,
    outputTokens: 10,
    model: "gemini-4-neon",
    createdAt: null,
  };
}

function assertSharesSumToOne(categories: readonly BreakdownCategory[]): void {
  assert.ok(categories.length > 0, "expected at least one category");
  const sum = categories.reduce((acc, category) => acc + category.share, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9, `shares sum to ${sum}`);
  for (const category of categories) {
    assert.ok(category.share >= 0 && category.share <= 1);
  }
}

function categoryTokens(
  categories: readonly BreakdownCategory[],
  id: BreakdownCategory["id"],
): number {
  return categories.find((category) => category.id === id)?.tokens ?? 0;
}

const SAMPLE_GROUPS: DbTokenGroup[] = [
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
  { type: TOKEN_GROUP.RULES, tokens: 50, children: [] },
  { type: TOKEN_GROUP.MCP_TOOLS, tokens: 100, children: [] },
  { type: TOKEN_GROUP.SKILLS, tokens: 100, children: [] },
  { type: TOKEN_GROUP.PLUGINS, tokens: 50, children: [] },
  { type: TOKEN_GROUP.CHAT_MESSAGES, tokens: 3000, children: [] },
];

describe("exact_db breakdown", () => {
  it("maps TopLevelTokenGroup into five categories summing to 100%", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({
          activePlannerSteps: [step(9000, 1000)],
          model: "gemini-4-neon",
        }),
        db: makeDb(SAMPLE_GROUPS),
      }),
    );

    assert.equal(payload.breakdownSource, "exact_db");
    assert.equal(payload.totalPromptTokens, 10_000);
    assert.equal(payload.effectiveLimitTokens, 512_000);
    assert.equal(payload.effectiveLimitSource, "db_request_budget");
    assert.equal(payload.nativeWindowTokens, 1_048_576);
    assert.equal(payload.contextWindowTokens, 512_000);
    assert.equal(payload.usedFraction, 10_000 / 512_000);

    assert.equal(categoryTokens(payload.categories, "messages"), 3000);
    assert.equal(categoryTokens(payload.categories, "mcp_tools"), 100);
    assert.equal(categoryTokens(payload.categories, "skills"), 300);
    assert.equal(categoryTokens(payload.categories, "meta_context"), 200);
    assert.equal(categoryTokens(payload.categories, "system_base"), 1200);
    assertSharesSumToOne(payload.categories);
    assert.ok(payload.categories.every((category) => category.estimated === false));
  });

  it("recovers Gen 1 data from the database when transcripts have no tokens", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({
          generation: "gen1",
          model: null,
          activePlannerSteps: [],
        }),
        db: makeDb(SAMPLE_GROUPS, { model: null, requestBudgetTokens: 512_000 }),
      }),
    );

    assert.equal(payload.status, "ok");
    // No `db.usage`, so the exact category sum becomes the prompt total.
    assert.equal(payload.totalPromptTokens, 4800);
    assert.equal(payload.usedFraction, 4800 / 512_000);
    assert.equal(payload.effectiveLimitTokens, 512_000);
    assert.equal(payload.breakdownSource, "exact_db");
    assertSharesSumToOne(payload.categories);
  });

  it("warns when a known model still has no resolvable compaction limit", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({
          model: "experimental-unknown-model",
          activePlannerSteps: [step(1000, 0)],
        }),
      }),
    );

    assert.equal(payload.status, "ok");
    assert.equal(payload.totalPromptTokens, 1000);
    assert.equal(payload.effectiveLimitTokens, null);
    assert.equal(payload.usedFraction, null);
    assert.ok(payload.warnings.includes("Window limit unknown for model"));
    // The "model not reported" warning must not fire alongside it.
    assert.equal(
      payload.warnings.includes("Window limit unknown (model not reported)"),
      false,
    );
  });

  it("does not fabricate a system base from the prompt total", () => {
    const groups: DbTokenGroup[] = [
      { type: TOKEN_GROUP.CHAT_MESSAGES, tokens: 4000, children: [] },
      { type: TOKEN_GROUP.MCP_TOOLS, tokens: 500, children: [] },
    ];
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ activePlannerSteps: [step(9000, 1000)] }),
        db: makeDb(groups),
      }),
    );

    // The five rows add up to the typed groups only; the remaining 5 500
    // tokens are expressed as coverage instead of a synthetic system base.
    assert.equal(categoryTokens(payload.categories, "system_base"), 0);
    assert.equal(
      payload.categories.reduce((acc, category) => acc + category.tokens, 0),
      4500,
    );
    assert.equal(payload.categoriesCoverage, 0.45);
    assertSharesSumToOne(payload.categories);
  });

  it("keeps untyped groups outside the five categories", () => {
    const groups: DbTokenGroup[] = [
      { type: 0, tokens: 700, children: [] },
      { type: TOKEN_GROUP.CHAT_MESSAGES, tokens: 9300, children: [] },
    ];
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ activePlannerSteps: [step(9000, 1000)] }),
        db: makeDb(groups),
      }),
    );

    assert.equal(payload.breakdownSource, "exact_db");
    assert.equal(categoryTokens(payload.categories, "messages"), 9300);
    assert.equal(
      payload.categories.reduce((acc, category) => acc + category.tokens, 0),
      9300,
    );
    assert.deepEqual(payload.unattributed, { tokens: 700, groups: 1 });
    assert.equal(payload.categoriesCoverage, 0.93);
    assert.deepEqual(payload.warningCodes, ["db_groups_untyped"]);
    assert.equal(CATEGORY_IDS.length, 5);
  });

  it("fails closed for retired group types 8 and 10", () => {
    const groups: DbTokenGroup[] = [
      { type: TOKEN_GROUP.WORKFLOWS, tokens: 100, children: [] },
      { type: TOKEN_GROUP.CHAT_MESSAGES, tokens: 900, children: [] },
      { type: TOKEN_GROUP.FLOWS, tokens: 100, children: [] },
    ];
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ activePlannerSteps: [step(9000, 1000)] }),
        db: makeDb(groups),
      }),
    );

    // No fake exact rows: the mapping refuses to guess a category for 8/10.
    assert.equal(payload.breakdownSource, "estimated");
    assert.ok(payload.categories.every((category) => category.estimated));
    assert.equal(payload.unattributed, undefined);
    assert.deepEqual(payload.warningCodes, ["db_groups_unmapped"]);
    assert.equal(payload.categoriesCoverage ?? null, null);
  });
});

describe("model and context window source", () => {
  it("prefers the database response model over the transcript", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ model: "gemini-4-neon", activePlannerSteps: [step(1000, 0)] }),
        db: makeDb(SAMPLE_GROUPS, {
          model: "claude-sonnet-4-6",
          modelSource: "db_response",
        }),
      }),
    );

    assert.equal(payload.conversation?.model, "claude-sonnet-4-6");
    assert.equal(payload.modelSource, "db_response");
  });

  it("falls back to the transcript and reports it", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ model: "gemini-4-neon", activePlannerSteps: [step(1000, 0)] }),
        db: null,
      }),
    );
    assert.equal(payload.modelSource, "transcript");
    assert.equal(payload.usageLimit?.basis, "unavailable");
  });

  it("exposes the inferred used/limit pair without treating it as a quota", () => {
    const inferred = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ activePlannerSteps: [step(1000, 0)] }),
        db: makeDb(SAMPLE_GROUPS, { contextUsedTokens: 4500, requestBudgetTokens: 160_000 }),
      }),
    );
    assert.deepEqual(inferred.usageLimit, {
      used: 4500,
      limit: 160_000,
      basis: "inferred",
    });

    // A database without f10.1 still carries the field, marked unavailable.
    const unavailable = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ activePlannerSteps: [step(1000, 0)] }),
        db: makeDb(SAMPLE_GROUPS, { contextUsedTokens: undefined }),
      }),
    );
    assert.deepEqual(unavailable.usageLimit, {
      used: null,
      limit: 512_000,
      basis: "unavailable",
    });
  });
});

describe("provenance and quality", () => {
  it("describes the source, basis and coverage of the headline blocks", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ activePlannerSteps: [step(9000, 1000)] }),
        db: makeDb(SAMPLE_GROUPS),
      }),
    );

    assert.ok(payload.provenance);
    assert.equal(payload.provenance.categories.source, "db_groups");
    // Typed groups cover 4 800 of the 10 000-token prompt.
    assert.equal(payload.provenance.categories.basis, "inferred");
    assert.deepEqual(payload.provenance.categories.coverage, { n: 7, total: 7 });
    assert.equal(payload.provenance.totals.source, "transcript");
    assert.equal(payload.provenance.totals.basis, "exact");
    assert.match(payload.provenance.categories.asOf, /^\d{4}-\d{2}-\d{2}T/);
  });

  it("marks an estimated breakdown as such", () => {
    const payload = buildContextTallyPayload(
      makeInput({ analysis: makeAnalysis({ activePlannerSteps: [step(9000, 1000)] }) }),
    );
    assert.equal(payload.provenance?.categories.source, "transcript");
    assert.equal(payload.provenance?.categories.basis, "estimated");
    assert.equal(payload.provenance?.categories.coverage, null);
  });

  it("reports local anomalies only when they exist", () => {
    const healthy = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ activePlannerSteps: [step(9000, 1000)] }),
        db: makeDb(SAMPLE_GROUPS),
      }),
    );
    assert.equal(healthy.quality, undefined);

    const untyped = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ activePlannerSteps: [step(9000, 1000)] }),
        db: makeDb([
          { type: 0, tokens: 700, children: [] },
          { type: TOKEN_GROUP.CHAT_MESSAGES, tokens: 9300, children: [] },
        ]),
      }),
    );
    assert.ok(untyped.quality);
    assert.equal(untyped.quality.untypedGroups, 1);
    assert.equal(untyped.quality.unmappedGroups, 0);
  });

  it("measures the MCP server header as a whole group", () => {
    const withMcp = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ activePlannerSteps: [step(9000, 1000)] }),
        db: makeDb(SAMPLE_GROUPS),
      }),
    );
    assert.deepEqual(withMcp.serverHeaderTokens, { tokens: 100, found: true });

    const withoutMcp = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ activePlannerSteps: [step(9000, 1000)] }),
        db: makeDb([{ type: TOKEN_GROUP.CHAT_MESSAGES, tokens: 3000, children: [] }]),
      }),
    );
    assert.deepEqual(withoutMcp.serverHeaderTokens, { tokens: null, found: false });
  });
});

describe("estimated breakdown", () => {
  it("sums to exactly the prompt total and 100%", () => {
    const analysis = makeAnalysis({
      activePlannerSteps: [step(1500, 500)],
      userTextChars: 400,
      assistantTextChars: 400,
      toolCallChars: 40,
      toolResultChars: 400,
      skillReadChars: 40,
    });
    const config = makeConfig({
      mcpTokens: 90,
      skillIndexTokens: 20,
      metaContextChars: 400,
    });

    const payload = buildContextTallyPayload(makeInput({ analysis, config }));

    assert.equal(payload.breakdownSource, "estimated");
    assert.equal(payload.totalPromptTokens, 2000);
    assert.equal(categoryTokens(payload.categories, "messages"), 300);
    assert.equal(categoryTokens(payload.categories, "mcp_tools"), 90);
    assert.equal(categoryTokens(payload.categories, "skills"), 30);
    assert.equal(categoryTokens(payload.categories, "meta_context"), 100);
    assert.equal(categoryTokens(payload.categories, "system_base"), 1480);

    const tokens = payload.categories.reduce((acc, category) => acc + category.tokens, 0);
    assert.equal(tokens, 2000);
    assertSharesSumToOne(payload.categories);
    assert.ok(payload.categories.every((category) => category.estimated === true));
  });

  it("scales categories 1-4 proportionally instead of clamping the base to zero", () => {
    const analysis = makeAnalysis({
      activePlannerSteps: [step(2000, 0)],
      userTextChars: 40_000,
      firstStep: {
        stepIndex: 1,
        totalTokens: 1300,
        userTextChars: 0,
        userMediaTokens: 0,
        model: "gemini-4-neon",
        createdAt: new Date(BASE_TIME).toISOString(),
      },
    });
    const config = makeConfig({
      mcpTokens: 100,
      skillIndexTokens: 100,
      metaContextChars: 400,
    });

    const payload = buildContextTallyPayload(makeInput({ analysis, config }));

    const messages = categoryTokens(payload.categories, "messages");
    assert.ok(messages > 0 && messages < 10_000, `messages was ${messages}`);
    const base = categoryTokens(payload.categories, "system_base");
    assert.ok(Math.abs(base - 1000) <= 5, `base was ${base}`);
    const tokens = payload.categories.reduce((acc, category) => acc + category.tokens, 0);
    assert.equal(tokens, 2000);
    assertSharesSumToOne(payload.categories);
  });

  it("counts Lazy and Eager MCP servers through the config scan", () => {
    const analysis = makeAnalysis({
      activePlannerSteps: [step(9000, 0)],
      userTextChars: 400,
    });
    const config = makeConfig({
      mcpServers: [
        { name: "lazy", eager: false, toolCount: 2, tokens: 18 },
        { name: "eager", eager: true, toolCount: 2, tokens: 500 },
      ],
      mcpTokens: 518,
    });

    const payload = buildContextTallyPayload(makeInput({ analysis, config }));
    assert.equal(categoryTokens(payload.categories, "mcp_tools"), 518);
  });

  it("subtracts the first-step media from the system base", () => {
    const analysis = makeAnalysis({
      activePlannerSteps: [step(3000, 0)],
      userTextChars: 400,
      mediaTokens: 560,
      firstStep: {
        stepIndex: 1,
        totalTokens: 3000,
        userTextChars: 400,
        userMediaTokens: 560,
        model: "gemini-4-neon",
        createdAt: new Date(BASE_TIME).toISOString(),
      },
    });

    const payload = buildContextTallyPayload(makeInput({ analysis }));
    assert.equal(categoryTokens(payload.categories, "messages"), 660);
    assert.equal(categoryTokens(payload.categories, "system_base"), 2340);
  });

  it("recomputes the base from the active window when the config changed", () => {
    const analysis = makeAnalysis({
      hasCheckpoint: true,
      activePlannerSteps: [step(2000, 0)],
      checkpointContentChars: 400,
      firstActiveStep: step(2000, 0, 10),
      firstStep: {
        stepIndex: 1,
        totalTokens: 5000,
        userTextChars: 0,
        userMediaTokens: 0,
        model: "gemini-4-neon",
        createdAt: new Date(BASE_TIME).toISOString(),
      },
    });
    const config = makeConfig({
      // Newer than the first step, so the old calibration must be discarded.
      maxConfigMtimeMs: BASE_TIME + 60_000,
    });

    const payload = buildContextTallyPayload(makeInput({ analysis, config }));
    assert.equal(categoryTokens(payload.categories, "messages"), 100);
    assert.equal(categoryTokens(payload.categories, "system_base"), 1900);
    const tokens = payload.categories.reduce((acc, category) => acc + category.tokens, 0);
    assert.equal(tokens, 2000);
  });

  it("reuses the calibrated base after a checkpoint when nothing changed", () => {
    const analysis = makeAnalysis({
      hasCheckpoint: true,
      activePlannerSteps: [step(2000, 0)],
      checkpointContentChars: 0,
      firstStep: {
        stepIndex: 1,
        totalTokens: 5000,
        userTextChars: 0,
        userMediaTokens: 0,
        model: "gemini-4-neon",
        createdAt: new Date(BASE_TIME + 120_000).toISOString(),
      },
    });
    const config = makeConfig({ maxConfigMtimeMs: BASE_TIME + 60_000 });

    const payload = buildContextTallyPayload(makeInput({ analysis, config }));
    // Calibration cannot exceed the prompt total, so the remainder wins here.
    assert.equal(categoryTokens(payload.categories, "system_base"), 2000);
    assertSharesSumToOne(payload.categories);
  });
});

describe("empty, post-compaction, Gen 1/2 and partial states", () => {
  it("renders an empty conversation as 0% without fabricated categories", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({
          generation: "unknown",
          model: "gemini-4-neon",
          activePlannerSteps: [],
        }),
      }),
    );

    assert.equal(payload.status, "empty");
    assert.equal(payload.totalPromptTokens, 0);
    assert.equal(payload.usedFraction, 0);
    assert.deepEqual(payload.categories, []);
    assert.equal(payload.breakdownSource, "none");
  });

  it("reports post-compaction without stale pre-compaction usage", () => {
    const analysis = makeAnalysis({
      hasCheckpoint: true,
      isPostCompaction: true,
      activePlannerSteps: [],
      lastUsage: {
        inputTokens: 1000,
        cacheReadTokens: 2000,
        outputTokens: 50,
        stepIndex: 5,
        createdAt: new Date(BASE_TIME).toISOString(),
      },
      compactionCount: 1,
      lastCompactionBeforeTokens: 3000,
      lastCompactionAfterTokens: null,
    });

    const payload = buildContextTallyPayload(makeInput({ analysis }));

    assert.equal(payload.status, "post_compaction");
    assert.equal(payload.totalPromptTokens, null);
    assert.equal(payload.usedFraction, null);
    assert.deepEqual(payload.categories, []);
    assert.equal(payload.compaction.count, 1);
    assert.equal(payload.compaction.lastBeforeTokens, 3000);
    assert.equal(payload.compaction.lastSavedTokens, null);
    assert.ok(payload.warnings.includes("Post-compaction: updates on next turn"));
  });

  it("reports Gen 1 as no_tokens without a database", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({
          generation: "gen1",
          model: null,
          activePlannerSteps: [],
        }),
      }),
    );

    assert.equal(payload.status, "no_tokens");
    assert.equal(payload.totalPromptTokens, null);
    assert.deepEqual(payload.categories, []);
    assert.ok(payload.warnings.includes("No token data (legacy log format)"));
  });

  it("reports Gen 2 with an unknown limit but exact token total", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({
          generation: "gen2",
          model: null,
          activePlannerSteps: [step(1000, 0)],
        }),
      }),
    );

    assert.equal(payload.status, "ok");
    assert.equal(payload.totalPromptTokens, 1000);
    assert.equal(payload.effectiveLimitTokens, null);
    assert.equal(payload.usedFraction, null);
    assert.equal(payload.breakdownSource, "estimated");
    assert.ok(payload.warnings.includes("Window limit unknown (model not reported)"));
  });

  it("reports partial data for a >4 MiB log without a checkpoint", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({
          isPartial: true,
          activePlannerSteps: [],
          lastUsage: {
            inputTokens: 1000,
            cacheReadTokens: 100,
            outputTokens: 5,
            stepIndex: 99,
            createdAt: new Date(BASE_TIME).toISOString(),
          },
        }),
      }),
    );

    assert.equal(payload.status, "partial");
    assert.equal(payload.totalPromptTokens, 1100);
    assert.deepEqual(payload.categories, []);
    assert.ok(
      payload.warnings.includes("Partial data: log exceeds 4 MiB without a checkpoint"),
    );
  });

  it("uses the database breakdown for a partial transcript when available", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({
          isPartial: true,
          activePlannerSteps: [],
          lastUsage: {
            inputTokens: 1000,
            cacheReadTokens: 100,
            outputTokens: 5,
            stepIndex: 99,
            createdAt: new Date(BASE_TIME).toISOString(),
          },
        }),
        db: makeDb(SAMPLE_GROUPS),
      }),
    );

    assert.equal(payload.status, "ok");
    assert.equal(payload.breakdownSource, "exact_db");
    assertSharesSumToOne(payload.categories);
    assert.ok(
      payload.warnings.some((warning) => warning.startsWith("Partial transcript:")),
    );
  });
});

describe("Dual Cap priorities", () => {
  it("lets a conversation override beat the database budget", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ activePlannerSteps: [step(1000, 0)] }),
        settings: makeSettings({ windowLimitOverrides: { "chat-1": 100_000 } }),
        db: makeDb([], { requestBudgetTokens: 512_000, checkpointerLimitTokens: 480_000 }),
      }),
    );

    assert.equal(payload.effectiveLimitTokens, 100_000);
    assert.equal(payload.effectiveLimitSource, "conversation_override");
    assert.equal(payload.usedFraction, 1000 / 100_000);
  });

  it("uses the checkpointer limit when the request budget is missing", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ activePlannerSteps: [step(1000, 0)] }),
        db: makeDb([], { requestBudgetTokens: null, checkpointerLimitTokens: 480_000 }),
      }),
    );

    assert.equal(payload.effectiveLimitTokens, 480_000);
    assert.equal(payload.effectiveLimitSource, "db_checkpointer");
  });

  it("falls back to the model override and then the built-in budget", () => {
    const override = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ activePlannerSteps: [step(1000, 0)] }),
        settings: makeSettings({ modelWindowOverrides: { "gemini-4-neon": 300_000 } }),
      }),
    );
    assert.equal(override.effectiveLimitTokens, 300_000);
    assert.equal(override.effectiveLimitSource, "model_override");
    assert.equal(override.nativeWindowTokens, 1_048_576);

    const builtin = buildContextTallyPayload(
      makeInput({ analysis: makeAnalysis({ activePlannerSteps: [step(1000, 0)] }) }),
    );
    assert.equal(builtin.effectiveLimitTokens, 512_000);
    assert.equal(builtin.effectiveLimitSource, "builtin");
  });
});

describe("compact payload", () => {
  it("caps Top-5 steps, includes the conversations list, and stays under 50 KB", () => {
    const heavy: TopHeavyStep[] = Array.from({ length: 9 }, (_, index) => ({
      stepIndex: index + 1,
      kind: "tool_result" as const,
      label: `Result: tool-${index}`,
      tokens: 1000 - index,
      estimated: true,
    }));

    const conversations = Array.from({ length: 20 }, (_, index) =>
      makeEntry(`chat-${index}`, {
        title: `A very long conversation title ${index} ` + "x".repeat(60),
        hasAnnotation: index % 2 === 0,
        isSubagent: index % 3 === 0,
      }),
    );

    const windowLimitOverrides: Record<string, number> = {};
    for (let index = 0; index < 40; index += 1) {
      windowLimitOverrides[`chat-${index}`] = 100_000 + index;
    }

    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({
          activePlannerSteps: [step(1000, 0)],
          topHeavySteps: heavy,
        }),
        conversations,
        settings: makeSettings({ windowLimitOverrides }),
      }),
    );

    assert.equal(payload.topHeavySteps.length, 5);
    assert.deepEqual(
      payload.topHeavySteps.map((entry) => entry.tokens),
      [1000, 999, 998, 997, 996],
    );
    assert.equal(payload.conversations.length, 15);
    const active = payload.conversations.find((entry) => entry.id === "chat-1");
    assert.equal(active?.generation, "gen3");
    assert.equal(active?.model, "gemini-4-neon");
    assert.equal(payload.conversations[0]?.hasAnnotation, true);

    const serialized = JSON.stringify(payload);
    assert.ok(Buffer.byteLength(serialized, "utf8") < 50 * 1024);
    assert.equal(serialized.includes("A very long conversation title"), true);
  });

  it("keeps the pinned conversation even when it is not in the newest list", () => {
    const pinned = makeEntry("old-pinned", { title: "Pinned chat" });
    const payload = buildContextTallyPayload(
      makeInput({
        conversation: pinned,
        conversations: [makeEntry("newer-1"), makeEntry("newer-2")],
        analysis: makeAnalysis({ activePlannerSteps: [step(100, 0)] }),
        settings: makeSettings({ pinnedConversationId: "old-pinned" }),
      }),
    );

    assert.equal(payload.conversations[0]?.id, "old-pinned");
    assert.equal(payload.conversations.length, 3);
  });
});

describe("revision fingerprint", () => {
  const input = {
    conversationId: "chat-1",
    transcriptStat: { mtimeMs: 1000, size: 10 },
    dbStat: null,
    configFingerprint: "config-v1",
    settings: makeSettings(),
  };

  it("is stable for identical inputs", () => {
    assert.equal(computeRevision(input), computeRevision({ ...input }));
  });

  it("changes with the transcript, config or settings", () => {
    const base = computeRevision(input);
    assert.notEqual(
      computeRevision({ ...input, transcriptStat: { mtimeMs: 1001, size: 10 } }),
      base,
    );
    assert.notEqual(
      computeRevision({ ...input, configFingerprint: "config-v2" }),
      base,
    );
    assert.notEqual(
      computeRevision({ ...input, settings: makeSettings({ language: "ru" }) }),
      base,
    );
    assert.notEqual(
      computeRevision({
        ...input,
        settings: makeSettings({ eagerMcpServers: ["context7"] }),
      }),
      base,
    );
  });
});

describe("active-window diagnostics", () => {
  const ACTIVE_STEPS = [
    step(12_000, 4_000, 1),
    step(13_500, 4_100, 2),
    step(14_200, 5_200, 3),
    step(15_000, 6_000, 4),
    step(15_800, 6_200, 5),
  ];

  it("derives delta, burn rate and session totals for a multi-step window", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({
          activePlannerSteps: ACTIVE_STEPS,
          activeUserTurns: 3,
          activeUserTurnSnapshots: [16_000, 19_400, 22_000],
          sessionInputTokens: 70_500,
          sessionCacheReadTokens: 25_700,
          sessionOutputTokens: 3_900,
          sessionPlannerSteps: 5,
        }),
        db: makeDb([]),
      }),
    );

    assert.equal(payload.schemaVersion, 1);
    assert.equal(payload.status, "ok");
    // `input_tokens + cache_read_tokens` of the newest active step.
    assert.equal(payload.totalPromptTokens, 22_000);

    // 22_000 - 21_000, taken from the two newest active steps.
    assert.ok(payload.delta);
    assert.equal(payload.delta.tokens, 1_000);
    assert.equal(payload.delta.stepIndex, 5);
    assert.equal(payload.delta.driverLabel, null);
    assert.equal(payload.delta.driverKind, null);

    assert.ok(payload.burnRate);
    assert.equal(payload.burnRate.series.length, ACTIVE_STEPS.length);
    assert.deepEqual(
      payload.burnRate.series.map((point) => point.stepIndex),
      [1, 2, 3, 4, 5],
    );
    assert.deepEqual(
      payload.burnRate.series.map((point) => point.totalTokens),
      [16_000, 17_600, 19_400, 21_000, 22_000],
    );
    assert.deepEqual(
      payload.burnRate.series.map((point) => point.deltaTokens),
      [0, 1_600, 1_800, 1_600, 1_000],
    );
    // Median of the four positive step deltas (1000, 1600, 1600, 1800).
    assert.equal(payload.burnRate.tokensPerAgentStep, 1_600);
    // Median of the two user-turn deltas (3400, 2600).
    assert.equal(payload.burnRate.tokensPerUserTurn, 3_000);

    // The database request budget is the effective limit here.
    assert.equal(payload.effectiveLimitTokens, 512_000);
    assert.equal(payload.effectiveLimitSource, "db_request_budget");
    assert.equal(
      payload.burnRate.estAgentStepsLeft,
      Math.floor((512_000 - 22_000) / 1_600),
    );
    assert.equal(
      payload.burnRate.estUserTurnsLeft,
      Math.floor((512_000 - 22_000) / 3_000),
    );

    // Session accumulators survive independently of the active window.
    assert.deepEqual(payload.sessionTotals, {
      inputTokens: 70_500,
      cacheReadTokens: 25_700,
      outputTokens: 3_900,
      cacheSavedTokens: 25_700,
      plannerSteps: 5,
      partial: false,
    });

    assert.ok(Buffer.byteLength(JSON.stringify(payload), "utf8") < 50 * 1024);
  });

  it("caps the burn-rate series at BURN_RATE_SERIES_LIMIT for a 50-step window", () => {
    const steps = Array.from({ length: 50 }, (_, index) =>
      step(10_000 + index * 300, 5_000 + index * 100, index + 1),
    );

    const payload = buildContextTallyPayload(
      makeInput({ analysis: makeAnalysis({ activePlannerSteps: steps }) }),
    );

    assert.equal(payload.schemaVersion, 1);
    assert.equal(payload.status, "ok");
    assert.equal(BURN_RATE_SERIES_LIMIT, 40);
    assert.ok(payload.burnRate);
    assert.equal(payload.burnRate.series.length, BURN_RATE_SERIES_LIMIT);
    // Only the newest 40 steps are kept; the first point still has a delta
    // because the step before the slice exists.
    assert.equal(payload.burnRate.series[0]?.stepIndex, 11);
    assert.equal(payload.burnRate.series[0]?.deltaTokens, 400);
    assert.equal(
      payload.burnRate.series[payload.burnRate.series.length - 1]?.stepIndex,
      50,
    );
    assert.equal(payload.sessionTotals, null);
    assert.ok(Buffer.byteLength(JSON.stringify(payload), "utf8") < 50 * 1024);
  });

  it("keeps session totals but drops delta and burn rate right after a compaction", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({
          hasCheckpoint: true,
          isPostCompaction: true,
          activePlannerSteps: [],
          checkpointStepIndex: 12,
          postCheckpointStepIndex: null,
          compactionCount: 1,
          sessionInputTokens: 150_000,
          sessionCacheReadTokens: 224_000,
          sessionOutputTokens: 7_800,
          sessionPlannerSteps: 12,
        }),
      }),
    );

    assert.equal(payload.status, "post_compaction");
    // No comparable previous step exists, so both derivatives are withheld.
    assert.equal(payload.delta, null);
    assert.equal(payload.burnRate, null);
    // The whole-session accumulators are pre-compaction and still valid.
    assert.deepEqual(payload.sessionTotals, {
      inputTokens: 150_000,
      cacheReadTokens: 224_000,
      outputTokens: 7_800,
      cacheSavedTokens: 224_000,
      plannerSteps: 12,
      partial: false,
    });
  });
});

describe("revision stability across analysis-derived sections", () => {
  it("does not fingerprint delta, burn rate or session totals", () => {
    const shared = {
      transcriptStat: { mtimeMs: 1_700_000_000_000, size: 1234 },
      config: makeConfig(),
      settings: makeSettings(),
    };

    const rich = buildContextTallyPayload(
      makeInput({
        ...shared,
        analysis: makeAnalysis({
          activePlannerSteps: [step(1_000, 0, 1), step(2_500, 0, 2)],
          activeUserTurnSnapshots: [1_000, 2_500],
          sessionInputTokens: 3_500,
          sessionOutputTokens: 20,
          sessionPlannerSteps: 2,
        }),
      }),
    );
    const sparse = buildContextTallyPayload(
      makeInput({
        ...shared,
        analysis: makeAnalysis({
          activePlannerSteps: [step(1_000, 0, 1)],
          sessionPlannerSteps: 0,
        }),
      }),
    );

    // The analysis differs, so the derived diagnostics differ...
    assert.ok(rich.delta);
    assert.equal(sparse.delta, null);
    assert.ok(rich.burnRate);
    assert.equal(sparse.burnRate, null);
    assert.ok(rich.sessionTotals);
    assert.equal(sparse.sessionTotals, null);

    // ...but the revision covers only the file stats, the config and settings.
    const revisionInput = {
      conversationId: "chat-1",
      transcriptStat: shared.transcriptStat,
      dbStat: null,
      configFingerprint: shared.config.configFingerprint,
      settings: shared.settings,
      activeAnnotationKey: annotationRevisionKey(makeEntry()),
      conversationIds: ["chat-1"],
    };
    assert.equal(rich.revision, computeRevision(revisionInput));
    assert.equal(sparse.revision, computeRevision(revisionInput));
    assert.equal(rich.revision, sparse.revision);
  });
});

/* -------------------------------------------------------------------------- */
/* v0.3.1 — revision contract (F-01, F-08)                                    */
/* -------------------------------------------------------------------------- */

describe("revision contract (F-01, F-08)", () => {
  it("fingerprints an explicit dbStat even when no snapshot was read", () => {
    const dbStat = { mtimeMs: 100, size: 200, walMtimeMs: null, walSize: null };
    const analysis = makeAnalysis({ activePlannerSteps: [step(1000, 0)] });
    const payload = buildContextTallyPayload(makeInput({ analysis, db: null, dbStat }));

    const expected = {
      conversationId: "chat-1",
      transcriptStat: { mtimeMs: 1_700_000_000_000, size: 1234 },
      dbStat,
      configFingerprint: "config-v1",
      settings: makeSettings(),
      activeAnnotationKey: annotationRevisionKey(makeEntry()),
      conversationIds: ["chat-1"],
      transcriptReadFailed: false,
      dbReadFailed: false,
    };

    assert.equal(payload.revision, computeRevision(expected));
    assert.notEqual(payload.revision, computeRevision({ ...expected, dbStat: null }));
  });

  it("fingerprints the active annotation and the conversation id list", () => {
    const analysis = makeAnalysis({ activePlannerSteps: [step(1000, 0)] });
    const base = buildContextTallyPayload(
      makeInput({ analysis, conversations: [makeEntry("chat-2")] }),
    );

    const renamed = buildContextTallyPayload(
      makeInput({
        analysis,
        conversations: [makeEntry("chat-2")],
        conversation: makeEntry("chat-1", { title: "Renamed" }),
      }),
    );
    assert.notEqual(renamed.revision, base.revision);

    // Fields of a non-active chat do not feed `activeAnnotationKey`.
    const touched = buildContextTallyPayload(
      makeInput({
        analysis,
        conversations: [
          makeEntry("chat-2", {
            title: "Renamed other",
            updatedAt: new Date(BASE_TIME).toISOString(),
            hasAnnotation: false,
            isSubagent: true,
          }),
        ],
        conversation: makeEntry("chat-1", { title: "Renamed" }),
      }),
    );
    assert.equal(touched.revision, renamed.revision);

    const longerList = buildContextTallyPayload(
      makeInput({
        analysis,
        conversations: [makeEntry("chat-2"), makeEntry("chat-3")],
        conversation: makeEntry("chat-1", { title: "Renamed" }),
      }),
    );
    assert.notEqual(longerList.revision, renamed.revision);
  });
});

/* -------------------------------------------------------------------------- */
/* v0.3.1 — degraded data signals (F-06, F-09, F-15)                          */
/* -------------------------------------------------------------------------- */

describe("degraded data signals (F-06, F-09, F-15)", () => {
  it("reports a transcript read failure as no_tokens instead of empty", () => {
    const analysis = makeAnalysis({ generation: "unknown", activePlannerSteps: [] });
    const healthy = buildContextTallyPayload(makeInput({ analysis }));
    const failing = buildContextTallyPayload(
      makeInput({ analysis, transcriptReadFailed: true }),
    );

    assert.equal(healthy.status, "empty");
    assert.equal(failing.status, "no_tokens");
    assert.deepEqual(failing.categories, []);
    assert.equal(failing.breakdownSource, "none");
    assert.deepEqual(failing.warningCodes, ["transcript_read_failed"]);
    assert.ok(failing.warnings.includes("Transcript read failed: showing degraded data"));
    assert.equal(
      failing.warnings.includes("No token data (legacy log format)"),
      false,
    );
    assert.notEqual(failing.revision, healthy.revision);
  });

  it("flags a database read failure and changes the revision", () => {
    const analysis = makeAnalysis({ activePlannerSteps: [step(1000, 0)] });
    const healthy = buildContextTallyPayload(makeInput({ analysis }));
    const failing = buildContextTallyPayload(
      makeInput({ analysis, dbReadFailed: true }),
    );

    assert.equal(healthy.warningCodes, undefined);
    assert.deepEqual(failing.warningCodes, ["db_read_failed"]);
    assert.ok(
      failing.warnings.includes(
        "Conversation database could not be read: using transcript estimate",
      ),
    );
    assert.notEqual(failing.revision, healthy.revision);
  });

  it("refuses to fabricate exact categories from an unknown group schema", () => {
    const groups: DbTokenGroup[] = [{ type: 999, tokens: 5000, children: [] }];
    const withoutTokens = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({
          generation: "gen1",
          model: null,
          activePlannerSteps: [],
        }),
        db: makeDb(groups),
      }),
    );

    assert.equal(withoutTokens.status, "no_tokens");
    assert.equal(withoutTokens.breakdownSource, "none");
    assert.deepEqual(withoutTokens.categories, []);
    assert.deepEqual(withoutTokens.warningCodes, ["db_groups_unmapped"]);
    assert.ok(
      withoutTokens.warnings.includes(
        "Database token groups use an unrecognized schema: falling back to estimates",
      ),
    );

    const withTranscriptTokens = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ activePlannerSteps: [step(9000, 1000)] }),
        db: makeDb(groups),
      }),
    );

    assert.equal(withTranscriptTokens.status, "ok");
    // Not a fake `exact_db` with a 100% system base.
    assert.equal(withTranscriptTokens.breakdownSource, "estimated");
    assert.deepEqual(withTranscriptTokens.warningCodes, ["db_groups_unmapped"]);
    assert.ok(withTranscriptTokens.categories.length > 0);
    assert.ok(
      withTranscriptTokens.categories.every((category) => category.estimated),
    );
    const tokens = withTranscriptTokens.categories.reduce(
      (acc, category) => acc + category.tokens,
      0,
    );
    assert.equal(tokens, 10_000);
  });

  it("omits warningCodes for a healthy snapshot", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        analysis: makeAnalysis({ activePlannerSteps: [step(9000, 1000)] }),
        db: makeDb(SAMPLE_GROUPS),
      }),
    );

    assert.equal(payload.breakdownSource, "exact_db");
    assert.equal(payload.warningCodes, undefined);
    assert.equal("warningCodes" in payload, false);
  });
});

/* -------------------------------------------------------------------------- */
/* v0.3.0 — threshold alerts                                                  */
/* -------------------------------------------------------------------------- */

function makeAlerts(overrides: Partial<AlertSettings> = {}): AlertSettings {
  return { ...DEFAULT_ALERT_SETTINGS, ...overrides };
}

const ALERT_CROSSING_LIMIT = 500_000;

/**
 * Fixture that crosses every default alert threshold at once: 400K of a 500K
 * budget (80%), two consecutive low-cache steps in the tail, a 90K step delta
 * and a prompt above the 200K tier.
 */
function makeAlertCrossingInput(
  overrides: Partial<BreakdownInput> = {},
): BreakdownInput {
  return makeInput({
    analysis: makeAnalysis({
      activePlannerSteps: [step(300_000, 10_000, 1), step(390_000, 10_000, 2)],
    }),
    settings: makeSettings({
      windowLimitOverrides: { "chat-1": ALERT_CROSSING_LIMIT },
    }),
    ...overrides,
  });
}

describe("threshold alerts", () => {
  it("returns no alerts for a healthy snapshot", () => {
    const payload = buildContextTallyPayload(
      makeInput({
        // 50% cache hit, one step (no delta), 0.4% of the default budget.
        analysis: makeAnalysis({ activePlannerSteps: [step(1000, 1000)] }),
      }),
    );

    assert.equal(payload.status, "ok");
    assert.ok(payload.alerts);
    assert.deepEqual(payload.alerts, []);
  });

  it("reports every crossed threshold in priority order", () => {
    const payload = buildContextTallyPayload(makeAlertCrossingInput());

    assert.equal(payload.status, "ok");
    assert.equal(payload.totalPromptTokens, 400_000);
    assert.equal(payload.effectiveLimitTokens, ALERT_CROSSING_LIMIT);
    assert.equal(payload.usedFraction, 0.8);
    assert.ok(payload.delta);
    assert.equal(payload.delta.tokens, 90_000);
    assert.ok(payload.alerts);
    assert.deepEqual(
      payload.alerts.map((alert) => alert.kind),
      ["compaction_near", "broken_cache", "tier_200k", "heavy_step"],
    );
    assert.equal(payload.alerts[0]?.severity, "warn");
    assert.equal(payload.alerts[1]?.streakCount, 2);
  });

  it("returns no alerts when the master switch is off", () => {
    const payload = buildContextTallyPayload(
      makeAlertCrossingInput({
        settings: makeSettings({
          windowLimitOverrides: { "chat-1": ALERT_CROSSING_LIMIT },
          alerts: makeAlerts({ enabled: false }),
        }),
      }),
    );

    // The same fixture would fire all four alerts with defaults enabled.
    assert.equal(payload.totalPromptTokens, 400_000);
    assert.equal(payload.usedFraction, 0.8);
    assert.ok(payload.alerts);
    assert.deepEqual(payload.alerts, []);
  });

  it("deep-copies alert settings instead of sharing the input object", () => {
    const settings = makeSettings({ alerts: makeAlerts() });
    const inputAlerts = settings.alerts;

    const payload = buildContextTallyPayload(makeInput({ settings }));

    assert.ok(inputAlerts);
    assert.ok(payload.settings.alerts);
    // Distinct references at both levels...
    assert.notEqual(payload.settings, settings);
    assert.notEqual(payload.settings.alerts, inputAlerts);

    // ...so mutating the returned snapshot cannot leak into the caller.
    payload.settings.alerts.compactionWarnPercent = 1;
    assert.equal(
      inputAlerts.compactionWarnPercent,
      DEFAULT_ALERT_SETTINGS.compactionWarnPercent,
    );
  });

  it("keeps an alert-laden snapshot with a conversation list under 50 KB", () => {
    const conversations = Array.from({ length: 20 }, (_, index) =>
      makeEntry(`chat-${index}`, {
        title: `Alert-heavy conversation ${index} ` + "y".repeat(60),
      }),
    );

    const payload = buildContextTallyPayload(
      makeAlertCrossingInput({ conversations }),
    );

    assert.ok(payload.alerts);
    assert.ok(payload.alerts.length > 0);
    const serialized = JSON.stringify(payload);
    assert.ok(Buffer.byteLength(serialized, "utf8") < 50 * 1024);
    assert.equal(serialized.includes("Alert-heavy conversation"), true);
  });
});

describe("alert settings revision", () => {
  function alertRevisionInput(alerts?: AlertSettings) {
    return {
      conversationId: "chat-1",
      transcriptStat: { mtimeMs: 1000, size: 10 },
      dbStat: null,
      configFingerprint: "config-v1",
      settings: makeSettings(alerts === undefined ? {} : { alerts }),
    };
  }

  it("changes when any single alert setting changes", () => {
    const baseline = computeRevision(alertRevisionInput(makeAlerts()));

    assert.notEqual(
      computeRevision(alertRevisionInput(makeAlerts({ enabled: false }))),
      baseline,
    );
    assert.notEqual(
      computeRevision(alertRevisionInput(makeAlerts({ compactionWarnPercent: 76 }))),
      baseline,
    );
    assert.notEqual(
      computeRevision(alertRevisionInput(makeAlerts({ tier200kWarn: false }))),
      baseline,
    );
    assert.notEqual(
      computeRevision(alertRevisionInput(makeAlerts({ heavyStepTokens: 25_001 }))),
      baseline,
    );
    assert.notEqual(
      computeRevision(alertRevisionInput(makeAlerts({ brokenCacheHitPercent: 31 }))),
      baseline,
    );
  });

  it("is deterministic for structurally equal alert objects", () => {
    const left: AlertSettings = {
      enabled: true,
      compactionWarnPercent: 75,
      tier200kWarn: true,
      heavyStepTokens: 25_000,
      brokenCacheHitPercent: 30,
    };
    const right: AlertSettings = {
      enabled: true,
      compactionWarnPercent: 75,
      tier200kWarn: true,
      heavyStepTokens: 25_000,
      brokenCacheHitPercent: 30,
    };

    assert.equal(
      computeRevision(alertRevisionInput(left)),
      computeRevision(alertRevisionInput(right)),
    );
  });

  it("treats a missing alerts field like the explicit defaults", () => {
    // `settingsKey` falls back to DEFAULT_ALERT_SETTINGS, so a pre-v0.3.0
    // settings file must not look like a settings change.
    assert.equal(
      computeRevision(alertRevisionInput()),
      computeRevision(alertRevisionInput(makeAlerts())),
    );
  });
});
