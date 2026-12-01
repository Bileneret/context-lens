/**
 * Diagnostic timeline for one conversation (F-0.6.0.2).
 *
 * The trace deliberately keeps the two clocks apart:
 *
 * - **model wait** = `gen → chat → f11 + f12` (time to first token plus the
 *   remaining generation), milliseconds;
 * - **tool time** = `steps(step_type=132) → f8 − f7`, milliseconds.
 *
 * They are never added into one "step duration": a tool can run while the next
 * model call is already streaming, so a sum would double-count the overlap.
 * The `overlap` flag says exactly that — a step's model window intersected a
 * tool window.
 *
 * Tool timing is `inferred` (f8 semantics are not documented by the host), and
 * every ordinal join is `inferred` too: the corpus has no joinable `idx`.
 */

import type { TracePayload, TraceStep } from "../shared/types.ts";
import { SCHEMA_VERSION } from "../shared/types.ts";
import { decodeWireFields, type WireField } from "./db_reader.ts";
import { timeFieldMs } from "./latency.ts";
import { pairOrdinal } from "./pairs.ts";

/** Newest N steps kept in the payload; older ones only shift `omitted`. */
export const TRACE_STEP_CAP = 200;

/** Timestamps outside this window are decoder noise, not real dates. */
const MIN_EPOCH_MS = Date.UTC(2000, 0, 1);
const MAX_EPOCH_MS = Date.UTC(2100, 0, 1);

/** Rows the trace builder consumes. */
export type TraceRows = {
  genMetadata: readonly Buffer[];
  stepMetadata: readonly Buffer[];
  toolMetadata: readonly Buffer[];
};

/** Inputs of {@link buildTrace}. */
export type TraceInput = {
  rows: TraceRows | null;
  /** Drift guard: a changed schema withholds the timeline instead of guessing. */
  schemaChanged?: boolean;
  conversationId?: string | null;
  generatedAt?: string;
};

/** One type-132 tool window, in epoch milliseconds. */
type ToolWindow = {
  start: number | null;
  end: number | null;
};

function fieldByNumber(fields: readonly WireField[], number: number): WireField | undefined {
  return fields.find((entry) => entry.field === number);
}

/** Decodes a timestamp field and rejects values outside a plausible range. */
function epochOf(blob: Buffer, field: number): number | null {
  const value = timeFieldMs(fieldByNumber(decodeWireFields(blob), field));
  if (value === null || !Number.isFinite(value)) return null;
  if (value < MIN_EPOCH_MS || value > MAX_EPOCH_MS) return null;
  return value;
}

/** Chat block (`gen_metadata → f1`). */
function chatFields(genMetadata: Buffer): WireField[] {
  const top = decodeWireFields(genMetadata);
  const chat = fieldByNumber(top, 1)?.bytes ?? null;
  return chat === null ? [] : decodeWireFields(chat);
}

function msOf(fields: readonly WireField[], number: number): number | null {
  return timeFieldMs(fieldByNumber(fields, number));
}

/** Index of the last turn logged at or before `start`; `0` when earlier. */
function turnIndexFor(ats: readonly (number | null)[], start: number): number {
  let winner = 0;
  for (let index = 0; index < ats.length; index += 1) {
    const at = ats[index];
    if (at !== null && at <= start) winner = index;
  }
  return winner;
}

/**
 * Builds the trace payload.
 *
 * A null row set (no database, Node 20 fallback) or a changed schema yields an
 * empty timeline with zero coverage — never a fabricated step.
 */
export function buildTrace(input: TraceInput): TracePayload {
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const rows = input.rows;
  if (rows === null || input.schemaChanged === true) {
    return {
      schemaVersion: SCHEMA_VERSION,
      kind: "trace",
      steps: [],
      omitted: 0,
      overlaps: { toolModel: 0, stepStart: 0 },
      coverage: { withF11: 0, withF8: 0, total: 0 },
      generatedAt,
      ...(input.conversationId !== undefined
        ? { conversationId: input.conversationId }
        : {}),
    };
  }

  const { pairs } = pairOrdinal(rows.genMetadata, rows.stepMetadata);
  const ats: Array<number | null> = [];
  const ttfts: Array<number | null> = [];
  const streams: Array<number | null> = [];

  for (const pair of pairs) {
    const chat = chatFields(pair.gen);
    ats.push(epochOf(pair.step, 7));
    ttfts.push(msOf(chat, 11));
    streams.push(msOf(chat, 12));
  }

  const toolWindows: ToolWindow[] = rows.toolMetadata.map((blob) => ({
    start: epochOf(blob, 7),
    end: epochOf(blob, 8),
  }));

  // Tool windows belong to the turn that was logged last before they started.
  const toolMsByTurn = new Array<number | null>(pairs.length).fill(null);
  for (const window of toolWindows) {
    if (pairs.length === 0) break;
    const anchor = window.start ?? window.end;
    if (anchor === null) continue;
    const index = turnIndexFor(ats, anchor);
    if (window.start !== null && window.end !== null && window.end >= window.start) {
      toolMsByTurn[index] = (toolMsByTurn[index] ?? 0) + (window.end - window.start);
    }
  }

  const steps: TraceStep[] = pairs.map((_pair, index) => {
    const at = ats[index] ?? null;
    const ttft = ttfts[index] ?? null;
    const stream = streams[index] ?? null;
    const modelWait = ttft !== null && stream !== null ? ttft + stream : null;

    // The model window is [end − (f11 + f12), end]; a tool window that ends
    // inside it ran concurrently with the generation.
    const modelStart = at !== null && modelWait !== null ? at - modelWait : null;
    const overlap =
      modelStart !== null &&
      at !== null &&
      toolWindows.some(
        (window) =>
          window.start !== null &&
          window.end !== null &&
          window.end > modelStart &&
          window.start < at,
      );

    return {
      stepIndex: index,
      ttftMs: ttft,
      streamMs: stream,
      modelWaitMs: modelWait,
      toolMs: toolMsByTurn[index] ?? null,
      toolConfidence: "inferred" as const,
      at: at === null ? null : new Date(at).toISOString(),
      overlap,
    };
  });

  const stepStartOverlaps =
    ats.filter(
      (at) =>
        at !== null &&
        toolWindows.some(
          (window) =>
            window.start !== null &&
            window.end !== null &&
            window.start <= at &&
            at <= window.end,
        ),
    ).length;

  const omitted = Math.max(0, steps.length - TRACE_STEP_CAP);
  const kept = steps.slice(omitted);

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "trace",
    steps: kept,
    omitted,
    overlaps: {
      toolModel: steps.filter((step) => step.overlap).length,
      stepStart: stepStartOverlaps,
    },
    coverage: {
      withF11: ttfts.filter((value) => value !== null).length,
      // One turn may run several tools; coverage counts turns with a tool
      // timing, so it can never exceed `total` (the paired turns).
      withF8: toolMsByTurn.filter((value) => value !== null).length,
      total: pairs.length,
    },
    generatedAt,
    ...(input.conversationId !== undefined
      ? { conversationId: input.conversationId }
      : {}),
  };
}
