/**
 * Negative quota contract for v0.7.0 (F-0.7.0.5).
 *
 * Quotas, runway and money are deliberately out of core: the diagnostics kind
 * list stays at the 12 pre-quota kinds (the pre-advisor 11 plus `efficiency`),
 * `src/server` never reads quota files or talks to the network, and no
 * serialized payload carries a money key or a `$<number>` string. This suite
 * fails the moment any of that comes back.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { DIAGNOSTICS_KINDS } from "../src/shared/diagnostics.ts";
import { buildContextTallyPayload } from "../src/server/breakdown.ts";
import type { ConfigScanResult } from "../src/server/config_reader.ts";
import type { DbConversationSnapshot } from "../src/server/db_reader.ts";
import {
  buildCacheDiagnostics,
  buildCacheDynamics,
  buildCategoryDrilldown,
  buildCompactionAutopsy,
  buildDiagnosticInfo,
  buildModelEfficiency,
  buildSkillTax,
  buildTaxonomy,
  buildTrace,
  buildUnused,
  buildWaste,
  buildWhatIfCatalog,
} from "../src/server/diagnostics.ts";
import type { ConversationEntry } from "../src/server/discovery.ts";
import { buildHandoffSummary } from "../src/server/handoff.ts";
import { buildHandoffBundle } from "../src/server/handoff-bundle.ts";
import { resolveGeminiPaths, transcriptPath } from "../src/server/paths.ts";
import type { SummaryRow } from "../src/server/summaries.ts";
import type { TranscriptAnalysis } from "../src/server/transcript.ts";
import { DEFAULT_TALLY_SETTINGS, type TallySettings } from "../src/shared/types.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_DIR = path.join(REPO_ROOT, "src", "server");
const GENERATED_AT = new Date(0).toISOString();

/** Every `.ts` file under `src/server`, recursively. */
function serverFiles(directory: string = SERVER_DIR): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...serverFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(full);
  }
  return files;
}

function makeEntry(): ConversationEntry {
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
  };
}

function makeAnalysis(): TranscriptAnalysis {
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
    cacheIndex: "auto",
    efficiencyGoals: {
      tokensPerStepMax: null,
      cacheShareMin: null,
      tpsCoverageMin: null,
    },
  };
}

/**
 * Representative payload objects the server can actually emit today, including
 * the v0.7.0 `efficiency` payload: it must not introduce a money key either.
 */
function representativePayloads(): unknown[] {
  const analysis = makeAnalysis();
  const config = makeConfig();
  const db: DbConversationSnapshot | null = null;

  const snapshot = buildContextTallyPayload({
    conversation: makeEntry(),
    conversations: [makeEntry()],
    analysis,
    db,
    config,
    settings: makeSettings(),
    transcriptStat: { mtimeMs: 1_700_000_000_000, size: 1234 },
    dbStatus: "absent",
    generatedAt: GENERATED_AT,
  });

  return [
    snapshot,
    buildCacheDiagnostics({ analysis, config, generatedAt: GENERATED_AT }),
    buildCategoryDrilldown({
      categoryId: "messages",
      analysis,
      db,
      config,
      breakdownSource: "estimated",
      categoryTokens: 0,
      generatedAt: GENERATED_AT,
    }),
    buildWhatIfCatalog({
      config,
      baselinePromptTokens: null,
      effectiveLimitTokens: null,
      breakdownSource: "estimated",
      generatedAt: GENERATED_AT,
    }),
    buildDiagnosticInfo({
      pluginVersion: "0.7.0",
      payload: snapshot,
      dbInfo: {
        sqliteAvailable: false,
        dbPresent: false,
        walPresent: false,
        tables: [],
      },
      config,
      conversationCount: 1,
      generatedAt: GENERATED_AT,
    }),
    buildTrace({ rows: null, generatedAt: GENERATED_AT }),
    buildCompactionAutopsy({ transcriptPath: null, generatedAt: GENERATED_AT }),
    buildCacheDynamics({ analysis, generatedAt: GENERATED_AT }),
    buildWaste({ analysis, generatedAt: GENERATED_AT }),
    buildUnused({ analysis, config, generatedAt: GENERATED_AT }),
    buildSkillTax({ analysis, db, config, generatedAt: GENERATED_AT }),
    buildTaxonomy({ groups: null, totalPromptTokens: null, generatedAt: GENERATED_AT }),
    buildModelEfficiency({
      rows: null,
      analysis,
      dataMode: "transcript_fallback",
      goals: makeSettings().efficiencyGoals,
      generatedAt: GENERATED_AT,
    }),
    ...handoffPayloads(),
  ];
}

/**
 * Handoff payloads: a single-conversation summary plus a group bundle that
 * overflows into the trimmed inline fallback (so `truncated` metadata is
 * serialized too). Fixtures are clean prose with no money-like text.
 */
function handoffPayloads(): unknown[] {
  const summary = buildHandoffSummary({
    conversationId: "chat-1",
    title: "Conversation chat-1",
    model: "gemini-4-neon",
    transcriptPath: null,
    mode: "standard",
    generatedAt: GENERATED_AT,
  });

  const directory = mkdtempSync(path.join(tmpdir(), "context-tally-quota-"));
  try {
    const paths = resolveGeminiPaths(directory);
    const ids = ["chat-1", ...Array.from({ length: 25 }, (_, index) => `child-${index}`)];
    const summaries: SummaryRow[] = [];
    for (const [index, id] of ids.entries()) {
      const file = transcriptPath(paths, id);
      mkdirSync(path.dirname(file), { recursive: true });
      const content = `lorem ipsum ${"dolor sit amet ".repeat(3_500)}`;
      writeFileSync(
        file,
        `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content })}\n`,
        "utf8",
      );
      summaries.push({
        id,
        title: index === 0 ? "Root" : `Child ${index}`,
        stepCount: 1,
        lastModifiedMs: null,
        parentId: index === 0 ? null : "chat-1",
        nestingDepth: index === 0 ? 0 : 1,
        killed: false,
      });
    }

    const empty = buildHandoffBundle({
      conversation: null,
      analysis: { model: "gemini-4-neon" },
      db: null,
      summaries: [],
      paths,
      dataDir: null,
      generatedAt: GENERATED_AT,
    });
    const overflow = buildHandoffBundle({
      conversation: makeEntry(),
      analysis: { model: "gemini-4-neon" },
      db: null,
      summaries,
      paths,
      dataDir: null,
      includeTranscript: true,
      generatedAt: GENERATED_AT,
    });

    return [
      summary,
      empty.ok ? empty.payload : empty,
      overflow.ok ? overflow.payload : overflow,
    ];
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/* -------------------------------------------------------------------------- */
/* Money scan                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Exact money keys. `costTokens`, `perToolCost`, `quotaShare` and `pricing`
 * are legitimate and must keep passing.
 */
const FORBIDDEN_MONEY_KEYS = new Set(["price", "costusd", "usd", "currency"]);

/** A dollar amount in free text, e.g. `$5`, `$ 1.20`. */
const MONEY_TEXT = /\$\s*\d/;

/** Throws with the path to the first money key or dollar amount found. */
function assertNoMoney(value: unknown, at: string): void {
  if (typeof value === "string") {
    assert.doesNotMatch(value, MONEY_TEXT, `money string at ${at}: ${value}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoMoney(item, `${at}[${index}]`));
    return;
  }
  if (typeof value !== "object" || value === null) return;

  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    assert.equal(
      FORBIDDEN_MONEY_KEYS.has(key.toLowerCase()),
      false,
      `money key "${key}" at ${at}`,
    );
    assertNoMoney(child, `${at}.${key}`);
  }
}

describe("money scan", () => {
  it("catches money keys and dollar amounts", () => {
    for (const bad of [
      { price: 1 },
      { nested: { costUsd: 0.02 } },
      { list: [{ usd: 3 }] },
      { currency: "USD" },
      { note: "costs $12 per chat" },
      { note: "$ 1" },
    ]) {
      assert.throws(() => assertNoMoney(bad, "bad"), /money/i);
    }
  });

  it("does not flag legitimate cost and quota fields", () => {
    assertNoMoney(
      {
        costTokens: 1200,
        perToolCost: { leftCost: 1, rightCost: 2 },
        quotaShare: null,
        pricing: "excluded",
        message: "local only",
      },
      "legit",
    );
  });

  it("finds no money key or dollar amount in any serialized payload", () => {
    for (const payload of representativePayloads()) {
      const serialized = JSON.parse(JSON.stringify(payload)) as unknown;
      assertNoMoney(serialized, "payload");
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Diagnostics kinds                                                          */
/* -------------------------------------------------------------------------- */

describe("diagnostics kinds", () => {
  it("is exactly the 12 pre-quota kinds, in order", () => {
    assert.deepEqual([...DIAGNOSTICS_KINDS], [
      "category",
      "cache",
      "what_if",
      "env",
      "trace",
      "autopsy",
      "cache_dynamics",
      "waste",
      "unused",
      "skill_tax",
      "taxonomy",
      "efficiency",
    ]);
    assert.equal(DIAGNOSTICS_KINDS.length, 12);
  });

  it("contains no quota or runway kind", () => {
    for (const kind of DIAGNOSTICS_KINDS) {
      assert.doesNotMatch(kind, /quota|runway/, `forbidden kind ${kind}`);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* No quota files, no network in src/server                                   */
/* -------------------------------------------------------------------------- */

describe("src/server has no quota or network code", () => {
  const forbiddenStrings = [
    "agy_status",
    "quota-snapshot",
    "remaining_fraction",
    "reset_time",
  ];

  it("never mentions a quota file name or field", () => {
    for (const file of serverFiles()) {
      const text = readFileSync(file, "utf8");
      for (const needle of forbiddenStrings) {
        assert.equal(
          text.includes(needle),
          false,
          `${path.relative(REPO_ROOT, file)} contains "${needle}"`,
        );
      }
    }
  });

  it("imports neither fetch, http, https nor net", () => {
    const networkImport =
      /\bfrom\s+["'](?:node:)?(?:http|https|net)["']|\brequire\(\s*["'](?:node:)?(?:http|https|net)["']\s*\)|\bimport\(\s*["'](?:node:)?(?:http|https|net)["']\s*\)|\bfetch\s*\(/;
    const outboundNetworkImport =
      /\bfrom\s+["'](?:node:)?(?:https|net)["']|\brequire\(\s*["'](?:node:)?(?:https|net)["']\s*\)|\bimport\(\s*["'](?:node:)?(?:https|net)["']\s*\)|\bfetch\s*\(/;
    const httpClientCall =
      /\bhttp\s*\.\s*(?:request|get|Agent|globalAgent)\b|\bnew\s+(?:http\.)?Agent\s*\(/;

    for (const file of serverFiles()) {
      const relative = path.relative(REPO_ROOT, file).split(path.sep).join("/");
      const text = readFileSync(file, "utf8");
      // The opt-in loopback-only mini server may import `node:http` to listen on
      // 127.0.0.1; outbound clients (`https`, `net`, `fetch`) stay forbidden everywhere.
      const rule = relative === "src/server/mini-server.ts" ? outboundNetworkImport : networkImport;
      assert.doesNotMatch(
        text,
        rule,
        `${relative} uses the network`,
      );
      if (relative === "src/server/mini-server.ts") {
        assert.doesNotMatch(text, httpClientCall, `${relative} uses an outbound http client`);
      }
    }
  });
});
