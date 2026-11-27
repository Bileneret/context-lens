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
};

/** Overall state of the payload. */
export type ContextLensStatus =
  | "ok"
  | "no_tokens"
  | "partial"
  | "empty"
  | "scaffold";

/** Everything the view needs to render a single snapshot. */
export type ContextLensPayload = {
  schemaVersion: typeof SCHEMA_VERSION;
  status: ContextLensStatus;
  /** ISO-8601 creation time of this snapshot. */
  generatedAt: string;
  conversation: ConversationSummary | null;
  /** `input_tokens + cache_read_tokens` of the newest request. */
  totalPromptTokens: number | null;
  /** Model window size, or `null` when it cannot be determined honestly. */
  contextWindowTokens: number | null;
  /** `totalPromptTokens / contextWindowTokens`, or `null`. */
  usedFraction: number | null;
  generation: TranscriptGeneration;
  categories: BreakdownCategory[];
  cache: CacheMetrics;
  /** Human-readable, non-fatal notes (partial data, missing model, ...). */
  warnings: string[];
};

/** The single MCP App resource that backs every surface. */
export const APP_RESOURCE_URI = "ui://context-lens/app.html";

/** MIME type required by MCP Apps hosts. */
export const APP_RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";
