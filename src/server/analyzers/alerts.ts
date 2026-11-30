/**
 * Threshold alerts for the current snapshot.
 *
 * Moved out of `diagnostics.ts` unchanged (F-0.5.0.9).
 */

import type {
  ContextAlert,
  ContextTallyStatus,
  StepDelta,
  TallySettings,
} from "../../shared/types.ts";
import { sanitizeTitle } from "../../shared/redact.ts";
import { normalizeAlerts } from "../storage.ts";
import type { PlannerStepInfo, TranscriptAnalysis } from "../transcript.ts";
import { totalTokensOf } from "./shared.ts";

/** Prompt size at which a session enters the 200K long-context tier. */
export const TIER_200K_TOKENS = 200_000;

/**
 * Consecutive low-cache steps required before `broken_cache` fires.
 *
 * A single cold step right after a checkpoint is expected, so one bad step is
 * never reported as a broken cache.
 */
export const BROKEN_CACHE_MIN_STREAK = 2;

/** Statuses that carry no usable measurement, so no alert can be honest. */
const ALERT_SILENT_STATUSES: ReadonlySet<ContextTallyStatus> = new Set([
  "empty",
  "post_compaction",
  "no_tokens",
]);

/** Inputs of {@link buildContextAlerts}. */
export type ContextAlertsInput = {
  status: ContextTallyStatus;
  totalPromptTokens: number | null;
  effectiveLimitTokens: number | null;
  usedFraction: number | null;
  delta: StepDelta | null;
  analysis: TranscriptAnalysis;
  settings: TallySettings;
};

/**
 * Length of the trailing run of low-cache steps, plus the hit rate (0..1) of
 * the newest step in that run.
 *
 * The walk goes from the tail backwards and stops at the first healthy step or
 * at a step without prompt tokens. A zero-token step is not counted and also
 * terminates the run: it carries no rate evidence either way.
 */
function brokenCacheStreak(
  steps: readonly PlannerStepInfo[],
  thresholdPercent: number,
): { streak: number; latestRate: number } {
  let streak = 0;
  let latestRate = 0;

  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (step === undefined) break;

    const total = totalTokensOf(step);
    if (total <= 0) break;

    const rate = step.cacheReadTokens / total;
    if (rate * 100 + 1e-9 >= thresholdPercent) break;

    // The first counted step is the newest one, so its rate is the headline.
    if (streak === 0) latestRate = rate;
    streak += 1;
  }

  return { streak, latestRate };
}

/**
 * Active threshold alerts for the current snapshot, in a fixed priority order.
 *
 * Every value is a number taken from the payload or the transcript analysis;
 * no text, path or message content is ever attached. `settings.alerts` is
 * normalized first, so a settings file written before v0.3.0 still yields the
 * documented defaults instead of "everything disabled".
 */
export function buildContextAlerts(input: ContextAlertsInput): ContextAlert[] {
  const alerts = normalizeAlerts(input.settings.alerts);
  if (!alerts.enabled) return [];
  if (ALERT_SILENT_STATUSES.has(input.status)) return [];

  const result: ContextAlert[] = [];
  const { usedFraction, effectiveLimitTokens, totalPromptTokens, delta } = input;

  // a. Compaction is approaching on the effective (not the native) budget.
  if (
    usedFraction !== null &&
    effectiveLimitTokens !== null &&
    usedFraction * 100 + 1e-9 >= alerts.compactionWarnPercent
  ) {
    result.push({
      kind: "compaction_near",
      severity: usedFraction + 1e-9 >= 0.9 ? "danger" : "warn",
      action: "handoff",
      value: Math.round(usedFraction * 100),
      threshold: alerts.compactionWarnPercent,
    });
  }

  // b. The prompt cache has stopped paying off for several steps in a row.
  if (alerts.brokenCacheHitPercent > 0) {
    const { streak, latestRate } = brokenCacheStreak(
      input.analysis.activePlannerSteps,
      alerts.brokenCacheHitPercent,
    );
    if (streak >= BROKEN_CACHE_MIN_STREAK) {
      result.push({
        kind: "broken_cache",
        severity: "danger",
        action: "cache_diag",
        value: Math.round(latestRate * 100),
        threshold: alerts.brokenCacheHitPercent,
        streakCount: streak,
      });
    }
  }

  // c. The request crossed into the 200K long-context tier.
  if (
    alerts.tier200kWarn &&
    totalPromptTokens !== null &&
    totalPromptTokens >= TIER_200K_TOKENS
  ) {
    result.push({
      kind: "tier_200k",
      severity: "warn",
      action: "handoff",
      value: Math.round(totalPromptTokens),
      threshold: TIER_200K_TOKENS,
    });
  }

  // d. The newest step grew by at least the configured amount.
  if (
    alerts.heavyStepTokens > 0 &&
    delta !== null &&
    delta.tokens >= alerts.heavyStepTokens
  ) {
    result.push({
      kind: "heavy_step",
      severity: "info",
      action: "inspect_messages",
      value: Math.round(delta.tokens),
      threshold: alerts.heavyStepTokens,
      detail: delta.driverLabel
        ? sanitizeTitle(delta.driverLabel, 60) || undefined
        : undefined,
    });
  }

  return result;
}
