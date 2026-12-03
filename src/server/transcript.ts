/**
 * Incremental reader for `brain/<id>/.system_generated/logs/transcript.jsonl`.
 *
 * Design constraints (see IMPLEMENTATION_PLAN.md, sections 2 and 5):
 *
 * - transcripts can reach ~20 MB, so large files are read from a bounded tail;
 * - `CHECKPOINT` resets the active context window and is never a working turn;
 * - generation 1/2/3 differ in whether `input_tokens` and `model` exist;
 * - long `content`/`thinking` fields are truncated in `transcript.jsonl` and
 *   must be resolved selectively from `transcript_full.jsonl`;
 * - `media` entries carry unreliable `mime_type`s, so images are identified by
 *   magic bytes and their token cost is estimated from the real dimensions.
 * - every `*Chars` counter is measured in Unicode code points, not UTF-16 units.
 *
 * Only numbers and safe metadata leave this module — never raw text.
 */

import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import type { Stats } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactText, sanitizeTitle } from "../shared/redact.ts";
import type {
  TopHeavyStep,
  TopHeavyStepKind,
  TranscriptGeneration,
} from "../shared/types.ts";
import { countCodePoints, estimateTokensFromChars } from "./tokens.ts";
import {
  budgetBytesFor,
  createCacheBudget,
  estimateEntryBytes,
  readCacheBudget,
  type CacheBudget,
  type CacheBudgetStats,
} from "./cache_budget.ts";

/** Upper bound for a full/active read of `transcript.jsonl`. */
export const MAX_ACTIVE_READ_BYTES = 4 * 1024 * 1024;
/** How much of the start of the file is read to calibrate the first step. */
export const HEAD_READ_BYTES = 64 * 1024;
/** Fallback cost of one image when its dimensions cannot be read. */
export const DEFAULT_IMAGE_TOKENS = 560;
/** Lower bound for an image token estimate. */
export const MIN_IMAGE_TOKENS = 258;
/** LRU bound for cached per-file transcript analyses. */
export const MAX_TRANSCRIPT_CACHE_ENTRIES = 32;
/** LRU bound for cached `transcript_full.jsonl` byte-offset indexes. */
export const MAX_FULL_TEXT_INDEXES = 16;
/** A tool result at or above this estimate counts as "large" (F-0.6.0.3). */
export const LARGE_TOOL_RESULT_TOKENS = 4_000;
/** Longest raw tool name kept in `toolUsage` (names, never arguments). */
const MAX_TOOL_NAME_CHARS = 120;

/** One working request inside the active window. */
export type PlannerStepInfo = {
  stepIndex: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  model: string | null;
  /** ISO-8601 timestamp of the request, when the log carries it. */
  createdAt: string | null;
};

/** Heaviest step that preceded the newest token-bearing request. */
export type LastStepDriver = {
  label: string;
  kind: TopHeavyStepKind;
  tokens: number;
};

/** Newest request in the whole file (used for window usage and hit rate). */
export type LastUsage = {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  stepIndex: number;
  createdAt: string | null;
};

/** Calibration data from the first planner step of the conversation. */
export type FirstStepInfo = {
  stepIndex: number;
  /** `input_tokens + cache_read_tokens` of the first request. */
  totalTokens: number;
  userTextChars: number;
  userMediaTokens: number;
  model: string | null;
  createdAt: string | null;
};

/** One tool name's usage inside the active window (v0.6.0). */
export type ToolUsageEntry = {
  /** Raw tool name as the log wrote it (trimmed, capped at 120 chars). */
  name: string;
  /** Planner responses that called this tool. */
  calls: number;
  /** Characters of the call arguments. */
  chars: number;
  /** Estimated tokens of name + arguments. */
  tokens: number;
  /** Results matched to a call of this tool. */
  results: number;
  /** Estimated tokens of the matched results. */
  resultTokens: number;
};

/**
 * One `CHECKPOINT` boundary (v0.6.0, F-0.6.0.2).
 *
 * `beforeTokens` is the pre-compaction prompt size (or the last working step
 * when the checkpoint carried none); `afterTokens` is the first post-checkpoint
 * request. Both are `null` when the log does not allow an honest number.
 */
export type CheckpointInfo = {
  stepIndex: number | null;
  beforeTokens: number | null;
  afterTokens: number | null;
  savedTokens: number | null;
};

/** Everything this module exposes about a transcript. */
export type TranscriptAnalysis = {
  generation: TranscriptGeneration;
  /** `true` when only a tail was read and no checkpoint bounded the window. */
  isPartial: boolean;
  hasCheckpoint: boolean;
  checkpointStepIndex: number | null;
  /** Model from after the last checkpoint, else inherited from before it. */
  model: string | null;
  modelInheritedBeforeCheckpoint: boolean;
  lastUsage: LastUsage | null;
  lastTurnHitRate: number | null;
  /** Planner steps strictly inside the active window. */
  activePlannerSteps: PlannerStepInfo[];
  userTextChars: number;
  assistantTextChars: number;
  thinkingChars: number;
  toolCallChars: number;
  /** All `GENERIC` text; {@link skillReadChars} is a subset of this value. */
  toolResultChars: number;
  systemMessageChars: number;
  checkpointContentChars: number;
  /** `GENERIC` chars that answer a `SKILL.md` read (subset of toolResultChars). */
  skillReadChars: number;
  mediaCount: number;
  mediaTokens: number;
  firstStep: FirstStepInfo | null;
  /** First token-bearing planner step after the last checkpoint. */
  firstActiveStep: PlannerStepInfo | null;
  /** First user message after the last checkpoint (calibration input). */
  firstActiveUserTextChars: number;
  firstActiveUserMediaTokens: number;
  /** Number of `CHECKPOINT` records observed in the parsed range. */
  compactionCount: number;
  /** Every checkpoint boundary in the parsed range, oldest first (v0.6.0). */
  checkpoints?: CheckpointInfo[];
  lastCompactionBeforeTokens: number | null;
  lastCompactionAfterTokens: number | null;
  totalCompactionSavedTokens: number;
  /** `hasCheckpoint && activePlannerSteps.length === 0`. */
  isPostCompaction: boolean;
  /** Up to five heaviest steps/tool calls of the active window (redacted). */
  topHeavySteps: TopHeavyStep[];
  /** `USER_INPUT` records inside the active window. */
  activeUserTurns: number;
  /** Newest `input + cache_read` observed for each active-window user turn. */
  activeUserTurnSnapshots: number[];
  /** Heaviest step seen just before the newest token-bearing request. */
  lastStepDriver: LastStepDriver | null;
  /** Step indices of `SYSTEM_MESSAGE` records inside the active window. */
  systemMessageStepIndices: number[];
  /** First planner step right after the last checkpoint. */
  postCheckpointStepIndex: number | null;
  /** Whole-session prompt tokens; never reset by a checkpoint. */
  sessionInputTokens: number;
  /** Whole-session cache-read tokens; never reset by a checkpoint. */
  sessionCacheReadTokens: number;
  /** Whole-session output tokens; never reset by a checkpoint. */
  sessionOutputTokens: number;
  /** Number of token-bearing planner steps in the whole session. */
  sessionPlannerSteps: number;
  /** `true` when the session accumulators miss bytes (`!readFromStart || isPartial`). */
  sessionTotalsPartial: boolean;
  /** Per-tool-name usage of the active window (v0.6.0, additive). */
  toolUsage?: ToolUsageEntry[];
  /** Tool results at or above {@link LARGE_TOOL_RESULT_TOKENS} (v0.6.0). */
  largeToolResults?: { count: number; tokens: number };
  /** Best-effort workspace root inferred from absolute tool-argument paths. */
  detectedWorkspaceDir: string | null;
};

type RawRecord = Record<string, unknown>;

type FoldState = {
  sawPlanner: boolean;
  sawTokens: boolean;
  sawModel: boolean;
  hasCheckpoint: boolean;
  checkpointStepIndex: number | null;
  checkpointContentChars: number;
  modelBeforeCheckpoint: string | null;
  modelAfterCheckpoint: string | null;
  lastUsage: LastUsage | null;
  activePlannerSteps: PlannerStepInfo[];
  firstActiveStep: PlannerStepInfo | null;
  firstStep: FirstStepInfo | null;
  firstUser: { textChars: number; mediaTokens: number } | null;
  userTextChars: number;
  assistantTextChars: number;
  thinkingChars: number;
  toolCallChars: number;
  toolResultChars: number;
  systemMessageChars: number;
  skillReadChars: number;
  mediaCount: number;
  mediaTokens: number;
  /** Per-tool-name usage of the active window (v0.6.0). */
  toolUsage: Map<string, ToolUsageEntry>;
  /** Tool results at or above the large-result threshold (v0.6.0). */
  largeToolResults: { count: number; tokens: number };
  /** One entry per tool call of the most recent planner response. */
  pendingCalls: PendingToolCall[];
  /** First user message of the active window (for `systemBase` calibration). */
  firstActiveUser: { textChars: number; mediaTokens: number } | null;
  compactionCount: number;
  checkpoints: CheckpointInfo[];
  lastCompactionBeforeTokens: number | null;
  lastCompactionAfterTokens: number | null;
  totalCompactionSavedTokens: number;
  /** `before` of the last checkpoint whose first post-compaction step is unseen. */
  pendingCompactionBeforeTokens: number | null;
  topHeavySteps: TopHeavyStep[];
  /** Active-window counters, all reset by a `CHECKPOINT`. */
  activeUserTurns: number;
  activeUserTurnSnapshots: number[];
  /** `true` until the next token-bearing step snapshots the current user turn. */
  awaitingTurnSnapshot: boolean;
  lastStepDriver: LastStepDriver | null;
  pendingStepDriver: LastStepDriver | null;
  systemMessageStepIndices: number[];
  postCheckpointStepIndex: number | null;
  /** Whole-session counters, never reset by a `CHECKPOINT`. */
  sessionInputTokens: number;
  sessionCacheReadTokens: number;
  sessionOutputTokens: number;
  sessionPlannerSteps: number;
  /** Unique normalized directories seen in tool arguments (never reset). */
  workspaceCandidateDirs: string[];
};

/** A tool call awaiting its result, with the `SKILL.md` heuristic resolved. */
type PendingToolCall = { label: string; skillRead: boolean; name: string | null };

type LineChunk = { text: string };

type FullTextResolver = (type: string, stepIndex: number) => RawRecord | null;

const NO_FULL_TEXT: FullTextResolver = () => null;

function isRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function parseRecord(line: string): RawRecord | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Media                                                                      */
/* -------------------------------------------------------------------------- */

const IMAGE_HEADER_BYTES = 64 * 1024;
/** Reject absurd IHDR/SOF dimensions instead of producing 1e16 tokens. */
const MAX_IMAGE_DIMENSION = 100_000;

function readHeader(filePath: string): Buffer | null {
  try {
    return readRange(filePath, 0, IMAGE_HEADER_BYTES);
  } catch {
    return null;
  }
}

/** `true` on platforms whose default filesystems are case-insensitive. */
function isCaseInsensitivePlatform(): boolean {
  return process.platform === "win32" || process.platform === "darwin";
}

/** Comparison key for filesystem paths: case-folded where the OS ignores case. */
function pathKey(value: string): string {
  return isCaseInsensitivePlatform() ? value.toLowerCase() : value;
}

/** `true` when `candidate` is `root` itself or lives below it. */
function isPathWithinRoot(candidate: string, root: string): boolean {
  const relative = path.relative(pathKey(path.resolve(root)), pathKey(path.resolve(candidate)));
  if (relative === "") return true;
  return (
    relative !== ".." &&
    !relative.startsWith("../") &&
    !relative.startsWith("..\\") &&
    !path.isAbsolute(relative)
  );
}

function normalizeMediaUri(uri: string, baseDir: string | null): string | null {
  const trimmed = uri.trim();
  if (trimmed.length === 0 || baseDir === null) return null;

  // Never touch the filesystem for UNC/network locations.
  if (/^(?:\\\\|\/\/)/.test(trimmed)) return null;

  let candidate: string;
  if (/^file:/i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    if (url.protocol !== "file:") return null;
    if (url.hostname.length > 0 && url.hostname.toLowerCase() !== "localhost") return null;
    try {
      candidate = fileURLToPath(url);
    } catch {
      return null;
    }
    if (candidate.startsWith("\\") || candidate.startsWith("//")) return null;
  } else if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    // Absolute Windows (`C:\`, `C:/`) or POSIX paths are used as-is; relative
    // paths (`.tempmediaStorage/...`) resolve against the conversation directory.
    candidate = path.resolve(trimmed);
  } else {
    candidate = path.resolve(baseDir, trimmed);
  }

  // Media may live in the conversation dir or a sibling chat under `brain/`.
  const resolvedBase = path.resolve(baseDir);
  const parentDir = path.dirname(resolvedBase);
  const allowedRoot =
    path.basename(parentDir).toLowerCase() === "brain" ? parentDir : resolvedBase;
  if (!isPathWithinRoot(candidate, allowedRoot)) return null;

  // Lexical containment is not enough: a symlink may still escape the root.
  try {
    const realCandidate = realpathSync(candidate);
    const realRoot = realpathSync(allowedRoot);
    return isPathWithinRoot(realCandidate, realRoot) ? realCandidate : null;
  } catch {
    return null;
  }
}

function dimensionsToTokens(width: number, height: number): number {
  return Math.max(MIN_IMAGE_TOKENS, Math.round((width * height) / 750));
}

function readPngDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24) return null;
  if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
    return null;
  }
  if (buffer[12] !== 0x49 || buffer[13] !== 0x48 || buffer[14] !== 0x44 || buffer[15] !== 0x52) {
    return null; // Not an IHDR chunk.
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width <= 0 || height <= 0) return null;
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) return null;
  return { width, height };
}

function readJpegDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 4) return null;
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;

  let index = 2;
  while (index < buffer.length) {
    if (buffer[index] !== 0xff) {
      index += 1;
      continue;
    }

    // Fill bytes: any number of consecutive 0xFF before the marker code
    // (ITU-T T.81 allows padding between segments).
    let markerIndex = index + 1;
    while (markerIndex < buffer.length && buffer[markerIndex] === 0xff) markerIndex += 1;
    if (markerIndex >= buffer.length) break;

    const marker = buffer[markerIndex];

    // 0x00 is byte-stuffing inside entropy-coded data, not a marker.
    if (marker === 0x00) {
      index = markerIndex + 1;
      continue;
    }
    if (marker === 0xd9) break; // EOI
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      index = markerIndex + 1;
      continue;
    }

    if (markerIndex + 3 > buffer.length) break;
    const length = buffer.readUInt16BE(markerIndex + 1);
    if (length < 2) break;

    // SOF0/SOF1/SOF2 (and the rest of SOF family except DHT/JPG/DAC).
    const isStartOfFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isStartOfFrame) {
      if (length < 7 || markerIndex + 8 > buffer.length) break;
      // Segment layout: marker(1) + length(2) + precision(1) => height at +4,
      // width at +6 relative to the marker code byte.
      const height = buffer.readUInt16BE(markerIndex + 4);
      const width = buffer.readUInt16BE(markerIndex + 6);
      if (
        width > 0 &&
        height > 0 &&
        width <= MAX_IMAGE_DIMENSION &&
        height <= MAX_IMAGE_DIMENSION
      ) {
        return { width, height };
      }
    }

    index = markerIndex + 1 + length;
  }

  return null;
}

/**
 * Estimates the prompt-token cost of one image.
 *
 * The MIME type is ignored on purpose: logs contain `.jpg` files labelled
 * `image/png`. Format comes from magic bytes; missing/unreadable files fall
 * back to {@link DEFAULT_IMAGE_TOKENS}.
 */
export function estimateMediaTokens(
  uri: string | null | undefined,
  _mimeType?: string | null,
  baseDir?: string | null,
): number {
  if (typeof uri !== "string") return DEFAULT_IMAGE_TOKENS;

  const filePath = normalizeMediaUri(uri, baseDir ?? null);
  if (filePath === null) return DEFAULT_IMAGE_TOKENS;

  const header = readHeader(filePath);
  if (header === null) return DEFAULT_IMAGE_TOKENS;

  const dimensions = readPngDimensions(header) ?? readJpegDimensions(header);
  if (dimensions === null) return DEFAULT_IMAGE_TOKENS;

  return dimensionsToTokens(dimensions.width, dimensions.height);
}

function mediaTokensOfRecord(
  record: RawRecord,
  baseDir: string | null,
): { count: number; tokens: number } {
  const media = record.media;
  if (!Array.isArray(media)) return { count: 0, tokens: 0 };

  let count = 0;
  let tokens = 0;
  for (const item of media) {
    count += 1;
    const uri = isRecord(item) ? str(item.uri) : null;
    const mimeType = isRecord(item) ? str(item.mime_type) : null;
    tokens += estimateMediaTokens(uri, mimeType, baseDir);
  }
  return { count, tokens };
}

/* -------------------------------------------------------------------------- */
/* Transcript full-text lookup                                                */
/* -------------------------------------------------------------------------- */

type FullTextRange = { start: number; end: number };
type FullTextIndex = {
  mtimeMs: number;
  size: number;
  /** Byte offset right after the last indexed newline. */
  endOffset: number;
  /** `true` when `endOffset` ends on a line boundary, so appends can be scanned. */
  appendable: boolean;
  /** `type#step_index` -> byte ranges of every matching line, in file order. */
  ranges: Map<string, FullTextRange[]>;
};
type FullTextIndexStore = Map<string, FullTextIndex | null>;

/** Ranges discovered while scanning one [start, end) byte window. */
type FullTextScan = {
  ranges: Map<string, FullTextRange[]>;
  /** Offset right after the last complete newline of the window. */
  endOffset: number;
  /** `true` when the window ended on a newline (no carry remained). */
  appendable: boolean;
};

const FULL_TEXT_INDEX_CHUNK = 1024 * 1024;

function indexFullTextLine(
  ranges: Map<string, FullTextRange[]>,
  text: string,
  start: number,
  end: number,
): void {
  if (text.length === 0) return;
  const typeMatch = /"type"\s*:\s*"([A-Za-z0-9_]+)"/.exec(text);
  const stepMatch = /"step_index"\s*:\s*(-?\d+)/.exec(text);
  if (typeMatch === null || stepMatch === null) return;
  const stepIndex = Number(stepMatch[1]);
  if (!Number.isFinite(stepIndex)) return;
  const key = `${typeMatch[1]}#${stepIndex}`;
  const list = ranges.get(key);
  if (list === undefined) ranges.set(key, [{ start, end }]);
  else list.push({ start, end });
}

/**
 * Streams `transcript_full.jsonl` over `[startOffset, endOffset)` and records
 * line byte offsets only.
 *
 * Full contents are never retained: the index is a few hundred kilobytes even
 * for a 20 MB file, and `createFullTextResolver` reads just the requested
 * lines with `readRange`. A trailing line without `\n` is indexed (it may be
 * the only copy of the newest record) but leaves `appendable` false so a later
 * append cannot duplicate it.
 */
function scanFullTextRange(
  fullPath: string,
  startOffset: number,
  endOffset: number,
): FullTextScan {
  const descriptor = openSync(fullPath, "r");
  try {
    const ranges = new Map<string, FullTextRange[]>();
    let position = startOffset;
    let carry = Buffer.alloc(0);
    let carryStart = startOffset;

    while (position < endOffset) {
      const length = Math.min(FULL_TEXT_INDEX_CHUNK, endOffset - position);
      const chunk = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const read = readSync(descriptor, chunk, filled, length - filled, position + filled);
        if (read <= 0) break;
        filled += read;
      }
      if (filled === 0) break;
      position += filled;

      const data =
        carry.length > 0
          ? Buffer.concat([carry, chunk.subarray(0, filled)])
          : chunk.subarray(0, filled);

      let lineStart = 0;
      for (;;) {
        const newline = data.indexOf(0x0a, lineStart);
        if (newline < 0) break;
        indexFullTextLine(
          ranges,
          data.toString("utf8", lineStart, newline),
          carryStart + lineStart,
          carryStart + newline,
        );
        lineStart = newline + 1;
      }

      carry = data.subarray(lineStart);
      carryStart += lineStart;
    }

    if (carry.length > 0) {
      indexFullTextLine(ranges, carry.toString("utf8"), carryStart, endOffset);
    }

    // `carryStart` always points right after the last complete newline.
    return { ranges, endOffset: carryStart, appendable: carry.length === 0 };
  } finally {
    closeSync(descriptor);
  }
}

/** Builds a byte-offset index for the whole file (cold path). */
function buildFullTextIndex(fullPath: string, stats: Stats): FullTextIndex {
  const scan = scanFullTextRange(fullPath, 0, stats.size);
  return {
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    // A trailing partial line is indexed but cannot be extended in place: a
    // later append must rebuild the index instead of duplicating the tail.
    endOffset: scan.appendable ? stats.size : scan.endOffset,
    appendable: scan.appendable,
    ranges: scan.ranges,
  };
}

function createFullTextResolver(
  transcriptFile: string,
  store: FullTextIndexStore,
  budget: CacheBudget,
): FullTextResolver {
  const fullPath = path.join(path.dirname(transcriptFile), "transcript_full.jsonl");
  const recordCache = new Map<string, RawRecord | null>();
  /** How many times each `type#step_index` key has already been requested. */
  const occurrenceCursor = new Map<string, number>();
  let indexLoaded = false;
  let index: FullTextIndex | null = null;

  const ensureIndex = (): FullTextIndex | null => {
    if (indexLoaded) return index;
    indexLoaded = true;

    let stats: Stats;
    try {
      stats = statSync(fullPath);
    } catch {
      return null; // `transcript_full.jsonl` may legitimately be absent.
    }
    if (!stats.isFile()) return null;

    const cached = store.get(fullPath);
    if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
      budget.hit();
      touchLru(store, fullPath, MAX_FULL_TEXT_INDEXES, budget);
      index = cached;
      return index;
    }

    // The file only grew and the previous index ended on a line boundary:
    // scan just the new bytes and merge their ranges into the cached index.
    if (
      cached &&
      cached.appendable &&
      stats.size > cached.size &&
      cached.endOffset <= stats.size
    ) {
      try {
        budget.miss();
        const scan = scanFullTextRange(fullPath, cached.endOffset, stats.size);
        for (const [key, list] of scan.ranges) {
          const existing = cached.ranges.get(key);
          if (existing === undefined) cached.ranges.set(key, list);
          else existing.push(...list); // File order is preserved.
        }
        cached.mtimeMs = stats.mtimeMs;
        cached.size = stats.size;
        cached.endOffset = scan.appendable ? stats.size : scan.endOffset;
        cached.appendable = scan.appendable;
        if (!budget.resize(fullPath, estimateEntryBytes(cached))) {
          // The grown index no longer fits: drop only this file instead of
          // evicting every other index to make room for it.
          store.delete(fullPath);
          budget.release(fullPath, "delete");
        }
        touchLru(store, fullPath, MAX_FULL_TEXT_INDEXES, budget);
        index = cached;
        return index;
      } catch {
        // Unreadable append window: fall back to a full rebuild below.
      }
    }

    budget.miss();
    try {
      index = buildFullTextIndex(fullPath, stats);
    } catch {
      index = null;
    }
    if (budget.charge(fullPath, estimateEntryBytes(index))) {
      store.set(fullPath, index);
    } else {
      store.delete(fullPath);
      budget.release(fullPath, "delete");
    }
    touchLru(store, fullPath, MAX_FULL_TEXT_INDEXES, budget);
    return index;
  };

  return (type, stepIndex) => {
    const key = `${type}#${stepIndex}`;
    const built = ensureIndex();
    if (built === null) return null;

    const list = built.ranges.get(key);
    if (!list || list.length === 0) return null;

    // Duplicate `type#step_index` keys (two truncated records of one step) are
    // resolved in file order: 0, 1, 2, ... and the last one repeats at the end.
    const cursor = occurrenceCursor.get(key) ?? 0;
    const occIndex = Math.min(cursor, list.length - 1);
    occurrenceCursor.set(key, cursor + 1);

    const cacheKey = `${key}#${occIndex}`;
    if (recordCache.has(cacheKey)) return recordCache.get(cacheKey) ?? null;

    const range = list[occIndex];
    const record = parseRecord(
      readRange(fullPath, range.start, range.end - range.start).toString("utf8"),
    );
    recordCache.set(cacheKey, record);
    return record;
  };
}

type ResolvedText = {
  content: string | null;
  thinking: string | null;
  /** Full `tool_calls` array when the main log truncated it. */
  toolCalls: unknown[] | null;
};

function resolveRecordText(record: RawRecord, resolver: FullTextResolver): ResolvedText {
  let content = str(record.content);
  let thinking = str(record.thinking);
  let toolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : null;

  const truncated = Array.isArray(record.truncated_fields)
    ? record.truncated_fields.filter((field): field is string => typeof field === "string")
    : [];
  if (truncated.length === 0) return { content, thinking, toolCalls };

  const type = str(record.type);
  const stepIndex = num(record.step_index);
  if (type === null || stepIndex === null) return { content, thinking, toolCalls };

  const full = resolver(type, stepIndex);
  if (full === null) return { content, thinking, toolCalls };

  if (truncated.includes("content")) {
    const fullContent = str(full.content);
    if (fullContent !== null) content = fullContent;
  }
  if (truncated.includes("thinking")) {
    const fullThinking = str(full.thinking);
    if (fullThinking !== null) thinking = fullThinking;
  }
  if (truncated.includes("tool_calls") && Array.isArray(full.tool_calls)) {
    toolCalls = full.tool_calls;
  }

  return { content, thinking, toolCalls };
}

/* -------------------------------------------------------------------------- */
/* Workspace inference                                                        */
/* -------------------------------------------------------------------------- */

/** Tool-argument keys that always describe a directory. */
const DIRECTORY_ARG_KEYS = [
  "DirectoryPath",
  "directoryPath",
  "SearchPath",
  "searchPath",
  "Cwd",
  "cwd",
] as const;

/** Tool-argument keys that always describe a file. */
const FILE_ARG_KEYS = ["file_path", "filePath", "TargetFile", "targetFile"] as const;

/** Ambiguous keys: the presence of an extension decides file vs directory. */
const GENERIC_PATH_ARG_KEYS = [
  "Path",
  "path",
  "AbsolutePath",
  "absolutePath",
  "file",
  "uri",
] as const;

/** Upper bound so a tool-heavy transcript cannot grow this list unbounded. */
const MAX_WORKSPACE_CANDIDATES = 64;

/** Files/directories whose presence marks a workspace root. */
const WORKSPACE_MARKERS = [".git", ".agent", "GEMINI.md", "AGENTS.md", "package.json"] as const;

/** Case-insensitive on Windows and macOS (default APFS), exact elsewhere. */
function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}

/** `true` for absolute Windows (`C:\`, `C:/`) or POSIX paths. */
function isAbsolutePathValue(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("/");
}

/** `true` for the agent's own metadata directory, which is never a workspace. */
function isAgentMetadataPath(value: string): boolean {
  return /[/\\]\.gemini(?:[/\\]|$)/i.test(value);
}

/** `true` when the basename carries an extension (so the path is a file). */
function looksLikeFilePath(value: string): boolean {
  return path.extname(path.basename(value)).length > 0;
}

/**
 * Unwraps tool-argument strings that Antigravity stores as JSON string
 * literals inside `tool_calls[].args` (e.g. `"\"C:\\\\repo\\\\app.ts\""`).
 * Also handles truncated JSON string literals whose closing quote was cut off,
 * while leaving ordinary quoted shell commands (`"C:\bin\node.exe" app.js`) untouched.
 */
export function unwrapToolArgString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !trimmed.startsWith('"')) return trimmed;

  if (trimmed.length >= 2 && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed.trim();
    } catch {
      return trimmed;
    }
    return trimmed;
  }

  // Truncated JSON string literal: only unwrap when there is no unescaped quote
  // after index 0 (escaped `\"` quotes are valid inside a JSON string).
  for (let index = 1; index < trimmed.length; index += 1) {
    const ch = trimmed[index];
    if (ch === "\\") {
      index += 1;
      continue;
    }
    if (ch === '"') return trimmed;
  }

  return trimmed
    .slice(1)
    .replace(/\\n/g, " ")
    .replace(/\\r/g, "")
    .replace(/\\t/g, " ")
    .replace(/\\(["\\])/g, "$1")
    .trim();
}

/** Normalizes one raw argument into a candidate workspace directory. */
function workspaceCandidate(
  value: string,
  treatAsFile: boolean | "auto",
): string | null {
  let resolved = unwrapToolArgString(value);
  if (resolved.length === 0) return null;
  if (redactText(resolved) !== resolved) return null;

  if (resolved.startsWith("file:")) {
    try {
      resolved = fileURLToPath(resolved);
    } catch {
      return null;
    }
  }
  if (redactText(resolved) !== resolved) return null;
  if (isAgentMetadataPath(resolved)) return null;
  if (/skill\.md$/i.test(resolved)) return null;
  if (!isAbsolutePathValue(resolved)) return null;

  const normalized = path.normalize(resolved);
  const isFile = treatAsFile === "auto" ? looksLikeFilePath(normalized) : treatAsFile;
  let directory = isFile ? path.dirname(normalized) : normalized;
  const root = path.parse(directory).root;
  if (directory.length > root.length) {
    directory = directory.replace(/[\\/]+$/, "");
  }
  if (samePath(directory, root)) return null;
  return directory;
}

/** Adds a candidate directory, keeping the list unique and bounded. */
function addWorkspaceCandidate(
  state: FoldState,
  raw: unknown,
  treatAsFile: boolean | "auto",
): void {
  const value = str(raw);
  if (value === null) return;

  const directory = workspaceCandidate(value, treatAsFile);
  if (directory === null) return;
  if (state.workspaceCandidateDirs.some((existing) => samePath(existing, directory))) {
    return;
  }
  if (state.workspaceCandidateDirs.length >= MAX_WORKSPACE_CANDIDATES) return;

  state.workspaceCandidateDirs.push(directory);
}

/** Collects candidate directories from every `tool_calls[].args` object. */
function collectWorkspaceCandidates(state: FoldState, toolCalls: readonly unknown[]): void {
  for (const call of toolCalls) {
    if (!isRecord(call)) continue;
    const args = call.args;
    if (!isRecord(args)) continue;

    for (const key of DIRECTORY_ARG_KEYS) addWorkspaceCandidate(state, args[key], false);
    for (const key of FILE_ARG_KEYS) addWorkspaceCandidate(state, args[key], true);
    for (const key of GENERIC_PATH_ARG_KEYS) {
      addWorkspaceCandidate(state, args[key], "auto");
    }
  }
}

/** Root-preserving path splitting, used by the common-ancestor search. */
function pathSegments(value: string): string[] {
  const root = path.parse(value).root;
  const rest = value
    .slice(root.length)
    .split(/[\\/]+/)
    .filter((part) => part.length > 0);
  return [root, ...rest];
}

/** Longest shared directory prefix, or `null` when only the FS root is shared. */
function commonDirectory(dirs: readonly string[]): string | null {
  if (dirs.length === 0) return null;

  const first = pathSegments(path.normalize(dirs[0]));
  let length = first.length;

  for (const dir of dirs.slice(1)) {
    const segments = pathSegments(path.normalize(dir));
    let index = 0;
    while (
      index < length &&
      index < segments.length &&
      samePath(first[index], segments[index])
    ) {
      index += 1;
    }
    length = index;
    if (length <= 1) return null;
  }

  if (length <= 1) return null;
  let shared = first[0];
  for (let index = 1; index < length; index += 1) {
    shared = path.join(shared, first[index]);
  }
  return shared;
}

function hasWorkspaceMarker(directory: string): boolean {
  return WORKSPACE_MARKERS.some((marker) => existsSync(path.join(directory, marker)));
}

/** Walks up from `startDir` (at most six levels) to the nearest workspace marker root. */
function findWorkspaceMarkerRoot(startDir: string): string | null {
  try {
    if (!statSync(startDir).isDirectory()) return null;
  } catch {
    return null;
  }

  try {
    let current = startDir;
    for (let level = 0; level < 7; level += 1) {
      if (hasWorkspaceMarker(current)) return current;
      const parent = path.dirname(current);
      // Stop before the filesystem root: it is never a workspace of its own.
      if (samePath(parent, current) || samePath(parent, path.parse(parent).root)) break;
      current = parent;
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Best-effort workspace root from absolute directories seen in tool arguments.
 *
 * The dominant filesystem-root group wins. When candidates resolve to existing
 * workspace roots marked by `.git` / `package.json` / `GEMINI.md` / etc., the
 * dominant marker root is chosen so a stray read outside the repo (such as a
 * shared memory vault on the same drive) cannot drag the workspace up to a
 * parent folder. Otherwise falls back to the common ancestor walked up to a
 * marker, or the plain common ancestor when paths do not exist on disk.
 */
function detectWorkspaceDir(candidates: readonly string[]): string | null {
  if (candidates.length === 0) return null;

  const groups = new Map<string, string[]>();
  for (const dir of candidates) {
    const root = path.parse(dir).root;
    const key = pathKey(root);
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [dir]);
    else bucket.push(dir);
  }

  let best: string[] | null = null;
  for (const bucket of groups.values()) {
    if (best === null || bucket.length > best.length) best = bucket;
  }
  if (best === null) return null;

  const markerCounts = new Map<string, { dir: string; count: number; depth: number }>();
  for (const dir of best) {
    const markerRoot = findWorkspaceMarkerRoot(dir);
    if (markerRoot === null) continue;
    const key = pathKey(markerRoot);
    const existing = markerCounts.get(key);
    if (existing !== undefined) {
      existing.count += 1;
    } else {
      markerCounts.set(key, {
        dir: markerRoot,
        count: 1,
        depth: pathSegments(markerRoot).length,
      });
    }
  }

  if (markerCounts.size > 0) {
    let winner: { dir: string; count: number; depth: number } | null = null;
    for (const entry of markerCounts.values()) {
      if (
        winner === null ||
        entry.count > winner.count ||
        (entry.count === winner.count && entry.depth > winner.depth) ||
        (entry.count === winner.count && entry.depth === winner.depth && entry.dir < winner.dir)
      ) {
        winner = entry;
      }
    }
    if (winner !== null) return winner.dir;
  }

  const shared = commonDirectory(best);
  if (shared === null) return null;

  return findWorkspaceMarkerRoot(shared) ?? shared;
}

/* -------------------------------------------------------------------------- */
/* Fold                                                                       */
/* -------------------------------------------------------------------------- */

function createEmptyState(): FoldState {
  return {
    sawPlanner: false,
    sawTokens: false,
    sawModel: false,
    hasCheckpoint: false,
    checkpointStepIndex: null,
    checkpointContentChars: 0,
    modelBeforeCheckpoint: null,
    modelAfterCheckpoint: null,
    lastUsage: null,
    activePlannerSteps: [],
    firstActiveStep: null,
    firstStep: null,
    firstUser: null,
    userTextChars: 0,
    assistantTextChars: 0,
    thinkingChars: 0,
    toolCallChars: 0,
    toolResultChars: 0,
    systemMessageChars: 0,
    skillReadChars: 0,
    mediaCount: 0,
    mediaTokens: 0,
    toolUsage: new Map(),
    largeToolResults: { count: 0, tokens: 0 },
    pendingCalls: [],
    firstActiveUser: null,
    compactionCount: 0,
    checkpoints: [],
    lastCompactionBeforeTokens: null,
    lastCompactionAfterTokens: null,
    totalCompactionSavedTokens: 0,
    pendingCompactionBeforeTokens: null,
    topHeavySteps: [],
    activeUserTurns: 0,
    activeUserTurnSnapshots: [],
    awaitingTurnSnapshot: false,
    lastStepDriver: null,
    pendingStepDriver: null,
    systemMessageStepIndices: [],
    postCheckpointStepIndex: null,
    sessionInputTokens: 0,
    sessionCacheReadTokens: 0,
    sessionOutputTokens: 0,
    sessionPlannerSteps: 0,
    workspaceCandidateDirs: [],
  };
}

function cloneFoldState(state: FoldState): FoldState {
  return {
    ...state,
    activePlannerSteps: state.activePlannerSteps.map((step) => ({ ...step })),
    firstActiveStep: state.firstActiveStep === null ? null : { ...state.firstActiveStep },
    firstStep: state.firstStep === null ? null : { ...state.firstStep },
    firstUser: state.firstUser === null ? null : { ...state.firstUser },
    firstActiveUser:
      state.firstActiveUser === null ? null : { ...state.firstActiveUser },
    lastUsage: state.lastUsage === null ? null : { ...state.lastUsage },
    pendingCalls: state.pendingCalls.map((call) => ({ ...call })),
    topHeavySteps: state.topHeavySteps.map((step) => ({ ...step })),
    toolUsage: new Map(
      [...state.toolUsage.entries()].map(([name, usage]) => [name, { ...usage }]),
    ),
    largeToolResults: { ...state.largeToolResults },
    checkpoints: state.checkpoints.map((checkpoint) => ({ ...checkpoint })),
    activeUserTurnSnapshots: [...state.activeUserTurnSnapshots],
    lastStepDriver: state.lastStepDriver === null ? null : { ...state.lastStepDriver },
    pendingStepDriver:
      state.pendingStepDriver === null ? null : { ...state.pendingStepDriver },
    systemMessageStepIndices: [...state.systemMessageStepIndices],
    workspaceCandidateDirs: [...state.workspaceCandidateDirs],
  };
}

function resetActiveWindow(state: FoldState): void {
  state.activePlannerSteps = [];
  state.firstActiveStep = null;
  state.firstUser = null;
  state.firstActiveUser = null;
  state.userTextChars = 0;
  state.assistantTextChars = 0;
  state.thinkingChars = 0;
  state.toolCallChars = 0;
  state.toolResultChars = 0;
  state.systemMessageChars = 0;
  state.skillReadChars = 0;
  state.mediaCount = 0;
  state.mediaTokens = 0;
  state.toolUsage = new Map();
  state.largeToolResults = { count: 0, tokens: 0 };
  state.pendingCalls = [];
  state.topHeavySteps = [];
  state.activeUserTurns = 0;
  state.activeUserTurnSnapshots = [];
  state.awaitingTurnSnapshot = false;
  state.lastStepDriver = null;
  state.pendingStepDriver = null;
  state.systemMessageStepIndices = [];
  state.postCheckpointStepIndex = null;
}

type FoldOptions = {
  allowFirstStep: boolean;
  resolver: FullTextResolver;
  /** Conversation directory, used to resolve relative media URIs. */
  baseDir: string | null;
};

/** Tool names bubble up to the payload, so they are sanitized like titles. */
function sanitizedToolName(value: unknown): string {
  const raw = str(value);
  if (raw === null) return "Tool call";
  const clean = sanitizeTitle(raw, 40);
  return clean.length > 0 ? clean : "Tool call";
}

/** Extracts a display-only file basename from common tool argument keys. */
function argumentBasename(args: unknown): string | null {
  if (!isRecord(args)) return null;
  for (const key of [
    "file_path",
    "filePath",
    "TargetFile",
    "targetFile",
    "path",
    "Path",
    "AbsolutePath",
    "absolutePath",
    "file",
    "uri",
  ]) {
    const value = str(args[key]);
    if (value === null) continue;
    const unwrapped = unwrapToolArgString(value);
    const normalized = unwrapped.replace(/^file:\/\/\/?/i, "").replace(/\\/g, "/").trim();
    if (normalized.length === 0) continue;
    const base = normalized.split("/").filter((part) => part.length > 0).pop();
    if (base && base.length > 0 && base.length <= 120) return base;
  }
  return null;
}

/** Label for a tool call: tool name plus a redacted file basename. */
function toolCallLabel(call: unknown): string {
  if (!isRecord(call)) return "Tool call";
  const name = sanitizedToolName(call.name);
  const basename = argumentBasename(call.args);
  if (basename === null) return name;
  return `${name}: ${sanitizeTitle(basename, 30)}`;
}

/** One entry per tool call, aligned with the following `GENERIC` results. */
function describeToolCalls(toolCalls: readonly unknown[]): PendingToolCall[] {
  return toolCalls.map((call) => {
    if (!isRecord(call)) return { label: "Tool call", skillRead: false, name: null };
    const rawName = (str(call.name) ?? "").trim();
    const name =
      rawName.length === 0
        ? null
        : rawName.length > MAX_TOOL_NAME_CHARS
          ? rawName.slice(0, MAX_TOOL_NAME_CHARS)
          : rawName;
    const lower = rawName.toLowerCase();
    const looksLikeFileRead = lower.includes("read") || lower.includes("view");
    return {
      label: toolCallLabel(call),
      skillRead: looksLikeFileRead && /skill\.md/i.test(safeStringify(call.args)),
      name,
    };
  });
}

/** Keeps the five heaviest entries of the active window, sorted descending. */
function pushHeavyStep(state: FoldState, step: TopHeavyStep): void {
  if (!Number.isFinite(step.tokens) || step.tokens <= 0) return;
  const label = sanitizeTitle(step.label, 60);
  if (label.length === 0) return;

  const entry: TopHeavyStep = {
    stepIndex: step.stepIndex,
    kind: step.kind,
    label,
    tokens: Math.round(step.tokens),
    estimated: true,
  };

  const list = state.topHeavySteps;
  const index = list.findIndex((candidate) => entry.tokens > candidate.tokens);
  if (index === -1) list.push(entry);
  else list.splice(index, 0, entry);
  if (list.length > 5) list.length = 5;
}

/** Estimate for one text blob, in tokens. */
function textTokens(chars: number): number {
  return estimateTokensFromChars(chars);
}

/** Code-point length of an optional string (never UTF-16 `.length`). */
function countChars(text: string | null): number {
  return text === null ? 0 : countCodePoints(text);
}

/**
 * Remembers the heaviest step seen since the last token-bearing request.
 *
 * Only a redacted label, a kind and a rounded token estimate are retained, so
 * the incremental `append` path and a cold `reparse` select the same winner.
 */
function recordDriverCandidate(
  state: FoldState,
  kind: TopHeavyStepKind,
  label: string,
  tokens: number,
): void {
  if (!Number.isFinite(tokens) || tokens <= 0) return;
  const clean = sanitizeTitle(label, 60);
  if (clean.length === 0) return;

  const rounded = Math.round(tokens);
  const current = state.pendingStepDriver;
  if (current === null || rounded > current.tokens) {
    state.pendingStepDriver = { label: clean, kind, tokens: rounded };
  }
}

/** Model names are the only free-form strings exposed; keep them clean. */
function sanitizeModelName(value: unknown): string | null {
  const raw = str(value);
  if (raw === null) return null;
  const cleaned = sanitizeTitle(raw, 100);
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Adds one call or result to the per-tool usage map.
 *
 * The raw name (trimmed and capped) is the join key for the v0.6.0 hygiene
 * panels; an absent name is skipped rather than bucketed as "unknown".
 */
function touchToolUsage(
  state: FoldState,
  rawName: string | null,
  delta: {
    calls?: number;
    chars?: number;
    tokens?: number;
    results?: number;
    resultTokens?: number;
  },
): void {
  if (rawName === null) return;
  const name = rawName.trim().slice(0, MAX_TOOL_NAME_CHARS);
  if (name.length === 0) return;

  let entry = state.toolUsage.get(name);
  if (entry === undefined) {
    entry = { name, calls: 0, chars: 0, tokens: 0, results: 0, resultTokens: 0 };
    state.toolUsage.set(name, entry);
  }
  if (delta.calls !== undefined) entry.calls += delta.calls;
  if (delta.chars !== undefined) entry.chars += delta.chars;
  if (delta.tokens !== undefined) entry.tokens += delta.tokens;
  if (delta.results !== undefined) entry.results += delta.results;
  if (delta.resultTokens !== undefined) entry.resultTokens += delta.resultTokens;
}

function applyRecord(state: FoldState, record: RawRecord, options: FoldOptions): void {
  const type = str(record.type);
  if (type === null) return;

  const stepIndex = num(record.step_index);

  switch (type) {
    case "SYSTEM_MESSAGE": {
      const { content } = resolveRecordText(record, options.resolver);
      state.systemMessageChars += countChars(content);
      if (stepIndex !== null) state.systemMessageStepIndices.push(stepIndex);
      break;
    }

    case "USER_INPUT": {
      const { content } = resolveRecordText(record, options.resolver);
      const textChars = countChars(content);
      const media = mediaTokensOfRecord(record, options.baseDir);

      state.userTextChars += textChars;
      state.mediaCount += media.count;
      state.mediaTokens += media.tokens;

      if (options.allowFirstStep && state.firstStep === null && state.firstUser === null) {
        state.firstUser = { textChars, mediaTokens: media.tokens };
      }
      if (state.firstActiveUser === null && state.activePlannerSteps.length === 0) {
        state.firstActiveUser = { textChars, mediaTokens: media.tokens };
      }

      pushHeavyStep(state, {
        stepIndex: stepIndex ?? 0,
        kind: "user",
        label: "User message",
        tokens: textTokens(textChars) + media.tokens,
        estimated: true,
      });

      // The next token-bearing step snapshots the prompt size for this turn.
      state.activeUserTurns += 1;
      state.awaitingTurnSnapshot = true;
      recordDriverCandidate(
        state,
        "user",
        "User message",
        textTokens(textChars) + media.tokens,
      );
      break;
    }

    case "PLANNER_RESPONSE": {
      const { content, thinking, toolCalls } = resolveRecordText(record, options.resolver);
      const inputTokens = num(record.input_tokens);
      const cacheReadTokens = num(record.cache_read_tokens) ?? 0;
      const outputTokens = num(record.output_tokens) ?? 0;
      const model = sanitizeModelName(record.model);

      state.sawPlanner = true;
      if (inputTokens !== null) state.sawTokens = true;
      if (model !== null) state.sawModel = true;

      if (model !== null) {
        if (state.hasCheckpoint) state.modelAfterCheckpoint = model;
        else state.modelBeforeCheckpoint = model;
      }

      if (inputTokens !== null) {
        // The first token-bearing step after a checkpoint measures how much
        // the compaction actually saved.
        if (state.hasCheckpoint && state.activePlannerSteps.length === 0) {
          const afterTokens = inputTokens + cacheReadTokens;
          state.lastCompactionAfterTokens = afterTokens;
          if (state.pendingCompactionBeforeTokens !== null) {
            state.totalCompactionSavedTokens += Math.max(
              0,
              state.pendingCompactionBeforeTokens - afterTokens,
            );
            state.pendingCompactionBeforeTokens = null;
          }
          // Mirror the same numbers into the checkpoint list (v0.6.0 autopsy).
          const lastCheckpoint = state.checkpoints[state.checkpoints.length - 1];
          if (lastCheckpoint !== undefined && lastCheckpoint.afterTokens === null) {
            lastCheckpoint.afterTokens = afterTokens;
            lastCheckpoint.savedTokens =
              lastCheckpoint.beforeTokens === null
                ? null
                : Math.max(0, lastCheckpoint.beforeTokens - afterTokens);
          }
        }

        const step: PlannerStepInfo = {
          stepIndex: stepIndex ?? 0,
          inputTokens,
          cacheReadTokens,
          outputTokens,
          model,
          createdAt: str(record.created_at),
        };

        state.lastUsage = {
          inputTokens,
          cacheReadTokens,
          outputTokens,
          stepIndex: stepIndex ?? 0,
          createdAt: str(record.created_at),
        };

        if (state.hasCheckpoint && state.activePlannerSteps.length === 0) {
          state.postCheckpointStepIndex = stepIndex ?? 0;
        }

        const totalTokens = inputTokens + cacheReadTokens;
        if (state.awaitingTurnSnapshot) {
          state.activeUserTurnSnapshots.push(totalTokens);
          state.awaitingTurnSnapshot = false;
        } else if (state.activeUserTurnSnapshots.length > 0) {
          state.activeUserTurnSnapshots[state.activeUserTurnSnapshots.length - 1] =
            totalTokens;
        }

        // Session totals accumulate across checkpoints and survive resets.
        state.sessionInputTokens += inputTokens;
        state.sessionCacheReadTokens += cacheReadTokens;
        state.sessionOutputTokens += outputTokens;
        state.sessionPlannerSteps += 1;

        // Freeze the heaviest step of the interval that just ended. The
        // candidates recorded below belong to the next interval.
        state.lastStepDriver = state.pendingStepDriver;
        state.pendingStepDriver = null;

        state.activePlannerSteps.push(step);
        if (state.firstActiveStep === null) state.firstActiveStep = step;

        if (
          options.allowFirstStep &&
          state.firstStep === null &&
          !state.hasCheckpoint
        ) {
          state.firstStep = {
            stepIndex: stepIndex ?? 0,
            totalTokens: inputTokens + cacheReadTokens,
            userTextChars: state.firstUser?.textChars ?? 0,
            userMediaTokens: state.firstUser?.mediaTokens ?? 0,
            model,
            createdAt: str(record.created_at),
          };
        }
      }

      const contentChars = countChars(content);
      const thinkingChars = countChars(thinking);
      state.assistantTextChars += contentChars;
      state.thinkingChars += thinkingChars;

      recordDriverCandidate(
        state,
        "assistant",
        "Assistant reply",
        textTokens(contentChars + thinkingChars),
      );

      pushHeavyStep(state, {
        stepIndex: stepIndex ?? 0,
        kind: "assistant",
        label: "Assistant reply",
        tokens: textTokens(contentChars + thinkingChars),
        estimated: true,
      });

      const calls = Array.isArray(toolCalls) ? toolCalls : [];
      for (const call of calls) {
        if (!isRecord(call)) continue;
        const callChars =
          countChars(str(call.name)) + countCodePoints(safeStringify(call.args));
        state.toolCallChars += callChars;
        touchToolUsage(state, str(call.name), {
          calls: 1,
          chars: callChars,
          tokens: textTokens(callChars),
        });

        pushHeavyStep(state, {
          stepIndex: stepIndex ?? 0,
          kind: "tool_call",
          label: toolCallLabel(call),
          tokens: textTokens(callChars),
          estimated: true,
        });
        recordDriverCandidate(state, "tool_call", toolCallLabel(call), textTokens(callChars));
      }
      collectWorkspaceCandidates(state, calls);
      // Results are matched positionally to the calls of the latest planner.
      state.pendingCalls = describeToolCalls(calls);
      break;
    }

    case "GENERIC": {
      const { content } = resolveRecordText(record, options.resolver);
      const chars = countChars(content);
      const media = mediaTokensOfRecord(record, options.baseDir);

      state.toolResultChars += chars;
      state.mediaCount += media.count;
      state.mediaTokens += media.tokens;

      const pending =
        state.pendingCalls.length > 0 ? state.pendingCalls.shift() : null;
      const isSkillRead = pending?.skillRead === true;
      if (isSkillRead) state.skillReadChars += chars;

      const resultTokens = textTokens(chars) + media.tokens;
      if (pending?.name != null) {
        touchToolUsage(state, pending.name, { results: 1, resultTokens });
      }
      if (resultTokens >= LARGE_TOOL_RESULT_TOKENS) {
        state.largeToolResults.count += 1;
        state.largeToolResults.tokens += resultTokens;
      }

      pushHeavyStep(state, {
        stepIndex: stepIndex ?? 0,
        kind: "tool_result",
        label: pending ? `Result: ${pending.label}` : "Tool result",
        tokens: resultTokens,
        estimated: true,
      });
      recordDriverCandidate(
        state,
        "tool_result",
        pending ? `Result: ${pending.label}` : "Tool result",
        resultTokens,
      );
      break;
    }

    case "CHECKPOINT": {
      const { content } = resolveRecordText(record, options.resolver);
      const inputTokens = num(record.input_tokens);
      const cacheReadTokens = num(record.cache_read_tokens) ?? 0;

      // Token-bearing checkpoints describe the pre-compaction context; when
      // absent, the last working step is the best honest estimate.
      const beforeTokens =
        inputTokens !== null
          ? inputTokens + cacheReadTokens
          : state.lastUsage === null
            ? null
            : state.lastUsage.inputTokens + state.lastUsage.cacheReadTokens;

      // A checkpoint is a compaction boundary, never a working turn: even when
      // it carries `input_tokens`, those are not counted as usage.
      state.hasCheckpoint = true;
      state.checkpointStepIndex = stepIndex;
      const contentChars = countChars(content);
      state.checkpointContentChars = contentChars;
      state.modelBeforeCheckpoint = state.modelAfterCheckpoint ?? state.modelBeforeCheckpoint;
      state.modelAfterCheckpoint = null;

      state.compactionCount += 1;
      state.checkpoints.push({
        stepIndex,
        beforeTokens,
        afterTokens: null,
        savedTokens: null,
      });
      state.lastCompactionBeforeTokens = beforeTokens;
      state.lastCompactionAfterTokens = null;
      state.pendingCompactionBeforeTokens = beforeTokens;

      resetActiveWindow(state);

      pushHeavyStep(state, {
        stepIndex: stepIndex ?? 0,
        kind: "checkpoint",
        label: "Checkpoint summary",
        tokens: textTokens(contentChars),
        estimated: true,
      });
      // The summary is part of the next interval's input, not this one's.
      recordDriverCandidate(
        state,
        "checkpoint",
        "Checkpoint summary",
        textTokens(contentChars),
      );
      break;
    }

    default:
      break; // Unknown record types are ignored.
  }
}

/* -------------------------------------------------------------------------- */
/* Byte-range helpers                                                         */
/* -------------------------------------------------------------------------- */

function readRange(filePath: string, start: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const descriptor = openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    let total = 0;
    while (total < length) {
      const read = readSync(descriptor, buffer, total, length - total, start + total);
      if (read <= 0) break; // EOF
      total += read;
    }
    return buffer.subarray(0, total);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Splits a byte range into complete lines. A trailing line without `\n` is
 * dropped, and `endOffset` points right after the last complete newline so an
 * incremental read can pick the partial line up later.
 */
function splitCompleteLines(
  buffer: Buffer,
  baseOffset: number,
): { lines: LineChunk[]; endOffset: number } {
  const lastNewline = buffer.lastIndexOf(0x0a);
  if (lastNewline < 0) return { lines: [], endOffset: baseOffset };

  const complete = buffer.subarray(0, lastNewline + 1);
  const rawLines = complete.toString("utf8").split("\n");
  rawLines.pop(); // The trailing "" after the final newline.

  const lines: LineChunk[] = rawLines.map((text) => ({ text }));

  return { lines, endOffset: baseOffset + complete.length };
}

type ParsedTail = {
  lines: string[];
  isPartial: boolean;
  lastByteOffset: number;
  appendable: boolean;
  readFromStart: boolean;
};

/** Reads the whole file (small) or a bounded tail (large). */
function readLinesForParse(filePath: string, size: number): ParsedTail {
  const large = size > MAX_ACTIVE_READ_BYTES;
  let readStart = large ? Math.max(0, size - MAX_ACTIVE_READ_BYTES) : 0;
  let buffer = readRange(filePath, readStart, size - readStart);

  if (large && readStart > 0) {
    // If the byte just before the window is a newline, the window already
    // begins on a line boundary and nothing has to be dropped.
    const previous = readRange(filePath, readStart - 1, 1);
    const startsAtLineBoundary = previous.length === 1 && previous[0] === 0x0a;

    if (!startsAtLineBoundary) {
      const firstNewline = buffer.indexOf(0x0a);
      if (firstNewline < 0) {
        // One giant line with no boundary in the tail: nothing can be parsed.
        return {
          lines: [],
          isPartial: true,
          lastByteOffset: size,
          appendable: false,
          readFromStart: false,
        };
      }
      const drop = firstNewline + 1;
      readStart += drop;
      buffer = buffer.subarray(drop);
    }
  }

  const { lines: chunks, endOffset } = splitCompleteLines(buffer, readStart);

  if (!large && readStart === 0 && chunks.length === 0 && size > 0) {
    // A whole file that is exactly one JSON record without a trailing newline.
    const single = buffer.toString("utf8");
    if (parseRecord(single) !== null) {
      return {
        lines: [single],
        isPartial: false,
        lastByteOffset: size,
        appendable: true,
        readFromStart: true,
      };
    }
  }

  let isPartial = false;
  if (large) {
    // Reverse search: the active window starts at the last byte-ranged
    // checkpoint, so older checkpoints do not matter.
    let foundCheckpoint = false;
    for (let index = chunks.length - 1; index >= 0; index -= 1) {
      const record = parseRecord(chunks[index].text);
      if (record !== null && str(record.type) === "CHECKPOINT") {
        foundCheckpoint = true;
        break;
      }
    }
    isPartial = !foundCheckpoint;
  }

  return {
    lines: chunks.map((chunk) => chunk.text),
    isPartial,
    lastByteOffset: endOffset,
    appendable: true,
    readFromStart: readStart === 0,
  };
}

function computeFirstStep(
  lines: readonly string[],
  baseDir: string | null,
): FirstStepInfo | null {
  let user: { textChars: number; mediaTokens: number } | null = null;

  for (const line of lines) {
    const record = parseRecord(line);
    if (record === null) continue;

    const type = str(record.type);
    if (type === "CHECKPOINT") return null;

    if (type === "USER_INPUT") {
      if (user === null) {
        const { content } = resolveRecordText(record, NO_FULL_TEXT);
        const media = mediaTokensOfRecord(record, baseDir);
        user = { textChars: countChars(content), mediaTokens: media.tokens };
      }
      continue;
    }

    if (type === "PLANNER_RESPONSE") {
      const inputTokens = num(record.input_tokens);
      if (inputTokens === null) continue;
      const cacheReadTokens = num(record.cache_read_tokens) ?? 0;

      return {
        stepIndex: num(record.step_index) ?? 0,
        totalTokens: inputTokens + cacheReadTokens,
        userTextChars: user?.textChars ?? 0,
        userMediaTokens: user?.mediaTokens ?? 0,
        model: str(record.model)?.trim() || null,
        createdAt: str(record.created_at),
      };
    }
  }

  return null;
}

/** Reads the head of the file to calibrate `firstStep` when the tail was read. */
function readFirstStepFromHead(
  filePath: string,
  size: number,
  baseDir: string | null,
): FirstStepInfo | null {
  const length = Math.min(size, HEAD_READ_BYTES);
  if (length <= 0) return null;

  const buffer = readRange(filePath, 0, length);
  const { lines } = splitCompleteLines(buffer, 0);

  if (lines.length === 0) {
    // A small file with no trailing newline is still a single valid record.
    if (size <= HEAD_READ_BYTES) {
      return computeFirstStep([buffer.toString("utf8")], baseDir);
    }
    return null;
  }

  return computeFirstStep(lines.map((line) => line.text), baseDir);
}

/**
 * Conversation directory: `<brain>/<id>/.system_generated/logs/transcript.jsonl`
 * → `<brain>/<id>`. Relative media URIs (`.tempmediaStorage/...`) live there.
 *
 * Flat fixtures (`<tmp>/dir/transcript.jsonl`) keep their own directory so
 * media resolution never escapes the fixture root.
 */
function conversationBaseDir(transcriptFile: string): string {
  const logsDir = path.dirname(transcriptFile);
  const sysDir = path.dirname(logsDir);
  if (
    path.basename(logsDir).toLowerCase() === "logs" &&
    path.basename(sysDir).toLowerCase() === ".system_generated"
  ) {
    return path.resolve(sysDir, "..");
  }
  return path.resolve(logsDir);
}

/* -------------------------------------------------------------------------- */
/* Snapshot                                                                   */
/* -------------------------------------------------------------------------- */

function buildAnalysis(
  state: FoldState,
  isPartial: boolean,
  readFromStart: boolean,
): TranscriptAnalysis {
  let model: string | null = null;
  let inherited = false;

  if (state.modelAfterCheckpoint !== null) {
    model = state.modelAfterCheckpoint;
  } else if (state.modelBeforeCheckpoint !== null) {
    model = state.modelBeforeCheckpoint;
    inherited = state.hasCheckpoint;
  }

  const generation: TranscriptGeneration = !state.sawPlanner
    ? "unknown"
    : !state.sawTokens
      ? "gen1"
      : !state.sawModel
        ? "gen2"
        : "gen3";

  const lastUsage = state.lastUsage === null ? null : { ...state.lastUsage };
  const lastTurnDenominator =
    lastUsage === null ? 0 : lastUsage.inputTokens + lastUsage.cacheReadTokens;
  const lastTurnHitRate =
    lastUsage !== null && lastTurnDenominator > 0
      ? lastUsage.cacheReadTokens / lastTurnDenominator
      : null;

  const lastCompactionBeforeTokens = state.lastCompactionBeforeTokens;
  const lastCompactionAfterTokens = state.lastCompactionAfterTokens;

  return {
    generation,
    isPartial,
    hasCheckpoint: state.hasCheckpoint,
    checkpointStepIndex: state.checkpointStepIndex,
    model,
    modelInheritedBeforeCheckpoint: inherited,
    lastUsage,
    lastTurnHitRate,
    activePlannerSteps: state.activePlannerSteps.map((step) => ({ ...step })),
    userTextChars: state.userTextChars,
    assistantTextChars: state.assistantTextChars,
    thinkingChars: state.thinkingChars,
    toolCallChars: state.toolCallChars,
    toolResultChars: state.toolResultChars,
    systemMessageChars: state.systemMessageChars,
    checkpointContentChars: state.checkpointContentChars,
    skillReadChars: state.skillReadChars,
    mediaCount: state.mediaCount,
    mediaTokens: state.mediaTokens,
    firstStep: state.firstStep === null ? null : { ...state.firstStep },
    firstActiveStep: state.firstActiveStep === null ? null : { ...state.firstActiveStep },
    firstActiveUserTextChars: state.firstActiveUser?.textChars ?? 0,
    firstActiveUserMediaTokens: state.firstActiveUser?.mediaTokens ?? 0,
    compactionCount: state.compactionCount,
    checkpoints: state.checkpoints.map((checkpoint) => ({ ...checkpoint })),
    lastCompactionBeforeTokens,
    lastCompactionAfterTokens,
    totalCompactionSavedTokens: state.totalCompactionSavedTokens,
    isPostCompaction:
      state.hasCheckpoint && state.activePlannerSteps.length === 0,
    topHeavySteps: state.topHeavySteps.map((step) => ({ ...step })),
    activeUserTurns: state.activeUserTurns,
    activeUserTurnSnapshots: [...state.activeUserTurnSnapshots],
    lastStepDriver: state.lastStepDriver === null ? null : { ...state.lastStepDriver },
    systemMessageStepIndices: [...state.systemMessageStepIndices],
    postCheckpointStepIndex: state.postCheckpointStepIndex,
    sessionInputTokens: state.sessionInputTokens,
    sessionCacheReadTokens: state.sessionCacheReadTokens,
    sessionOutputTokens: state.sessionOutputTokens,
    sessionPlannerSteps: state.sessionPlannerSteps,
    sessionTotalsPartial: !readFromStart || isPartial,
    toolUsage: [...state.toolUsage.values()]
      .map((usage) => ({ ...usage }))
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)),
    largeToolResults: { ...state.largeToolResults },
    detectedWorkspaceDir: detectWorkspaceDir(state.workspaceCandidateDirs),
  };
}

function cloneAnalysis(analysis: TranscriptAnalysis): TranscriptAnalysis {
  return {
    ...analysis,
    lastUsage: analysis.lastUsage === null ? null : { ...analysis.lastUsage },
    activePlannerSteps: analysis.activePlannerSteps.map((step) => ({ ...step })),
    firstStep: analysis.firstStep === null ? null : { ...analysis.firstStep },
    firstActiveStep:
      analysis.firstActiveStep === null ? null : { ...analysis.firstActiveStep },
    topHeavySteps: analysis.topHeavySteps.map((step) => ({ ...step })),
    activeUserTurnSnapshots: [...analysis.activeUserTurnSnapshots],
    checkpoints: (analysis.checkpoints ?? []).map((checkpoint) => ({ ...checkpoint })),
    toolUsage: (analysis.toolUsage ?? []).map((usage) => ({ ...usage })),
    largeToolResults:
      analysis.largeToolResults === undefined
        ? undefined
        : { ...analysis.largeToolResults },
    lastStepDriver:
      analysis.lastStepDriver === null ? null : { ...analysis.lastStepDriver },
    systemMessageStepIndices: [...analysis.systemMessageStepIndices],
  };
}

/** Zeroed analysis used when no conversation (or no transcript) is available. */
export function emptyTranscriptAnalysis(): TranscriptAnalysis {
  return buildAnalysis(createEmptyState(), false, true);
}

/* -------------------------------------------------------------------------- */
/* Cache                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Touches `key` in a Map-backed LRU and evicts the oldest entries until both
 * the entry count and the byte budget fit.
 */
function touchLru<K extends string, V>(
  cache: Map<K, V>,
  key: K,
  maxSize: number,
  budget?: CacheBudget,
): void {
  // `has` keeps the helper correct for maps whose values may be `undefined`.
  if (!cache.has(key)) return;
  const value = cache.get(key) as V;
  cache.delete(key);
  cache.set(key, value);
  while (
    cache.size > maxSize ||
    (budget !== undefined && budget.bytes > budget.maxBytes)
  ) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
    budget?.release(oldest, "evict");
  }
}

type CacheEntry = {
  mtimeMs: number;
  size: number;
  lastByteOffset: number;
  appendable: boolean;
  /** `true` when the cached state covers the file from byte 0. */
  readFromStart: boolean;
  isPartial: boolean;
  state: FoldState;
  snapshot: TranscriptAnalysis;
};

/**
 * Per-file incremental cache.
 *
 * - `(mtimeMs, size)` unchanged → cached snapshot, zero file reads;
 * - the file grew → only the bytes after `lastByteOffset` are parsed, and a
 *   newly appended `CHECKPOINT` resets the accumulated active-window metrics;
 * - the file shrank → full reparse.
 */
export class TranscriptCache {
  private readonly entries = new Map<string, CacheEntry>();
  /** Byte-offset indexes for `transcript_full.jsonl`, keyed by file path. */
  private readonly fullTextIndexes: FullTextIndexStore = new Map();
  private readonly entryBudget: CacheBudget;
  private readonly indexBudget: CacheBudget;

  /**
   * `totalBytes` is the whole footprint of this instance; transcript analyses
   * and full-text indexes each receive their normal share of it.
   */
  constructor(totalBytes?: number) {
    const total = totalBytes ?? transcriptBudgetSettings.totalBytes;
    this.entryBudget = createCacheBudget(budgetBytesFor("transcripts", total));
    this.indexBudget = createCacheBudget(budgetBytesFor("fullText", total));
  }

  /** Number of cached transcript entries (bounded by the LRU). */
  get size(): number {
    return this.entries.size;
  }

  /** Number of cached full-text indexes (bounded by the LRU). */
  get fullTextIndexSize(): number {
    return this.fullTextIndexes.size;
  }

  /** Byte/entry accounting of both caches (tests and `perf --open`). */
  stats(): { entries: CacheBudgetStats; fullText: CacheBudgetStats } {
    return {
      entries: this.entryBudget.stats(),
      fullText: this.indexBudget.stats(),
    };
  }

  /** Removes every cached file (mainly for tests and settings changes). */
  clear(): void {
    for (const key of this.entries.keys()) this.entryBudget.release(key, "clear");
    for (const key of this.fullTextIndexes.keys()) {
      this.indexBudget.release(key, "clear");
    }
    this.entries.clear();
    this.fullTextIndexes.clear();
  }

  /**
   * Stores one analysis entry under both limits. An entry larger than the whole
   * budget is served but not cached, so one huge transcript cannot flush every
   * other file.
   */
  private storeEntry(filePath: string, entry: CacheEntry): void {
    if (this.entryBudget.charge(filePath, estimateEntryBytes(entry))) {
      this.entries.set(filePath, entry);
    } else {
      this.entries.delete(filePath);
      this.entryBudget.release(filePath, "delete");
    }
    touchLru(this.entries, filePath, MAX_TRANSCRIPT_CACHE_ENTRIES, this.entryBudget);
  }

  analyze(filePath: string): TranscriptAnalysis {
    const stats = statSync(filePath);
    if (!stats.isFile()) {
      throw new Error(`Not a transcript file: ${filePath}`);
    }

    const cached = this.entries.get(filePath);
    if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
      this.entryBudget.hit();
      touchLru(this.entries, filePath, MAX_TRANSCRIPT_CACHE_ENTRIES, this.entryBudget);
      return cloneAnalysis(cached.snapshot);
    }

    // Crossing the 4 MiB limit turns a full read into a bounded-tail read.
    // Reparse once so a warm process reports the same partial state as a cold
    // start instead of depending on server uptime.
    if (cached && cached.readFromStart && stats.size > MAX_ACTIVE_READ_BYTES) {
      return cloneAnalysis(this.reparse(filePath, stats.mtimeMs, stats.size));
    }

    if (
      cached &&
      cached.appendable &&
      stats.size > cached.size &&
      cached.lastByteOffset <= stats.size
    ) {
      const appended = this.append(filePath, cached, stats.mtimeMs, stats.size);
      if (appended !== null) return cloneAnalysis(appended);

      // No complete new line yet: remember the new metadata but keep the
      // offset so the partial line is re-read once it is terminated.
      this.storeEntry(filePath, {
        ...cached,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
      });
      return cloneAnalysis(cached.snapshot);
    }

    return cloneAnalysis(this.reparse(filePath, stats.mtimeMs, stats.size));
  }

  private append(
    filePath: string,
    cached: CacheEntry,
    mtimeMs: number,
    size: number,
  ): TranscriptAnalysis | null {
    const buffer = readRange(filePath, cached.lastByteOffset, size - cached.lastByteOffset);
    const { lines, endOffset } = splitCompleteLines(buffer, cached.lastByteOffset);
    if (lines.length === 0) return null;

    const state = cloneFoldState(cached.state);
    const baseDir = conversationBaseDir(filePath);
    const resolver = createFullTextResolver(
      filePath,
      this.fullTextIndexes,
      this.indexBudget,
    );
    for (const line of lines) {
      const record = parseRecord(line.text);
      if (record !== null) {
        applyRecord(state, record, {
          // A file parsed from byte 0 can still discover its first step here.
          allowFirstStep: cached.readFromStart,
          resolver,
          baseDir,
        });
      }
    }

    // A checkpoint inside the appended bytes makes the active window complete.
    const isPartial = cached.isPartial && !state.hasCheckpoint;
    const snapshot = buildAnalysis(state, isPartial, cached.readFromStart);

    this.storeEntry(filePath, {
      mtimeMs,
      size,
      lastByteOffset: endOffset,
      appendable: true,
      readFromStart: cached.readFromStart,
      isPartial,
      state,
      snapshot,
    });

    return snapshot;
  }

  private reparse(filePath: string, mtimeMs: number, size: number): TranscriptAnalysis {
    this.entryBudget.miss();
    const state = createEmptyState();

    if (size > 0) {
      const parsed = readLinesForParse(filePath, size);
      const baseDir = conversationBaseDir(filePath);
      const resolver = createFullTextResolver(
        filePath,
        this.fullTextIndexes,
        this.indexBudget,
      );

      for (const line of parsed.lines) {
        const record = parseRecord(line);
        if (record !== null) {
          applyRecord(state, record, {
            allowFirstStep: parsed.readFromStart,
            resolver,
            baseDir,
          });
        }
      }

      if (!parsed.readFromStart && state.firstStep === null) {
        state.firstStep = readFirstStepFromHead(filePath, size, baseDir);
      }

      const snapshot = buildAnalysis(state, parsed.isPartial, parsed.readFromStart);
      this.storeEntry(filePath, {
        mtimeMs,
        size,
        lastByteOffset: parsed.lastByteOffset,
        appendable: parsed.appendable,
        readFromStart: parsed.readFromStart,
        isPartial: parsed.isPartial,
        state,
        snapshot,
      });
      return snapshot;
    }

    const snapshot = buildAnalysis(state, false, true);
    this.storeEntry(filePath, {
      mtimeMs,
      size: 0,
      lastByteOffset: 0,
      appendable: true,
      readFromStart: true,
      isPartial: false,
      state,
      snapshot,
    });
    return snapshot;
  }
}

const transcriptBudgetSettings = readCacheBudget();

const sharedCache = new TranscriptCache();

/** Convenience wrapper around a process-wide {@link TranscriptCache}. */
export function analyzeTranscript(filePath: string): TranscriptAnalysis {
  return sharedCache.analyze(filePath);
}

/** Clears the process-wide cache. */
export function clearTranscriptCache(): void {
  sharedCache.clear();
}
