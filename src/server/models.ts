/**
 * Context window sizes per model plus the normalization rules that make the
 * values written in logs (`gemini-4-neon-xhigh`, `Gemini 3.8 Flash (High)`)
 * comparable to the registry keys.
 *
 * Resolving an unknown model intentionally returns `null`: pretending every
 * model has a 1M window would understate usage for 512K models.
 */

/** Built-in window sizes, keyed by normalized model name. */
export const DEFAULT_MODEL_WINDOWS: Readonly<Record<string, number>> = Object.freeze({
  "gemini-4-neon": 524_288,
  "gemini-pro-orchestrator-neon": 524_288,
  "gemini-4-hydrogen": 1_048_576,
  "gemini-4-argon": 1_048_576,
  "gemini-4-carbon": 1_048_576,
  "gemini-3.8-flash": 1_048_576,
  "gemini-pro-orchestrator-argon": 1_048_576,
  "gemini-pro-orchestrator": 1_048_576,
  "claude-opus-5-5": 1_000_000,
  "claude-sonnet-5-5": 1_000_000,
  "gpt-oss-120b": 131_072,
});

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
  /** Window size in tokens, or `null` when it cannot be determined honestly. */
  windowTokens: number | null;
  source: ModelWindowSource;
  /** Normalized key that matched, when there was one. */
  matchedKey: string | null;
};

function validLimit(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const limit = Math.floor(value);
  return limit >= 1 ? limit : null;
}

type PrefixMatch = { key: string; windowTokens: number };

/**
 * Longest-prefix lookup restricted to whole segments:
 * `main` matches `main` and `main-…`, never `mainline`.
 */
function longestPrefixMatch(
  normalizedModel: string,
  table: Readonly<Record<string, number>>,
): PrefixMatch | null {
  if (normalizedModel.length === 0) return null;

  let best: PrefixMatch | null = null;

  // Version separators are written inconsistently (`5.5` vs `5-5`); match
  // both forms so a dotted model name still finds its dashed registry entry.
  const candidates = [normalizedModel];
  const dashed = normalizedModel.replace(/\./g, "-");
  if (dashed !== normalizedModel) candidates.push(dashed);

  for (const [rawKey, windowTokens] of Object.entries(table)) {
    const limit = validLimit(windowTokens);
    if (limit === null) continue;

    const key = normalizeModelKey(rawKey);
    if (key.length === 0) continue;
    const matches = candidates.some(
      (candidate) => candidate === key || candidate.startsWith(`${key}-`),
    );
    if (!matches) continue;

    if (best === null || key.length > best.key.length) {
      best = { key, windowTokens: limit };
    }
  }
  return best;
}

/**
 * Resolves the context window for a model.
 *
 * Priority: conversation override → user model override → built-in table →
 * `null` (unknown). All model-based steps use longest-prefix matching.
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

  const overrideMatch = longestPrefixMatch(
    normalizedModel,
    options.modelWindowOverrides ?? {},
  );
  if (overrideMatch) {
    return {
      windowTokens: overrideMatch.windowTokens,
      source: "model_override",
      matchedKey: overrideMatch.key,
    };
  }

  const builtinMatch = longestPrefixMatch(normalizedModel, DEFAULT_MODEL_WINDOWS);
  if (builtinMatch) {
    return {
      windowTokens: builtinMatch.windowTokens,
      source: "builtin",
      matchedKey: builtinMatch.key,
    };
  }

  return { windowTokens: null, source: "unknown", matchedKey: null };
}
