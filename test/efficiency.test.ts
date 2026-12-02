/**
 * Model-efficiency advisor (v0.7.0, F-0.7.0.3).
 *
 * The suite pins the contract that the panel relies on:
 * - `tokensPerStep = (input + cacheRead) / plannerSteps`, no output;
 * - `cacheShare = cacheRead / (input + cacheRead)`, `unavailable` at 0/0;
 * - `tpsCoverage = n / total` (a coverage, not tok/s) while the median is
 *   exposed separately as `tpsP50`;
 * - `0 / total` is a valid zero and can breach a minimum goal, while
 *   `total === 0` is `unavailable`;
 * - the verdict rules from the plan, including the 50K / 30% / 20% heuristics;
 * - no money and no network anywhere in the payload.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  advisorFor,
  buildModelEfficiency,
  evaluateGoals,
  GOAL_EPSILON,
  HEURISTIC_CACHE_SHARE_MIN,
  HEURISTIC_TPS_COVERAGE_MIN,
  HEURISTIC_TOKENS_PER_STEP_MAX,
  type ModelEfficiencyInput,
} from "../src/server/diagnostics.ts";
import { classifyToolResult } from "../src/ui/i18n.ts";
import {
  SCHEMA_VERSION,
  type EfficiencyGoals,
  type ModelEfficiencyPayload,
} from "../src/shared/types.ts";
import { emptyTranscriptAnalysis, type TranscriptAnalysis } from "../src/server/transcript.ts";

const GENERATED_AT = new Date(0).toISOString();

/* -------------------------------------------------------------------------- */
/* Wire helpers (same encoding the host writes)                               */
/* -------------------------------------------------------------------------- */

function varint(value: number | bigint): Buffer {
  let remaining = BigInt(value);
  const bytes: number[] = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function tag(field: number, wire: number): Buffer {
  return varint((BigInt(field) << 3n) | BigInt(wire));
}

function fieldVarint(field: number, value: number | bigint): Buffer {
  return Buffer.concat([tag(field, 0), varint(value)]);
}

function fieldBytes(field: number, value: Buffer): Buffer {
  return Buffer.concat([tag(field, 2), varint(value.length), value]);
}

function duration(ms: number): Buffer {
  return Buffer.concat([
    fieldVarint(1, Math.floor(ms / 1000)),
    fieldVarint(2, Math.round((ms % 1000) * 1_000_000)),
  ]);
}

function genBlob(options: { ttftMs?: number; waitMs?: number; output?: number }): Buffer {
  const chat: Buffer[] = [];
  if (options.ttftMs !== undefined) chat.push(fieldBytes(11, duration(options.ttftMs)));
  if (options.waitMs !== undefined) chat.push(fieldBytes(12, duration(options.waitMs)));
  if (options.output !== undefined) chat.push(fieldBytes(4, fieldVarint(3, options.output)));
  return fieldBytes(1, Buffer.concat(chat));
}

function stepBlob(options: { startMs?: number; endMs?: number }): Buffer {
  const parts: Buffer[] = [];
  if (options.startMs !== undefined) parts.push(fieldBytes(7, duration(options.startMs)));
  if (options.endMs !== undefined) parts.push(fieldBytes(8, duration(options.endMs)));
  return Buffer.concat(parts);
}

/** One joinable pair; a `waitMs` below 1 s makes TPS missing. */
function rowsWith(options: {
  pairs: number;
  validTps: number;
}): { genMetadata: Buffer[]; stepMetadata: Buffer[]; toolMetadata: Buffer[] } {
  const genMetadata: Buffer[] = [];
  const stepMetadata: Buffer[] = [];
  for (let index = 0; index < options.pairs; index += 1) {
    const valid = index < options.validTps;
    genMetadata.push(
      genBlob(
        valid
          ? { ttftMs: 100, waitMs: 2000, output: 100 }
          : { ttftMs: 100, waitMs: 500, output: 100 },
      ),
    );
    stepMetadata.push(stepBlob({ startMs: 1000, endMs: 1200 }));
  }
  return { genMetadata, stepMetadata, toolMetadata: [] };
}

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const ALL_NULL: EfficiencyGoals = {
  tokensPerStepMax: null,
  cacheShareMin: null,
  tpsCoverageMin: null,
};

function analysisWith(options: {
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  plannerSteps?: number;
  isPartial?: boolean;
}): TranscriptAnalysis {
  return {
    ...emptyTranscriptAnalysis(),
    sessionInputTokens: options.inputTokens ?? 0,
    sessionCacheReadTokens: options.cacheReadTokens ?? 0,
    sessionOutputTokens: options.outputTokens ?? 0,
    sessionPlannerSteps: options.plannerSteps ?? 0,
    isPartial: options.isPartial ?? false,
    sessionTotalsPartial: options.isPartial ?? false,
  };
}

function build(overrides: Partial<ModelEfficiencyInput> = {}): ModelEfficiencyPayload {
  return buildModelEfficiency({
    rows: null,
    analysis: analysisWith({ inputTokens: 1000, cacheReadTokens: 500, plannerSteps: 3 }),
    dataMode: "transcript_fallback",
    goals: ALL_NULL,
    conversationId: "chat-1",
    generatedAt: GENERATED_AT,
    ...overrides,
  });
}

/* -------------------------------------------------------------------------- */
/* Formulas                                                                   */
/* -------------------------------------------------------------------------- */

describe("tokens per planner step", () => {
  it("divides input + cacheRead by planner steps (output excluded)", () => {
    const payload = build({
      analysis: analysisWith({
        inputTokens: 1000,
        cacheReadTokens: 500,
        outputTokens: 9_000,
        plannerSteps: 3,
      }),
    });
    assert.equal(payload.tokensPerStep.value, 500);
    assert.equal(payload.tokensPerStep.unit, "tokens/step");
    assert.equal(payload.tokensPerStep.coverage, null);
    assert.equal(payload.tokensPerStep.confidence, "inferred");
  });

  it("is exact only for a complete exact_db session", () => {
    const exact = build({ dataMode: "exact_db" });
    assert.equal(exact.tokensPerStep.confidence, "exact");
    assert.equal(exact.cacheShare.confidence, "exact");

    const partial = build({ dataMode: "exact_db", analysis: analysisWith({
      inputTokens: 1000,
      cacheReadTokens: 500,
      plannerSteps: 3,
      isPartial: true,
    }) });
    assert.equal(partial.partial, true);
    assert.equal(partial.tokensPerStep.confidence, "inferred");
    assert.equal(partial.cacheShare.confidence, "inferred");
  });

  it("is unavailable without session totals or planner steps", () => {
    const payload = build({
      analysis: analysisWith({ inputTokens: 1000, cacheReadTokens: 500, plannerSteps: 0 }),
    });
    assert.equal(payload.tokensPerStep.value, null);
    assert.equal(payload.tokensPerStep.confidence, "unavailable");
    // The cache-share denominator is positive, so only the ratio's own zero
    // denominator may make it unavailable (F-0.7.0.3).
    assert.equal(payload.cacheShare.value, 500 / 1500);
    assert.equal(payload.cacheShare.confidence, "inferred");
  });
});

describe("cache share", () => {
  it("is cacheRead / (input + cacheRead)", () => {
    const payload = build();
    assert.equal(payload.cacheShare.value, 500 / 1500);
    assert.equal(payload.cacheShare.unit, "ratio");
    assert.equal(payload.cacheShare.coverage, null);
  });

  it("is unavailable when the denominator is zero", () => {
    const payload = build({
      analysis: analysisWith({ inputTokens: 0, cacheReadTokens: 0, plannerSteps: 2 }),
    });
    assert.equal(payload.tokensPerStep.value, 0);
    assert.equal(payload.cacheShare.value, null);
    assert.equal(payload.cacheShare.confidence, "unavailable");
  });
});

describe("TPS coverage", () => {
  it("reports n / total and keeps the median separate as tpsP50", () => {
    const payload = build({ rows: rowsWith({ pairs: 2, validTps: 2 }) });
    assert.equal(payload.tpsCoverage.value, 1);
    assert.deepEqual(payload.tpsCoverage.coverage, { n: 2, total: 2 });
    assert.equal(payload.tpsCoverage.unit, "ratio");
    assert.equal(payload.tpsCoverage.confidence, "inferred");
    // output 100 over 2 s = 50 tok/s, both pairs.
    assert.equal(payload.tpsP50, 50);
  });

  it("keeps 0 / total as a valid zero that can breach a minimum goal", () => {
    const payload = build({
      rows: rowsWith({ pairs: 1, validTps: 0 }),
      goals: { ...ALL_NULL, tpsCoverageMin: 0.2 },
    });
    assert.equal(payload.tpsCoverage.value, 0);
    assert.deepEqual(payload.tpsCoverage.coverage, { n: 0, total: 1 });
    assert.equal(payload.tpsCoverage.confidence, "inferred");
    assert.equal(payload.tpsP50, null);

    const goal = payload.goals.find((entry) => entry.id === "tps_coverage_min");
    assert.equal(goal?.status, "breach");
    assert.equal(payload.advisor.code, "tps_coverage_low");
    assert.equal(payload.advisor.direction, "less_efficient");
  });

  it("is unavailable only when total is zero", () => {
    const empty = build({ rows: rowsWith({ pairs: 0, validTps: 0 }) });
    assert.equal(empty.tpsCoverage.value, null);
    assert.deepEqual(empty.tpsCoverage.coverage, { n: 0, total: 0 });
    assert.equal(empty.tpsCoverage.confidence, "unavailable");
    assert.equal(empty.tpsP50, null);

    const noRows = build({ rows: null });
    assert.equal(noRows.tpsCoverage.value, null);
    assert.equal(noRows.tpsCoverage.confidence, "unavailable");
    assert.equal(noRows.tpsP50, null);
  });

  it("withholds TPS when the schema changed", () => {
    const payload = build({ rows: rowsWith({ pairs: 2, validTps: 2 }), schemaChanged: true });
    assert.equal(payload.tpsCoverage.value, null);
    assert.equal(payload.tpsCoverage.confidence, "unavailable");
    assert.equal(payload.tpsP50, null);
  });
});

/* -------------------------------------------------------------------------- */
/* Goals and verdict                                                          */
/* -------------------------------------------------------------------------- */

describe("evaluateGoals", () => {
  it("uses ok at the threshold and warn within 10%", () => {
    const metrics = {
      tokensPerStep: { value: 100, unit: "tokens/step" as const, coverage: null, confidence: "inferred" as const },
      cacheShare: { value: 0.3, unit: "ratio" as const, coverage: null, confidence: "inferred" as const },
      tpsCoverage: { value: 0.2, unit: "ratio" as const, coverage: { n: 1, total: 5 }, confidence: "inferred" as const },
    };

    const atThreshold = evaluateGoals(metrics, {
      tokensPerStepMax: 100 + GOAL_EPSILON / 2,
      cacheShareMin: 0.3,
      tpsCoverageMin: 0.2,
    });
    assert.deepEqual(atThreshold.map((goal) => goal.status), ["ok", "ok", "ok"]);

    const warn = evaluateGoals(
      {
        ...metrics,
        tokensPerStep: { ...metrics.tokensPerStep, value: 105 },
        cacheShare: { ...metrics.cacheShare, value: 0.28 },
        tpsCoverage: { ...metrics.tpsCoverage, value: 0.19 },
      },
      { tokensPerStepMax: 100, cacheShareMin: 0.3, tpsCoverageMin: 0.2 },
    );
    assert.deepEqual(warn.map((goal) => goal.status), ["warn", "warn", "warn"]);

    const breach = evaluateGoals(
      {
        ...metrics,
        cacheShare: { ...metrics.cacheShare, value: 0.1 },
      },
      { tokensPerStepMax: null, cacheShareMin: 0.3, tpsCoverageMin: null },
    );
    assert.deepEqual(breach.map((goal) => goal.status), ["unset", "breach", "unset"]);
  });
});

describe("advisor verdict", () => {
  it("returns insufficient_data when every set goal is unavailable", () => {
    const payload = build({
      rows: null,
      analysis: analysisWith({ plannerSteps: 0 }),
      goals: {
        tokensPerStepMax: 50_000,
        cacheShareMin: 0.3,
        tpsCoverageMin: 0.2,
      },
    });
    assert.equal(payload.advisor.code, "insufficient_data");
    assert.equal(payload.advisor.direction, "neutral");
  });

  it("returns mixed for two or more breaches", () => {
    const payload = build({
      analysis: analysisWith({ inputTokens: 900, cacheReadTokens: 100, plannerSteps: 1 }),
      goals: { tokensPerStepMax: 100, cacheShareMin: 0.3, tpsCoverageMin: null },
    });
    assert.equal(payload.advisor.code, "mixed");
    assert.equal(payload.advisor.direction, "less_efficient");
  });

  it("returns the single breached goal's code", () => {
    const payload = build({
      analysis: analysisWith({ inputTokens: 900, cacheReadTokens: 100, plannerSteps: 1 }),
      goals: { tokensPerStepMax: 100, cacheShareMin: null, tpsCoverageMin: null },
    });
    assert.equal(payload.advisor.code, "tokens_per_step_high");
  });

  it("returns more_efficient when every set goal is ok", () => {
    const payload = build({
      analysis: analysisWith({ inputTokens: 100, cacheReadTokens: 900, plannerSteps: 2 }),
      rows: rowsWith({ pairs: 2, validTps: 2 }),
      goals: { tokensPerStepMax: 10_000, cacheShareMin: 0.3, tpsCoverageMin: 0.2 },
    });
    assert.equal(payload.advisor.code, "within_goals");
    assert.equal(payload.advisor.direction, "more_efficient");
  });

  it("runs the 50K / 30% / 20% heuristics when no goal is set", () => {
    const payload = build({
      analysis: analysisWith({
        inputTokens: HEURISTIC_TOKENS_PER_STEP_MAX / 2,
        cacheReadTokens: HEURISTIC_TOKENS_PER_STEP_MAX / 2,
        plannerSteps: 1,
      }),
      rows: rowsWith({ pairs: 5, validTps: 5 }),
      goals: ALL_NULL,
    });
    assert.ok(payload.cacheShare.value !== null);
    assert.ok((payload.cacheShare.value as number) >= HEURISTIC_CACHE_SHARE_MIN);
    assert.ok((payload.tpsCoverage.value as number) >= HEURISTIC_TPS_COVERAGE_MIN);
    assert.equal(payload.advisor.code, "within_goals");
    assert.equal(payload.advisor.direction, "more_efficient");
    // The payload still reports the user's goals as unset.
    assert.deepEqual(payload.goals.map((goal) => goal.status), ["unset", "unset", "unset"]);
  });

  it("returns insufficient_data with no goals and no valid metric", () => {
    const payload = build({
      rows: null,
      analysis: analysisWith({ plannerSteps: 0 }),
      goals: ALL_NULL,
    });
    assert.equal(payload.advisor.code, "insufficient_data");
  });

  it("advisorFor accepts hand-built results", () => {
    const advisor = advisorFor([
      { id: "tokens_per_step_max", threshold: 1, observed: 2, status: "breach" },
      { id: "cache_share_min", threshold: null, observed: 0.5, status: "unset" },
      { id: "tps_coverage_min", threshold: null, observed: null, status: "unset" },
    ]);
    assert.equal(advisor.code, "tokens_per_step_high");
    assert.equal(advisor.confidence, "inferred");
  });
});

/* -------------------------------------------------------------------------- */
/* Payload shape and safety                                                   */
/* -------------------------------------------------------------------------- */

describe("payload", () => {
  it("carries the session window and generatedAt", () => {
    const payload = build();
    assert.equal(payload.schemaVersion, SCHEMA_VERSION);
    assert.equal(payload.kind, "efficiency");
    assert.equal(payload.window, "session");
    assert.equal(payload.generatedAt, GENERATED_AT);
    assert.equal(payload.conversationId, "chat-1");
  });

  it("is classified as efficiency and rejected on a schema mismatch", () => {
    const payload = build();
    assert.equal(classifyToolResult(payload).kind, "efficiency");
    assert.equal(
      classifyToolResult({ ...payload, schemaVersion: 99 }).kind,
      "unknown",
    );
    const { goals: omittedGoals, ...withoutGoals } = payload;
    assert.ok(omittedGoals.length > 0);
    assert.equal(classifyToolResult(withoutGoals).kind, "unknown");
  });

  it("contains no money key and no dollar amount", () => {
    const serialized = JSON.stringify(build({ rows: rowsWith({ pairs: 2, validTps: 2 }) }));
    const parsed = JSON.parse(serialized) as unknown;
    const forbidden = new Set(["price", "costusd", "usd", "currency"]);
    const walk = (value: unknown, at: string): void => {
      if (typeof value === "string") {
        assert.doesNotMatch(value, /\$\s*\d/, `money string at ${at}`);
        return;
      }
      if (Array.isArray(value)) {
        value.forEach((item, index) => walk(item, `${at}[${index}]`));
        return;
      }
      if (typeof value !== "object" || value === null) return;
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        assert.equal(forbidden.has(key.toLowerCase()), false, `money key "${key}" at ${at}`);
        walk(child, `${at}.${key}`);
      }
    };
    walk(parsed, "payload");
  });
});
