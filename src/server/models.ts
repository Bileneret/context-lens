/**
 * Dual Cap model registry plus the normalization rules that make the values
 * written in logs (`gemini-4-neon-xhigh`, `Gemini 3.8 Flash (High)`) comparable
 * to the registry keys.
 *
 * Antigravity enforces two different limits:
 *
 * - `nativeWindowTokens` — the model's real context window;
 * - `defaultCompactionBudget` — the threshold at which history is compacted
 *   (`CHECKPOINT`), which is what the UI calls the "effective limit".
 *
 * Resolving an unknown model intentionally returns `null`: pretending every
 * model has a 1M window would understate usage for 512K models.
 */

import type { EffectiveLimitSource } from "../shared/types.ts";

/** One model's dual limits. */
export type ModelLimitSpec = {
  /** Model's native context window. */
  nativeWindowTokens: number;
  /** Fallback compaction budget when the conversation database is absent. */
  defaultCompactionBudget: number;
};

/** Built-in Dual Cap limits, keyed by normalized model name. */
export const DEFAULT_MODEL_LIMITS: Readonly<Record<string, DeepReadonlySpec>> =
  Object.freeze({
    "gemini-4-neon": freezeSpec(1_048_576, 512_000),
    "gemini-pro-orchestrator-neon": freezeSpec(1_048_576, 512_000),
    "gemini-4-argon": freezeSpec(1_048_576, 512_000),
    "gemini-4-carbon": freezeSpec(1_048_576, 512_000),
    "gemini-4-hydrogen": freezeSpec(1_048_576, 512_000),
    "gemini-pro-orchestrator-argon": freezeSpec(1_048_576, 512_000),
    "gemini-pro-orchestrator": freezeSpec(1_048_576, 512_000),
    "gemini-3.8-flash": freezeSpec(1_048_576, 256_000),
    "gemini-3.7-flash": freezeSpec(1_048_576, 256_000),
    "gemini-3.6-flash": freezeSpec(1_048_576, 256_000),
    "gemini-3.1-pro": freezeSpec(1_048_576, 128_000),
    "claude-opus-5-5": freezeSpec(1_000_000, 256_000),
    "claude-sonnet-5-5": freezeSpec(1_000_000, 256_000),
    "claude-opus-4-6": freezeSpec(200_000, 160_000),
    "claude-sonnet-4-6": freezeSpec(200_000, 160_000),
    "gpt-oss-120b": freezeSpec(131_072, 80_000),
  });

type DeepReadonlySpec = { readonly nativeWindowTokens: number; readonly defaultCompactionBudget: number };

function freezeSpec(nativeWindowTokens: number, defaultCompactionBudget: number): DeepReadonlySpec {
  return Object.freeze({ nativeWindowTokens, defaultCompactionBudget });
}

/**
 * Native windows as a flat table.
 *
 * Kept as a derived export so older callers (and the UI scale) keep working;
 * the authoritative registry is {@link DEFAULT_MODEL_LIMITS}.
 */
export const DEFAULT_MODEL_WINDOWS: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(
    Object.entries(DEFAULT_MODEL_LIMITS).map(([key, spec]) => [
      key,
      spec.nativeWindowTokens,
    ]),
  ),
);

/** Reasoning-effort suffixes that are not part of the model identity. */
const EFFORT_SUFFIX = /-(?:low|medium|high|xhigh)$/;

/**
 * Converts a raw model name to a kebab-case key:
 *
 * - lower-cases and trims;
 * - drops parentheses and replaces every non `[a-z0-9.]` run with `-`
 *   (dots are kept so versions such as `3.8` survive);
 * - collapses repeated dashes;
 * - strips trailing effort markers (`-low`, `-medium`, `-high`, `-xhigh`).
 */
export function normalizeModelKey(value: string): string {
  if (typeof value !== "string") return "";
  let key = value.trim().toLowerCase();
  key = key.replace(/[()]/g, " ");
  key = key.replace(/[^a-z0-9.]+/g, "-");
  key = key.replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
  while (EFFORT_SUFFIX.test(key)) {
    key = key.replace(EFFORT_SUFFIX, "");
  }
  return key.replace(/^-+|-+$/g, "");
}

/** Where a resolved window size came from. */
export type ModelWindowSource =
  | "conversation_override"
  | "model_override"
  | "builtin"
  | "unknown";

export type ModelWindowOptions = {
  /** Explicit per-conversation override (highest priority). */
  conversationWindowOverride?: number | null;
  /** User overrides keyed by (raw or normalized) model name. */
  modelWindowOverrides?: Record<string, number> | null;
};

export type ModelWindowResolution = {
  /** Native window size in tokens, or `null` when it cannot be determined. */
  windowTokens: number | null;
  source: ModelWindowSource;
  /** Normalized key that matched, when there was one. */
  matchedKey: string | null;
};

/** Everything {@link resolveDualCapLimits} needs to rank limit sources. */
export type DualCapOptions = {
  /** Explicit per-conversation override (highest priority). */
  conversationWindowOverride?: number | null;
  /** `request_budget_tokens` recovered from `gen_metadata`. */
  dbRequestBudgetTokens?: number | null;
  /** Checkpointer limit recovered from `executor_metadata`. */
  dbCheckpointerLimitTokens?: number | null;
  /** User overrides keyed by (raw or normalized) model name. */
  modelWindowOverrides?: Record<string, number> | null;
};

export type DualCapResolution = {
  /** Compaction budget used as the denominator of `usedFraction`. */
  effectiveLimitTokens: number | null;
  effectiveLimitSource: EffectiveLimitSource;
  /** Model's native context window. */
  nativeWindowTokens: number | null;
  /**
   * How {@link nativeWindowTokens} must be labelled. The value comes from a
   * product table, not from the host, so it is an assumption (F-0.5.0.10).
   */
  nativeWindowBasis: "assumption" | "unavailable";
  /** Normalized registry key that matched, when there was one. */
  matchedKey: string | null;
};

function validLimit(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const limit = Math.floor(value);
  // Astronomical values (1e25, 300-digit runs) would pin usedFraction near 0.
  if (limit > Number.MAX_SAFE_INTEGER) return null;
  return limit >= 1 ? limit : null;
}

type PrefixMatch = { key: string; spec: DeepReadonlySpec };

/**
 * Longest-prefix lookup restricted to whole segments:
 * `main` matches `main` and `main-…`, never `mainline`.
 */
function longestPrefixMatch(
  normalizedModel: string,
  table: Readonly<Record<string, DeepReadonlySpec>>,
): PrefixMatch | null {
  if (normalizedModel.length === 0) return null;

  let best: PrefixMatch | null = null;

  // Version separators are written inconsistently (`5.5` vs `5-5`); match
  // both forms so a dotted model name still finds its dashed registry entry.
  const candidates = [normalizedModel];
  const dashed = normalizedModel.replace(/\./g, "-");
  if (dashed !== normalizedModel) candidates.push(dashed);

  for (const [rawKey, spec] of Object.entries(table)) {
    if (validLimit(spec.nativeWindowTokens) === null) continue;

    const key = normalizeModelKey(rawKey);
    if (key.length === 0) continue;
    const matches = candidates.some(
      (candidate) => candidate === key || candidate.startsWith(`${key}-`),
    );
    if (!matches) continue;

    if (best === null || key.length > best.key.length) {
      best = { key, spec };
    }
  }
  return best;
}

function longestPrefixNumberMatch(
  normalizedModel: string,
  table: Readonly<Record<string, number>>,
): { key: string; value: number } | null {
  if (normalizedModel.length === 0) return null;

  let best: { key: string; value: number } | null = null;
  const candidates = [normalizedModel];
  const dashed = normalizedModel.replace(/\./g, "-");
  if (dashed !== normalizedModel) candidates.push(dashed);

  for (const [rawKey, rawValue] of Object.entries(table)) {
    const value = validLimit(rawValue);
    if (value === null) continue;
    const key = normalizeModelKey(rawKey);
    if (key.length === 0) continue;
    const matches = candidates.some(
      (candidate) => candidate === key || candidate.startsWith(`${key}-`),
    );
    if (!matches) continue;
    if (best === null || key.length > best.key.length) best = { key, value };
  }
  return best;
}

/**
 * Resolves the native context window for a model.
 *
 * Priority: conversation override → user model override → built-in table →
 * `null` (unknown). All model-based steps use longest-prefix matching.
 *
 * @deprecated Prefer {@link resolveDualCapLimits}, which also resolves the
 * compaction budget. This function remains for callers that need only the
 * native window.
 */
export function resolveModelWindow(
  model: string | null | undefined,
  options: ModelWindowOptions = {},
): ModelWindowResolution {
  const conversationOverride = validLimit(options.conversationWindowOverride);
  if (conversationOverride !== null) {
    return {
      windowTokens: conversationOverride,
      source: "conversation_override",
      matchedKey: null,
    };
  }

  const normalizedModel = normalizeModelKey(model ?? "");
  if (normalizedModel.length === 0) {
    return { windowTokens: null, source: "unknown", matchedKey: null };
  }

  const overrideMatch = longestPrefixNumberMatch(
    normalizedModel,
    options.modelWindowOverrides ?? {},
  );
  if (overrideMatch) {
    return {
      windowTokens: overrideMatch.value,
      source: "model_override",
      matchedKey: overrideMatch.key,
    };
  }

  const builtinMatch = longestPrefixMatch(normalizedModel, DEFAULT_MODEL_LIMITS);
  if (builtinMatch) {
    return {
      windowTokens: builtinMatch.spec.nativeWindowTokens,
      source: "builtin",
      matchedKey: builtinMatch.key,
    };
  }

  return { windowTokens: null, source: "unknown", matchedKey: null };
}

/**
 * Resolves both limits that Antigravity applies to one conversation.
 *
 * Effective limit priority (highest first):
 * conversation override → database request budget → database checkpointer
 * limit → user model override → built-in default compaction budget → `null`.
 *
 * The native window describes the model itself. Built-in models report the
 * window from the registry, so a user override never rewrites their real
 * capacity. Unknown models have no registry entry and fall back to the longest
 * matching `modelWindowOverrides` entry, which keeps the second Dual Cap scale
 * meaningful once a request budget from the database is present.
 */
export function resolveDualCapLimits(
  model: string | null | undefined,
  options: DualCapOptions = {},
): DualCapResolution {
  const normalizedModel = normalizeModelKey(model ?? "");
  const builtinMatch =
    normalizedModel.length > 0
      ? longestPrefixMatch(normalizedModel, DEFAULT_MODEL_LIMITS)
      : null;

  const overrideMatch =
    normalizedModel.length > 0
      ? longestPrefixNumberMatch(normalizedModel, options.modelWindowOverrides ?? {})
      : null;

  const nativeWindowTokens =
    builtinMatch?.spec.nativeWindowTokens ?? overrideMatch?.value ?? null;

  const candidates: Array<{ value: number | null; source: EffectiveLimitSource }> = [
    {
      value: validLimit(options.conversationWindowOverride),
      source: "conversation_override",
    },
    {
      value: validLimit(options.dbRequestBudgetTokens),
      source: "db_request_budget",
    },
    {
      value: validLimit(options.dbCheckpointerLimitTokens),
      source: "db_checkpointer",
    },
    {
      value: validLimit(overrideMatch?.value),
      source: "model_override",
    },
    {
      value: validLimit(builtinMatch?.spec.defaultCompactionBudget),
      source: "builtin",
    },
  ];

  for (const candidate of candidates) {
    if (candidate.value !== null) {
      return {
        effectiveLimitTokens: candidate.value,
        effectiveLimitSource: candidate.source,
        nativeWindowTokens,
        nativeWindowBasis: nativeWindowTokens === null ? "unavailable" : "assumption",
        matchedKey: overrideMatch?.key ?? builtinMatch?.key ?? null,
      };
    }
  }

  return {
    effectiveLimitTokens: null,
    effectiveLimitSource: "unknown",
    nativeWindowTokens,
    nativeWindowBasis: nativeWindowTokens === null ? "unavailable" : "assumption",
    matchedKey: builtinMatch?.key ?? null,
  };
}
