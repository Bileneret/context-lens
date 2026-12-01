/**
 * Latency and throughput from ordinal generation ↔ step pairs (F-0.5.0.5).
 *
 * The v0.4.0 panel derived latency from `f7 − f1`, which in 46 of 215 databases
 * does not contain TTFT at all. This module instead reads the fields the host
 * actually writes:
 *
 * - `gen_metadata → chat → f11` — time to first token (Duration);
 * - `gen_metadata → chat → f12` — additional model wait (Duration), so
 *   `modelWait = f11 + f12`;
 * - `steps(step_type=132) → f7/f8` — tool start/end (Timestamps), so
 *   `tool = f8 − f7`. On `type 15` steps f7 === f8 by construction.
 * - `gen_metadata → chat → f4 → f3` — output tokens, so
 *   `TPS = output / f12` when `f12 >= 1000 ms`.
 *
 * A Duration is `seconds * 1000 + floor(nanos / 1e6)`. Some builds write a
 * 100-ns Tick varint instead; that form is decoded as `ticks / 10_000`.
 */

import type { LatencyMetrics, Metric } from "../shared/types.ts";
import { decodeWireFields, type WireField } from "./db_reader.ts";
import { countOrdinalPairs, pairOrdinal, type OrdinalPairCounts } from "./pairs.ts";

/** Rows the latency builder consumes. */
export type LatencyRows = {
  genMetadata: readonly Buffer[];
  stepMetadata: readonly Buffer[];
  /** `steps.metadata` where `step_type = 132` (tool steps). */
  toolMetadata: readonly Buffer[];
};

/** Aggregated latency plus the coverage counters the quality block reports. */
export type LatencyStats = {
  latency: LatencyMetrics;
  counts: OrdinalPairCounts;
  /** Generations without a decodable `f11`. */
  ttftMissing: number;
  /** Generations where `f11 + f12` could not be formed. */
  modelWaitMissing: number;
  /** Pairs without a decodable `f7`/`f8`. */
  toolMissing: number;
  /** Pairs whose `f12` is below the 1 s TPS floor. */
  tpsMissing: number;
};

function bytesField(fields: readonly WireField[], number: number): Buffer | null {
  return fields.find((entry) => entry.field === number && entry.bytes !== null)?.bytes ?? null;
}

function firstVarint(fields: readonly WireField[], number: number): number | null {
  const entry = fields.find((field) => field.field === number && field.varint !== null);
  if (entry === undefined) return null;
  const value = entry.varint as bigint;
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

/**
 * Converts one time field to milliseconds.
 *
 * Handles both encodings the host uses: a Duration message (`seconds` +
 * `nanos`) and a 100-ns Tick varint. Returns `null` for a missing field.
 */
export function timeFieldMs(field: WireField | undefined): number | null {
  if (field === undefined) return null;

  if (field.bytes !== null) {
    const inner = decodeWireFields(field.bytes);
    const seconds = firstVarint(inner, 1);
    const nanos = firstVarint(inner, 2);
    if (seconds === null && nanos === null) return null;
    const ms = (seconds ?? 0) * 1000 + Math.floor(Math.max(0, nanos ?? 0) / 1e6);
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  }

  if (field.varint !== null) {
    const ticks = Number(field.varint);
    if (!Number.isFinite(ticks) || ticks < 0) return null;
    // 1 tick = 100 ns = 1e-4 ms.
    return ticks / 10_000;
  }

  return null;
}

/** Chat block (`gen_metadata` field 1) fields. */
function chatFields(genMetadata: Buffer): WireField[] {
  const top = decodeWireFields(genMetadata);
  const chat = bytesField(top, 1);
  return chat === null ? [] : decodeWireFields(chat);
}

function fieldByNumber(fields: readonly WireField[], number: number): WireField | undefined {
  return fields.find((entry) => entry.field === number);
}

/** Output tokens of one generation (`chat → f4 → f3`). */
export function outputTokensOf(genMetadata: Buffer): number | null {
  const usage = bytesField(chatFields(genMetadata), 4);
  if (usage === null) return null;
  const value = firstVarint(decodeWireFields(usage), 3);
  return value !== null && value >= 0 ? value : null;
}

/** Rounded median; `null` for an empty sample. */
function medianOf(values: readonly number[], digits = 0): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  const value =
    sorted.length % 2 === 1
      ? (sorted[mid] as number)
      : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function metric(
  values: readonly number[],
  total: number,
  unit: Metric["unit"],
  basis: Metric["basis"],
  digits = 0,
): Metric {
  return {
    p50: medianOf(values, digits),
    n: values.length,
    total: Math.max(0, Math.floor(total)),
    basis,
    unit,
  };
}

/**
 * Builds the latency block. Pure: the same rows always produce the same block.
 */
export function buildLatencyMetrics(rows: LatencyRows): LatencyStats {
  const { pairs, counts } = pairOrdinal(rows.genMetadata, rows.stepMetadata);

  const ttftValues: number[] = [];
  const modelWaitValues: number[] = [];
  const toolValues: number[] = [];
  const tpsValues: number[] = [];
  let ttftMissing = 0;
  let modelWaitMissing = 0;
  let toolMissing = 0;
  let tpsMissing = 0;

  for (const pair of pairs) {
    const chat = chatFields(pair.gen);
    const ttft = timeFieldMs(fieldByNumber(chat, 11));
    const modelSpan = timeFieldMs(fieldByNumber(chat, 12));
    const output = outputTokensOf(pair.gen);

    if (ttft === null) ttftMissing += 1;
    else ttftValues.push(ttft);

    if (ttft === null || modelSpan === null) modelWaitMissing += 1;
    else modelWaitValues.push(ttft + modelSpan);

    if (modelSpan === null || modelSpan < 1000 || output === null || output <= 0) {
      tpsMissing += 1;
    } else {
      tpsValues.push(output / (modelSpan / 1000));
    }
  }

  // Tool duration lives on type-132 steps, not on the planner turn (type 15).
  for (const blob of rows.toolMetadata) {
    const toolFields = decodeWireFields(blob);
    const started = timeFieldMs(fieldByNumber(toolFields, 7));
    const ended = timeFieldMs(fieldByNumber(toolFields, 8));
    if (started === null || ended === null || ended < started) toolMissing += 1;
    else toolValues.push(ended - started);
  }

  const latency: LatencyMetrics = {
    ttft: metric(ttftValues, counts.pairs, "ms", "exact"),
    modelWait: metric(modelWaitValues, counts.pairs, "ms", "inferred"),
    // f8 semantics are inferred (header subset 13.3%); never label this exact.
    tool: metric(toolValues, rows.toolMetadata.length, "ms", "inferred"),
    tps:
      tpsValues.length > 0
        ? metric(tpsValues, counts.pairs, "tok/s", "inferred", 1)
        : null,
  };

  return {
    latency,
    counts,
    ttftMissing,
    modelWaitMissing,
    toolMissing,
    tpsMissing,
  };
}

/**
 * Pair counts without decoding latency; used when only coverage is needed.
 */
export function countLatencyPairs(rows: LatencyRows): OrdinalPairCounts {
  return countOrdinalPairs(rows.genMetadata.length, rows.stepMetadata.length);
}
