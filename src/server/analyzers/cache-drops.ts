/**
 * Prompt-cache drop detection.
 *
 * Moved out of `diagnostics.ts` unchanged (F-0.5.0.9). The scan covers every
 * active step, unlike the burn-rate series which is windowed.
 */

import type {
  CacheDiagnosticsPayload,
  CacheDropEvent,
  CacheDropReason,
} from "../../shared/types.ts";
import { SCHEMA_VERSION } from "../../shared/types.ts";
import { sanitizeTitle } from "../../shared/redact.ts";
import type { ConfigScanResult } from "../config_reader.ts";
import type { PlannerStepInfo, TranscriptAnalysis } from "../transcript.ts";
import { BURN_RATE_SERIES_LIMIT } from "./burn-rate.ts";
import { totalTokensOf } from "./shared.ts";

/** Drop in hit rate (0.15 = 15 points) that counts as a real anomaly. */
export const CACHE_DROP_THRESHOLD = 0.15;

/** Pause between two steps that reliably expires the provider cache. */
export const CACHE_TTL_PAUSE_MS = 5 * 60 * 1000;

/** Below this hit rate the first step after a checkpoint is always a drop. */
export const POST_CHECKPOINT_MIN_HIT_RATE = 0.5;

/** Labels are free-form once they come from config, so they are capped. */
const LABEL_MAX_CODE_POINTS = 80;

/** `true` when `step` is the first active planner step after a checkpoint. */
function isPostCheckpointStep(
  analysis: TranscriptAnalysis,
  step: PlannerStepInfo,
): boolean {
  return (
    analysis.postCheckpointStepIndex !== null &&
    step.stepIndex === analysis.postCheckpointStepIndex
  );
}

/** Inputs of {@link buildCacheDiagnostics}. */
export type CacheDiagnosticsInput = {
  analysis: TranscriptAnalysis;
  config: ConfigScanResult;
  generatedAt?: string;
  /** Conversation the drops describe; echoed back for race detection. */
  conversationId?: string | null;
};

/**
 * Recorded prompt-cache drops with the most likely reason for each.
 *
 * Two signatures count as a drop: a loss of at least 15 hit-rate points, and a
 * first step after a `CHECKPOINT` that still hits less than 50%. Reasons are
 * marked `exact` only when the evidence is in the log itself (checkpoint,
 * model switch, TTL pause) and `heuristic` otherwise; `prefix_shift` is the
 * explicit "we do not know" bucket, never a guess dressed up as a fact.
 */
export function buildCacheDiagnostics(
  input: CacheDiagnosticsInput,
): CacheDiagnosticsPayload {
  const { analysis, config } = input;
  const steps = analysis.activePlannerSteps;
  const drops: CacheDropEvent[] = [];

  // Every active step is scanned: unlike the burn-rate series, the drop scan
  // is not windowed to BURN_RATE_SERIES_LIMIT — a longer window would push the
  // first (post-checkpoint) step out of the slice and hide its drop.
  for (let index = 0; index < steps.length; index += 1) {
    const curr = steps[index];
    const currTotal = totalTokensOf(curr);
    if (currTotal <= 0) continue;
    const currRate = curr.cacheReadTokens / currTotal;

    if (index === 0) {
      // The first active step has no previous step to compare against, so
      // only the checkpoint rule applies.
      const postCheckpoint = isPostCheckpointStep(analysis, curr);
      if (postCheckpoint && currRate < POST_CHECKPOINT_MIN_HIT_RATE) {
        drops.push({
          stepIndex: curr.stepIndex,
          fromHitRate: null,
          toHitRate: currRate,
          dropPoints: 0,
          reasons: [{ kind: "checkpoint", confidence: "exact" }],
        });
      }
      continue;
    }

    const prev = steps[index - 1];
    const prevTotal = totalTokensOf(prev);
    if (prevTotal <= 0) continue;
    const prevRate = prev.cacheReadTokens / prevTotal;

    const postCheckpoint = isPostCheckpointStep(analysis, curr);
    const isDrop =
      prevRate - currRate >= CACHE_DROP_THRESHOLD - 1e-9 ||
      (postCheckpoint && currRate < POST_CHECKPOINT_MIN_HIT_RATE);
    if (!isDrop) continue;

    const reasons: CacheDropReason[] = [];

    if (postCheckpoint) {
      reasons.push({ kind: "checkpoint", confidence: "exact" });
    }

    if (prev.model !== null && curr.model !== null && prev.model !== curr.model) {
      reasons.push({
        kind: "model_switch",
        confidence: "exact",
        detail: sanitizeTitle(`${prev.model} -> ${curr.model}`, LABEL_MAX_CODE_POINTS),
      });
    }

    const prevMs = prev.createdAt !== null ? Date.parse(prev.createdAt) : Number.NaN;
    const currMs = curr.createdAt !== null ? Date.parse(curr.createdAt) : Number.NaN;
    const timed = Number.isFinite(prevMs) && Number.isFinite(currMs);

    if (timed && currMs - prevMs >= CACHE_TTL_PAUSE_MS) {
      // S2 is not closed: the 5-minute provider TTL is a documented heuristic,
      // not a measured fact, so the reason must not claim `exact` (F-0.5.0.10).
      reasons.push({
        kind: "ttl_pause",
        confidence: "heuristic",
        detail: `${Math.round((currMs - prevMs) / 60_000)}m`,
      });
    }

    if (
      timed &&
      config.maxConfigMtimeMs > 0 &&
      config.maxConfigMtimeMs > prevMs &&
      config.maxConfigMtimeMs <= currMs
    ) {
      reasons.push({ kind: "config_changed", confidence: "heuristic" });
    }

    if (
      analysis.systemMessageStepIndices.some(
        (stepIndex) => stepIndex > prev.stepIndex && stepIndex < curr.stepIndex,
      )
    ) {
      reasons.push({ kind: "system_message", confidence: "heuristic" });
    }

    if (reasons.length === 0) {
      reasons.push({ kind: "prefix_shift", confidence: "heuristic" });
    }

    drops.push({
      stepIndex: curr.stepIndex,
      fromHitRate: prevRate,
      toHitRate: currRate,
      dropPoints: Math.max(0, Math.round((prevRate - currRate) * 100)),
      reasons,
    });
  }

  const payload: CacheDiagnosticsPayload = {
    schemaVersion: SCHEMA_VERSION,
    kind: "cache",
    activeSteps: steps.length,
    drops,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    ...(input.conversationId !== undefined
      ? { conversationId: input.conversationId }
      : {}),
  };

  // Only worth saying when the burn-rate sparkline actually lost older steps.
  if (steps.length > BURN_RATE_SERIES_LIMIT) {
    payload.burnRateWindowed = true;
  }

  return payload;
}
