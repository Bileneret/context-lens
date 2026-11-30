import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildContextTallyPayload } from "../src/server/breakdown.ts";
import type { ConfigScanResult } from "../src/server/config_reader.ts";
import { TOKEN_GROUP, type DbConversationSnapshot } from "../src/server/db_reader.ts";
import type { ConversationEntry } from "../src/server/discovery.ts";
import type { TranscriptAnalysis } from "../src/server/transcript.ts";
import { accuracyBadge } from "../src/ui/i18n.ts";
import {
  DEFAULT_TALLY_SETTINGS,
  type DbStatus,
  type TallySettings,
} from "../src/shared/types.ts";

const BASE_TIME = Date.UTC(2026, 0, 1);

function makeEntry(overrides: Partial<ConversationEntry> = {}): ConversationEntry {
  return {
    id: "chat-1",
    title: "Conversation chat-1",
    lastUserViewMs: null,
    transcriptMtimeMs: 1_700_000_000_000,
    updatedAt: new Date(1_700_000_000_000).toISOString(),
    transcriptPath: "/tmp/chat-1/transcript.jsonl",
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

function makeConfig(): ConfigScanResult {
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
  };
}

function makeSettings(): TallySettings {
  return {
    language: DEFAULT_TALLY_SETTINGS.language,
    surfaces: { ...DEFAULT_TALLY_SETTINGS.surfaces },
    windowLimitOverrides: {},
    modelWindowOverrides: {},
    eagerMcpServers: [],
    pinnedConversationId: null,
  };
}

function makeDb(types: number[]): DbConversationSnapshot {
  return {
    model: "gemini-4-neon",
    requestBudgetTokens: 512_000,
    checkpointerLimitTokens: null,
    groups: types.map((type) => ({
      type,
      tokens: 1000,
      children: [],
    })),
    usage: null,
    stat: { mtimeMs: 1, size: 100, walMtimeMs: null, walSize: null },
  };
}

const STEP = {
  stepIndex: 1,
  inputTokens: 9000,
  cacheReadTokens: 1000,
  outputTokens: 10,
  model: "gemini-4-neon",
  createdAt: new Date(BASE_TIME).toISOString(),
};

function payloadWith(options: {
  dbStatus: DbStatus;
  dbTypes?: number[];
}): ReturnType<typeof buildContextTallyPayload> {
  return buildContextTallyPayload({
    conversation: makeEntry(),
    conversations: [makeEntry()],
    analysis: makeAnalysis({ activePlannerSteps: [STEP] }),
    db: options.dbTypes === undefined ? null : makeDb(options.dbTypes),
    config: makeConfig(),
    settings: makeSettings(),
    transcriptStat: { mtimeMs: 1_700_000_000_000, size: 1234 },
    dbStatus: options.dbStatus,
    generatedAt: new Date(BASE_TIME).toISOString(),
  });
}

describe("dataMode and dbStatus", () => {
  it("claims exact_db only for typed database groups", () => {
    const payload = payloadWith({ dbStatus: "ok", dbTypes: [TOKEN_GROUP.CHAT_MESSAGES] });
    assert.equal(payload.dataMode, "exact_db");
    assert.equal(payload.dbStatus, "ok");
    assert.equal(accuracyBadge("en", payload).label, "Exact (DB)");
  });

  it("maps every degraded database state to its own badge", () => {
    const fallback = payloadWith({ dbStatus: "absent" });
    assert.equal(fallback.dataMode, "transcript_fallback");
    assert.equal(accuracyBadge("en", fallback).label, "Transcript (no DB)");

    assert.equal(
      accuracyBadge("en", payloadWith({ dbStatus: "sqlite_unavailable" })).label,
      "Transcript (Node)",
    );
    assert.equal(
      accuracyBadge("en", payloadWith({ dbStatus: "read_failed" })).label,
      "DB read failed",
    );
    assert.equal(
      accuracyBadge("en", payloadWith({ dbStatus: "empty" })).label,
      "DB empty",
    );
  });

  it("labels an ok database without usable typed groups", () => {
    const untypedOnly = payloadWith({ dbStatus: "ok", dbTypes: [0] });
    assert.equal(untypedOnly.dataMode, "transcript_fallback");
    assert.equal(accuracyBadge("en", untypedOnly).label, "DB groups missing");
    assert.deepEqual(untypedOnly.unattributed, { tokens: 1000, groups: 1 });
  });

  it("localises the five states", () => {
    assert.equal(accuracyBadge("ru", payloadWith({ dbStatus: "absent" })).label, "Лог (без БД)");
    assert.equal(
      accuracyBadge("ru", payloadWith({ dbStatus: "sqlite_unavailable" })).label,
      "Лог (Node)",
    );
    assert.equal(
      accuracyBadge("ru", payloadWith({ dbStatus: "read_failed" })).label,
      "Ошибка чтения БД",
    );
    assert.equal(accuracyBadge("ru", payloadWith({ dbStatus: "empty" })).label, "БД пуста");
    assert.equal(
      accuracyBadge("ru", payloadWith({ dbStatus: "ok", dbTypes: [0] })).label,
      "Групп БД нет",
    );
  });

  it("keeps the v0.4.0 badge rules for payloads without dataMode", () => {
    const legacy = {
      status: "ok" as const,
      breakdownSource: "estimated" as const,
      generation: "gen3" as const,
      totalPromptTokens: 100,
    };
    assert.equal(accuracyBadge("en", legacy).label, "Estimated");
    assert.equal(
      accuracyBadge("en", { ...legacy, breakdownSource: "exact_db" }).label,
      "Exact (DB)",
    );
    assert.equal(
      accuracyBadge("en", { ...legacy, breakdownSource: "none" }).label,
      "No breakdown",
    );
  });
});
