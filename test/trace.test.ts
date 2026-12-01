/**
 * Unit tests for the v0.6.0 diagnostic trace (`src/server/trace.ts`).
 *
 * The fixtures are hand-encoded protobuf blobs with the same field numbers the
 * host writes: `gen → chat → f11/f12` (Durations) and `steps → f7/f8`
 * (absolute epoch timestamps). That keeps every assertion about the clock
 * explicit instead of relying on a database.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TRACE_STEP_CAP, buildTrace } from "../src/server/trace.ts";

/* -------------------------------------------------------------------------- */
/* Minimal protobuf encoder                                                   */
/* -------------------------------------------------------------------------- */

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0);
  return Buffer.from(bytes);
}

function varintField(field: number, value: number): Buffer {
  return Buffer.concat([varint((field << 3) | 0), varint(value)]);
}

function bytesField(field: number, payload: Buffer): Buffer {
  return Buffer.concat([varint((field << 3) | 2), varint(payload.length), payload]);
}

/** Absolute epoch-ms encoded as a Duration (`seconds` + `nanos`). */
function duration(ms: number): Buffer {
  return Buffer.concat([
    varintField(1, Math.floor(ms / 1_000)),
    varintField(2, (ms % 1_000) * 1_000_000),
  ]);
}

/** `gen_metadata`: `f1` chat with `f11`/`f12`. */
function gen(ttftMs: number | null, streamMs: number | null): Buffer {
  const chatParts: Buffer[] = [];
  if (ttftMs !== null) chatParts.push(bytesField(11, duration(ttftMs)));
  if (streamMs !== null) chatParts.push(bytesField(12, duration(streamMs)));
  return bytesField(1, Buffer.concat(chatParts));
}

/** `steps.step_type = 15`: `f7 === f8` at the logged instant. */
function turn(atMs: number): Buffer {
  return Buffer.concat([bytesField(7, duration(atMs)), bytesField(8, duration(atMs))]);
}

/** `steps.step_type = 132`: a tool window. */
function tool(startMs: number, endMs: number): Buffer {
  return Buffer.concat([bytesField(7, duration(startMs)), bytesField(8, duration(endMs))]);
}

const T0 = Date.UTC(2026, 10, 1, 12, 0, 0);

describe("buildTrace", () => {
  it("keeps model wait and tool time separate", () => {
    const payload = buildTrace({
      rows: {
        genMetadata: [gen(500, 1_500)],
        stepMetadata: [turn(T0)],
        toolMetadata: [tool(T0, T0 + 200)],
      },
      conversationId: "conv-1",
      generatedAt: "2026-12-01T00:00:00.000Z",
    });

    assert.equal(payload.kind, "trace");
    assert.equal(payload.steps.length, 1);
    const step = payload.steps[0];
    assert.equal(step?.ttftMs, 500);
    assert.equal(step?.streamMs, 1_500);
    assert.equal(step?.modelWaitMs, 2_000);
    assert.equal(step?.toolMs, 200);
    assert.equal(step?.toolConfidence, "inferred");
    // No summed "step duration" field exists in the contract.
    assert.equal("durationMs" in (step as object), false);
    assert.equal(payload.coverage.withF11, 1);
    assert.equal(payload.coverage.withF8, 1);
    assert.equal(payload.coverage.total, 1);
    assert.equal(payload.conversationId, "conv-1");
  });

  it("counts turns with a tool timing, not tool windows, in coverage", () => {
    const payload = buildTrace({
      rows: {
        genMetadata: [gen(100, 100)],
        stepMetadata: [turn(T0)],
        // Two tools in one turn: tool time is their sum, coverage stays 1/1.
        toolMetadata: [
          tool(T0 - 1_000, T0 - 800),
          tool(T0 - 500, T0 - 300),
        ],
      },
    });

    assert.equal(payload.steps.length, 1);
    assert.equal(payload.steps[0]?.toolMs, 400);
    assert.equal(payload.coverage.withF8, 1);
    assert.equal(payload.coverage.total, 1);
    assert.ok(payload.coverage.withF8 <= payload.coverage.total);
  });

  it("flags a tool window that overlaps the next model window", () => {
    const payload = buildTrace({
      rows: {
        genMetadata: [gen(100, 400), gen(100, 3_900)],
        stepMetadata: [turn(T0), turn(T0 + 3_000)],
        // Turn 0 runs a tool from T0 to T0+5s; turn 1 generates from T0-1s.
        toolMetadata: [tool(T0, T0 + 5_000)],
      },
    });

    assert.equal(payload.steps[1]?.overlap, true);
    assert.equal(payload.overlaps.toolModel, 1);
    // Turn 0 starts exactly with the tool window and turn 1 starts inside it:
    // both step starts land in [start, end].
    assert.equal(payload.overlaps.stepStart, 2);
  });

  it("caps the timeline at 200 steps and reports the omitted head", () => {
    const count = TRACE_STEP_CAP + 50;
    const rows = {
      genMetadata: Array.from({ length: count }, () => gen(10, 20)),
      stepMetadata: Array.from({ length: count }, (_unused, index) => turn(T0 + index * 1_000)),
      toolMetadata: [] as Buffer[],
    };
    const payload = buildTrace({ rows });

    assert.equal(payload.steps.length, TRACE_STEP_CAP);
    assert.equal(payload.omitted, 50);
    assert.equal(payload.coverage.total, count);
    assert.equal(payload.steps[0]?.stepIndex, 50);
  });

  it("degrades to an empty timeline without rows or with a changed schema", () => {
    const noRows = buildTrace({ rows: null });
    assert.deepEqual(noRows.steps, []);
    assert.equal(noRows.coverage.total, 0);

    const changed = buildTrace({
      rows: { genMetadata: [gen(1, 1)], stepMetadata: [turn(T0)], toolMetadata: [] },
      schemaChanged: true,
    });
    assert.deepEqual(changed.steps, []);
    assert.equal(changed.overlaps.toolModel, 0);
  });

  it("keeps model wait null when either half is missing", () => {
    const payload = buildTrace({
      rows: {
        genMetadata: [gen(500, null)],
        stepMetadata: [turn(T0)],
        toolMetadata: [],
      },
    });
    assert.equal(payload.steps[0]?.ttftMs, 500);
    assert.equal(payload.steps[0]?.modelWaitMs, null);
    assert.equal(payload.steps[0]?.overlap, false);
  });

  it("ignores implausible timestamps instead of inventing a date", () => {
    const payload = buildTrace({
      rows: {
        // A 1 ms value is a Duration, not a 1970 timestamp.
        genMetadata: [gen(1, 1)],
        stepMetadata: [turn(1)],
        toolMetadata: [tool(1, 2)],
      },
    });
    assert.equal(payload.steps[0]?.at, null);
    assert.equal(payload.steps[0]?.overlap, false);
  });
});
