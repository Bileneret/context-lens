/**
 * Shared contracts between the MCP server and the Context Tally view.
 *
 * The payload is the only data crossing the iframe boundary, so it is kept
 * small, versioned, and free of raw conversation text (see `schemaVersion`).
 */

/** Bumped on any breaking change to {@link ContextTallyPayload}. */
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

/**
 * Corpus index policy (S4).
 *
 * `auto` writes the index on demand (the first time the Corpus panel opens);
 * `off` keeps the scan in memory only and never touches `${PLUGIN_DATA}`.
 */
export type CacheIndexMode = "auto" | "off";

/**
 * Model-efficiency goals persisted in `settings.json` (v0.7.0).
 *
 * `null` means "goal not set". Ranges are enforced by `storage.ts`, not by the
 * Zod schema, so the server can salvage field by field.
 */
export type EfficiencyGoals = {
  /** Upper bound of `(input + cacheRead) / plannerSteps`, in tokens (1..1e7). */
  tokensPerStepMax: number | null;
  /** Lower bound of `cacheRead / (input + cacheRead)` (0..1). */
  cacheShareMin: number | null;
  /** Lower bound of the TPS coverage ratio `n / total` (0..1). */
  tpsCoverageMin: number | null;
};

/** Persistent, user-editable plugin settings. */
export type TallySettings = {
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
  /**
   * Threshold alert configuration.
   *
   * Optional so settings literals written before v0.3.0 keep compiling;
   * `loadSettings` always fills it from {@link DEFAULT_ALERT_SETTINGS}.
   */
  alerts?: AlertSettings;
  /**
   * Corpus index policy; `auto` by default. Optional so settings written
   * before v0.6.0 keep loading (`loadSettings` fills it with `"auto"`).
   */
  cacheIndex?: CacheIndexMode;
  /**
   * Model-efficiency thresholds; optional so settings written before v0.7.0
   * keep loading (`loadSettings` fills it with all `null` goals).
   */
  efficiencyGoals?: EfficiencyGoals;
};

/**
 * Partial settings update.
 *
 * `null` (or `0`) in a limit override map deletes that entry, which is the only
 * way to remove an override saved by an earlier session.
 */
export type TallySettingsPatch = {
  language?: Language;
  surfaces?: Partial<SurfaceSettings>;
  windowLimitOverrides?: Record<string, number | null>;
  modelWindowOverrides?: Record<string, number | null>;
  eagerMcpServers?: string[];
  pinnedConversationId?: string | null;
  /** Partial alert update; omitted fields keep their current values. */
  alerts?: Partial<AlertSettings>;
  /** Corpus index policy; omitted keeps the current value. */
  cacheIndex?: CacheIndexMode;
  /**
   * Partial efficiency-goal update. Omitted fields keep their current values,
   * `null` clears a goal, and invalid values are ignored by `storage.ts`.
   */
  efficiencyGoals?: Partial<EfficiencyGoals>;
};

/** Recursively makes every property and array element read-only. */
export type DeepReadonly<T> = T extends (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

/** Configurable threshold alerts persisted in `settings.json`. */
export type AlertSettings = {
  /** Master switch for threshold alerts. */
  enabled: boolean;
  /** Warn when compaction-scale usage reaches this percent (50..98). */
  compactionWarnPercent: number;
  /** Warn when prompt size crosses the 200K long-context tier. */
  tier200kWarn: boolean;
  /** Warn when the last step delta is at least this many tokens (0 disables). */
  heavyStepTokens: number;
  /** Warn when cache hit rate stays below this percent for 2+ steps (0 disables). */
  brokenCacheHitPercent: number;
};

/** Threshold defaults, applied to settings files written before v0.3.0. */
export const DEFAULT_ALERT_SETTINGS: DeepReadonly<AlertSettings> = Object.freeze({
  enabled: true,
  compactionWarnPercent: 75,
  tier200kWarn: true,
  heavyStepTokens: 25_000,
  brokenCacheHitPercent: 30,
});

/** Efficiency-goal defaults: every threshold unset. */
export const DEFAULT_EFFICIENCY_GOALS: DeepReadonly<EfficiencyGoals> = Object.freeze({
  tokensPerStepMax: null,
  cacheShareMin: null,
  tpsCoverageMin: null,
});

/**
 * Settings used before `${PLUGIN_DATA}/settings.json` exists.
 *
 * The value is frozen: callers must deep-copy it instead of mutating it (see
 * `loadSettings` in `src/server/storage.ts`).
 */
export const DEFAULT_TALLY_SETTINGS: DeepReadonly<TallySettings> = Object.freeze({
  language: "en",
  surfaces: Object.freeze({ auxPane: true, global: true, inline: false }),
  windowLimitOverrides: Object.freeze({}),
  modelWindowOverrides: Object.freeze({}),
  eagerMcpServers: Object.freeze([]),
  pinnedConversationId: null,
  alerts: DEFAULT_ALERT_SETTINGS,
  cacheIndex: "auto",
  efficiencyGoals: DEFAULT_EFFICIENCY_GOALS,
});

/** Shape of the locally stored session log that produced the numbers. */
export type TranscriptGeneration = "gen1" | "gen2" | "gen3" | "unknown";

/**
 * The five honest context categories, in render/aggregation order.
 *
 * This tuple is the single source of truth: ordering matters (the last positive
 * slice absorbs rounding), so consumers must map over it instead of keeping a
 * local copy.
 */
export const CATEGORY_IDS = [
  "messages",
  "mcp_tools",
  "skills",
  "meta_context",
  "system_base",
] as const;

/** One of the {@link CATEGORY_IDS} entries. */
export type CategoryId = (typeof CATEGORY_IDS)[number];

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
  /** Planner-step count from `conversation_summaries.db`, when available. */
  stepCount?: number | null;
};

/** Machine-readable cause of a degraded snapshot (see `ContextTallyPayload.warningCodes`). */
export type WarningCode =
  | "db_read_failed"
  | "transcript_read_failed"
  | "db_groups_unmapped"
  | "db_groups_unreadable"
  | "db_groups_untyped"
  | "db_schema_changed"
  /* v0.6.0 — corpus index state (F-0.6.0.1). */
  | "cache_index_unavailable"
  | "multi_session_disabled"
  | "index_stale";

/** Which data path produced the numbers (S12). */
export type DataMode = "exact_db" | "transcript_fallback";

/** Outcome of opening one conversation database (five badge states). */
export type DbStatus =
  | "ok"
  | "empty"
  | "read_failed"
  | "sqlite_unavailable"
  | "absent";

/** Where the effective model name came from. */
export type ModelSource =
  | "db_response"
  | "db_planner"
  | "db_display"
  | "transcript"
  | "none";

/** `usageLimit` is an inferred context-window reading, not a quota. */
export type UsageLimitBasis = "inferred" | "unavailable";

/** Used/limit pair recovered from `chat_start.context_window_metadata`. */
export type UsageLimit = {
  used: number | null;
  limit: number | null;
  basis: UsageLimitBasis;
};

/** How a number was obtained; `exact` is reserved for verified semantics. */
export type ProvenanceBasis =
  | "exact"
  | "inferred"
  | "estimated"
  | "assumption"
  | "unavailable";

/** Unit of one {@link Metric} value. */
export type MetricUnit = "ms" | "tok/s" | "tokens";

/** One aggregated latency metric with its sample size. */
export type Metric = {
  /** Median value, or `null` when no valid sample exists. */
  p50: number | null;
  /** Valid samples behind `p50`. */
  n: number;
  /** Samples available before validation (coverage denominator). */
  total: number;
  basis: ProvenanceBasis;
  unit: MetricUnit;
};

/** Latency block (TTFT, model wait, tool time, throughput). */
export type LatencyMetrics = {
  ttft: Metric | null;
  modelWait: Metric | null;
  tool: Metric | null;
  tps: Metric | null;
};

/** One direct child of the active conversation. */
export type SubagentNode = {
  id: string;
  /** Raw state flag from the summaries database (`killed` or `active`). */
  state: string;
  depth: number;
  /** `true` when the child's manifest file exists. */
  manifest: boolean;
  /** Prompt tokens of the child database, or `null` when it is unreadable. */
  tokens: number | null;
  tokensBasis: "child_db" | "unavailable";
  /** Quota share is never estimated here; the host exposes no quota API. */
  quotaShare: null;
};

/** Direct subagent tree of the active conversation (depth 1 only). */
export type SubagentSummary = {
  roots: number;
  children: number;
  manifestsKnown: number;
  manifestsMissing: number;
  depth: number;
  nodes: SubagentNode[];
};

/** Where one provenance block came from. */
export type ProvenanceSource = "db_groups" | "db_usage" | "transcript" | "none";

/** Coverage of a provenance block in groups (`n` of `total`). */
export type ProvenanceCoverage = { n: number; total: number };

/** Source, basis, coverage and freshness of one payload block. */
export type Provenance = {
  source: ProvenanceSource;
  basis: ProvenanceBasis;
  coverage: ProvenanceCoverage | null;
  /** ISO-8601 of the underlying file mtime, or the snapshot time. */
  asOf: string;
};

/** Provenance for the two headline blocks. */
export type PayloadProvenance = {
  categories: Provenance;
  totals: Provenance;
};

/** Local anomalies of the active conversation (corpus-wide counts are offline). */
export type DataQuality = {
  untypedGroups: number;
  unmappedGroups: number;
  unpairedGenerations: number;
  unpairedSteps: number;
  missingTimestamps: number;
  missingToolDurations: number;
  missingManifests: number;
};

/** Measured size of the MCP server header as billed by the model. */
export type ServerHeaderTokens = {
  tokens: number | null;
  found: boolean;
};

/** Overall state of the payload. */
export type ContextTallyStatus =
  | "ok"
  | "no_tokens"
  | "partial"
  | "empty"
  | "post_compaction";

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

/** Which threshold rule produced a {@link ContextAlert}. */
export type ContextAlertKind =
  | "compaction_near"
  | "broken_cache"
  | "tier_200k"
  | "heavy_step";

/** Visual urgency of an alert. */
export type ContextAlertSeverity = "info" | "warn" | "danger";

/** Quick action the view offers next to an alert. */
export type ContextAlertAction = "handoff" | "cache_diag" | "inspect_messages";

/** One active threshold alert computed on the server (never raw text). */
export type ContextAlert = {
  kind: ContextAlertKind;
  severity: ContextAlertSeverity;
  action: ContextAlertAction;
  /** Primary numeric value (percent, tokens, or hit-rate percent by kind). */
  value: number;
  /** Configured threshold that was crossed. */
  threshold: number;
  /** Consecutive low-cache step count, for `broken_cache` only. */
  streakCount?: number;
  /** Optional sanitized metadata (e.g. the driver label for `heavy_step`). */
  detail?: string;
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
  /**
   * Conversation this drill-down describes; `null` when the server could not
   * resolve one. Present so a reply that lost the race against a chat switch
   * can be discarded instead of overwriting the new chat's drawer.
   */
  conversationId?: string | null;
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
  /**
   * `true` when the burn-rate series was windowed to the newest 40 steps;
   * absent for shorter windows. The drop scan itself always covers every
   * active step regardless of the window.
   */
  burnRateWindowed?: boolean;
  drops: CacheDropEvent[];
  generatedAt: string;
  /** Conversation these drops belong to (see {@link CategoryDrilldownPayload}). */
  conversationId?: string | null;
};

/* -------------------------------------------------------------------------- */
/* v0.3.0 — Handoff, What-If, diagnostic dump                                 */
/* -------------------------------------------------------------------------- */

/** Extraction mode of `build_handoff_summary`. */
export type HandoffMode = "standard" | "structural";

/** Ready-to-paste context handoff for a fresh chat ("fake compact"). */
export type HandoffSummaryPayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  mode: HandoffMode;
  conversationId: string | null;
  title: string;
  model: string | null;
  /**
   * Redacted Markdown handoff. Trimmed on a line boundary so the **serialized**
   * payload stays within `INLINE_HANDOFF_BYTES` (F-0.6.0.5).
   */
  markdown: string;
  estimatedTokens: number;
  /** Number of secret patterns masked while building the summary. */
  redactionCount: number;
  /** Basenames of the artifacts that contributed to the summary. */
  artifactsIncluded: string[];
  filesCount: number;
  commandsCount: number;
  /** `byteLength(JSON.stringify(payload))` — the real tool-result cost. */
  totalBytes: number;
  /** `true` when at least one line was dropped or cut to fit the limit. */
  truncated: boolean;
  generatedAt: string;
};

/* -------------------------------------------------------------------------- */
/* v0.7.0 — Group handoff bundle (F-0.7.0.1 / F-0.7.0.2)                      */
/* -------------------------------------------------------------------------- */

/** Handoff subject: one conversation (default) or the active root plus children. */
export type HandoffScope = "conversation" | "group";

/** Where the member list of a group handoff came from. */
export type HandoffGroupSource = "summaries" | "manifests" | "none";

/** One bounded block of a group-handoff member. */
export type HandoffMemberSection = {
  id: "summary" | "transcript";
  /** Length in UTF-16 code units of the block that was actually kept. */
  chars: number;
  /** `true` when the block had to be cut at its character limit. */
  truncated: boolean;
};

/** One conversation participating in a group handoff. */
export type HandoffMember = {
  conversationId: string;
  role: "root" | "child";
  title: string;
  model: string | null;
  killed: boolean;
  titleSource: "summaries" | "manifest" | "none";
  /** `transcript` when a readable transcript supplied the summary. */
  summarySource: "transcript" | "none";
  transcriptIncluded: boolean;
  /** Redacted member text, or `null` when nothing could be read / stored mode. */
  markdown: string | null;
  sections: HandoffMemberSection[];
};

/**
 * Group handoff payload (`kind:"handoff_bundle"`).
 *
 * `markdown` is present only for an inline response. When the bundle had to be
 * persisted, `inline` is `false`, `markdown` is `null` and `storedPath` points
 * inside `${PLUGIN_DATA}/handoff/`; the member `markdown` fields are `null` too,
 * so the response stays small (the file keeps the redacted text).
 */
export type HandoffBundlePayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: "handoff_bundle";
  scope: "group";
  mode: HandoffMode;
  conversationId: string | null;
  generatedAt: string;
  estimatedTokens: number;
  markdown: string | null;
  members: HandoffMember[];
  bundleId: string;
  sections: HandoffMemberSection[];
  /** `byteLength(JSON.stringify(payload))` — the real tool-result cost. */
  totalBytes: number;
  /** `true` when at least one section was cut or the inline fallback trimmed. */
  truncated: boolean;
  inline: boolean;
  storedPath: string | null;
  redactionCount: number;
  groupSource: HandoffGroupSource;
  /** Valid direct children before the 25-member cap. */
  childrenTotal: number;
  /** `true` when a member summary/transcript hit its own character limit. */
  membersTruncated: boolean;
};

/** One enabled plugin contributing skills and/or MCP servers (What-If view). */
export type WhatIfPluginGroup = {
  name: string;
  skillNames: string[];
  mcpServerNames: string[];
  /** Combined current token estimate for this plugin's skills + servers. */
  totalTokens: number;
  configFileUri?: string;
};

/** One active MCP server (What-If view). */
export type WhatIfMcpServer = {
  name: string;
  pluginName: string | null;
  toolCount: number;
  eager: boolean;
  /** Cost of listing tool names only (`toolCount * LAZY_TOKENS_PER_TOOL`). */
  lazyTokens: number;
  /** Cost of the full tool schemas (`estimateTokensFromChars(eagerChars)`). */
  eagerTokens: number;
  configFileUri?: string;
};

/** One active `SKILL.md` index entry (What-If view). */
export type WhatIfSkillItem = {
  name: string;
  source: string;
  tokens: number;
  fileUri?: string;
};

/** One instruction/rules file (What-If view). */
export type WhatIfMetaFile = {
  label: string;
  scope: "global" | "workspace";
  tokens: number;
  fileUri?: string;
};

/** Read-only catalog the What-If simulator computes savings from. */
export type WhatIfCatalogPayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: "what_if";
  breakdownSource: BreakdownSource;
  baselinePromptTokens: number | null;
  effectiveLimitTokens: number | null;
  plugins: WhatIfPluginGroup[];
  mcpServers: WhatIfMcpServer[];
  skills: WhatIfSkillItem[];
  metaFiles: WhatIfMetaFile[];
  generatedAt: string;
  /** Conversation the baseline prompt was measured in, or `null`. */
  conversationId?: string | null;
};

/** Strictly anonymized environment dump for issue reports. */
export type DiagnosticInfoPayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: "env";
  pluginVersion: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  status: ContextTallyStatus;
  breakdownSource: BreakdownSource;
  generation: TranscriptGeneration;
  effectiveLimitSource: EffectiveLimitSource;
  sqliteAvailable: boolean;
  dbPresent: boolean;
  walPresent: boolean;
  /** Table names only — never rows. */
  dbTables: string[];
  surfaces: SurfaceSettings;
  alertsEnabled: boolean;
  /** Counts only: never names, titles, paths or conversation IDs. */
  counts: {
    conversations: number;
    plugins: number;
    mcpServers: number;
    eagerMcpServers: number;
    skills: number;
    metaFiles: number;
  };
  /** Preformatted anonymized Markdown/text dump ready for GitHub issues. */
  text: string;
  /**
   * Names of the keys `app.getHostCapabilities()` returned in the view. The
   * server cannot see them, so the UI adds this list while copying the dump
   * (values are never included). `null` when the host exposes no capabilities.
   */
  hostCapabilities?: string[] | null;
  generatedAt: string;
};

/** Diagnostics payload opened from a tally card (drilldown, cache, what-if, env). */
export type ContextDiagnosticsPayload =
  | CategoryDrilldownPayload
  | CacheDiagnosticsPayload
  | WhatIfCatalogPayload
  | DiagnosticInfoPayload
  | CorpusPayload
  | TracePayload
  | AutopsyPayload
  | CacheDynamicsPayload
  | WastePayload
  | UnusedPayload
  | SkillTaxPayload
  | TaxonomyPayload
  | ModelEfficiencyPayload;

/* -------------------------------------------------------------------------- */
/* v0.6.0 — Corpus, trace, autopsy, cache dynamics, waste, hygiene, taxonomy   */
/* -------------------------------------------------------------------------- */

/** Corpus availability: full scan, bounded/aborted scan, or no multi-session. */
export type CorpusState = "ready" | "partial" | "disabled";

/** Aggregate corpus numbers (never per-conversation rows). */
export type CorpusTotals = {
  /** `.db` files discovered in the conversations directory. */
  dbs: number;
  /** Databases with a decoded entry (index hit or fresh decode). */
  recorded: number;
  /** Databases whose newest generation carries token groups. */
  withGroups: number;
  /** Sum of every group's tokens over the recorded databases, or `null`. */
  tokens: number | null;
  /** Groups with `type = 0` across the corpus. */
  untypedGroups: number;
};

/** One model row of the corpus overview. */
export type CorpusModelRow = {
  /** Sanitized model name; `null` when the database never named one. */
  model: string | null;
  dbs: number;
  tokens: number;
};

/** Bookkeeping of the index behind one corpus scan. */
export type CorpusIndexStats = {
  /** Index entries available before the scan. */
  entries: number;
  /** Databases served from the index without decoding. */
  hits: number;
  /** Databases decoded during this scan. */
  decoded: number;
  /** Entries re-decoded because their stat fingerprint changed. */
  stale: number;
  /** `true` when this scan persisted the index. */
  written: boolean;
  /** Effective policy for this scan. */
  mode: CacheIndexMode;
};

/** `get_corpus_overview` payload (app-only). */
export type CorpusPayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: "corpus";
  state: CorpusState;
  /** Databases inspected by this scan (may be capped). */
  scanned: number;
  totals: CorpusTotals;
  byModel: CorpusModelRow[];
  index: CorpusIndexStats;
  coverage: { withGroups: number; total: number };
  /** Suggested retry delay for a `partial` scan. */
  retryAfterMs?: number;
  warningCodes?: WarningCode[];
  generatedAt: string;
};

/** One timeline step: model wait and tool time are never summed together. */
export type TraceStep = {
  /** Ordinal position inside the database (0-based). */
  stepIndex: number;
  /** `gen → chat → f11`, milliseconds. */
  ttftMs: number | null;
  /** `gen → chat → f12`, milliseconds. */
  streamMs: number | null;
  /** `ttftMs + streamMs`, or `null` when either part is missing. */
  modelWaitMs: number | null;
  /** Sum of the tool windows (type 132) executed in this turn. */
  toolMs: number | null;
  /** Tool timing semantics are inferred, never exact. */
  toolConfidence: "inferred";
  /** ISO-8601 start of the step (type-15 `f7`), or `null`. */
  at: string | null;
  /** `true` when the model window overlaps a tool window in this turn. */
  overlap: boolean;
};

/** `kind:"trace"` payload. */
export type TracePayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: "trace";
  steps: TraceStep[];
  /** Steps omitted from the head because of the 200-step cap. */
  omitted: number;
  overlaps: { toolModel: number; stepStart: number };
  coverage: { withF11: number; withF8: number; total: number };
  generatedAt: string;
  conversationId?: string | null;
};

/** One compaction boundary recovered from the transcript. */
export type AutopsyCheckpoint = {
  stepIndex: number | null;
  beforeTokens: number | null;
  afterTokens: number | null;
  savedTokens: number | null;
};

/** Line-level diff between the main and the full transcript. */
export type AutopsyDiff = {
  linesMain: number;
  linesFull: number;
  /** Records present in the main log but absent from the full log. */
  missingInFull: number;
  /** Records present in the full log but absent from the main log. */
  missingInMain: number;
};

/** `kind:"autopsy"` payload; never claims a hard "compaction event". */
export type AutopsyPayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: "autopsy";
  status: "inferred";
  checkpoints: AutopsyCheckpoint[];
  diff: AutopsyDiff | null;
  fullAvailable: boolean;
  evidence: string[];
  generatedAt: string;
  conversationId?: string | null;
};

/** Cache status of one step (heuristic level, S2 not confirmed). */
export type CacheStepStatus = "OK" | "WARM" | "MISS";

/** One step of the cache timeline. */
export type CacheDynamicsStep = {
  stepIndex: number;
  cacheReadTokens: number;
  inputTokens: number;
  outputTokens: number;
  hitRate: number | null;
  /** Gap to the previous step in ms; `null` when timestamps are unusable. */
  pauseMs: number | null;
  modelChanged: boolean;
  postCheckpoint: boolean;
};

/** `kind:"cache_dynamics"` payload. */
export type CacheDynamicsPayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: "cache_dynamics";
  steps: CacheDynamicsStep[];
  statuses: Array<{ stepIndex: number; status: CacheStepStatus; confidence: "heuristic" }>;
  /** Additive: a drop of ≥0.40 points (CLIFF) or ≥0.15 (DRIFT). */
  events?: Array<{ stepIndex: number; event: "CLIFF" | "DRIFT" }>;
  coverage: { stepsWithPair: number };
  /** S2 is not closed: the 5-minute TTL is a heuristic, never exact. */
  ttl: { confirmed: false };
  generatedAt: string;
  conversationId?: string | null;
};

/** One waste finding (numbers only, never raw text). */
export type WasteFinding = {
  kind: string;
  label: string;
  count: number;
  tokens: number | null;
  evidence: string;
};

/** `kind:"waste"` payload. */
export type WastePayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: "waste";
  findings: WasteFinding[];
  coverage: { calls: number; toolCalls: number; mapped: boolean };
  /** S1 is not verified: repeat detection stays hidden. */
  repeatsAvailable: false;
  generatedAt: string;
  conversationId?: string | null;
};

/** One declared-vs-observed row. */
export type UnusedItem = {
  name: string;
  type: "tool" | "server" | "skill";
  declared: boolean;
  observedCalls: number | null;
  costTokens: number | null;
  confidence: "heuristic" | "unknown";
  status: "observed" | "declared_not_observed" | "unknown";
};

/** `kind:"unused"` payload. */
export type UnusedPayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: "unused";
  items: UnusedItem[];
  coverage: { mappedCalls: number; totalCalls: number };
  thresholds: { minCalls: number; minCoverage: number };
  generatedAt: string;
  conversationId?: string | null;
};

/** `kind:"skill_tax"` payload. */
export type SkillTaxPayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: "skill_tax";
  exact: { skillsTokens: number; source: "db_child" } | null;
  index: { skills: number; indexTokens: number; bodyReadTokens: number };
  rules: Array<{ label: string; bytes: number; tokens: number }>;
  largePluginSkills: Array<{ name: string; bytes: number; fileUri?: string }>;
  tax: { estimateTokens: number; confidence: "heuristic" };
  generatedAt: string;
};

/** One taxonomy row (own id space, not a {@link CategoryId}). */
export type TaxonomyRowId =
  | "system_prompt"
  | "system_tools"
  | "rules"
  | "mcp_tools"
  | "skills"
  | "subagents"
  | "chat_messages"
  | "plugins";

/** `kind:"taxonomy"` payload: eight group rows plus `unattributed`. */
export type TaxonomyPayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: "taxonomy";
  state: "ok" | "unavailable";
  rows: Array<{
    id: TaxonomyRowId;
    tokens: number | null;
    share: number | null;
    status: "ok" | "unavailable";
    source: "db_groups";
  }>;
  unattributed: { tokens: number; groups: number };
  warningCode?: WarningCode;
  sumCheck: { partsSum: number; totalPromptTokens: number | null; ok: boolean };
  coverage: { mappedGroups: number; totalGroups: number };
  generatedAt: string;
};

/** How trustworthy one efficiency metric is. */
export type EfficiencyConfidence = "exact" | "inferred" | "unavailable";

/**
 * One model-efficiency metric (v0.7.0, F-0.7.0.3).
 *
 * Unlike {@link Metric} the value is not a median: it is a ratio or a
 * tokens-per-step quotient. `coverage` is `null` unless the metric is a
 * fraction with a known denominator (only TPS coverage).
 */
export type EfficiencyMetric = {
  /** Computed value, or `null` when the inputs cannot form one. */
  value: number | null;
  unit: "tokens/step" | "ratio";
  coverage: { n: number; total: number } | null;
  confidence: EfficiencyConfidence;
};

/** Stable ids of the three efficiency goals (v0.7.0). */
export type EfficiencyGoalId =
  | "tokens_per_step_max"
  | "cache_share_min"
  | "tps_coverage_min";

/** Result of one goal against the observed metric. */
export type EfficiencyGoalResult = {
  id: EfficiencyGoalId;
  threshold: number | null;
  observed: number | null;
  status: "ok" | "warn" | "breach" | "unset" | "unavailable";
};

/** Advisor codes the server can return for an efficiency window. */
export type AdvisorCode =
  | "within_goals"
  | "tokens_per_step_high"
  | "cache_share_low"
  | "tps_coverage_low"
  | "mixed"
  | "insufficient_data";

/** Verdict shown above the three metrics. */
export type EfficiencyAdvisor = {
  code: AdvisorCode;
  direction: "more_efficient" | "less_efficient" | "neutral";
  confidence: "inferred";
};

/** `kind:"efficiency"` payload: three metrics, a verdict and the goals. */
export type ModelEfficiencyPayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  kind: "efficiency";
  conversationId?: string | null;
  generatedAt: string;
  /** Only the session window is defined; a post-checkpoint window is not. */
  window: "session";
  /** `true` when the session accumulators are a floor, not a full total. */
  partial: boolean;
  tokensPerStep: EfficiencyMetric;
  cacheShare: EfficiencyMetric;
  tpsCoverage: EfficiencyMetric;
  /** Median tokens per second from the latency block; display only. */
  tpsP50: number | null;
  advisor: EfficiencyAdvisor;
  goals: EfficiencyGoalResult[];
};

/** Everything the view needs to render a single snapshot. */
export type ContextTallyPayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  status: ContextTallyStatus;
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
  /**
   * Token groups whose `type` is absent (`0`). They are counted separately and
   * never folded into one of the five {@link CATEGORY_IDS} (F-0.5.0.1).
   */
  unattributed?: { tokens: number; groups: number };
  /** `Σ group.tokens / totalPromptTokens` of the exact database rows, 0..1. */
  categoriesCoverage?: number | null;
  /** Which data path produced the numbers (S12). */
  dataMode?: DataMode;
  /** Outcome of opening the active conversation database. */
  dbStatus?: DbStatus;
  /** Where the model name came from. */
  modelSource?: ModelSource;
  /** Used/limit pair from `chat_start.context_window_metadata`. */
  usageLimit?: UsageLimit;
  /** TTFT / model wait / tool / throughput, each with `n` and `total`. */
  latency?: LatencyMetrics;
  /** Direct subagent tree of the active conversation. */
  subagents?: SubagentSummary;
  /** Source, basis and coverage of the headline blocks. */
  provenance?: PayloadProvenance;
  /** Local anomalies of the active database and its direct children. */
  quality?: DataQuality;
  /** Measured model cost of the MCP server header (group type 4), when found. */
  serverHeaderTokens?: ServerHeaderTokens;
  cache: CacheMetrics;
  /** Human-readable, non-fatal notes (partial data, missing model, ...). */
  warnings: string[];
  /** Machine-readable counterparts of the degraded-data warnings. */
  warningCodes?: WarningCode[];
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
  settings: TallySettings;
  /** Stable fingerprint used by `refresh_context_usage` to skip recomputation. */
  revision: string;
  /** Growth of the newest active step over the previous one, or `null`. */
  delta?: StepDelta | null;
  /** Rolling burn-rate series and forecasts for the active window. */
  burnRate?: BurnRateMetrics | null;
  /** Full-session token accumulators (survives `CHECKPOINT`). */
  sessionTotals?: SessionTotals | null;
  /** Threshold alerts active for this snapshot (empty when alerts are off). */
  alerts?: ContextAlert[];
  /** Set to `"inline"` by `show_context_inline` so the view renders a compact chat card. */
  surface?: PayloadSurface;
  /** Present only on the lightweight "nothing changed" response. */
  unchanged?: boolean;
  /**
   * `true` when the saved settings changed a host surface and the MCP server
   * must be restarted for the new tool set to take effect.
   */
  restartRequired?: boolean;
};

/** Lightweight reply when `lastRevision` still matches. */
export type ContextTallyUnchanged = {
  schemaVersion: typeof SCHEMA_VERSION;
  unchanged: true;
  revision: string;
  generatedAt: string;
};

/** The single MCP App resource that backs every surface. */
export const APP_RESOURCE_URI = "ui://context-tally/app.html";

/** MIME type required by MCP Apps hosts. */
export const APP_RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";
