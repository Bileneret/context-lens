/**
 * Context handoff builder ("fake compact").
 *
 * Produces a compact, redacted Markdown summary that can be pasted into a
 * fresh chat, so the user can continue without re-reading the whole thread.
 * The module is synchronous, strictly read-only, on demand, offline, and
 * non-throwing: every filesystem/JSON/parse failure degrades to an empty
 * section, and a missing transcript still yields a valid payload.
 *
 * Reads are bounded: the main log is capped at `MAX_ACTIVE_READ_BYTES`, and
 * `transcript_full.jsonl` is streamed in ~1 MiB chunks with a hard scan cap.
 * Every free-form string is redacted before it reaches the Markdown.
 */

import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { REDACTED, redactTextWithCount, sanitizeTitle } from "../shared/redact.ts";
import type { HandoffMode, HandoffSummaryPayload, Language } from "../shared/types.ts";
import { SCHEMA_VERSION } from "../shared/types.ts";
import { estimateTokensFromChars } from "./tokens.ts";
import { MAX_ACTIVE_READ_BYTES, unwrapToolArgString } from "./transcript.ts";

/**
 * Hard upper bound for the generated Markdown, in characters.
 *
 * A guard against pathological inputs only: the real limit is byte-based
 * ({@link INLINE_HANDOFF_BYTES}) and is enforced on the serialized payload.
 */
export const MAX_HANDOFF_CHARS = 500_000;

/**
 * Inline limit for the serialized payload (F-0.6.0.5): 1 MiB minus 8 KiB of
 * JSON-RPC envelope reserved by the host.
 */
export const INLINE_HANDOFF_BYTES = 1_040_384;

/** Absolute ceiling for one `CallToolResult` (1 MiB). */
export const MAX_HANDOFF_BYTES = 1_048_576;

/** Bytes reserved for the JSON-RPC envelope around `structuredContent`. */
export const HANDOFF_ENVELOPE_BYTES = 8_192;

/** Safety margin for the digits of `totalBytes` itself. */
const FITS_MARGIN_BYTES = 128;

/** Inputs of {@link buildHandoffSummary}. */
export type HandoffInput = {
  conversationId: string | null;
  title: string;
  model: string | null;
  transcriptPath: string | null;
  /** Optional dir with conversation artifacts (`<brainDir>/<id>`). Derived from `transcriptPath` when omitted. */
  artifactsDir?: string | null;
  /** Extraction depth; structural mode omits all free-form conversation text. */
  mode?: HandoffMode;
  /** Markdown language; defaults to English. */
  locale?: Language;
  totalPromptTokens?: number | null;
  effectiveLimitTokens?: number | null;
  compactionCount?: number;
  detectedWorkspaceDir?: string | null;
  generatedAt?: string;
};

/* Upper bounds that keep one summary small even on a tool-heavy session. */
const MAX_FILES = 25;
const MAX_COMMANDS = 10;
const MAX_ARTIFACTS = 8;
const MAX_ARTIFACT_HEADINGS = 6;
const MAX_ARTIFACT_EXCERPT_LINES = 2;
const MAX_RECENT_REQUESTS = 3;
const MAX_ARTIFACT_READ_BYTES = 32 * 1024;
const COMMAND_MAX_CHARS = 180;
const HEADING_MAX_CHARS = 90;
const EXCERPT_MAX_CHARS = 160;
const QUOTE_MAX_CHARS = 480;
const TITLE_MAX_CODE_POINTS = 80;
const MODEL_MAX_CODE_POINTS = 100;

/* Bounded streaming scan of `transcript_full.jsonl`. */
const FULL_TEXT_CHUNK_BYTES = 1024 * 1024;
const MAX_FULL_TEXT_SCAN_BYTES = 64 * 1024 * 1024;
/** Covers one 480-char quote plus redaction headroom. */
const FULL_TEXT_CAPTURE_CHARS = 1024;

/** Markdown artifacts shown first, regardless of their names. */
const ARTIFACT_PRIORITY: readonly string[] = [
  "implementation_plan.md",
  "task.md",
  "walkthrough.md",
];

/** Entries that never count as conversation artifacts. */
const ARTIFACT_SKIP: ReadonlySet<string> = new Set([".system_generated", "scratch"]);

/** Tool calls that touch files, mapped to their summary tag. */
type FileTag = "edited" | "read";
const FILE_TOOL_TAGS: ReadonlyMap<string, FileTag> = new Map<string, FileTag>([
  ["write_file", "edited"],
  ["edit_file", "edited"],
  ["replace_file_content", "edited"],
  ["multi_replace_file_content", "edited"],
  ["read_file", "read"],
  ["view_file", "read"],
]);

/** Tool-argument keys that may carry a file path, in priority order. */
const FILE_PATH_KEYS: readonly string[] = [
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
];

/** Command tool-argument keys, in priority order. */
const COMMAND_KEYS: readonly string[] = ["CommandLine", "command", "commandLine"];

const HEADING_PATTERN = /^(#{1,2})\s+(.+)$/;
const CHECKBOX_DONE_PATTERN = /^\s*-\s+\[[xX]\]/;
const CHECKBOX_OPEN_PATTERN = /^\s*-\s+\[ \]/;
const CHECKBOX_ANY_PATTERN = /^\s*-\s+\[[ xX]\]/;

type RawRecord = Record<string, unknown>;
type HandoffRecordType = "USER_INPUT" | "CHECKPOINT";

/** Accumulates how many secret patterns were masked while building the summary. */
type RedactionTally = { count: number };

/** One bounded slice of conversation text extracted from the log. */
type RecordQuote = {
  type: HandoffRecordType;
  stepIndex: number | null;
  content: string;
  /** `true` when `truncated_fields` contains `"content"` in the main log. */
  truncated: boolean;
};

type FileRow = { path: string; tag: FileTag };
/**
 * One `run_command` invocation: `raw` keeps the original line breaks so a
 * secret split across them is still contiguous when redaction runs, while
 * `key` is the collapsed form used only for de-duplication.
 */
type CommandRow = { raw: string; key: string };
type ArtifactData = { headings: string[]; done: number; open: number; excerpt: string[] };
type ArtifactRow = ArtifactData & { name: string };

type ConversationData = {
  userInputs: RecordQuote[];
  latestCheckpoint: RecordQuote | null;
  latestAssistant: string | null;
  files: FileRow[];
  commands: CommandRow[];
};

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function stepIndexOf(record: RawRecord): number | null {
  const value = record.step_index;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Names of the fields the main log had to truncate for this record. */
function truncatedFields(record: RawRecord): string[] {
  const value = record.truncated_fields;
  if (!Array.isArray(value)) return [];
  return value.filter((field): field is string => typeof field === "string");
}

function parseLine(line: string): RawRecord | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Truncates to `maxChars` including a trailing ellipsis, without splitting `[redacted]`. */
function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  let cutAt = Math.max(0, maxChars - 1);
  const nextChar = value[cutAt] ?? "";
  const maxSuffix = Math.min(REDACTED.length - 1, cutAt);
  for (let length = maxSuffix; length > 0; length -= 1) {
    const suffix = value.slice(cutAt - length, cutAt);
    if (REDACTED.startsWith(suffix) && nextChar === REDACTED[length]) {
      cutAt -= length;
      break;
    }
  }
  return `${value.slice(0, cutAt).trimEnd()}…`;
}

/** Locale-independent ascending comparison. */
function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** `42_000` -> `"42,000"`, so the summary reads the same in every locale. */
function formatCount(value: number): string {
  return String(Math.max(0, Math.round(value))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function finiteNumber(value: unknown, min: number): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= min ? value : null;
}

/* -------------------------------------------------------------------------- */
/* Redaction                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Masks every known secret pattern and reports how many matches were replaced.
 *
 * The engine itself lives in `../shared/redact.ts` so the handoff, the title
 * sanitizer and every other exporter mask exactly the same tokens (including
 * secrets that a newline or tab has split in two).
 */
export function redactAndCount(text: string): { text: string; count: number } {
  return redactTextWithCount(text);
}

/** Redacts one string and adds its match count to `tally`. */
function clean(tally: RedactionTally, value: string): string {
  const redacted = redactAndCount(value);
  tally.count += redacted.count;
  return redacted.text;
}

/* -------------------------------------------------------------------------- */
/* Bounded file readers                                                       */
/* -------------------------------------------------------------------------- */

/** Reads at most `length` bytes from `start`; `null` on any failure. */
export function readBytes(filePath: string, start: number, length: number): Buffer | null {
  if (!Number.isFinite(start) || !Number.isFinite(length) || start < 0 || length <= 0) {
    return null;
  }

  let descriptor: number;
  try {
    descriptor = openSync(filePath, "r");
  } catch {
    return null;
  }

  try {
    const buffer = Buffer.alloc(length);
    let total = 0;
    while (total < length) {
      const read = readSync(descriptor, buffer, total, length - total, start + total);
      if (read <= 0) break;
      total += read;
    }
    return buffer.subarray(0, total);
  } catch {
    return null;
  } finally {
    try {
      closeSync(descriptor);
    } catch {
      // A close failure must not mask a successful read.
    }
  }
}

/** Result of a bounded transcript read. */
export type TranscriptTail = {
  /** Complete lines, newest tail when the file exceeded the read cap. */
  lines: string[];
  /** `true` when the head of the file was dropped to fit the read cap. */
  tailTrimmed: boolean;
};

/**
 * Complete lines of `transcript.jsonl`: the whole file when small, a bounded
 * tail otherwise. A tailed window that starts mid-line drops that partial
 * line. Only lines ending in `\n` are returned, except for a small file that
 * is one record without a trailing newline. `tailTrimmed` tells the caller
 * that the beginning of the file was never read.
 */
export function readTranscriptTail(filePath: string): TranscriptTail {
  let size: number;
  try {
    const stats = statSync(filePath);
    if (!stats.isFile()) return { lines: [], tailTrimmed: false };
    size = stats.size;
  } catch {
    return { lines: [], tailTrimmed: false };
  }
  if (size <= 0) return { lines: [], tailTrimmed: false };

  const large = size > MAX_ACTIVE_READ_BYTES;
  const start = large ? size - MAX_ACTIVE_READ_BYTES : 0;
  let buffer = readBytes(filePath, start, size - start);
  if (buffer === null) return { lines: [], tailTrimmed: false };

  if (large) {
    const previous = readBytes(filePath, start - 1, 1);
    const startsAtLineBoundary =
      previous !== null && previous.length === 1 && previous[0] === 0x0a;
    if (!startsAtLineBoundary) {
      const firstNewline = buffer.indexOf(0x0a);
      if (firstNewline < 0) return { lines: [], tailTrimmed: true };
      buffer = buffer.subarray(firstNewline + 1);
    }
  }

  const lastNewline = buffer.lastIndexOf(0x0a);
  if (lastNewline < 0) {
    return {
      lines: large ? [] : [buffer.toString("utf8")],
      tailTrimmed: large,
    };
  }

  const lines = buffer.subarray(0, lastNewline + 1).toString("utf8").split("\n");
  lines.pop(); // The trailing "" after the final newline.
  return { lines, tailTrimmed: large };
}

/** {@link readTranscriptTail} without the trim flag. */
function readTranscriptLines(filePath: string): string[] {
  return readTranscriptTail(filePath).lines;
}

/** Reads at most `maxBytes` from the head of a file; `null` when unreadable. */
function readFileHead(filePath: string, maxBytes: number): string | null {
  let size: number;
  try {
    const stats = statSync(filePath);
    if (!stats.isFile() || stats.size <= 0) return null;
    size = stats.size;
  } catch {
    return null;
  }

  const buffer = readBytes(filePath, 0, Math.min(size, maxBytes));
  return buffer === null ? null : buffer.toString("utf8");
}

/**
 * Streams `transcript_full.jsonl` in chunks and hands complete lines to
 * `onLine` until it returns `true`. The scan starts at the tail when the file
 * exceeds the hard cap, so the newest records stay reachable without loading
 * the file into memory. Any failure is swallowed: the caller keeps the
 * (possibly truncated) text from the main log.
 */
function scanFullText(filePath: string, onLine: (line: string) => boolean): void {
  let size: number;
  try {
    const stats = statSync(filePath);
    if (!stats.isFile() || stats.size <= 0) return;
    size = stats.size;
  } catch {
    return; // `transcript_full.jsonl` may legitimately be absent.
  }

  const scanStart = Math.max(0, size - MAX_FULL_TEXT_SCAN_BYTES);
  let dropFirstLine = false;
  if (scanStart > 0) {
    const previous = readBytes(filePath, scanStart - 1, 1);
    dropFirstLine = !(previous !== null && previous.length === 1 && previous[0] === 0x0a);
  }

  let descriptor: number;
  try {
    descriptor = openSync(filePath, "r");
  } catch {
    return;
  }

  try {
    let position = scanStart;
    let carry: Buffer = Buffer.alloc(0);

    while (position < size) {
      const length = Math.min(FULL_TEXT_CHUNK_BYTES, size - position);
      const chunk = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const read = readSync(descriptor, chunk, filled, length - filled, position + filled);
        if (read <= 0) break;
        filled += read;
      }
      if (filled === 0) break;
      position += filled;

      let data: Buffer = chunk.subarray(0, filled);
      if (carry.length > 0) data = Buffer.concat([carry, data]);

      let lineStart = 0;
      if (dropFirstLine) {
        dropFirstLine = false;
        const firstNewline = data.indexOf(0x0a);
        if (firstNewline < 0) {
          carry = Buffer.alloc(0);
          continue;
        }
        lineStart = firstNewline + 1;
      }

      for (;;) {
        const newline = data.indexOf(0x0a, lineStart);
        if (newline < 0) break;
        if (onLine(data.toString("utf8", lineStart, newline))) return;
        lineStart = newline + 1;
      }

      carry = data.subarray(lineStart);
    }

    if (carry.length > 0) onLine(carry.toString("utf8"));
  } catch {
    // Partial text simply stays in place; never propagate a read failure.
  } finally {
    try {
      closeSync(descriptor);
    } catch {
      // Ignore close errors.
    }
  }
}

/* -------------------------------------------------------------------------- */
/* transcript_full.jsonl resolution                                           */
/* -------------------------------------------------------------------------- */

type WantedRecord = {
  type: HandoffRecordType;
  stepIndex: number;
  typePattern: RegExp;
  stepPattern: RegExp;
};

function fullTextKey(type: string, stepIndex: number): string {
  return `${type}#${stepIndex}`;
}

/**
 * Latest checkpoint plus up to the last three truncated user messages. Only
 * records whose `content` was truncated in the main log are requested.
 */
function collectWantedRecords(conversation: ConversationData): Map<string, WantedRecord> {
  const wanted = new Map<string, WantedRecord>();

  const add = (quote: RecordQuote): void => {
    if (!quote.truncated || quote.stepIndex === null) return;
    const key = fullTextKey(quote.type, quote.stepIndex);
    if (wanted.has(key)) return;
    wanted.set(key, {
      type: quote.type,
      stepIndex: quote.stepIndex,
      typePattern: new RegExp(`"type"\\s*:\\s*"${quote.type}"`),
      stepPattern: new RegExp(`"step_index"\\s*:\\s*${quote.stepIndex}\\b`),
    });
  };

  if (conversation.latestCheckpoint !== null) add(conversation.latestCheckpoint);

  let truncatedUsers = 0;
  for (let index = conversation.userInputs.length - 1; index >= 0; index -= 1) {
    const quote = conversation.userInputs[index];
    if (!quote.truncated) continue;
    add(quote);
    truncatedUsers += 1;
    if (truncatedUsers >= MAX_RECENT_REQUESTS) break;
  }

  return wanted;
}

/** Resolves the wanted records; an empty map means "use the main log". */
function resolveFullText(
  fullPath: string,
  conversation: ConversationData,
): Map<string, string> {
  const resolved = new Map<string, string>();
  const pending = collectWantedRecords(conversation);
  if (pending.size === 0) return resolved;

  scanFullText(fullPath, (line) => {
    for (const [key, wanted] of pending) {
      if (!wanted.stepPattern.test(line) || !wanted.typePattern.test(line)) continue;

      const record = parseLine(line);
      if (record === null) continue;
      if (str(record.type) !== wanted.type) continue;
      if (stepIndexOf(record) !== wanted.stepIndex) continue;

      const content = str(record.content);
      if (content !== null) {
        resolved.set(key, content.slice(0, FULL_TEXT_CAPTURE_CHARS));
      }
      pending.delete(key);
      break; // One record per line.
    }
    return pending.size === 0;
  });

  return resolved;
}

/** Full content when it was resolved, otherwise the bounded main-log text. */
function resolvedContent(quote: RecordQuote, resolved: ReadonlyMap<string, string>): string {
  if (quote.truncated && quote.stepIndex !== null) {
    const full = resolved.get(fullTextKey(quote.type, quote.stepIndex));
    if (full !== undefined) return full;
  }
  return quote.content;
}

/* -------------------------------------------------------------------------- */
/* Files and commands                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Path as it should appear in the summary: relativized to POSIX separators
 * inside the workspace, otherwise only the basename, so home directories,
 * drive letters and usernames never leave the machine.
 */
function displayPathFor(rawPath: string, workspaceDir: string | null): string | null {
  const trimmed = unwrapToolArgString(rawPath);
  if (trimmed.length === 0) return null;
  if (/[/\\]\.gemini(?:[/\\]|$)/i.test(trimmed)) return null;
  if (/skill\.md$/i.test(trimmed)) return null;

  if (workspaceDir !== null && path.isAbsolute(trimmed)) {
    const relative = path.relative(workspaceDir, path.normalize(trimmed));
    if (relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative)) {
      return relative.replace(/\\/g, "/");
    }
  }

  return path.basename(trimmed);
}

/** First usable path among the supported argument keys. */
function fileArgument(args: RawRecord, workspaceDir: string | null): string | null {
  for (const key of FILE_PATH_KEYS) {
    const value = args[key];
    if (typeof value !== "string") continue;
    const display = displayPathFor(value, workspaceDir);
    if (display !== null) return display;
  }
  return null;
}

/** Adds one file row, merging duplicates (`edited` wins over `read`). */
function addFile(
  rows: FileRow[],
  index: Map<string, number>,
  args: RawRecord,
  workspaceDir: string | null,
  tag: FileTag,
): void {
  const display = fileArgument(args, workspaceDir);
  if (display === null) return;

  const key =
    process.platform === "win32" || process.platform === "darwin"
      ? display.toLowerCase()
      : display;
  const existing = index.get(key);
  if (existing !== undefined) {
    if (tag === "edited") rows[existing].tag = "edited";
    return;
  }
  if (rows.length >= MAX_FILES) return;

  index.set(key, rows.length);
  rows.push({ path: display, tag });
}

/** Command line from the supported argument keys, kept un-collapsed. */
function commandArgument(args: RawRecord): CommandRow | null {
  for (const key of COMMAND_KEYS) {
    const value = args[key];
    if (typeof value !== "string") continue;
    const raw = unwrapToolArgString(value);
    const collapsed = collapseWhitespace(raw);
    if (collapsed.length > 0) return { raw, key: collapsed };
  }
  return null;
}

/** Keeps commands unique (by collapsed text) and ordered by their most recent occurrence. */
function addCommand(commands: CommandRow[], args: RawRecord): void {
  const command = commandArgument(args);
  if (command === null) return;

  const existing = commands.findIndex((row) => row.key === command.key);
  if (existing >= 0) commands.splice(existing, 1);
  commands.push(command);
}

/**
 * Single pass over the parsed records that collects files, commands and — in
 * standard mode only — the conversation text needed for the context sections.
 */
function collectConversation(
  records: readonly RawRecord[],
  options: { workspaceDir: string | null; includeConversationText: boolean },
): ConversationData {
  const files: FileRow[] = [];
  const fileIndex = new Map<string, number>();
  const commands: CommandRow[] = [];
  const userInputs: RecordQuote[] = [];
  let latestCheckpoint: RecordQuote | null = null;
  let latestAssistant: string | null = null;

  for (const record of records) {
    const type = str(record.type);

    if (type === "USER_INPUT" || type === "CHECKPOINT") {
      if (!options.includeConversationText) continue;
      const quote: RecordQuote = {
        type,
        stepIndex: stepIndexOf(record),
        content: str(record.content) ?? "",
        truncated: truncatedFields(record).includes("content"),
      };
      if (type === "USER_INPUT") userInputs.push(quote);
      else latestCheckpoint = quote;
      continue;
    }

    if (type !== "PLANNER_RESPONSE") continue;

    if (options.includeConversationText) {
      const content = str(record.content);
      if (content !== null && content.trim().length > 0) latestAssistant = content;
    }

    const toolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
    for (const call of toolCalls) {
      if (!isRecord(call)) continue;
      const name = str(call.name);
      if (name === null) continue;
      const args = call.args;
      if (!isRecord(args)) continue;

      const tool = name.trim().toLowerCase();
      const tag = FILE_TOOL_TAGS.get(tool);
      if (tag !== undefined) addFile(files, fileIndex, args, options.workspaceDir, tag);
      if (tool === "run_command") addCommand(commands, args);
    }
  }

  return { userInputs, latestCheckpoint, latestAssistant, files, commands };
}

/** Parses every readable record of the transcript; never throws. */
function readRecords(transcriptPath: string | null): RawRecord[] {
  if (transcriptPath === null) return [];

  const records: RawRecord[] = [];
  for (const line of readTranscriptLines(transcriptPath)) {
    const record = parseLine(line);
    if (record !== null) records.push(record);
  }
  return records;
}

/* -------------------------------------------------------------------------- */
/* Artifacts                                                                  */
/* -------------------------------------------------------------------------- */

function artifactRank(name: string): number {
  const index = ARTIFACT_PRIORITY.indexOf(name.toLowerCase());
  return index === -1 ? ARTIFACT_PRIORITY.length : index;
}

/** Top-level `.md` artifact names in priority order; never throws. */
function listArtifactNames(dir: string): string[] {
  try {
    const names = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => {
        if (!entry.isFile()) return false;
        if (ARTIFACT_SKIP.has(entry.name.toLowerCase())) return false;
        return entry.name.toLowerCase().endsWith(".md");
      })
      .map((entry) => entry.name);

    names.sort((left, right) => {
      const rank = artifactRank(left) - artifactRank(right);
      return rank !== 0 ? rank : compareStrings(left, right);
    });
    return names;
  } catch {
    return [];
  }
}

/**
 * Headings, checkbox counts and (standard mode only) a short lead excerpt.
 * Redaction happens before truncation, so a secret near the cut is masked.
 */
function analyzeArtifactText(
  text: string,
  withExcerpt: boolean,
  redaction: RedactionTally,
): ArtifactData {
  const headings: string[] = [];
  let done = 0;
  let open = 0;

  const lines = text.split(/\r\n|\n|\r/);
  for (const line of lines) {
    if (CHECKBOX_DONE_PATTERN.test(line)) done += 1;
    else if (CHECKBOX_OPEN_PATTERN.test(line)) open += 1;

    if (headings.length >= MAX_ARTIFACT_HEADINGS) continue;
    const match = HEADING_PATTERN.exec(line);
    if (match === null) continue;
    const body = collapseWhitespace(clean(redaction, match[2]));
    if (body.length > 0) headings.push(truncateText(`${match[1]} ${body}`, HEADING_MAX_CHARS));
  }

  const excerpt: string[] = [];
  if (withExcerpt && headings.length === 0) {
    for (const line of lines) {
      if (excerpt.length >= MAX_ARTIFACT_EXCERPT_LINES) break;
      if (CHECKBOX_ANY_PATTERN.test(line)) continue;
      const body = collapseWhitespace(clean(redaction, line));
      if (body.length === 0) continue;
      excerpt.push(truncateText(body, EXCERPT_MAX_CHARS));
    }
  }

  return { headings, done, open, excerpt };
}

/** Reads up to {@link MAX_ARTIFACTS} artifacts from the conversation directory. */
function collectArtifacts(
  dir: string | null,
  withExcerpt: boolean,
  redaction: RedactionTally,
): ArtifactRow[] {
  if (dir === null) return [];

  const rows: ArtifactRow[] = [];
  for (const name of listArtifactNames(dir).slice(0, MAX_ARTIFACTS)) {
    const text = readFileHead(path.join(dir, name), MAX_ARTIFACT_READ_BYTES);
    const data: ArtifactData =
      text === null
        ? { headings: [], done: 0, open: 0, excerpt: [] }
        : analyzeArtifactText(text, withExcerpt, redaction);
    rows.push({ ...data, name: clean(redaction, name) });
  }
  return rows;
}

/* -------------------------------------------------------------------------- */
/* Localized Markdown                                                         */
/* -------------------------------------------------------------------------- */

type HandoffCopy = {
  headingPrefix: string;
  mode: string;
  model: string;
  context: string;
  workspace: string;
  generated: string;
  compactions: string;
  tokens: string;
  limitSuffix: string;
  files: string;
  commands: string;
  artifacts: string;
  goal: string;
  recentRequests: string;
  latestAssistant: string;
  nextStep: string;
  nextStepText: string;
  unknown: string;
  doneLabel(done: number, total: number): string;
};

const EN_COPY: HandoffCopy = {
  headingPrefix: "# Context handoff",
  mode: "- Mode:",
  model: "- Model:",
  context: "- Context:",
  workspace: "- Workspace:",
  generated: "- Generated:",
  compactions: "compactions",
  tokens: "tokens",
  limitSuffix: "(limit)",
  files: "## Files",
  commands: "## Commands",
  artifacts: "## Artifacts",
  goal: "## Goal",
  recentRequests: "## Recent requests",
  latestAssistant: "## Latest assistant reply",
  nextStep: "## Next step",
  nextStepText:
    "Paste this summary into a new chat to continue the work without re-reading the whole thread.",
  unknown: "unknown",
  doneLabel: (done, total) => `${done}/${total} done`,
};

const RU_COPY: HandoffCopy = {
  headingPrefix: "# Handoff по контексту",
  mode: "- Режим:",
  model: "- Модель:",
  context: "- Контекст:",
  workspace: "- Воркспейс:",
  generated: "- Создано:",
  compactions: "компакций",
  tokens: "токенов",
  limitSuffix: "(лимит)",
  files: "## Файлы",
  commands: "## Команды",
  artifacts: "## Артефакты",
  goal: "## Цель",
  recentRequests: "## Последние запросы",
  latestAssistant: "## Последний ответ ассистента",
  nextStep: "## Следующий шаг",
  nextStepText:
    "Вставьте это резюме в новый чат, чтобы продолжить работу без повторного чтения всей переписки.",
  unknown: "неизвестно",
  doneLabel: (done, total) => `задач: ${done}/${total}`,
};

/** `- Context:` line, omitting unknown numbers and the line when empty. */
function buildContextLine(input: HandoffInput, copy: HandoffCopy): string | null {
  const used = finiteNumber(input.totalPromptTokens, 0);
  const rawLimit = finiteNumber(input.effectiveLimitTokens, 0);
  const limit = rawLimit !== null && rawLimit > 0 ? rawLimit : null;
  const parts: string[] = [];

  if (used !== null && limit !== null) {
    const percent = Math.round((used / limit) * 100);
    parts.push(`${formatCount(used)} / ${formatCount(limit)} (${percent}%)`);
  } else if (used !== null) {
    parts.push(`${formatCount(used)} ${copy.tokens}`);
  } else if (limit !== null) {
    parts.push(`${formatCount(limit)} ${copy.tokens} ${copy.limitSuffix}`);
  }

  const compactions = finiteNumber(input.compactionCount, 0);
  if (compactions !== null) parts.push(`${copy.compactions}: ${Math.floor(compactions)}`);

  return parts.length > 0 ? `${copy.context} ${parts.join(" · ")}` : null;
}

/** Joins lines while the accumulated length fits, stopping on a line boundary. */
function joinLinesWithinCap(lines: readonly string[], cap: number): string {
  const kept: string[] = [];
  let length = 0;

  for (const line of lines) {
    const added = kept.length === 0 ? line.length : line.length + 1;
    if (length + added > cap) break;
    kept.push(line);
    length += added;
  }

  return kept.join("\n");
}

/**
 * Fits the section lines into a byte budget, trimming on a line boundary and
 * falling back to a character cut for a single oversized line.
 *
 * `fits` is supplied by the caller and must measure the **serialized** payload
 * (so JSON escaping of quotes, backslashes and Cyrillic is accounted for).
 * Exported for the boundary tests.
 */
export function fitMarkdownToBytes(
  lines: readonly string[],
  fits: (candidate: string) => boolean,
): { markdown: string; truncated: boolean } {
  const allLines = joinLinesWithinCap(lines, MAX_HANDOFF_CHARS);
  if (fits(allLines)) return { markdown: allLines, truncated: false };

  // Largest prefix of whole lines that fits. Drops trailing sections first.
  let low = 0;
  let high = Math.max(0, lines.length - 1);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(lines.slice(0, mid).join("\n"))) low = mid;
    else high = mid - 1;
  }

  if (low > 0) {
    return { markdown: lines.slice(0, low).join("\n"), truncated: true };
  }

  // Even the first line is too large: cut it by characters. `fits` accounts for
  // JSON escaping of every candidate, so this is a byte cut in disguise.
  const first = lines[0] ?? "";
  let lo = 0;
  let hi = first.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(first.slice(0, mid))) lo = mid;
    else hi = mid - 1;
  }
  return { markdown: first.slice(0, lo), truncated: true };
}

/** Strips host prompt wrapper tags from `USER_INPUT` text. */
export function stripUserWrappers(value: string): string {
  return value
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/gi, " ")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?(?:<\/USER_SETTINGS_CHANGE>|$)/gi, " ")
    .replace(/<\/?USER_REQUEST>/gi, " ");
}

/** Strips Antigravity's boilerplate compaction preamble so `## Goal` starts with substance. */
function stripCheckpointBoilerplate(value: string): string {
  if (!/^\s*#\s+Resuming from a compaction\b/i.test(value)) return value;

  let cleaned = value.replace(
    /^\s*#\s+Resuming from a compaction\b[\s\S]*?(?:This summary was generated at[^\n]*\n+|(?=\n#\s+))/i,
    "",
  );
  cleaned = cleaned.replace(
    /^\s*#\s+User Requests\s*(?:The following were user requests from the truncated conversation in chronological order:\s*)?/i,
    "",
  );
  return cleaned.trim().length > 0 ? cleaned : value;
}

/**
 * Redacts, collapses and truncates one free-form conversation quote.
 *
 * Order matters: redaction runs on the original text with its line breaks
 * intact (a secret split by `\n` or `\r\n` is only contiguous there), and
 * truncation runs last so a secret straddling `QUOTE_MAX_CHARS` never leaks
 * its prefix.
 */
function formatQuote(value: string, redaction: RedactionTally): string {
  if (value.trim().length === 0) return "";
  return truncateText(collapseWhitespace(clean(redaction, value)), QUOTE_MAX_CHARS);
}

/* -------------------------------------------------------------------------- */
/* Public builder                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Builds a ready-to-paste context handoff from local files only.
 *
 * Synchronous and never throws: missing transcripts, absent artifact
 * directories and malformed JSON all degrade to empty sections, so a caller
 * can always return a valid {@link HandoffSummaryPayload}.
 */
export function buildHandoffSummary(input: HandoffInput): HandoffSummaryPayload {
  const mode: HandoffMode = input.mode === "structural" ? "structural" : "standard";
  const locale: Language = input.locale === "ru" ? "ru" : "en";
  const copy = locale === "ru" ? RU_COPY : EN_COPY;
  const redaction: RedactionTally = { count: 0 };
  const generatedAt =
    typeof input.generatedAt === "string" ? input.generatedAt : new Date().toISOString();

  // The title is sanitized (not just redacted): it is a single heading line.
  const titleRedaction = redactAndCount(typeof input.title === "string" ? input.title : "");
  redaction.count += titleRedaction.count;
  const title =
    sanitizeTitle(titleRedaction.text, TITLE_MAX_CODE_POINTS) || "Untitled conversation";

  let model: string | null = null;
  if (typeof input.model === "string") {
    const redacted = redactAndCount(input.model);
    redaction.count += redacted.count;
    const cleaned = sanitizeTitle(redacted.text, MODEL_MAX_CODE_POINTS);
    model = cleaned.length > 0 ? cleaned : null;
  }

  const workspaceDir =
    typeof input.detectedWorkspaceDir === "string" &&
    input.detectedWorkspaceDir.trim().length > 0
      ? path.resolve(input.detectedWorkspaceDir.trim())
      : null;
  const workspaceBase =
    workspaceDir === null ? "" : path.basename(path.normalize(workspaceDir));
  const workspace = workspaceBase.length > 0 ? clean(redaction, workspaceBase) : copy.unknown;

  const transcriptPath =
    typeof input.transcriptPath === "string" && input.transcriptPath.trim().length > 0
      ? input.transcriptPath.trim()
      : null;

  const conversation = collectConversation(readRecords(transcriptPath), {
    workspaceDir,
    includeConversationText: mode === "standard",
  });

  const explicitArtifactsDir =
    typeof input.artifactsDir === "string" && input.artifactsDir.trim().length > 0
      ? input.artifactsDir.trim()
      : null;
  let derivedArtifactsDir: string | null = null;
  if (explicitArtifactsDir === null && transcriptPath !== null) {
    const logsDir = path.dirname(transcriptPath);
    const sysDir = path.dirname(logsDir);
    if (
      path.basename(logsDir).toLowerCase() === "logs" &&
      path.basename(sysDir).toLowerCase() === ".system_generated"
    ) {
      derivedArtifactsDir = path.resolve(sysDir, "..");
    }
  }
  const artifactsDir = explicitArtifactsDir ?? derivedArtifactsDir;

  let resolved: ReadonlyMap<string, string> = new Map<string, string>();
  if (mode === "standard" && transcriptPath !== null) {
    resolved = resolveFullText(
      path.join(path.dirname(transcriptPath), "transcript_full.jsonl"),
      conversation,
    );
  }

  let goal = "";
  let recentRequests: string[] = [];
  let latestAssistant = "";
  if (mode === "standard") {
    const goalRecord = conversation.latestCheckpoint ?? conversation.userInputs[0] ?? null;
    if (goalRecord !== null) {
      const rawGoal = resolvedContent(goalRecord, resolved);
      const cleanedGoal =
        goalRecord.type === "CHECKPOINT"
          ? stripCheckpointBoilerplate(rawGoal)
          : stripUserWrappers(rawGoal);
      goal = formatQuote(cleanedGoal, redaction);
    }
    recentRequests = conversation.userInputs
      .slice(-MAX_RECENT_REQUESTS)
      .map((quote) => formatQuote(stripUserWrappers(resolvedContent(quote, resolved)), redaction))
      .filter((text) => text.length > 0);
    if (conversation.latestAssistant !== null) {
      latestAssistant = formatQuote(conversation.latestAssistant, redaction);
    }
  }

  const artifacts = collectArtifacts(artifactsDir, mode === "standard", redaction);
  const commands = conversation.commands.slice(-MAX_COMMANDS);

  const fileLines = conversation.files.map(
    (file) => `- \`${clean(redaction, file.path)}\` — ${file.tag}`,
  );
  // Redact the raw command first (line breaks intact), then collapse and
  // truncate: the reverse order would weld a split secret into two harmless
  // fragments before it could be matched.
  const commandLines = commands.map(
    (command) =>
      `- \`${truncateText(collapseWhitespace(clean(redaction, command.raw)), COMMAND_MAX_CHARS)}\``,
  );

  const artifactLines: string[] = [];
  for (const artifact of artifacts) {
    const total = artifact.done + artifact.open;
    const suffix = total > 0 ? ` — ${copy.doneLabel(artifact.done, total)}` : "";
    artifactLines.push(`- **${artifact.name}**${suffix}`);
    for (const heading of artifact.headings) artifactLines.push(`  - ${heading}`);
    for (const line of artifact.excerpt) artifactLines.push(`  - ${line}`);
  }

  const lines: string[] = [`${copy.headingPrefix} — ${title}`, ""];
  lines.push(`${copy.mode} ${mode}`);
  lines.push(`${copy.model} ${model ?? copy.unknown}`);
  const contextLine = buildContextLine(input, copy);
  if (contextLine !== null) lines.push(contextLine);
  lines.push(`${copy.workspace} ${workspace}`);
  lines.push(`${copy.generated} ${generatedAt}`);

  const pushSection = (heading: string, body: readonly string[]): void => {
    if (body.length > 0) lines.push("", heading, ...body);
  };
  pushSection(copy.files, fileLines);
  pushSection(copy.commands, commandLines);
  pushSection(copy.artifacts, artifactLines);
  pushSection(copy.goal, goal.length > 0 ? [goal] : []);
  pushSection(copy.recentRequests, recentRequests.map((text) => `- ${text}`));
  pushSection(copy.latestAssistant, latestAssistant.length > 0 ? [latestAssistant] : []);
  pushSection(copy.nextStep, [copy.nextStepText]);

  const conversationIdValue =
    typeof input.conversationId === "string" ? input.conversationId : null;

  // Assembles the final payload; `totalBytes` is measured on this exact shape.
  const assemble = (
    candidate: string,
    isTruncated: boolean,
    totalBytes: number,
  ): HandoffSummaryPayload => ({
    schemaVersion: SCHEMA_VERSION,
    mode,
    conversationId: conversationIdValue,
    title,
    model,
    markdown: candidate,
    estimatedTokens: estimateTokensFromChars(candidate.length),
    redactionCount: redaction.count,
    artifactsIncluded: artifacts
      .filter((artifact) => candidate.includes(`- **${artifact.name}**`))
      .map((artifact) => artifact.name),
    filesCount: fileLines.reduce(
      (total, row) => total + (candidate.includes(row) ? 1 : 0),
      0,
    ),
    commandsCount: commandLines.reduce(
      (total, row) => total + (candidate.includes(row) ? 1 : 0),
      0,
    ),
    totalBytes,
    truncated: isTruncated,
    generatedAt,
  });

  // Measured on the serialized payload: Cyrillic, quotes and backslashes all
  // cost what the host will actually receive, not their character count.
  const serializedBytes = (candidate: string, isTruncated: boolean): number =>
    Buffer.byteLength(JSON.stringify(assemble(candidate, isTruncated, 0)), "utf8");

  const fits = (candidate: string, isTruncated: boolean): boolean => {
    const bytes = serializedBytes(candidate, isTruncated);
    return (
      bytes + FITS_MARGIN_BYTES <= INLINE_HANDOFF_BYTES &&
      bytes + HANDOFF_ENVELOPE_BYTES + FITS_MARGIN_BYTES <= MAX_HANDOFF_BYTES
    );
  };

  // The character cap is a guard against pathological inputs; the byte limit
  // is the contract. `fitMarkdownToBytes` reports whether anything was cut.
  const fitted = fitMarkdownToBytes(lines, (candidate) => fits(candidate, true));
  const markdown = fitted.markdown;
  const truncated = fitted.truncated;

  // `totalBytes` measures the payload with the field already present; one
  // re-measure settles the digit count.
  const firstPass = assemble(markdown, truncated, 0);
  const measured = Buffer.byteLength(JSON.stringify(firstPass), "utf8");
  const payload = assemble(markdown, truncated, measured);
  const finalBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  if (finalBytes !== measured) payload.totalBytes = finalBytes;

  return payload;
}
