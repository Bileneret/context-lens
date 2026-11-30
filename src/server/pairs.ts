/**
 * Ordinal pairing of `gen_metadata` rows with `steps.step_type = 15` rows.
 *
 * The corpus does not guarantee an `idx` column that is safe to join on, so the
 * pair is defined by insertion order: the *n*-th generation belongs to the
 * *n*-th generation-step. A database with more of one than the other is not an
 * error — the counts are reported separately so the panel can show `n` and
 * coverage instead of silently pairing the wrong rows (F-0.5.0.3).
 */

/** Counts produced by {@link countOrdinalPairs}. */
export type OrdinalPairCounts = {
  genCount: number;
  stepCount: number;
  /** `min(genCount, stepCount)` — the rows that can be paired. */
  pairs: number;
  /** Generations without a generation-step (`max(0, gen - step)`). */
  genUnpaired: number;
  /** Generation-steps without a generation (`max(0, step - gen)`). */
  stepUnpaired: number;
};

function nonNegativeInteger(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

/** Pure counter; exported so tests and diagnostics never re-derive it. */
export function countOrdinalPairs(
  genCount: number,
  stepCount: number,
): OrdinalPairCounts {
  const gen = nonNegativeInteger(genCount);
  const step = nonNegativeInteger(stepCount);
  return {
    genCount: gen,
    stepCount: step,
    pairs: Math.min(gen, step),
    genUnpaired: Math.max(0, gen - step),
    stepUnpaired: Math.max(0, step - gen),
  };
}

/**
 * Zips two row lists positionally and reports the leftover counts.
 *
 * The shorter list decides the pair count; leftovers are never attached to a
 * guessed partner. Both arrays are treated as ordered oldest-first.
 */
export function pairOrdinal<G, S>(
  generations: readonly G[],
  steps: readonly S[],
): { pairs: Array<{ gen: G; step: S }>; counts: OrdinalPairCounts } {
  const counts = countOrdinalPairs(generations.length, steps.length);
  const pairs: Array<{ gen: G; step: S }> = [];
  for (let index = 0; index < counts.pairs; index += 1) {
    pairs.push({ gen: generations[index], step: steps[index] });
  }
  return { pairs, counts };
}
