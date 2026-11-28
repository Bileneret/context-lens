/**
 * Shared contracts between the MCP server and the Context Lens view.
 *
 * The payload is the only data crossing the iframe boundary, so it is kept
 * small, versioned, and free of raw conversation text (see `schemaVersion`).
 */

/** Bumped on any breaking change to {@link ContextLensPayload}. */
export const SCHEMA_VERSION = 1 as const;

/** UI language codes supported by the view. */
export type Language = "en" | "ru";

/** Which host surfaces the plugin exposes. */
export type SurfaceSettings = {
  /** Compact column rendered in the secondary (auxiliary) pane. */
  auxPane: boolean;
  /** Full-width dashboard rendered as a global tab. */
  global: boolean;
  /** Opt-in inline card that is visible to the model (costs prompt tokens). */
  inline: boolean;
};

/** Persistent, user-editable plugin settings. */
export type LensSettings = {
  language: Language;
  surfaces: SurfaceSettings;
  /** Per-conversation window size overrides, in tokens. */
  windowLimitOverrides: Record<string, number>;
  /** Per-model window size overrides, in tokens (normalized model keys). */
  modelWindowOverrides: Record<string, number>;
  /** MCP servers whose full tool schemas are counted as eager-loaded. */
  eagerMcpServers: string[];
  /** Conversation the user pinned in the UI; auto-follow is disabled meanwhile. */
  pinnedConversationId: string | null;
};

/**
 * Partial settings update.
 *
 * `null` (or `0`) in a limit override map deletes that entry, which is the only
 * way to remove an override saved by an earlier session.
 */
export type LensSettingsPatch = {
  language?: Language;
  surfaces?: Partial<SurfaceSettings>;
  windowLimitOverrides?: Record<string, number | null>;
  modelWindowOverrides?: Record<string, number | null>;
  eagerMcpServers?: string[];
  pinnedConversationId?: string | null;
};

/** Recursively makes every property and array element read-only. */
export type DeepReadonly<T> = T extends (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

/**
 * Settings used before `${PLUGIN_DATA}/settings.json` exists.
 *
 * The value is frozen: callers must deep-copy it instead of mutating it (see
 * `loadSettings` in `src/server/storage.ts`).
 */
export const DEFAULT_LENS_SETTINGS: DeepReadonly<LensSettings> = Object.freeze({
  language: "en",
  surfaces: Object.freeze({ auxPane: true, global: true, inline: false }),
  windowLimitOverrides: Object.freeze({}),
  modelWindowOverrides: Object.freeze({}),
  eagerMcpServers: Object.freeze([]),
  pinnedConversationId: null,
});

/** Shape of the locally stored session log that produced the numbers. */
export type TranscriptGeneration = "gen1" | "gen2" | "gen3" | "unknown";

/** The five honest context categories. */
export type CategoryId =
  | "messages"
  | "mcp_tools"
  | "skills"
  | "meta_context"
  | "system_base";

/** One slice of the context window. */
export type BreakdownCategory = {
  id: CategoryId;
  /** Absolute token estimate for this slice. */
  tokens: number;
  /** Fraction of the total prompt (0..1), summing to 1 across all slices. */
  share: number;
  /** `true` when the value is a calibrated estimate rather than a log value. */
  estimated: boolean;
};

/** Two cache metrics: last turn and the whole active window. */
export type CacheMetrics = {
  /** `cache_read / (input + cache_read)` for the newest request, or `null`. */
  lastTurnHitRate: number | null;
  /** Aggregated hit rate over the active window after the last checkpoint. */
  activeWindowHitRate: number | null;
  cacheReadTokens: number | null;
  inputTokens: number | null;
};

/** Minimal, redacted description of a conversation. */
export type ConversationSummary = {
  id: string;
  title: string;
  /** ISO-8601 timestamp of the last activity. */
  updatedAt: string;
  generation: TranscriptGeneration;
  model: string | null;
  /** `true` when `annotations/<id>.pbtxt` exists. */
  hasAnnotation: boolean;
  /** `true` for background agents / worktrees that must not be auto-followed. */
  isSubagent: boolean;
};

/** Overall state of the payload. */
export type ContextLensStatus =
  | "ok"
  | "no_tokens"
  | "partial"
  | "empty"
  | "post_compaction"
  | "scaffold";

/** Where the category numbers came from. */
export type BreakdownSource = "exact_db" | "estimated" | "none";

/** Which source supplied the effective compaction limit. */
export type EffectiveLimitSource =
  | "conversation_override"
  | "db_request_budget"
  | "db_checkpointer"
  | "model_override"
  | "builtin"
  | "unknown";

/** Dual Cap: native model window plus the effective compaction threshold. */
export type DualCapLimits = {
  /** Compaction budget used as the denominator of `usedFraction`. */
  effectiveLimitTokens: number | null;
  effectiveLimitSource: EffectiveLimitSource;
  /** Model's native context window (for the secondary scale). */
  nativeWindowTokens: number | null;
};

/** Savings produced by `CHECKPOINT` compaction events. */
export type CompactionStats = {
  count: number;
  lastBeforeTokens: number | null;
  lastAfterTokens: number | null;
  lastSavedTokens: number | null;
  totalSavedTokens: number;
};

/** Kinds of entries that may appear in the Top-5 heaviest steps list. */
export type TopHeavyStepKind =
  | "user"
  | "assistant"
  | "tool_call"
  | "tool_result"
  | "checkpoint";

/** Compact, redacted description of one heavy step (never raw text). */
export type TopHeavyStep = {
  stepIndex: number;
  kind: TopHeavyStepKind;
  /** Redacted label: tool name, file basename, or a generic kind label. */
  label: string;
  tokens: number;
  estimated: boolean;
};

/** Host surface that requested this snapshot. */
export type PayloadSurface = "panel" | "inline";

/** Growth of the newest active step over the previous one. */
export type StepDelta = {
  tokens: number;
  stepIndex: number;
  driverLabel: string | null;
  driverKind: TopHeavyStepKind | null;
};

/** One point of the rolling burn-rate series. */
export type BurnRatePoint = {
  stepIndex: number;
  totalTokens: number;
  deltaTokens: number;
};

/** Rolling burn-rate series and forecasts for the active window. */
export type BurnRateMetrics = {
  series: BurnRatePoint[];
  tokensPerAgentStep: number | null;
  tokensPerUserTurn: number | null;
  estAgentStepsLeft: number | null;
  estUserTurnsLeft: number | null;
};

/** Full-session token accumulators that survive `CHECKPOINT`. */
export type SessionTotals = {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cacheSavedTokens: number;
  plannerSteps: number;
  partial: boolean;
};

/** One redacted row of a category drilldown (never raw message text). */
export type DrilldownItem = {
  label: string;
  tokens: number;
  estimated: boolean;
  /** Optional short tag: "Lazy", "Eager", "builtin", "workspace", "3 tools", etc. */
  meta?: string;
  /** Safe `file:///` URI for local config/rule/skill files (never message content). */
  fileUri?: string;
  /** Optional grouping header key: "db" | "files" | "steps" | "servers" | "skills". */
  group?: string;
};

/** Drilldown payload for a single context category. */
export type CategoryDrilldownPayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: "category";
  categoryId: CategoryId;
  breakdownSource: BreakdownSource;
  totalTokens: number;
  items: DrilldownItem[];
  hasEstimatedMismatchNote: boolean;
  generatedAt: string;
};

/** Why cache hit rate dropped at a given step. */
export type CacheDropReasonKind =
  | "checkpoint"
  | "model_switch"
  | "ttl_pause"
  | "config_changed"
  | "system_message"
  | "prefix_shift";

/** One explanation attached to a cache drop event. */
export type CacheDropReason = {
  kind: CacheDropReasonKind;
  confidence: "exact" | "heuristic";
  /** Optional safe metadata: e.g. pauseMinutes, fromModel, toModel. */
  detail?: string;
};

/** A single drop of the cache hit rate between two steps. */
export type CacheDropEvent = {
  stepIndex: number;
  fromHitRate: number | null;
  toHitRate: number;
  dropPoints: number;
  reasons: CacheDropReason[];
};

/** Cache diagnostics payload (drops and their reasons). */
export type CacheDiagnosticsPayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: "cache";
  activeSteps: number;
  drops: CacheDropEvent[];
  generatedAt: string;
};

/** Diagnostics payload opened from a lens card (drilldown or cache view). */
export type ContextDiagnosticsPayload = CategoryDrilldownPayload | CacheDiagnosticsPayload;

/** Everything the view needs to render a single snapshot. */
export type ContextLensPayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  status: ContextLensStatus;
  /** ISO-8601 creation time of this snapshot. */
  generatedAt: string;
  conversation: ConversationSummary | null;
  /** `input_tokens + cache_read_tokens` of the newest request. */
  totalPromptTokens: number | null;
  /** `effectiveLimitTokens ?? nativeWindowTokens` (kept for compatibility). */
  contextWindowTokens: number | null;
  /** `totalPromptTokens / effectiveLimitTokens`, or `null`. */
  usedFraction: number | null;
  generation: TranscriptGeneration;
  categories: BreakdownCategory[];
  cache: CacheMetrics;
  /** Human-readable, non-fatal notes (partial data, missing model, ...). */
  warnings: string[];
  /** Compaction budget: the primary denominator of `usedFraction`. */
  effectiveLimitTokens: number | null;
  effectiveLimitSource: EffectiveLimitSource;
  /** Native context window of the model. */
  nativeWindowTokens: number | null;
  /** `output_tokens` of the newest request. */
  outputTokens: number | null;
  breakdownSource: BreakdownSource;
  compaction: CompactionStats;
  /** Up to five heaviest steps of the active window (redacted labels). */
  topHeavySteps: TopHeavyStep[];
  /** Up to 15 newest conversations for the selector. */
  conversations: ConversationSummary[];
  settings: LensSettings;
  /** Stable fingerprint used by `refresh_context_lens` to skip recomputation. */
  revision: string;
  /** Growth of the newest active step over the previous one, or `null`. */
  delta?: StepDelta | null;
  /** Rolling burn-rate series and forecasts for the active window. */
  burnRate?: BurnRateMetrics | null;
  /** Full-session token accumulators (survives `CHECKPOINT`). */
  sessionTotals?: SessionTotals | null;
  /** Set to `"inline"` by `show_context_lens_inline` so the view renders a compact chat card. */
  surface?: PayloadSurface;
  /** Present only on the lightweight "nothing changed" response. */
  unchanged?: boolean;
};

/** Lightweight reply when `lastRevision` still matches. */
export type ContextLensUnchanged = {
  schemaVersion: typeof SCHEMA_VERSION;
  unchanged: true;
  revision: string;
  generatedAt: string;
};

/** The single MCP App resource that backs every surface. */
export const APP_RESOURCE_URI = "ui://context-lens/app.html";

/** MIME type required by MCP Apps hosts. */
export const APP_RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";
