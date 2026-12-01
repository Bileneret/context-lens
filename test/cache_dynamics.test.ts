/**
 * Unit tests for the v0.6.0 cache timeline (`src/server/cache_dynamics.ts`).
 *
 * Every status is a heuristic level, so the tests pin three things: the exact
 * arithmetic of `hitRate`, the level thresholds, and the honest `null` cases
 * (same-second timestamps, missing denominator).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CACHE_CLIFF_DROP,
  CACHE_DRIFT_DROP,
  CACHE_OK_THRESHOLD,
  buildCacheDynamics,
  cacheStatusOf,
} from "../src/server/cache_dynamics.ts";
import {
  emptyTranscriptAnalysis,
  type PlannerStepInfo,
  type TranscriptAnalysis,
} from "../src/server/transcript.ts";

function step(
  stepIndex: number,
  inputTokens: number,
  cacheReadTokens: number,
  createdAt: string | null = null,
  model: string | null = "gemini-4",
): PlannerStepInfo {
  return {
    stepIndex,
    inputTokens,
    cacheReadTokens,
    outputTokens: 10,
    model,
    createdAt,
  };
}

function analysis(steps: PlannerStepInfo[], extra: Partial<TranscriptAnalysis> = {}): TranscriptAnalysis {
  return { ...emptyTranscriptAnalysis(), activePlannerSteps: steps, ...extra };
}

describe("cacheStatusOf", () => {
  it("uses the documented thresholds", () => {
    assert.equal(cacheStatusOf(CACHE_OK_THRESHOLD), "OK");
    assert.equal(cacheStatusOf(0.79), "WARM");
    assert.equal(cacheStatusOf(0.5), "WARM");
    assert.equal(cacheStatusOf(0.49), "MISS");
    assert.equal(cacheStatusOf(null), null);
  });
});

describe("buildCacheDynamics", () => {
  it("computes hit rate per step with a heuristic status and unconfirmed TTL", () => {
    const payload = buildCacheDynamics({
      analysis: analysis([step(1, 10, 90), step(2, 40, 60), step(3, 80, 20)]),
      conversationId: "conv-1",
      generatedAt: "2026-12-01T00:00:00.000Z",
    });

    assert.deepEqual(
      payload.steps.map((row) => row.hitRate),
      [0.9, 0.6, 0.2],
    );
    assert.deepEqual(
      payload.statuses.map((row) => row.status),
      ["OK", "WARM", "MISS"],
    );
    assert.ok(payload.statuses.every((row) => row.confidence === "heuristic"));
    assert.deepEqual(payload.ttl, { confirmed: false });
    assert.equal(payload.coverage.stepsWithPair, 3);
    assert.equal(payload.conversationId, "conv-1");
  });

  it("labels a large drop as CLIFF and a smaller one as DRIFT", () => {
    const payload = buildCacheDynamics({
      analysis: analysis([
        step(1, 10, 90), // 0.90
        step(2, 80, 20), // 0.20 → drop 0.70
        step(3, 56, 44), // 0.44 → drop 0.24 from 0.20? no, previous is 0.20
      ]),
    });
    // Step 2 drops 0.70 (CLIFF); step 3 rises, so no event.
    assert.deepEqual(payload.events, [{ stepIndex: 2, event: "CLIFF" }]);
    assert.equal(CACHE_CLIFF_DROP, 0.4);

    const drift = buildCacheDynamics({
      analysis: analysis([step(1, 40, 60), step(2, 45, 55)]),
    });
    // 0.60 → 0.55 is only 0.05, below DRIFT.
    assert.equal(drift.events ?? null, null);

    const realDrift = buildCacheDynamics({
      analysis: analysis([step(1, 40, 60), step(2, 56, 44)]),
    });
    // 0.60 → 0.44 is 0.16 ≥ DRIFT and < CLIFF.
    assert.deepEqual(realDrift.events, [{ stepIndex: 2, event: "DRIFT" }]);
    assert.equal(CACHE_DRIFT_DROP, 0.15);
  });

  it("keeps a step without a denominator but gives it no status", () => {
    const payload = buildCacheDynamics({
      analysis: analysis([step(1, 0, 0), step(2, 10, 90)]),
    });
    assert.equal(payload.steps.length, 2);
    assert.equal(payload.steps[0]?.hitRate, null);
    assert.deepEqual(
      payload.statuses.map((row) => row.stepIndex),
      [2],
    );
    assert.equal(payload.coverage.stepsWithPair, 1);
  });

  it("reports a pause only when the clock resolves it", () => {
    const t0 = "2026-12-01T10:00:00.000Z";
    const t60 = "2026-12-01T10:01:00.000Z";
    const payload = buildCacheDynamics({
      analysis: analysis([
        step(1, 10, 90, t0),
        step(2, 10, 90, t0), // same second: unknown
        step(3, 10, 90, t60),
      ]),
    });
    assert.equal(payload.steps[0]?.pauseMs, null);
    assert.equal(payload.steps[1]?.pauseMs, null);
    assert.equal(payload.steps[2]?.pauseMs, 60_000);
  });

  it("flags a model switch and the first post-checkpoint step", () => {
    const payload = buildCacheDynamics({
      analysis: analysis(
        [step(1, 10, 90, null, "gemini-4"), step(2, 10, 90, null, "gemini-5")],
        { postCheckpointStepIndex: 2 },
      ),
    });
    assert.equal(payload.steps[1]?.modelChanged, true);
    assert.equal(payload.steps[1]?.postCheckpoint, true);
    assert.equal(payload.steps[0]?.modelChanged, false);
  });
});
