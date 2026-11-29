/**
 * Breakdown engine: turns a transcript analysis, an optional SQLite snapshot,
 * a configuration scan and the user settings into one compact
 * {@link ContextLensPayload}.
 *
 * Two category modes are supported (see IMPLEMENTATION_PLAN.md, section 4):
 *
 * - `exact_db` — Antigravity's own `TopLevelTokenGroup` numbers;
 * - `estimated` — five honest categories derived from the transcript, the
 *   scanned configuration and a calibrated system-prompt remainder.
 *
 * In both modes the five `share` values sum to exactly `1.0` (within 1e-9);
 * in `estimated` mode the token values also sum to `totalPromptTokens`.
 */

import type {
  BreakdownCategory,
  BreakdownSource,
  CacheMetrics,
  CategoryId,
  CompactionStats,
  ContextLensPayload,
  ConversationSummary,
  LensSettings,
  TopHeavyStep,
  WarningCode,
} from "../shared/types.ts";
import { DEFAULT_ALERT_SETTINGS, SCHEMA_VERSION } from "../shared/types.ts";
import type { ConfigScanResult } from "./config_reader.ts";
import type { DbConversationSnapshot, DbStat } from "./db_reader.ts";
import { TOKEN_GROUP } from "./db_reader.ts";
import {
  buildBurnRate,
  buildContextAlerts,
  buildSessionTotals,
  buildStepDelta,
} from "./diagnostics.ts";
import type { ConversationEntry } from "./discovery.ts";
import { resolveDualCapLimits } from "./models.ts";
import type { TranscriptAnalysis } from "./transcript.ts";
import { estimateTokensFromChars } from "./tokens.ts";

/** One file identity used in the revision fingerprint. */
export type TranscriptStat = { mtimeMs: number; size: number };

/** Inputs of {@link buildContextLensPayload}. */
export type BreakdownInput = {
  conversation: ConversationEntry | null;
  /** Up to 15 newest conversations, already sorted by discovery. */
  conversations: ConversationEntry[];
  analysis: TranscriptAnalysis;
  db: DbConversationSnapshot | null;
  config: ConfigScanResult;
  settings: LensSettings;
  transcriptStat: TranscriptStat | null;
  /** Explicit database file identity; overrides `db.stat` when set. */
  dbStat?: DbStat | null;
  /** The conversation database could not be read at all. */
  dbReadFailed?: boolean;
  /** The conversation transcript could not be read at all. */
  transcriptReadFailed?: boolean;
  generatedAt?: string;
};

/** Inputs of {@link computeRevision}. */
export type RevisionInput = {
  conversationId: string | null;
  transcriptStat: TranscriptStat | null;
  dbStat: DbStat | null;
  configFingerprint: string;
  settings: LensSettings;
  activeAnnotationKey?: string | null;
  conversationIds?: readonly string[];
  transcriptReadFailed?: boolean;
  dbReadFailed?: boolean;
};

type RawTokens = {
  messages: number;
  mcp: number;
  skills: number;
  meta: number;
  base: number;
};

/* -------------------------------------------------------------------------- */
/* Revision fingerprint                                                       */
/* -------------------------------------------------------------------------- */

function hashString(value: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (const byte of Buffer.from(value, "utf8")) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

function sortedLimitKey(record: Record<string, number>): string {
  return Object.keys(record)
    .sort()
    .map((key) => `${key}=${record[key]}`)
    .join(",");
}

function settingsKey(settings: LensSettings): string {
  const alerts = settings.alerts ?? DEFAULT_ALERT_SETTINGS;
  return [
    settings.language,
    settings.surfaces.auxPane ? "1" : "0",
    settings.surfaces.global ? "1" : "0",
    settings.surfaces.inline ? "1" : "0",
    sortedLimitKey(settings.windowLimitOverrides),
    sortedLimitKey(settings.modelWindowOverrides),
    [...settings.eagerMcpServers].sort().join(","),
    settings.pinnedConversationId ?? "",
    [
      alerts.enabled ? "1" : "0",
      alerts.compactionWarnPercent,
      alerts.tier200kWarn ? "1" : "0",
      alerts.heavyStepTokens,
      alerts.brokenCacheHitPercent,
    ].join(":"),
  ].join("|");
}

function statKey(stat: TranscriptStat | DbStat | null): string {
  if (stat === null) return "-";
  if ("walMtimeMs" in stat) {
    return [
      Math.trunc(stat.mtimeMs),
      stat.size,
      stat.walMtimeMs === null ? "-" : Math.trunc(stat.walMtimeMs),
      stat.walSize ?? "-",
    ].join(":");
  }
  return `${Math.trunc(stat.mtimeMs)}:${stat.size}`;
}

/**
 * Revision component of the active conversation: title, last-activity time and
 * the annotation/subagent flags. `null` means "no active conversation".
 */
export function annotationRevisionKey(conversation: ConversationEntry | null): string {
  if (conversation === null) return "-";
  return hashString(
    JSON.stringify([
      conversation.title,
      conversation.updatedAt,
      conversation.hasAnnotation,
      conversation.isSubagent,
    ]),
  );
}

/**
 * Stable fingerprint of everything that can change the payload without a new
 * conversation turn (file stats, config scan, settings).
 */
export function computeRevision(input: RevisionInput): string {
  return hashString(
    [
      input.conversationId ?? "-",
      statKey(input.transcriptStat),
      statKey(input.dbStat),
      input.configFingerprint,
      hashString(settingsKey(input.settings)),
      input.activeAnnotationKey ?? "-",
      input.conversationIds ? input.conversationIds.join(",") : "-",
      input.transcriptReadFailed ? "err:tr" : "ok",
      input.dbReadFailed ? "err:db" : "ok",
    ].join("|"),
  );
}

/* -------------------------------------------------------------------------- */
/* Categories                                                                 */
/* -------------------------------------------------------------------------- */

const CATEGORY_IDS: readonly CategoryId[] = [
  "messages",
  "mcp_tools",
  "skills",
  "meta_context",
  "system_base",
];

/**
 * Converts raw per-category numbers into the final payload slices.
 *
 * When `total` is known and the values are estimates, integer token counts are
 * forced to sum to `total`; shares are then derived from `total`. In `exact_db`
 * mode (`total === null` here) the database's own numbers are preserved and
 * shares are derived from their sum.
 */
function finalizeCategories(
  raw: RawTokens,
  total: number | null,
  estimated: boolean,
): BreakdownCategory[] {
  const values = [
    raw.messages,
    raw.mcp,
    raw.skills,
    raw.meta,
    raw.base,
  ].map((value) => (Number.isFinite(value) && value > 0 ? value : 0));

  const sum = values.reduce((acc, value) => acc + value, 0);
  if (sum <= 0) return [];

  let tokens: number[];
  if (total !== null && total > 0 && estimated) {
    const floors = values.map((value) => Math.floor(value));
    const firstFour = floors.slice(0, 4).reduce((acc, value) => acc + value, 0);
    if (firstFour > total) {
      // Defensive: scaling above should already have prevented this.
      const scale = firstFour > 0 ? total / firstFour : 0;
      for (let index = 0; index < 4; index += 1) {
        floors[index] = Math.floor(values[index] * scale);
      }
    }
    const adjustedFirstFour = floors.slice(0, 4).reduce((acc, value) => acc + value, 0);
    floors[4] = Math.max(0, total - adjustedFirstFour);
    tokens = floors;
  } else {
    tokens = values.map((value) => Math.round(value));
  }

  const tokenSum = tokens.reduce((acc, value) => acc + value, 0);
  const denominator = total !== null && total > 0 && estimated ? total : tokenSum;
  if (denominator <= 0) return [];

  const lastPositive = tokens.reduce(
    (last, value, index) => (value > 0 ? index : last),
    -1,
  );

  let accumulated = 0;
  return CATEGORY_IDS.map((id, index) => {
    const value = tokens[index] ?? 0;
    const share =
      index === lastPositive
        ? Math.max(0, 1 - accumulated)
        : denominator > 0
          ? value / denominator
          : 0;
    accumulated += share;
    return { id, tokens: value, share, estimated };
  });
}

/** `exact_db` mapping from `TopLevelTokenGroup` to the five categories. */
function exactCategories(
  db: DbConversationSnapshot,
  totalPromptTokens: number | null,
): BreakdownCategory[] {
  let messages = 0;
  let mcp = 0;
  let skills = 0;
  let meta = 0;
  let systemPrompt = 0;
  let systemTools = 0;
  let hasSystemPrompt = false;
  let hasSystemTools = false;
  let hasMappedGroup = false;

  for (const group of db.groups) {
    switch (group.type) {
      case TOKEN_GROUP.SYSTEM_PROMPT: {
        if (group.tokens > 0) hasMappedGroup = true;
        hasSystemPrompt = true;
        let remaining = group.tokens;
        for (const child of group.children) {
          const name = child.name.toLowerCase();
          if (name === "skills") {
            skills += child.tokens;
            remaining -= child.tokens;
          } else if (name === "subagents") {
            meta += child.tokens;
            remaining -= child.tokens;
          } else if (name === "flows" || name === "workflows") {
            meta += child.tokens;
            remaining -= child.tokens;
          }
        }
        systemPrompt += Math.max(0, remaining);
        break;
      }
      case TOKEN_GROUP.SYSTEM_TOOLS:
        if (group.tokens > 0) hasMappedGroup = true;
        hasSystemTools = true;
        systemTools += group.tokens;
        break;
      case TOKEN_GROUP.RULES:
      case TOKEN_GROUP.SUBAGENTS:
      case TOKEN_GROUP.WORKFLOWS:
      case TOKEN_GROUP.PLUGINS:
      case TOKEN_GROUP.FLOWS:
        if (group.tokens > 0) hasMappedGroup = true;
        meta += group.tokens;
        break;
      case TOKEN_GROUP.MCP_TOOLS:
        if (group.tokens > 0) hasMappedGroup = true;
        mcp += group.tokens;
        break;
      case TOKEN_GROUP.SKILLS:
        if (group.tokens > 0) hasMappedGroup = true;
        skills += group.tokens;
        break;
      case TOKEN_GROUP.CHAT_MESSAGES:
        if (group.tokens > 0) hasMappedGroup = true;
        messages += group.tokens;
        break;
      default:
        break;
    }
  }

  // Unknown group types only: never fabricate a system base from the total.
  if (!hasMappedGroup) return [];

  let base = systemPrompt + systemTools;
  if (!hasSystemPrompt && !hasSystemTools && totalPromptTokens !== null) {
    base = Math.max(0, totalPromptTokens - (messages + mcp + skills + meta));
  }

  // The database already provides absolute numbers; `null` keeps them as-is.
  return finalizeCategories({ messages, mcp, skills, meta, base }, null, false);
}

function transcriptCategoryTokens(
  analysis: TranscriptAnalysis,
  config: ConfigScanResult,
): RawTokens {
  const nonSkillToolResults = Math.max(
    0,
    analysis.toolResultChars - analysis.skillReadChars,
  );
  const messageChars =
    analysis.userTextChars +
    analysis.assistantTextChars +
    analysis.thinkingChars +
    analysis.toolCallChars +
    nonSkillToolResults +
    analysis.checkpointContentChars;

  return {
    messages: estimateTokensFromChars(messageChars) + analysis.mediaTokens,
    mcp: config.mcpTokens,
    skills: config.skillIndexTokens + estimateTokensFromChars(analysis.skillReadChars),
    meta: estimateTokensFromChars(config.metaContextChars + analysis.systemMessageChars),
    base: 0,
  };
}

/**
 * Calibrated system-prompt remainder.
 *
 * The first request of a conversation (or of the active window) contains the
 * whole system prompt plus the first user turn. Subtracting everything we can
 * measure leaves the system base. After a `CHECKPOINT` the old calibration is
 * reused only when the model and the configuration did not change.
 */
function calibrateSystemBase(
  analysis: TranscriptAnalysis,
  config: ConfigScanResult,
  raw: RawTokens,
): number | null {
  const first = analysis.firstStep;
  const firstStepMs =
    first?.createdAt !== null && first?.createdAt !== undefined
      ? Date.parse(first.createdAt)
      : Number.NaN;
  const configUnchanged =
    Number.isFinite(firstStepMs) && config.maxConfigMtimeMs <= firstStepMs;
  const modelUnchanged =
    first !== null &&
    first.model !== null &&
    analysis.model !== null &&
    first.model === analysis.model;

  if (first !== null && (!analysis.hasCheckpoint || (modelUnchanged && configUnchanged))) {
    const base =
      first.totalTokens -
      estimateTokensFromChars(first.userTextChars) -
      first.userMediaTokens -
      raw.mcp -
      raw.skills -
      raw.meta;
    if (base > 0) return base;
  }

  const active = analysis.firstActiveStep;
  if (active !== null) {
    const base =
      active.inputTokens +
      active.cacheReadTokens -
      estimateTokensFromChars(analysis.firstActiveUserTextChars) -
      analysis.firstActiveUserMediaTokens -
      raw.mcp -
      raw.skills -
      raw.meta -
      estimateTokensFromChars(analysis.checkpointContentChars);
    if (base > 0) return base;
  }

  return null;
}

/** `estimated` mode with proportional scaling when the heuristics overflow. */
function estimatedCategories(
  analysis: TranscriptAnalysis,
  config: ConfigScanResult,
  totalPromptTokens: number | null,
): BreakdownCategory[] {
  const raw = transcriptCategoryTokens(analysis, config);
  let base = calibrateSystemBase(analysis, config, raw);
  const sum14 = raw.messages + raw.mcp + raw.skills + raw.meta;

  if (totalPromptTokens !== null) {
    if (base === null) base = Math.max(0, totalPromptTokens - sum14);

    if (sum14 + base > totalPromptTokens) {
      // The heuristics overshoot: scale categories 1–4 down, keep the
      // calibrated system base instead of clamping it to zero.
      const allowed = Math.max(0, totalPromptTokens - Math.min(base, totalPromptTokens));
      const scale = sum14 > 0 ? allowed / sum14 : 0;
      raw.messages *= scale;
      raw.mcp *= scale;
      raw.skills *= scale;
      raw.meta *= scale;
      base = Math.min(base, totalPromptTokens);
    } else {
      // Absorb the remainder into the system base so tokens match the total.
      base = Math.max(0, totalPromptTokens - sum14);
    }
  } else {
    base = Math.max(0, base ?? 0);
  }

  return finalizeCategories({ ...raw, base }, totalPromptTokens, true);
}

/* -------------------------------------------------------------------------- */
/* Payload                                                                    */
/* -------------------------------------------------------------------------- */

function buildCacheMetrics(
  analysis: TranscriptAnalysis,
  isPostCompaction: boolean,
): CacheMetrics {
  const steps = analysis.activePlannerSteps;
  const cacheReadSum = steps.reduce((acc, step) => acc + step.cacheReadTokens, 0);
  const inputSum = steps.reduce((acc, step) => acc + step.inputTokens, 0);
  const last = steps.length > 0 ? steps[steps.length - 1] : null;

  return {
    lastTurnHitRate:
      !isPostCompaction && last !== null && last.inputTokens + last.cacheReadTokens > 0
        ? last.cacheReadTokens / (last.inputTokens + last.cacheReadTokens)
        : null,
    activeWindowHitRate:
      steps.length > 0 && inputSum + cacheReadSum > 0
        ? cacheReadSum / (inputSum + cacheReadSum)
        : null,
    cacheReadTokens: last?.cacheReadTokens ?? null,
    inputTokens: last?.inputTokens ?? null,
  };
}

function buildCompactionStats(analysis: TranscriptAnalysis): CompactionStats {
  const before = analysis.lastCompactionBeforeTokens;
  const after = analysis.lastCompactionAfterTokens;
  return {
    count: analysis.compactionCount,
    lastBeforeTokens: before,
    lastAfterTokens: after,
    lastSavedTokens:
      before !== null && after !== null ? Math.max(0, before - after) : null,
    totalSavedTokens: analysis.totalCompactionSavedTokens,
  };
}

function toSummary(
  entry: ConversationEntry,
  generation: ConversationSummary["generation"],
  model: string | null,
): ConversationSummary {
  return {
    id: entry.id,
    title: entry.title,
    updatedAt: entry.updatedAt,
    generation,
    model,
    hasAnnotation: entry.hasAnnotation,
    isSubagent: entry.isSubagent,
  };
}

function buildConversationList(
  input: BreakdownInput,
  activeModel: string | null,
): ConversationSummary[] {
  const summaries = input.conversations.map((entry) =>
    toSummary(entry, "unknown", null),
  );

  if (input.conversation !== null) {
    const active = toSummary(
      input.conversation,
      input.analysis.generation,
      activeModel,
    );
    const index = summaries.findIndex((entry) => entry.id === input.conversation?.id);
    if (index >= 0) summaries[index] = active;
    else summaries.unshift(active);
  }

  return summaries.slice(0, 15);
}

function copySettings(settings: LensSettings): LensSettings {
  return {
    language: settings.language,
    surfaces: { ...settings.surfaces },
    windowLimitOverrides: { ...settings.windowLimitOverrides },
    modelWindowOverrides: { ...settings.modelWindowOverrides },
    eagerMcpServers: [...settings.eagerMcpServers],
    pinnedConversationId: settings.pinnedConversationId,
    alerts: { ...(settings.alerts ?? DEFAULT_ALERT_SETTINGS) },
  };
}

function dbUsageTotal(db: DbConversationSnapshot | null): number | null {
  if (db === null || db.usage === null) return null;
  const input = db.usage.inputTokens ?? 0;
  const cache = db.usage.cacheReadTokens ?? 0;
  return input + cache > 0 ? input + cache : null;
}

/**
 * Builds one immutable snapshot for the view.
 *
 * Keep this function deterministic: the same inputs must produce the same
 * `revision`, otherwise `refresh_context_lens` loses its fast path.
 */
export function buildContextLensPayload(input: BreakdownInput): ContextLensPayload {
  const { analysis, db, config, settings, conversation } = input;
  const generatedAt = input.generatedAt ?? new Date().toISOString();

  const model = analysis.model ?? db?.model ?? null;
  const conversationOverride =
    conversation !== null
      ? settings.windowLimitOverrides[conversation.id] ?? null
      : null;

  const limits = resolveDualCapLimits(model, {
    conversationWindowOverride: conversationOverride,
    dbRequestBudgetTokens: db?.requestBudgetTokens ?? null,
    dbCheckpointerLimitTokens: db?.checkpointerLimitTokens ?? null,
    modelWindowOverrides: settings.modelWindowOverrides,
  });

  const activeSteps = analysis.activePlannerSteps;
  const lastActive = activeSteps.length > 0 ? activeSteps[activeSteps.length - 1] : null;
  const isPostCompaction = analysis.isPostCompaction;

  let totalPromptTokens: number | null = null;
  if (lastActive !== null) {
    totalPromptTokens = lastActive.inputTokens + lastActive.cacheReadTokens;
  } else if (!isPostCompaction && analysis.lastUsage !== null) {
    totalPromptTokens =
      analysis.lastUsage.inputTokens + analysis.lastUsage.cacheReadTokens;
  }
  if (totalPromptTokens === null && !isPostCompaction) {
    totalPromptTokens = dbUsageTotal(db);
  }

  const rawHasDbGroups = db !== null && db.groups.some((group) => group.tokens > 0);
  const exactFromDb =
    rawHasDbGroups && db !== null ? exactCategories(db, totalPromptTokens) : [];
  const hasUsableDbGroups = exactFromDb.length > 0;
  const dbGroupsUnmapped = rawHasDbGroups && !hasUsableDbGroups;

  const warnings: string[] = [];

  let status: ContextLensPayload["status"];
  if (conversation === null) {
    status = "empty";
  } else if (isPostCompaction) {
    status = "post_compaction";
  } else if (
    analysis.generation === "unknown" &&
    totalPromptTokens === null &&
    !hasUsableDbGroups &&
    input.transcriptReadFailed !== true
  ) {
    status = "empty";
  } else if (totalPromptTokens === null && !hasUsableDbGroups) {
    status = "no_tokens";
  } else if (analysis.isPartial && !hasUsableDbGroups) {
    status = "partial";
  } else {
    status = "ok";
  }

  if (status === "empty") totalPromptTokens = 0;

  let categories: BreakdownCategory[] = [];
  let breakdownSource: BreakdownSource = "none";
  if (status === "ok") {
    if (hasUsableDbGroups) {
      categories = exactFromDb;
      breakdownSource = "exact_db";
    }
    if (categories.length === 0) {
      categories = estimatedCategories(analysis, config, totalPromptTokens);
      if (categories.length > 0) breakdownSource = "estimated";
    }
  }

  // Some Gen 1 databases carry token groups but no `usage` counters. The exact
  // category sum is then the most honest prompt total available, and it lets
  // the view draw a real percentage instead of "unknown".
  if (
    status === "ok" &&
    breakdownSource === "exact_db" &&
    totalPromptTokens === null &&
    categories.length > 0
  ) {
    totalPromptTokens = categories.reduce(
      (acc, category) => acc + category.tokens,
      0,
    );
  }

  if (conversation === null) {
    warnings.push("No conversation found");
  } else if (status === "post_compaction") {
    warnings.push("Post-compaction: updates on next turn");
  } else if (status === "empty") {
    warnings.push("Empty conversation: send a message to start measuring");
  } else if (status === "no_tokens") {
    if (input.transcriptReadFailed !== true) {
      warnings.push("No token data (legacy log format)");
    }
  } else if (analysis.isPartial && hasUsableDbGroups) {
    warnings.push("Partial transcript: breakdown from database, cache metrics from the recent tail");
  } else if (status === "partial") {
    warnings.push("Partial data: log exceeds 4 MiB without a checkpoint");
  }

  const warningCodes: WarningCode[] = [];
  if (input.transcriptReadFailed === true) {
    warningCodes.push("transcript_read_failed");
    warnings.push("Transcript read failed: showing degraded data");
  }
  if (input.dbReadFailed === true) {
    warningCodes.push("db_read_failed");
    warnings.push("Conversation database could not be read: using transcript estimate");
  }
  if (dbGroupsUnmapped) {
    warningCodes.push("db_groups_unmapped");
    warnings.push("Database token groups use an unrecognized schema: falling back to estimates");
  }

  if (model === null && limits.effectiveLimitTokens === null) {
    warnings.push("Window limit unknown (model not reported)");
  } else if (model !== null && limits.effectiveLimitTokens === null) {
    warnings.push("Window limit unknown for model");
  }
  if (analysis.modelInheritedBeforeCheckpoint) {
    warnings.push("Model inherited from before the last checkpoint");
  }

  let outputTokens: number | null = null;
  if (lastActive !== null) {
    outputTokens = lastActive.outputTokens;
  } else if (!isPostCompaction && analysis.lastUsage !== null) {
    outputTokens = analysis.lastUsage.outputTokens;
  } else if (!isPostCompaction && db?.usage !== null && db?.usage !== undefined) {
    outputTokens = db.usage.outputTokens;
  }

  const effectiveLimitTokens = limits.effectiveLimitTokens;
  const usedFraction =
    totalPromptTokens !== null &&
    effectiveLimitTokens !== null &&
    effectiveLimitTokens > 0
      ? totalPromptTokens / effectiveLimitTokens
      : null;

  // Right after a compaction there is no comparable previous step, so the
  // delta and the burn rate would describe two different windows.
  const delta = isPostCompaction ? null : buildStepDelta(analysis);
  const burnRate = isPostCompaction ? null : buildBurnRate(analysis, effectiveLimitTokens);
  const sessionTotals = buildSessionTotals(analysis);

  const alerts = buildContextAlerts({
    status,
    totalPromptTokens,
    effectiveLimitTokens,
    usedFraction,
    delta,
    analysis,
    settings,
  });

  const resolvedDbStat = input.dbStat !== undefined ? input.dbStat : (db?.stat ?? null);
  const revision = computeRevision({
    conversationId: conversation?.id ?? null,
    transcriptStat: input.transcriptStat,
    dbStat: resolvedDbStat,
    configFingerprint: config.configFingerprint,
    settings,
    activeAnnotationKey: annotationRevisionKey(conversation),
    conversationIds: input.conversations.map((entry) => entry.id),
    transcriptReadFailed: input.transcriptReadFailed === true,
    dbReadFailed: input.dbReadFailed === true,
  });

  const topHeavySteps: TopHeavyStep[] = analysis.topHeavySteps
    .slice(0, 5)
    .map((step) => ({ ...step }));

  return {
    schemaVersion: SCHEMA_VERSION,
    status,
    generatedAt,
    conversation:
      conversation === null
        ? null
        : toSummary(conversation, analysis.generation, model),
    totalPromptTokens,
    contextWindowTokens: effectiveLimitTokens ?? limits.nativeWindowTokens,
    usedFraction,
    generation: analysis.generation,
    categories,
    cache: buildCacheMetrics(analysis, isPostCompaction),
    warnings,
    ...(warningCodes.length > 0 ? { warningCodes } : {}),
    effectiveLimitTokens,
    effectiveLimitSource: limits.effectiveLimitSource,
    nativeWindowTokens: limits.nativeWindowTokens,
    outputTokens,
    breakdownSource,
    delta,
    burnRate,
    sessionTotals,
    alerts,
    compaction: buildCompactionStats(analysis),
    topHeavySteps,
    conversations: buildConversationList(input, model),
    settings: copySettings(settings),
    revision,
  };
}
