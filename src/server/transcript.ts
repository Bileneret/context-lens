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
 *
 * Only numbers and safe metadata leave this module — never raw text.
 */

import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { Stats } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeTitle } from "../shared/redact.ts";
import type { TopHeavyStep, TranscriptGeneration } from "../shared/types.ts";
import { estimateTokensFromChars } from "./tokens.ts";

/** Upper bound for a full/active read of `transcript.jsonl`. */
export const MAX_ACTIVE_READ_BYTES = 4 * 1024 * 1024;
/** How much of the start of the file is read to calibrate the first step. */
export const HEAD_READ_BYTES = 64 * 1024;
/** Fallback cost of one image when its dimensions cannot be read. */
export const DEFAULT_IMAGE_TOKENS = 560;
/** Lower bound for an image token estimate. */
export const MIN_IMAGE_TOKENS = 258;

/** One working request inside the active window. */
export type PlannerStepInfo = {
  stepIndex: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  model: string | null;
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
  lastCompactionBeforeTokens: number | null;
  lastCompactionAfterTokens: number | null;
  totalCompactionSavedTokens: number;
  /** `hasCheckpoint && activePlannerSteps.length === 0`. */
  isPostCompaction: boolean;
  /** Up to five heaviest steps/tool calls of the active window (redacted). */
  topHeavySteps: TopHeavyStep[];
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
  /** One entry per tool call of the most recent planner response. */
  pendingCalls: PendingToolCall[];
  /** First user message of the active window (for `systemBase` calibration). */
  firstActiveUser: { textChars: number; mediaTokens: number } | null;
  compactionCount: number;
  lastCompactionBeforeTokens: number | null;
  lastCompactionAfterTokens: number | null;
  totalCompactionSavedTokens: number;
  /** `before` of the last checkpoint whose first post-compaction step is unseen. */
  pendingCompactionBeforeTokens: number | null;
  topHeavySteps: TopHeavyStep[];
};

/** A tool call awaiting its result, with the `SKILL.md` heuristic resolved. */
type PendingToolCall = { label: string; skillRead: boolean };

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

function normalizeMediaUri(uri: string, baseDir: string | null): string | null {
  const trimmed = uri.trim();
  if (trimmed.length === 0) return null;

  if (trimmed.startsWith("file:")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }

  // Absolute Windows (`C:\`, `C:/`) or POSIX paths are used as-is; relative
  // paths (`.tempmediaStorage/...`) resolve against the conversation directory.
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    return path.resolve(trimmed);
  }
  return path.resolve(baseDir ?? process.cwd(), trimmed);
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
  while (index + 9 <= buffer.length) {
    if (buffer[index] !== 0xff) {
      index += 1;
      continue;
    }

    const marker = buffer[index + 1];
    // Standalone markers that carry no length field.
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      index += 2;
      continue;
    }

    const length = buffer.readUInt16BE(index + 2);
    if (length < 2) break;

    // SOF0/SOF1/SOF2 (and the rest of SOF family except DHT/JPG/DAC).
    const isStartOfFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isStartOfFrame) {
      const height = buffer.readUInt16BE(index + 5);
      const width = buffer.readUInt16BE(index + 7);
      if (width > 0 && height > 0) return { width, height };    }

    index += 2 + length;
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
  /** `type#step_index` -> byte range of that exact line. */
  ranges: Map<string, FullTextRange>;
};
type FullTextIndexStore = Map<string, FullTextIndex | null>;

const FULL_TEXT_INDEX_CHUNK = 1024 * 1024;

function indexFullTextLine(
  ranges: Map<string, FullTextRange>,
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
  ranges.set(`${typeMatch[1]}#${stepIndex}`, { start, end });
}

/**
 * Streams `transcript_full.jsonl` and records line byte offsets only.
 *
 * Full contents are never retained: the index is a few hundred kilobytes even
 * for a 20 MB file, and `createFullTextResolver` reads just the requested
 * lines with `readRange`.
 */
function buildFullTextIndex(fullPath: string, stats: Stats): FullTextIndex {
  const descriptor = openSync(fullPath, "r");
  try {
    const ranges = new Map<string, FullTextRange>();
    let position = 0;
    let carry = Buffer.alloc(0);
    let carryStart = 0;

    while (position < stats.size) {
      const length = Math.min(FULL_TEXT_INDEX_CHUNK, stats.size - position);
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
      indexFullTextLine(ranges, carry.toString("utf8"), carryStart, stats.size);
    }

    return { mtimeMs: stats.mtimeMs, size: stats.size, ranges };
  } finally {
    closeSync(descriptor);
  }
}

function createFullTextResolver(
  transcriptFile: string,
  store: FullTextIndexStore,
): FullTextResolver {
  const fullPath = path.join(path.dirname(transcriptFile), "transcript_full.jsonl");
  const recordCache = new Map<string, RawRecord | null>();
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
      index = cached;
      return index;
    }

    try {
      index = buildFullTextIndex(fullPath, stats);
    } catch {
      index = null;
    }
    store.set(fullPath, index);
    return index;
  };

  return (type, stepIndex) => {
    const key = `${type}#${stepIndex}`;
    if (recordCache.has(key)) return recordCache.get(key) ?? null;

    const built = ensureIndex();
    if (built === null) return null;

    const range = built.ranges.get(key);
    if (!range) {
      recordCache.set(key, null);
      return null;
    }

    const record = parseRecord(
      readRange(fullPath, range.start, range.end - range.start).toString("utf8"),
    );
    recordCache.set(key, record);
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
    pendingCalls: [],
    firstActiveUser: null,
    compactionCount: 0,
    lastCompactionBeforeTokens: null,
    lastCompactionAfterTokens: null,
    totalCompactionSavedTokens: 0,
    pendingCompactionBeforeTokens: null,
    topHeavySteps: [],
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
  state.pendingCalls = [];
  state.topHeavySteps = [];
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
  for (const key of ["file_path", "filePath", "path", "file", "uri"]) {
    const value = str(args[key]);
    if (value === null) continue;
    const normalized = value.replace(/^file:\/\/\/?/i, "").replace(/\\/g, "/").trim();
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
    if (!isRecord(call)) return { label: "Tool call", skillRead: false };
    const rawName = (str(call.name) ?? "").toLowerCase();
    const looksLikeFileRead = rawName.includes("read") || rawName.includes("view");
    return {
      label: toolCallLabel(call),
      skillRead: looksLikeFileRead && /skill\.md/i.test(safeStringify(call.args)),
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

/** Model names are the only free-form strings exposed; keep them clean. */
function sanitizeModelName(value: unknown): string | null {
  const raw = str(value);
  if (raw === null) return null;
  const cleaned = sanitizeTitle(raw, 100);
  return cleaned.length > 0 ? cleaned : null;
}

function applyRecord(state: FoldState, record: RawRecord, options: FoldOptions): void {
  const type = str(record.type);
  if (type === null) return;

  const stepIndex = num(record.step_index);

  switch (type) {
    case "SYSTEM_MESSAGE": {
      const { content } = resolveRecordText(record, options.resolver);
      state.systemMessageChars += content?.length ?? 0;
      break;
    }

    case "USER_INPUT": {
      const { content } = resolveRecordText(record, options.resolver);
      const textChars = content?.length ?? 0;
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
        }

        const step: PlannerStepInfo = {
          stepIndex: stepIndex ?? 0,
          inputTokens,
          cacheReadTokens,
          outputTokens,
          model,
        };

        state.lastUsage = {
          inputTokens,
          cacheReadTokens,
          outputTokens,
          stepIndex: stepIndex ?? 0,
          createdAt: str(record.created_at),
        };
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

      state.assistantTextChars += content?.length ?? 0;
      state.thinkingChars += thinking?.length ?? 0;

      pushHeavyStep(state, {
        stepIndex: stepIndex ?? 0,
        kind: "assistant",
        label: "Assistant reply",
        tokens: textTokens((content?.length ?? 0) + (thinking?.length ?? 0)),
        estimated: true,
      });

      const calls = Array.isArray(toolCalls) ? toolCalls : [];
      for (const call of calls) {
        if (!isRecord(call)) continue;
        const callChars =
          (str(call.name)?.length ?? 0) + safeStringify(call.args).length;
        state.toolCallChars += callChars;

        pushHeavyStep(state, {
          stepIndex: stepIndex ?? 0,
          kind: "tool_call",
          label: toolCallLabel(call),
          tokens: textTokens(callChars),
          estimated: true,
        });
      }
      // Results are matched positionally to the calls of the latest planner.
      state.pendingCalls = describeToolCalls(calls);
      break;
    }

    case "GENERIC": {
      const { content } = resolveRecordText(record, options.resolver);
      const chars = content?.length ?? 0;
      const media = mediaTokensOfRecord(record, options.baseDir);

      state.toolResultChars += chars;
      state.mediaCount += media.count;
      state.mediaTokens += media.tokens;

      const pending =
        state.pendingCalls.length > 0 ? state.pendingCalls.shift() : null;
      const isSkillRead = pending?.skillRead === true;
      if (isSkillRead) state.skillReadChars += chars;

      pushHeavyStep(state, {
        stepIndex: stepIndex ?? 0,
        kind: "tool_result",
        label: pending ? `Result: ${pending.label}` : "Tool result",
        tokens: textTokens(chars) + media.tokens,
        estimated: true,
      });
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
      state.checkpointContentChars = content?.length ?? 0;
      state.modelBeforeCheckpoint = state.modelAfterCheckpoint ?? state.modelBeforeCheckpoint;
      state.modelAfterCheckpoint = null;

      state.compactionCount += 1;
      state.lastCompactionBeforeTokens = beforeTokens;
      state.lastCompactionAfterTokens = null;
      state.pendingCompactionBeforeTokens = beforeTokens;

      resetActiveWindow(state);

      pushHeavyStep(state, {
        stepIndex: stepIndex ?? 0,
        kind: "checkpoint",
        label: "Checkpoint summary",
        tokens: textTokens(content?.length ?? 0),
        estimated: true,
      });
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
        user = { textChars: content?.length ?? 0, mediaTokens: media.tokens };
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
 */
function conversationBaseDir(transcriptFile: string): string {
  return path.resolve(path.dirname(transcriptFile), "..", "..");
}

/* -------------------------------------------------------------------------- */
/* Snapshot                                                                   */
/* -------------------------------------------------------------------------- */

function buildAnalysis(state: FoldState, isPartial: boolean): TranscriptAnalysis {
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
    lastCompactionBeforeTokens,
    lastCompactionAfterTokens,
    totalCompactionSavedTokens: state.totalCompactionSavedTokens,
    isPostCompaction:
      state.hasCheckpoint && state.activePlannerSteps.length === 0,
    topHeavySteps: state.topHeavySteps.map((step) => ({ ...step })),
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
  };
}

/** Zeroed analysis used when no conversation (or no transcript) is available. */
export function emptyTranscriptAnalysis(): TranscriptAnalysis {
  return buildAnalysis(createEmptyState(), false);
}

/* -------------------------------------------------------------------------- */
/* Cache                                                                      */
/* -------------------------------------------------------------------------- */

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

  /** Removes every cached file (mainly for tests and settings changes). */
  clear(): void {
    this.entries.clear();
    this.fullTextIndexes.clear();
  }

  analyze(filePath: string): TranscriptAnalysis {
    const stats = statSync(filePath);
    if (!stats.isFile()) {
      throw new Error(`Not a transcript file: ${filePath}`);
    }

    const cached = this.entries.get(filePath);
    if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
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
      this.entries.set(filePath, {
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
    const resolver = createFullTextResolver(filePath, this.fullTextIndexes);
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
    const snapshot = buildAnalysis(state, isPartial);

    this.entries.set(filePath, {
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
    const state = createEmptyState();

    if (size > 0) {
      const parsed = readLinesForParse(filePath, size);
      const baseDir = conversationBaseDir(filePath);
      const resolver = createFullTextResolver(filePath, this.fullTextIndexes);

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

      const snapshot = buildAnalysis(state, parsed.isPartial);
      this.entries.set(filePath, {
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

    const snapshot = buildAnalysis(state, false);
    this.entries.set(filePath, {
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

const sharedCache = new TranscriptCache();

/** Convenience wrapper around a process-wide {@link TranscriptCache}. */
export function analyzeTranscript(filePath: string): TranscriptAnalysis {
  return sharedCache.analyze(filePath);
}

/** Clears the process-wide cache. */
export function clearTranscriptCache(): void {
  sharedCache.clear();
}
