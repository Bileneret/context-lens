/**
 * Step delta, rolling burn rate and whole-session accumulators.
 *
 * Pure functions over an already parsed transcript; moved verbatim out of
 * `diagnostics.ts` so the facade stays small (F-0.5.0.9).
 */

import type {
  BurnRateMetrics,
  BurnRatePoint,
  SessionTotals,
  StepDelta,
} from "../../shared/types.ts";
import { sanitizeTitle } from "../../shared/redact.ts";
import type { TranscriptAnalysis } from "../transcript.ts";
import { median, totalTokensOf } from "./shared.ts";

/** Maximum number of burn-rate points kept in the payload (sparkline window). */
export const BURN_RATE_SERIES_LIMIT = 40;

/** Transitions used by the rolling medians; immune to a single huge read. */
export const BURN_RATE_SAMPLE_SIZE = 8;

/**
 * Growth of the newest active step over the one before it.
 *
 * A negative value is legitimate (the prefix shrank after a tool result was
 * dropped), so it is reported as-is rather than clamped to zero. Fewer than
 * two steps means there is nothing to compare against.
 */
export function buildStepDelta(analysis: TranscriptAnalysis): StepDelta | null {
  const steps = analysis.activePlannerSteps;
  if (steps.length < 2) return null;

  const curr = steps[steps.length - 1];
  const prev = steps[steps.length - 2];

  const driver = analysis.lastStepDriver;
  const driverLabel =
    driver === null ? null : sanitizeTitle(driver.label, 60) || null;

  return {
    tokens: totalTokensOf(curr) - totalTokensOf(prev),
    stepIndex: curr.stepIndex,
    driverLabel,
    driverKind: driver?.kind ?? null,
  };
}

/**
 * Rolling burn-rate series plus the two forecasts the sparkline card shows.
 *
 * `tokensPerAgentStep` and `tokensPerUserTurn` are medians of positive deltas
 * over a short window, because a single giant `read_file` would otherwise
 * dominate a mean and produce a forecast of "one step left" on a fresh window.
 */
export function buildBurnRate(
  analysis: TranscriptAnalysis,
  effectiveLimitTokens: number | null,
): BurnRateMetrics | null {
  const steps = analysis.activePlannerSteps;
  if (steps.length < 2) return null;

  const start = Math.max(0, steps.length - BURN_RATE_SERIES_LIMIT);
  const series: BurnRatePoint[] = [];
  for (let index = start; index < steps.length; index += 1) {
    const step = steps[index];
    const totalTokens = totalTokensOf(step);
    const previous = index > 0 ? steps[index - 1] : null;
    series.push({
      stepIndex: step.stepIndex,
      totalTokens,
      deltaTokens: previous === null ? 0 : totalTokens - totalTokensOf(previous),
    });
  }

  const stepDeltas: number[] = [];
  const firstTransition = Math.max(1, steps.length - BURN_RATE_SAMPLE_SIZE);
  for (let index = firstTransition; index < steps.length; index += 1) {
    const current = steps[index];
    const previous = steps[index - 1];
    const delta = totalTokensOf(current) - totalTokensOf(previous);
    if (delta > 0) stepDeltas.push(delta);
  }
  const tokensPerAgentStep = median(stepDeltas);

  // One snapshot per user turn: the delta between two of them is what one
  // extra request actually cost on top of the previous turn.
  const snapshots = analysis.activeUserTurnSnapshots;
  const turnDeltas: number[] = [];
  for (let index = 1; index < snapshots.length; index += 1) {
    turnDeltas.push((snapshots[index] ?? 0) - (snapshots[index - 1] ?? 0));
  }
  // The sample is taken first, then filtered: a turn that did not grow (for
  // example a retry) must not pull older, unrelated turns into the median.
  const tokensPerUserTurn = median(
    turnDeltas.slice(-BURN_RATE_SAMPLE_SIZE).filter((delta) => delta > 0),
  );

  const last = steps[steps.length - 1];
  const currentTotal = totalTokensOf(last);

  let estAgentStepsLeft: number | null = null;
  let estUserTurnsLeft: number | null = null;

  if (effectiveLimitTokens !== null && effectiveLimitTokens > 0) {
    const remaining = Math.max(0, effectiveLimitTokens - currentTotal);
    if (tokensPerAgentStep !== null && tokensPerAgentStep > 0) {
      estAgentStepsLeft = Math.floor(remaining / tokensPerAgentStep);
    }
    if (tokensPerUserTurn !== null && tokensPerUserTurn > 0) {
      estUserTurnsLeft = Math.floor(remaining / tokensPerUserTurn);
    }
  }

  return {
    series,
    tokensPerAgentStep,
    tokensPerUserTurn,
    estAgentStepsLeft,
    estUserTurnsLeft,
  };
}

/**
 * Whole-session accumulators (they survive `CHECKPOINT`).
 *
 * `cacheSavedTokens` mirrors the cache-read total: those tokens were paid for
 * at least once, but not again on this request, which is exactly the saving
 * the footer reports. `partial` marks a session whose first byte range was
 * never read, so the numbers are a floor rather than a total.
 */
export function buildSessionTotals(analysis: TranscriptAnalysis): SessionTotals | null {
  if (analysis.sessionPlannerSteps <= 0) return null;

  return {
    inputTokens: analysis.sessionInputTokens,
    cacheReadTokens: analysis.sessionCacheReadTokens,
    outputTokens: analysis.sessionOutputTokens,
    cacheSavedTokens: analysis.sessionCacheReadTokens,
    plannerSteps: analysis.sessionPlannerSteps,
    partial: analysis.sessionTotalsPartial || analysis.isPartial,
  };
}
