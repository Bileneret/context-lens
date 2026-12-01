/**
 * Waste findings (F-0.6.0.3): where the active window spends tokens on
 * things the user probably did not intend to keep.
 *
 * Two honest limits:
 *
 * - **No repeat detection.** S1 (paths inside `tool_calls.args`) is not
 *   verified, so a "this call repeated" claim cannot be proven. `S1_VERIFIED`
 *   is `false`, `repeatsAvailable` is `false`, and no repeat finding is ever
 *   emitted.
 * - **No text.** Labels and evidence are constants/counters; no tool argument,
 *   result or message text leaves this module.
 */

import type { WasteFinding, WastePayload } from "../shared/types.ts";
import { SCHEMA_VERSION } from "../shared/types.ts";
import type { TranscriptAnalysis } from "./transcript.ts";
import { LARGE_TOOL_RESULT_TOKENS } from "./transcript.ts";

/** S1 (parsed tool-argument paths) is not verified: repeats stay hidden. */
export const S1_VERIFIED = false;

/** Window, in steps, that a future repeat detector would use. */
export const REPEAT_WINDOW_STEPS = 5;

/** Re-exported for the payload contract. */
export const WASTE_LARGE_TOOL_RESULT_TOKENS = LARGE_TOOL_RESULT_TOKENS;

/** Inputs of {@link buildWaste}. */
export type WasteInput = {
  analysis: TranscriptAnalysis;
  conversationId?: string | null;
  generatedAt?: string;
};

/**
 * Builds the waste findings of the active window.
 *
 * Every finding carries a `confidence`-like proof in `evidence` (a counter or
 * a threshold), and `coverage.mapped` stays `false` until S1 is verified.
 */
export function buildWaste(input: WasteInput): WastePayload {
  const usage = input.analysis.toolUsage ?? [];
  const findings: WasteFinding[] = [];

  const large = input.analysis.largeToolResults;
  if (large !== undefined && large.count > 0) {
    findings.push({
      kind: "large_tool_result",
      label: "Large tool results",
      count: large.count,
      tokens: large.tokens,
      evidence: `threshold:${LARGE_TOOL_RESULT_TOKENS}`,
    });
  }

  let results = 0;
  let resultTokens = 0;
  let calls = 0;
  for (const entry of usage) {
    results += entry.results;
    resultTokens += entry.resultTokens;
    calls += entry.calls;
  }
  if (results > 0) {
    findings.push({
      kind: "tool_output",
      label: "Tool output",
      count: results,
      tokens: resultTokens,
      evidence: `mapped_by_name:${usage.length}`,
    });
  }

  if (input.analysis.mediaCount > 0) {
    findings.push({
      kind: "media",
      label: "Images and media",
      count: input.analysis.mediaCount,
      tokens: input.analysis.mediaTokens,
      evidence: "dimensions_estimated:1",
    });
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "waste",
    findings,
    coverage: {
      calls,
      toolCalls: usage.length,
      // Argument-level mapping is exactly what S1 would provide.
      mapped: S1_VERIFIED,
    },
    repeatsAvailable: false,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    ...(input.conversationId !== undefined
      ? { conversationId: input.conversationId }
      : {}),
  };
}
