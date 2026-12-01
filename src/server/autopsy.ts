/**
 * Compaction autopsy (F-0.6.0.2): what the checkpoints actually did.
 *
 * The panel must never invent a "compaction event". The host writes
 * `CHECKPOINT` records; this module reports them as **inferred** boundaries with
 * the token deltas the log allows, and a line-level diff between
 * `transcript.jsonl` and `transcript_full.jsonl`.
 *
 * Both files are read once, bounded by {@link AUTOPSY_MAX_SCAN_BYTES}. A full
 * log that is too large is reported as unavailable rather than partially
 * diffed: a half-read key set would claim records are "missing" only because
 * the scan stopped.
 */

import { readFileSync, statSync } from "node:fs";
import type { AutopsyPayload } from "../shared/types.ts";
import { SCHEMA_VERSION } from "../shared/types.ts";
import type { CheckpointInfo } from "./transcript.ts";

/** Upper bound for one scanned log, in bytes. */
export const AUTOPSY_MAX_SCAN_BYTES = 64 * 1024 * 1024;

/** Record keys counted on both sides of the diff. */
export type TranscriptKeyScan = {
  lines: number;
  /** `type#step_index` → occurrences. */
  keys: Map<string, number>;
};

/** Inputs of {@link buildCompactionAutopsy}. */
export type AutopsyInput = {
  transcriptPath: string | null;
  /** `analysis.checkpoints`; absent means "no checkpoint observed". */
  checkpoints?: readonly CheckpointInfo[];
  conversationId?: string | null;
  generatedAt?: string;
  /** Injected for tests: full-log path resolver. */
  fullPath?: string | null;
  /** Injected for tests: key scan (defaults to a real file read). */
  scanKeys?: (filePath: string) => TranscriptKeyScan | null;
};

type RecordLike = Record<string, unknown>;

function keyOf(record: unknown): string | null {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return null;
  const value = record as RecordLike;
  const type = typeof value.type === "string" ? value.type : null;
  if (type === null) return null;
  const stepIndex =
    typeof value.step_index === "number" && Number.isFinite(value.step_index)
      ? String(Math.trunc(value.step_index))
      : "";
  return `${type}#${stepIndex}`;
}

/**
 * Counts lines and `type#step_index` keys of one JSONL log.
 *
 * `null` when the file is absent, unreadable or above the scan bound.
 */
export function scanTranscriptKeys(filePath: string): TranscriptKeyScan | null {
  let size: number;
  try {
    const stats = statSync(filePath);
    if (!stats.isFile()) return null;
    size = stats.size;
  } catch {
    return null;
  }
  if (size > AUTOPSY_MAX_SCAN_BYTES) return null;

  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  const keys = new Map<string, number>();
  let lines = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    lines += 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const key = keyOf(parsed);
    if (key === null) continue;
    keys.set(key, (keys.get(key) ?? 0) + 1);
  }

  return { lines, keys };
}

function fullTranscriptPath(transcriptPath: string): string {
  const separator = Math.max(transcriptPath.lastIndexOf("/"), transcriptPath.lastIndexOf("\\"));
  const directory = separator >= 0 ? transcriptPath.slice(0, separator) : ".";
  return `${directory}/transcript_full.jsonl`;
}

function countMissing(
  left: TranscriptKeyScan,
  right: TranscriptKeyScan,
): number {
  let missing = 0;
  for (const [key, count] of left.keys) {
    const other = right.keys.get(key) ?? 0;
    if (count > other) missing += count - other;
  }
  return missing;
}

/**
 * Builds the autopsy payload.
 *
 * `status` is always `"inferred"`: the numbers come from token deltas around a
 * checkpoint, not from an explicit compaction event in the log.
 */
export function buildCompactionAutopsy(input: AutopsyInput): AutopsyPayload {
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const scan = input.scanKeys ?? scanTranscriptKeys;
  const checkpoints = input.checkpoints ?? [];
  const evidence: string[] = [`checkpoints:${checkpoints.length}`];

  let diff: AutopsyPayload["diff"] = null;
  let fullAvailable = false;

  if (input.transcriptPath !== null) {
    const main = scan(input.transcriptPath);
    const fullPath =
      input.fullPath === undefined
        ? fullTranscriptPath(input.transcriptPath)
        : input.fullPath;
    const full = fullPath === null ? null : scan(fullPath);

    if (main !== null) evidence.push(`main_lines:${main.lines}`);
    else evidence.push("main_unavailable:1");
    if (full !== null) {
      evidence.push(`full_lines:${full.lines}`);
      fullAvailable = true;
    }

    if (main !== null && full !== null) {
      diff = {
        linesMain: main.lines,
        linesFull: full.lines,
        missingInFull: countMissing(main, full),
        missingInMain: countMissing(full, main),
      };
      evidence.push(`missing_in_full:${diff.missingInFull}`);
      evidence.push(`missing_in_main:${diff.missingInMain}`);
    } else if (full === null) {
      evidence.push("full_unavailable:1");
    }
  } else {
    evidence.push("transcript_unavailable:1");
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "autopsy",
    status: "inferred",
    checkpoints: checkpoints.map((checkpoint) => ({
      stepIndex: checkpoint.stepIndex,
      beforeTokens: checkpoint.beforeTokens,
      afterTokens: checkpoint.afterTokens,
      savedTokens: checkpoint.savedTokens,
    })),
    diff,
    fullAvailable,
    evidence,
    generatedAt,
    ...(input.conversationId !== undefined
      ? { conversationId: input.conversationId }
      : {}),
  };
}
