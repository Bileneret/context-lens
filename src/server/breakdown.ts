/**
 * Breakdown engine: turns a transcript analysis, an optional SQLite snapshot,
 * a configuration scan and the user settings into one compact
 * {@link ContextTallyPayload}.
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
  CompactionStats,
  ContextTallyPayload,
  ConversationSummary,
  DataMode,
  DbStatus,
  ModelSource,
  PayloadProvenance,
  Provenance,
  ProvenanceSource,
  ServerHeaderTokens,
  SubagentSummary,
  TallySettings,
  TopHeavyStep,
  UsageLimit,
  WarningCode,
  DataQuality,
} from "../shared/types.ts";
import {
  CATEGORY_IDS,
  DEFAULT_ALERT_SETTINGS,
  SCHEMA_VERSION,
} from "../shared/types.ts";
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
import { buildLatencyMetrics } from "./latency.ts";
import { resolveDualCapLimits } from "./models.ts";
import { isSchemaChanged, KNOWN_GROUP_TYPES as SCHEMA_GROUP_TYPES } from "./schema.ts";
import type { SummaryRow } from "./summaries.ts";
import type { TranscriptAnalysis } from "./transcript.ts";
import { estimateTokensFromChars } from "./tokens.ts";

/** One file identity used in the revision fingerprint. */
export type TranscriptStat = { mtimeMs: number; size: number };

/** Inputs of {@link buildContextTallyPayload}. */
export type BreakdownInput = {
  conversation: ConversationEntry | null;
  /** Up to 15 newest conversations, already sorted by discovery. */
  conversations: ConversationEntry[];
  analysis: TranscriptAnalysis;
  db: DbConversationSnapshot | null;
  config: ConfigScanResult;
  settings: TallySettings;
  transcriptStat: TranscriptStat | null;
  /** Explicit database file identity; overrides `db.stat` when set. */
  dbStat?: DbStat | null;
  /** The conversation database could not be read at all. */
  dbReadFailed?: boolean;
  /** Outcome of the database read (`dbStatus` of the payload). */
  dbStatus?: DbStatus | null;
  /** Rows from `conversation_summaries.db`; `null`/empty falls back to discovery. */
  summaries?: readonly SummaryRow[] | null;
  /** Full-row read of the active database (ordinal pairs, latency). */
  dbRows?: {
    genMetadata: readonly Buffer[];
    stepMetadata: readonly Buffer[];
    toolMetadata: readonly Buffer[];
  } | null;
  /** Depth-1 subagent tree of the active conversation. */
  subagents?: SubagentSummary | null;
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
  settings: TallySettings;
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

function settingsKey(settings: TallySettings): string {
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
    settings.cacheIndex ?? "auto",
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

/** `exact_db` mapping result; `unattributed` stays outside the five slices. */
type ExactMapping = {
  categories: BreakdownCategory[];
  unattributed: { tokens: number; groups: number } | null;
  /** At least one non-zero group type is outside the known mapping. */
  unmapped: boolean;
  /** How many groups failed closed. */
  unmappedGroups: number;
  /** Groups with a known, non-zero type. */
  typedGroups: number;
  /** Every decoded group, typed or not. */
  totalGroups: number;
  /** Tokens in the five categories (typed groups only). */
  mappedTokens: number;
  /** Tokens in every group, typed or untyped. */
  allTokens: number;
};

/** Group types the v0.5.0 mapping understands; `0` is handled separately. */
const KNOWN_GROUP_TYPES: ReadonlySet<number> = new Set(
  SCHEMA_GROUP_TYPES.filter((type) => type !== 0),
);

const EMPTY_MAPPING: ExactMapping = {
  categories: [],
  unattributed: null,
  unmapped: false,
  unmappedGroups: 0,
  typedGroups: 0,
  totalGroups: 0,
  mappedTokens: 0,
  allTokens: 0,
};

/**
 * Measured model cost of the MCP server header.
 *
 * The header is `TopLevelTokenGroup` type 4 (`mcp_servers`). Its child rows are
 * not broken down per server in the database, so the whole group is measured
 * and labelled as such — never an absolute "0 tokens" claim.
 */
export function measureServerHeaderTokens(
  groups: readonly { type: number; tokens: number }[],
): ServerHeaderTokens {
  let tokens = 0;
  let found = false;
  for (const group of groups) {
    if (group.type !== TOKEN_GROUP.MCP_TOOLS || group.tokens <= 0) continue;
    tokens += group.tokens;
    found = true;
  }
  return { tokens: found ? tokens : null, found };
}

/**
 * `exact_db` mapping from `TopLevelTokenGroup` to the five categories.
 *
 * Two rules make the numbers provable (F-0.5.0.1):
 *
 * - a group with `type = 0` is *untyped*: its tokens go to `unattributed`, not
 *   into one of the five slices;
 * - a non-zero group type outside the known set (8 and 10 no longer exist in
 *   the corpus, but a future host may add more) makes the whole mapping fail
 *   closed: no category is emitted, so the view cannot show a fabricated 100%.
 *
 * The system base is never derived from the prompt total: the rows add up to
 * the typed groups only, and the shortfall is expressed as coverage.
 */
function exactCategories(db: DbConversationSnapshot): ExactMapping {
  let messages = 0;
  let mcp = 0;
  let skills = 0;
  let meta = 0;
  let systemPrompt = 0;
  let systemTools = 0;
  let unattributedTokens = 0;
  let unattributedGroups = 0;
  let unmapped = false;
  let unmappedGroups = 0;
  let typedGroups = 0;

  for (const group of db.groups) {
    if (!KNOWN_GROUP_TYPES.has(group.type)) {
      if (group.type === 0) {
        if (group.tokens > 0) {
          unattributedTokens += group.tokens;
          unattributedGroups += 1;
        }
      } else if (group.tokens > 0) {
        // Types 8/10 and any future id: refuse to guess a category.
        unmapped = true;
        unmappedGroups += 1;
      }
      continue;
    }

    typedGroups += 1;

    switch (group.type) {
      case TOKEN_GROUP.SYSTEM_PROMPT: {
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
        systemTools += group.tokens;
        break;
      case TOKEN_GROUP.RULES:
      case TOKEN_GROUP.SUBAGENTS:
      case TOKEN_GROUP.PLUGINS:
        meta += group.tokens;
        break;
      case TOKEN_GROUP.MCP_TOOLS:
        mcp += group.tokens;
        break;
      case TOKEN_GROUP.SKILLS:
        skills += group.tokens;
        break;
      case TOKEN_GROUP.CHAT_MESSAGES:
        messages += group.tokens;
        break;
      default:
        break;
    }
  }

  const base = systemPrompt + systemTools;
  const raw: RawTokens = { messages, mcp, skills, meta, base };
  const mappedTokens = messages + mcp + skills + meta + base;
  const categories = unmapped
    ? []
    : finalizeCategories(raw, null, false);

  return {
    categories,
    unattributed:
      unattributedTokens > 0
        ? { tokens: unattributedTokens, groups: unattributedGroups }
        : null,
    unmapped,
    unmappedGroups,
    typedGroups,
    totalGroups: db.groups.length,
    mappedTokens,
    allTokens: mappedTokens + unattributedTokens,
  };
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

/** Locale-independent id comparison for equal timestamps. */
function compareIds(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Placeholder title for a summary row whose title is empty. */
function fallbackTitle(id: string): string {
  return `Conversation ${id.slice(0, 8)}`;
}

/**
 * Builds the selector list.
 *
 * On Node >= 22.13.0 the summaries database is the source of truth for titles,
 * activity time and step counts; discovery only fills the annotation flags. On
 * Node 20 (or a missing summaries database) the older discovery list is used.
 */
function buildConversationList(
  input: BreakdownInput,
  activeModel: string | null,
): ConversationSummary[] {
  const summaryRows = input.summaries ?? [];
  const at = new Date(0).toISOString();
  let summaries: ConversationSummary[];

  if (summaryRows.length > 0) {
    const discovered = new Map(input.conversations.map((entry) => [entry.id, entry]));
    const ordered = [...summaryRows].sort((left, right) => {
      const leftTime = left.lastModifiedMs ?? 0;
      const rightTime = right.lastModifiedMs ?? 0;
      if (rightTime !== leftTime) return rightTime - leftTime;
      return compareIds(left.id, right.id);
    });

    summaries = ordered.slice(0, 15).map((row) => {
      const entry = discovered.get(row.id);
      return {
        id: row.id,
        title:
          row.title.length > 0
            ? row.title
            : (entry?.title ?? fallbackTitle(row.id)),
        updatedAt:
          row.lastModifiedMs !== null
            ? new Date(row.lastModifiedMs).toISOString()
            : (entry?.updatedAt ?? at),
        generation: "unknown" as const,
        model: null,
        hasAnnotation: entry?.hasAnnotation ?? false,
        isSubagent: entry?.isSubagent ?? ((row.nestingDepth ?? 0) > 0),
        stepCount: row.stepCount,
      };
    });
  } else {
    summaries = input.conversations.map((entry) => toSummary(entry, "unknown", null));
  }

  if (input.conversation !== null) {
    const active = toSummary(
      input.conversation,
      input.analysis.generation,
      activeModel,
    );
    const index = summaries.findIndex((entry) => entry.id === input.conversation?.id);
    if (index >= 0) summaries[index] = { ...summaries[index], ...active };
    else summaries.unshift(active);
  }

  return summaries.slice(0, 15);
}

function copySettings(settings: TallySettings): TallySettings {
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
 * `revision`, otherwise `refresh_context_usage` loses its fast path.
 */
export function buildContextTallyPayload(input: BreakdownInput): ContextTallyPayload {
  const { analysis, db, config, settings, conversation } = input;
  const generatedAt = input.generatedAt ?? new Date().toISOString();

  const model = db?.model ?? analysis.model ?? null;
  const modelSource: ModelSource =
    db?.model !== null && db?.model !== undefined
      ? (db.modelSource ?? "db_planner")
      : analysis.model !== null
        ? "transcript"
        : "none";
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
  let totalSource: ProvenanceSource = "none";
  if (lastActive !== null) {
    totalPromptTokens = lastActive.inputTokens + lastActive.cacheReadTokens;
    totalSource = "transcript";
  } else if (!isPostCompaction && analysis.lastUsage !== null) {
    totalPromptTokens =
      analysis.lastUsage.inputTokens + analysis.lastUsage.cacheReadTokens;
    totalSource = "transcript";
  }
  if (totalPromptTokens === null && !isPostCompaction) {
    const dbTotal = dbUsageTotal(db);
    if (dbTotal !== null) {
      totalPromptTokens = dbTotal;
      totalSource = "db_usage";
    }
  }
  let totalBackfilled = false;

  const exactMapping = db !== null ? exactCategories(db) : EMPTY_MAPPING;
  const schemaChanged = isSchemaChanged(db?.schema);
  const rawHasDbGroups = db !== null && db.groups.some((group) => group.tokens > 0);
  const exactFromDb = schemaChanged ? [] : exactMapping.categories;
  const hasUsableDbGroups = exactFromDb.length > 0;
  const dbGroupsUnmapped =
    !schemaChanged && rawHasDbGroups && exactMapping.unmapped;
  // Groups exist but produced nothing while the database reports a used
  // window: the blob decoded, yet the payload is empty (revives
  // `db_groups_unreadable`).
  const dbGroupsUnreadable =
    db !== null &&
    !schemaChanged &&
    db.groups.length === 0 &&
    (db.contextUsedTokens ?? 0) > 0;

  const warnings: string[] = [];

  let status: ContextTallyPayload["status"];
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

  // Some Gen 1 databases carry token groups but no `usage` counters. The group
  // sum (typed + untyped) is then the most honest prompt total available, and
  // it lets the view draw a real percentage instead of "unknown".
  if (
    status === "ok" &&
    breakdownSource === "exact_db" &&
    totalPromptTokens === null &&
    categories.length > 0
  ) {
    totalPromptTokens =
      exactMapping.allTokens > 0
        ? exactMapping.allTokens
        : categories.reduce((acc, category) => acc + category.tokens, 0);
    totalSource = "db_groups";
    totalBackfilled = true;
  }

  // Coverage is the fraction of the prompt that landed in the five categories;
  // untyped groups lower it instead of being silently folded in.
  const categoriesCoverage =
    breakdownSource === "exact_db" &&
    totalPromptTokens !== null &&
    totalPromptTokens > 0
      ? Math.min(1, Math.max(0, exactMapping.mappedTokens / totalPromptTokens))
      : null;

  // `exact_db` is only claimed when the five rows really came from typed,
  // schema-checked database groups; everything else is the transcript path.
  const dataMode: DataMode =
    breakdownSource === "exact_db" ? "exact_db" : "transcript_fallback";
  const dbStatus: DbStatus =
    input.dbStatus ??
    (input.dbReadFailed === true ? "read_failed" : db !== null ? "ok" : "absent");

  // Latency needs every row, so it is only computed when the caller read them.
  const latencyStats =
    input.dbRows !== null && input.dbRows !== undefined && !schemaChanged
      ? buildLatencyMetrics(input.dbRows)
      : null;

  // `f9.f10.1` / `f9.f10.4` describe the context window, not a plan quota; the
  // semantic is inferred from the field pair, never labelled exact.
  const usageLimit: UsageLimit = {
    used: db?.contextUsedTokens ?? null,
    limit: db?.requestBudgetTokens ?? null,
    basis: (db?.contextUsedTokens ?? null) !== null ? "inferred" : "unavailable",
  };

  // Provenance: every headline block states where it came from and how much of
  // the source it covers. `asOf` is the database mtime (the data's own age),
  // falling back to the snapshot time when there is no database.
  const asOf = db?.stat ? new Date(db.stat.mtimeMs).toISOString() : generatedAt;
  const categoriesProvenance: Provenance = {
    source:
      breakdownSource === "exact_db"
        ? "db_groups"
        : breakdownSource === "estimated"
          ? "transcript"
          : "none",
    basis:
      breakdownSource === "exact_db"
        ? categoriesCoverage === 1
          ? "exact"
          : "inferred"
        : breakdownSource === "estimated"
          ? "estimated"
          : "unavailable",
    coverage:
      exactMapping.totalGroups > 0
        ? { n: exactMapping.typedGroups, total: exactMapping.totalGroups }
        : null,
    asOf,
  };
  const totalsProvenance: Provenance = {
    source: totalSource,
    basis:
      totalPromptTokens === null
        ? "unavailable"
        : totalBackfilled
          ? "inferred"
          : "exact",
    coverage: null,
    asOf,
  };
  const provenance: PayloadProvenance = {
    categories: categoriesProvenance,
    totals: totalsProvenance,
  };

  const serverHeaderTokens =
    db !== null ? measureServerHeaderTokens(db.groups) : null;

  const quality: DataQuality = {
    untypedGroups: exactMapping.unattributed?.groups ?? 0,
    unmappedGroups: exactMapping.unmappedGroups,
    unpairedGenerations: latencyStats?.counts.genUnpaired ?? 0,
    unpairedSteps: latencyStats?.counts.stepUnpaired ?? 0,
    missingTimestamps: latencyStats?.ttftMissing ?? 0,
    missingToolDurations: latencyStats?.toolMissing ?? 0,
    missingManifests: input.subagents?.manifestsMissing ?? 0,
  };
  const hasQualityAnomaly = Object.values(quality).some((value) => value > 0);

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
  if (schemaChanged) {
    warningCodes.push("db_schema_changed");
    warnings.push(
      "Conversation database schema changed: exact numbers withheld, using estimates",
    );
  }
  if (dbGroupsUnmapped) {
    warningCodes.push("db_groups_unmapped");
    warnings.push("Database token groups use an unrecognized schema: falling back to estimates");
  }
  if (dbGroupsUnreadable) {
    warningCodes.push("db_groups_unreadable");
    warnings.push("Database token groups could not be read: falling back to estimates");
  }
  if (!schemaChanged && exactMapping.unattributed !== null) {
    warningCodes.push("db_groups_untyped");
    warnings.push(
      "Database has untyped token groups: counted separately from the five categories",
    );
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
    dataMode,
    dbStatus,
    modelSource,
    usageLimit,
    categories,
    ...(!schemaChanged && exactMapping.unattributed !== null
      ? { unattributed: { ...exactMapping.unattributed } }
      : {}),
    ...(categoriesCoverage !== null ? { categoriesCoverage } : {}),
    ...(latencyStats !== null ? { latency: latencyStats.latency } : {}),
    ...(input.subagents !== null && input.subagents !== undefined
      ? { subagents: input.subagents }
      : {}),
    provenance,
    ...(hasQualityAnomaly ? { quality } : {}),
    ...(serverHeaderTokens !== null ? { serverHeaderTokens } : {}),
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
