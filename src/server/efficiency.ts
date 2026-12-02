/**
 * Model-efficiency advisor (v0.7.0, F-0.7.0.3).
 *
 * The panel answers "is this session efficient?", not "would it be cheaper?":
 * no prices, no quotas, no network. Three metrics are reported with an explicit
 * confidence, plus a verdict and the user's goals:
 *
 * - **tokens per planner step** = `(input + cacheRead) / plannerSteps`.
 *   Output is excluded because throughput covers it. This is not
 *   `tokensPerAgentStep`, which is a median of prompt growth.
 * - **cache share** = `cacheRead / (input + cacheRead)` over the whole session,
 *   not the per-step active-window hit rate.
 * - **TPS coverage** = `n / total` valid TPS pairs. `0` is a valid coverage;
 *   the median tok/s is exposed separately as `tpsP50` for display only.
 *
 * Confidence is `exact` only when the numbers come from typed database groups
 * (`dataMode === "exact_db"`) and the session accumulators are complete.
 * Otherwise it is `inferred`. A metric with no usable input is `unavailable` —
 * never silently zero.
 */

import type {
  AdvisorCode,
  DataMode,
  EfficiencyAdvisor,
  EfficiencyGoalId,
  EfficiencyGoalResult,
  EfficiencyGoals,
  EfficiencyMetric,
  ModelEfficiencyPayload,
} from "../shared/types.ts";
import { SCHEMA_VERSION } from "../shared/types.ts";
import { buildSessionTotals } from "./analyzers/burn-rate.ts";
import { buildLatencyMetrics, type LatencyRows } from "./latency.ts";
import type { TranscriptAnalysis } from "./transcript.ts";

/** Rows the advisor consumes (same full-row read as the trace builder). */
export type EfficiencyRows = LatencyRows;

/** Inputs of {@link buildModelEfficiency}. */
export type ModelEfficiencyInput = {
  rows: EfficiencyRows | null;
  /** Drift guard: a changed schema withholds TPS instead of guessing. */
  schemaChanged?: boolean;
  analysis: TranscriptAnalysis;
  dataMode: DataMode;
  goals?: EfficiencyGoals | null;
  conversationId?: string | null;
  generatedAt?: string;
};

/** Fallback thresholds used when the user has not set a single goal. */
export const HEURISTIC_TOKENS_PER_STEP_MAX = 50_000;
export const HEURISTIC_CACHE_SHARE_MIN = 0.3;
export const HEURISTIC_TPS_COVERAGE_MIN = 0.2;

/** Comparison slack so `observed === threshold` counts as `ok`, not `breach`. */
export const GOAL_EPSILON = 1e-9;

/** Goal → advisor code used when only that goal is breached. */
const GOAL_ADVISOR_CODE: Record<EfficiencyGoalId, AdvisorCode> = {
  tokens_per_step_max: "tokens_per_step_high",
  cache_share_min: "cache_share_low",
  tps_coverage_min: "tps_coverage_low",
};

const HEURISTIC_GOALS: EfficiencyGoals = {
  tokensPerStepMax: HEURISTIC_TOKENS_PER_STEP_MAX,
  cacheShareMin: HEURISTIC_CACHE_SHARE_MIN,
  tpsCoverageMin: HEURISTIC_TPS_COVERAGE_MIN,
};

function unavailableMetric(unit: EfficiencyMetric["unit"]): EfficiencyMetric {
  return { value: null, unit, coverage: null, confidence: "unavailable" };
}

/** `exact` only for typed database groups on a complete session. */
function confidenceOf(dataMode: DataMode, partial: boolean): "exact" | "inferred" {
  return dataMode === "exact_db" && !partial ? "exact" : "inferred";
}

function tokensPerStepMetric(
  analysis: TranscriptAnalysis,
  dataMode: DataMode,
  partial: boolean,
): EfficiencyMetric {
  const totals = buildSessionTotals(analysis);
  if (totals === null || totals.plannerSteps <= 0) {
    return unavailableMetric("tokens/step");
  }

  const value =
    (totals.inputTokens + totals.cacheReadTokens) / totals.plannerSteps;
  return {
    value,
    unit: "tokens/step",
    coverage: null,
    confidence: confidenceOf(dataMode, partial),
  };
}

function cacheShareMetric(
  analysis: TranscriptAnalysis,
  dataMode: DataMode,
  partial: boolean,
): EfficiencyMetric {
  // F-0.7.0.3 makes a zero denominator the *only* reason `cacheShare` is
  // unavailable. `buildSessionTotals` returns `null` without planner steps,
  // but input/cache-read counters can already be positive, so the ratio is
  // read from the accumulators directly.
  const denominator = analysis.sessionInputTokens + analysis.sessionCacheReadTokens;
  if (denominator <= 0) return unavailableMetric("ratio");

  return {
    value: analysis.sessionCacheReadTokens / denominator,
    unit: "ratio",
    coverage: null,
    confidence: confidenceOf(dataMode, partial),
  };
}

function tpsCoverageMetric(
  rows: EfficiencyRows | null,
  schemaChanged: boolean,
): { metric: EfficiencyMetric; tpsP50: number | null } {
  if (rows === null || schemaChanged) {
    return {
      metric: {
        value: null,
        unit: "ratio",
        coverage: { n: 0, total: 0 },
        confidence: "unavailable",
      },
      tpsP50: null,
    };
  }

  const stats = buildLatencyMetrics(rows);
  const total = Math.max(0, Math.floor(stats.counts.pairs));
  const missing = Math.max(0, Math.floor(stats.tpsMissing));
  const n = Math.max(0, Math.min(total, total - missing));

  return {
    metric: {
      // `0 / total` is a meaningful coverage; only `total === 0` is unavailable.
      value: total > 0 ? n / total : null,
      unit: "ratio",
      coverage: { n, total },
      confidence: total > 0 ? "inferred" : "unavailable",
    },
    tpsP50: stats.latency.tps?.p50 ?? null,
  };
}

/** Status of an upper-bound goal (`ok` at the threshold, `warn` within 10%). */
function statusForMax(
  observed: number | null,
  threshold: number,
): EfficiencyGoalResult["status"] {
  if (observed === null) return "unavailable";
  if (observed - threshold <= GOAL_EPSILON) return "ok";
  if (observed <= threshold * 1.1 + GOAL_EPSILON) return "warn";
  return "breach";
}

/** Status of a lower-bound goal (`ok` at the threshold, `warn` within 10%). */
function statusForMin(
  observed: number | null,
  threshold: number,
): EfficiencyGoalResult["status"] {
  if (observed === null) return "unavailable";
  if (threshold - observed <= GOAL_EPSILON) return "ok";
  if (observed >= threshold * 0.9 - GOAL_EPSILON) return "warn";
  return "breach";
}

/**
 * Evaluates the three goals against the metrics.
 *
 * Only goals with a threshold are compared; an unset goal keeps the `unset`
 * status but still reports the observed value so the UI can show it.
 */
export function evaluateGoals(
  metrics: {
    tokensPerStep: EfficiencyMetric;
    cacheShare: EfficiencyMetric;
    tpsCoverage: EfficiencyMetric;
  },
  goals: EfficiencyGoals | null | undefined,
): EfficiencyGoalResult[] {
  const observed = {
    tokensPerStep: metrics.tokensPerStep.value,
    cacheShare: metrics.cacheShare.value,
    tpsCoverage: metrics.tpsCoverage.value,
  };
  const thresholds: Array<{
    id: EfficiencyGoalId;
    threshold: number | null;
    observed: number | null;
    status: (
      observed: number | null,
      threshold: number,
    ) => EfficiencyGoalResult["status"];
  }> = [
    {
      id: "tokens_per_step_max",
      threshold: goals?.tokensPerStepMax ?? null,
      observed: observed.tokensPerStep,
      status: statusForMax,
    },
    {
      id: "cache_share_min",
      threshold: goals?.cacheShareMin ?? null,
      observed: observed.cacheShare,
      status: statusForMin,
    },
    {
      id: "tps_coverage_min",
      threshold: goals?.tpsCoverageMin ?? null,
      observed: observed.tpsCoverage,
      status: statusForMin,
    },
  ];

  return thresholds.map((goal) => {
    if (goal.threshold === null) {
      return {
        id: goal.id,
        threshold: null,
        observed: goal.observed,
        status: "unset" as const,
      };
    }
    return {
      id: goal.id,
      threshold: goal.threshold,
      observed: goal.observed,
      status: goal.status(goal.observed, goal.threshold),
    };
  });
}

/**
 * Turns goal results into one verdict.
 *
 * Rules (F-0.7.0.3):
 * - only set goals count; with no set goals the 50K / 30% / 20% heuristics run;
 * - everything unavailable → `insufficient_data`;
 * - two or more breaches → `mixed`, one breach → that goal's code;
 * - all available goals `ok` → `more_efficient`, otherwise `neutral`.
 */
export function advisorFor(goalResults: readonly EfficiencyGoalResult[]): EfficiencyAdvisor {
  const setGoals = goalResults.filter((goal) => goal.threshold !== null);
  const effective =
    setGoals.length > 0 ? setGoals : evaluateGoalsFromResults(goalResults, HEURISTIC_GOALS);

  const available = effective.filter(
    (goal) => goal.status !== "unavailable" && goal.status !== "unset",
  );
  if (available.length === 0) {
    return { code: "insufficient_data", direction: "neutral", confidence: "inferred" };
  }

  const breaches = available.filter((goal) => goal.status === "breach");
  if (breaches.length >= 2) {
    return { code: "mixed", direction: "less_efficient", confidence: "inferred" };
  }
  if (breaches.length === 1) {
    const breached = breaches[0] as EfficiencyGoalResult;
    return {
      code: GOAL_ADVISOR_CODE[breached.id],
      direction: "less_efficient",
      confidence: "inferred",
    };
  }

  const direction = available.every((goal) => goal.status === "ok")
    ? "more_efficient"
    : "neutral";
  return { code: "within_goals", direction, confidence: "inferred" };
}

/**
 * Re-evaluates the raw observations with heuristic thresholds.
 *
 * `goalResults` already carries `observed`, so the verdict can reuse it
 * without threading the metrics through again.
 */
function evaluateGoalsFromResults(
  goalResults: readonly EfficiencyGoalResult[],
  goals: EfficiencyGoals,
): EfficiencyGoalResult[] {
  const observedOf = (id: EfficiencyGoalId): number | null =>
    goalResults.find((goal) => goal.id === id)?.observed ?? null;

  return [
    {
      id: "tokens_per_step_max",
      threshold: goals.tokensPerStepMax,
      observed: observedOf("tokens_per_step_max"),
      status:
        goals.tokensPerStepMax === null
          ? "unset"
          : statusForMax(observedOf("tokens_per_step_max"), goals.tokensPerStepMax),
    },
    {
      id: "cache_share_min",
      threshold: goals.cacheShareMin,
      observed: observedOf("cache_share_min"),
      status:
        goals.cacheShareMin === null
          ? "unset"
          : statusForMin(observedOf("cache_share_min"), goals.cacheShareMin),
    },
    {
      id: "tps_coverage_min",
      threshold: goals.tpsCoverageMin,
      observed: observedOf("tps_coverage_min"),
      status:
        goals.tpsCoverageMin === null
          ? "unset"
          : statusForMin(observedOf("tps_coverage_min"), goals.tpsCoverageMin),
    },
  ];
}

/** Builds the `kind:"efficiency"` payload. Pure. */
export function buildModelEfficiency(input: ModelEfficiencyInput): ModelEfficiencyPayload {
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  // Mirrors `SessionTotals.partial`: a partial transcript makes the session
  // accumulators a floor, so no metric may claim `exact`.
  const partial = input.analysis.isPartial || input.analysis.sessionTotalsPartial;

  const tokensPerStep = tokensPerStepMetric(input.analysis, input.dataMode, partial);
  const cacheShare = cacheShareMetric(input.analysis, input.dataMode, partial);
  const { metric: tpsCoverage, tpsP50 } = tpsCoverageMetric(
    input.rows,
    input.schemaChanged === true,
  );

  const goals = evaluateGoals({ tokensPerStep, cacheShare, tpsCoverage }, input.goals);
  const advisor = advisorFor(goals);

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "efficiency",
    ...(input.conversationId !== undefined
      ? { conversationId: input.conversationId }
      : {}),
    generatedAt,
    window: "session",
    partial,
    tokensPerStep,
    cacheShare,
    tpsCoverage,
    tpsP50,
    advisor,
    goals,
  };
}
