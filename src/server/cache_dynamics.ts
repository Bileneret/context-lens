/**
 * Cache dynamics (F-0.6.0.3): the cache hit rate step by step.
 *
 * The exact part is the arithmetic: `cache_read / (input + cache_read)` per
 * step. Everything about *why* a step is OK/WARM/MISS is a heuristic, because
 * S2 (the provider TTL) is not confirmed, so each status carries
 * `confidence: "heuristic"` and the payload carries `ttl.confirmed: false`.
 *
 * Levels: OK ≥ 0.80, WARM 0.50–<0.80, MISS < 0.50. A drop of at least 0.40
 * points is a CLIFF, at least 0.15 a DRIFT; the level is reported either way.
 */

import type {
  CacheDynamicsPayload,
  CacheDynamicsStep,
  CacheStepStatus,
} from "../shared/types.ts";
import { SCHEMA_VERSION } from "../shared/types.ts";
import type { PlannerStepInfo, TranscriptAnalysis } from "./transcript.ts";
import { totalTokensOf } from "./analyzers/shared.ts";

/** Hit rate at or above this level is `OK`. */
export const CACHE_OK_THRESHOLD = 0.8;
/** Hit rate at or above this level (and below OK) is `WARM`. */
export const CACHE_WARM_THRESHOLD = 0.5;
/** A drop of this many points is a cliff. */
export const CACHE_CLIFF_DROP = 0.4;
/** A smaller drop of at least this many points is drift. */
export const CACHE_DRIFT_DROP = 0.15;

/** Inputs of {@link buildCacheDynamics}. */
export type CacheDynamicsInput = {
  analysis: TranscriptAnalysis;
  conversationId?: string | null;
  generatedAt?: string;
};

/** Event attached to a step whose hit rate fell. */
export type CacheDynamicsEvent = "CLIFF" | "DRIFT";

/** Level of one hit rate. */
export function cacheStatusOf(hitRate: number | null): CacheStepStatus | null {
  if (hitRate === null || !Number.isFinite(hitRate)) return null;
  if (hitRate >= CACHE_OK_THRESHOLD) return "OK";
  if (hitRate >= CACHE_WARM_THRESHOLD) return "WARM";
  return "MISS";
}

/** Gap to the previous step; `null` when the clock cannot resolve it. */
function pauseBetween(previous: PlannerStepInfo, current: PlannerStepInfo): number | null {
  if (previous.createdAt === null || current.createdAt === null) return null;
  const previousMs = Date.parse(previous.createdAt);
  const currentMs = Date.parse(current.createdAt);
  if (!Number.isFinite(previousMs) || !Number.isFinite(currentMs)) return null;
  const delta = currentMs - previousMs;
  // The log stamps whole seconds: a zero gap is "same second", not "0 ms".
  if (delta <= 0) return null;
  return delta;
}

/**
 * Builds the per-step cache timeline and its heuristic statuses.
 *
 * A step without a usable denominator (first step after compaction with no
 * cache read) still appears in `steps` with `hitRate: null`, but never receives
 * a status — "unknown" is not an invented MISS.
 */
export function buildCacheDynamics(input: CacheDynamicsInput): CacheDynamicsPayload {
  const steps = input.analysis.activePlannerSteps;
  const rows: CacheDynamicsStep[] = [];
  const statuses: CacheDynamicsPayload["statuses"] = [];
  const events: Array<{ stepIndex: number; event: CacheDynamicsEvent }> = [];

  let stepsWithPair = 0;
  let previousRate: number | null = null;

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index] as PlannerStepInfo;
    const total = totalTokensOf(step);
    const hitRate = total > 0 ? step.cacheReadTokens / total : null;
    if (hitRate !== null) stepsWithPair += 1;

    const previous = index > 0 ? (steps[index - 1] as PlannerStepInfo) : null;
    const modelChanged =
      previous !== null &&
      previous.model !== null &&
      step.model !== null &&
      previous.model !== step.model;

    rows.push({
      stepIndex: step.stepIndex,
      cacheReadTokens: step.cacheReadTokens,
      inputTokens: step.inputTokens,
      outputTokens: step.outputTokens,
      hitRate,
      pauseMs: previous === null ? null : pauseBetween(previous, step),
      modelChanged,
      postCheckpoint:
        input.analysis.postCheckpointStepIndex !== null &&
        step.stepIndex === input.analysis.postCheckpointStepIndex,
    });

    const status = cacheStatusOf(hitRate);
    if (status !== null) {
      statuses.push({ stepIndex: step.stepIndex, status, confidence: "heuristic" });

      if (previousRate !== null && hitRate !== null) {
        const drop = previousRate - hitRate;
        if (drop >= CACHE_CLIFF_DROP - 1e-9) {
          events.push({ stepIndex: step.stepIndex, event: "CLIFF" });
        } else if (drop >= CACHE_DRIFT_DROP - 1e-9) {
          events.push({ stepIndex: step.stepIndex, event: "DRIFT" });
        }
      }
    }
    previousRate = hitRate ?? previousRate;
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "cache_dynamics",
    steps: rows,
    statuses,
    ...(events.length > 0 ? { events } : {}),
    coverage: { stepsWithPair },
    // S2 is not closed: the TTL is a documented heuristic, not a measured fact.
    ttl: { confirmed: false },
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    ...(input.conversationId !== undefined
      ? { conversationId: input.conversationId }
      : {}),
  };
}
