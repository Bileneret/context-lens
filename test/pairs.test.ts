import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { countOrdinalPairs, pairOrdinal } from "../src/server/pairs.ts";

describe("countOrdinalPairs", () => {
  it("reports the 13/6 surplus from the corpus fixture", () => {
    assert.deepEqual(countOrdinalPairs(13, 6), {
      genCount: 13,
      stepCount: 6,
      pairs: 6,
      genUnpaired: 7,
      stepUnpaired: 0,
    });
  });

  it("is symmetric for fewer generations than steps", () => {
    assert.deepEqual(countOrdinalPairs(6, 13), {
      genCount: 6,
      stepCount: 13,
      pairs: 6,
      genUnpaired: 0,
      stepUnpaired: 7,
    });
  });

  it("normalizes invalid counts instead of producing negatives", () => {
    assert.deepEqual(countOrdinalPairs(-3, Number.NaN), {
      genCount: 0,
      stepCount: 0,
      pairs: 0,
      genUnpaired: 0,
      stepUnpaired: 0,
    });
    assert.deepEqual(countOrdinalPairs(2.9, 4.1).pairs, 2);
  });
});

describe("pairOrdinal", () => {
  it("pairs by position and keeps the leftovers unpaired", () => {
    const generations = Array.from({ length: 13 }, (_, index) => `gen-${index}`);
    const steps = Array.from({ length: 6 }, (_, index) => `step-${index}`);

    const { pairs, counts } = pairOrdinal(generations, steps);
    assert.equal(pairs.length, 6);
    assert.deepEqual(pairs[0], { gen: "gen-0", step: "step-0" });
    assert.deepEqual(pairs[5], { gen: "gen-5", step: "step-5" });
    assert.deepEqual(counts, {
      genCount: 13,
      stepCount: 6,
      pairs: 6,
      genUnpaired: 7,
      stepUnpaired: 0,
    });
  });

  it("returns no pairs for an empty side", () => {
    assert.deepEqual(pairOrdinal([], ["a", "b"]).pairs, []);
    assert.deepEqual(pairOrdinal(["a"], []).pairs, []);
  });

  it("does not mutate the inputs", () => {
    const generations = ["a", "b"];
    const steps = ["x"];
    pairOrdinal(generations, steps);
    assert.deepEqual(generations, ["a", "b"]);
    assert.deepEqual(steps, ["x"]);
  });
});
