/**
 * Small helpers shared by the diagnostics analyzers.
 *
 * Kept in one place so the analyzers stay independent of each other and of the
 * `diagnostics.ts` facade (no cycles between the modules they are moved into).
 */

import type { PlannerStepInfo } from "../transcript.ts";

/** Locale-independent ascending comparison (SQLite and JSON keys agree). */
export function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** `input_tokens + cache_read_tokens` — the prompt size of one request. */
export function totalTokensOf(step: PlannerStepInfo): number {
  return step.inputTokens + step.cacheReadTokens;
}

/**
 * Median of a numeric sample.
 *
 * An even-length sample is averaged and rounded, so every burn-rate number in
 * the payload stays an integer (and the UI never formats `3.5K` for a count).
 */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;

  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 0;
  if (sorted.length % 2 === 1) return upper;

  const lower = sorted[mid - 1] ?? 0;
  return Math.round((lower + upper) / 2);
}
