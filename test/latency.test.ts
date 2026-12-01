import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildLatencyMetrics,
  countLatencyPairs,
  outputTokensOf,
  timeFieldMs,
} from "../src/server/latency.ts";
import { decodeWireFields } from "../src/server/db_reader.ts";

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

/** Duration message: `seconds` + `nanos`. */
function duration(ms: number): Buffer {
  return Buffer.concat([
    fieldVarint(1, Math.floor(ms / 1000)),
    fieldVarint(2, Math.round((ms % 1000) * 1_000_000)),
  ]);
}

function genBlob(options: {
  ttftMs?: number;
  waitMs?: number;
  output?: number;
}): Buffer {
  const chat: Buffer[] = [];
  if (options.ttftMs !== undefined) chat.push(fieldBytes(11, duration(options.ttftMs)));
  if (options.waitMs !== undefined) chat.push(fieldBytes(12, duration(options.waitMs)));
  if (options.output !== undefined) {
    chat.push(fieldBytes(4, fieldVarint(3, options.output)));
  }
  return fieldBytes(1, Buffer.concat(chat));
}

function stepBlob(options: { startMs?: number; endMs?: number; startTicks?: number }): Buffer {
  const parts: Buffer[] = [];
  if (options.startTicks !== undefined) {
    parts.push(fieldVarint(7, options.startTicks));
  } else if (options.startMs !== undefined) {
    parts.push(fieldBytes(7, duration(options.startMs)));
  }
  if (options.endMs !== undefined) parts.push(fieldBytes(8, duration(options.endMs)));
  return Buffer.concat(parts);
}

describe("timeFieldMs", () => {
  it("decodes a Duration message", () => {
    const fields = decodeWireFields(fieldBytes(11, duration(2253)));
    assert.equal(timeFieldMs(fields[0]), 2253);
  });

  it("decodes a 100-ns Tick varint", () => {
    const fields = decodeWireFields(fieldVarint(7, 10_000_000));
    assert.equal(timeFieldMs(fields[0]), 1000);
  });

  it("returns null for a missing or empty field", () => {
    assert.equal(timeFieldMs(undefined), null);
    const fields = decodeWireFields(fieldBytes(7, Buffer.alloc(0)));
    assert.equal(timeFieldMs(fields[0]), null);
  });
});

describe("buildLatencyMetrics", () => {
  it("computes TTFT, model wait, tool time and TPS from ordinal pairs", () => {
    const stats = buildLatencyMetrics({
      genMetadata: [
        genBlob({ ttftMs: 1000, waitMs: 2000, output: 100 }),
        genBlob({ ttftMs: 3000, waitMs: 4000, output: 200 }),
      ],
      stepMetadata: [
        stepBlob({ startMs: 10_000, endMs: 10_500 }),
        stepBlob({ startMs: 20_000, endMs: 20_900 }),
      ],
      toolMetadata: [
        stepBlob({ startMs: 10_000, endMs: 10_500 }),
        stepBlob({ startMs: 20_000, endMs: 20_900 }),
      ],
    });

    assert.equal(stats.counts.pairs, 2);
    assert.equal(stats.latency.ttft?.p50, 2000);
    assert.equal(stats.latency.ttft?.n, 2);
    assert.equal(stats.latency.ttft?.total, 2);
    assert.equal(stats.latency.ttft?.unit, "ms");
    // f11 + f12: 3000 and 7000.
    assert.equal(stats.latency.modelWait?.p50, 5000);
    assert.equal(stats.latency.tool?.p50, 700);
    assert.equal(stats.latency.tool?.basis, "inferred");
    assert.equal(stats.latency.tool?.total, 2);
    // TPS = output / (f12 in seconds): 100/2 = 50 and 200/4 = 50.
    assert.equal(stats.latency.tps?.p50, 50);
    assert.equal(stats.latency.tps?.unit, "tok/s");
    assert.equal(stats.ttftMissing, 0);
    assert.equal(stats.toolMissing, 0);
  });

  it("withholds TPS when f12 is below the 1 s floor", () => {
    const stats = buildLatencyMetrics({
      genMetadata: [genBlob({ ttftMs: 100, waitMs: 500, output: 90 })],
      stepMetadata: [stepBlob({ startMs: 0, endMs: 10 })],
      toolMetadata: [],
    });
    assert.equal(stats.latency.tps, null);
    assert.equal(stats.tpsMissing, 1);
    // TTFT and model wait are still valid.
    assert.equal(stats.latency.ttft?.p50, 100);
    assert.equal(stats.latency.modelWait?.p50, 600);
  });

  it("never emits a negative tool duration", () => {
    const stats = buildLatencyMetrics({
      genMetadata: [genBlob({ ttftMs: 100 })],
      stepMetadata: [],
      toolMetadata: [stepBlob({ startMs: 5000, endMs: 1000 })],
    });
    assert.equal(stats.latency.tool?.n, 0);
    assert.equal(stats.latency.tool?.p50, null);
    assert.equal(stats.toolMissing, 1);
  });

  it("counts unpaired generations and steps separately", () => {
    const generations = Array.from({ length: 13 }, () => genBlob({ ttftMs: 10 }));
    const steps = Array.from({ length: 6 }, () => stepBlob({ startMs: 0, endMs: 10 }));
    const stats = buildLatencyMetrics({ genMetadata: generations, stepMetadata: steps, toolMetadata: [] });

    assert.deepEqual(stats.counts, {
      genCount: 13,
      stepCount: 6,
      pairs: 6,
      genUnpaired: 7,
      stepUnpaired: 0,
    });
    assert.equal(stats.latency.ttft?.n, 6);
    assert.equal(stats.latency.ttft?.total, 6);
  });

  it("handles a tick-based start and an empty pair set", () => {
    const stats = buildLatencyMetrics({
      genMetadata: [genBlob({ ttftMs: 50 })],
      stepMetadata: [],
      toolMetadata: [stepBlob({ startTicks: 1_000_000, endMs: 200 })],
    });
    // 1_000_000 ticks = 100 ms; 200 − 100 = 100 ms.
    assert.equal(stats.latency.tool?.p50, 100);

    const empty = buildLatencyMetrics({ genMetadata: [], stepMetadata: [], toolMetadata: [] });
    assert.equal(empty.counts.pairs, 0);
    assert.equal(empty.latency.ttft?.p50, null);
    assert.equal(empty.latency.tps, null);
  });
});

describe("outputTokensOf / countLatencyPairs", () => {
  it("reads the output counter from the paired generation", () => {
    assert.equal(outputTokensOf(genBlob({ output: 321 })), 321);
    assert.equal(outputTokensOf(genBlob({ ttftMs: 10 })), null);
  });

  it("counts pairs without decoding them", () => {
    assert.equal(countLatencyPairs({ genMetadata: [Buffer.alloc(1)], stepMetadata: [], toolMetadata: [] }).genUnpaired, 1);
  });
});
