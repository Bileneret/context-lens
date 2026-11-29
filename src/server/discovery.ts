/**
 * Conversation discovery: reads the `annotations/*.pbtxt` protobuf-text side
 * files and pairs them with the per-conversation transcripts in `brain/`.
 *
 * The pbtxt parser is intentionally small but not naive: titles may contain
 * escaped quotes, backslashes and unicode escapes, so the string scanner
 * follows the escaping rules instead of matching up to the first `"`.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { sanitizeTitle } from "../shared/redact.ts";
import {
  annotationPath,
  isSafeConversationId,
  transcriptPath,
  type GeminiPaths,
} from "./paths.ts";

/** Values extracted from one annotation file. */
export type AnnotationData = {
  /** Decoded title, or `null` when the field is missing/unterminated. */
  title: string | null;
  /** `last_user_view_time` in epoch milliseconds, or `null`. */
  lastUserViewMs: number | null;
};

/** One conversation as exposed to the UI / server. */
export type ConversationEntry = {
  id: string;
  /** Sanitized, redacted title (never raw transcript text). */
  title: string;
  /** Value from the annotation file, if it existed. */
  lastUserViewMs: number | null;
  transcriptMtimeMs: number;
  /** ISO-8601 of `lastUserViewMs ?? transcriptMtimeMs`. */
  updatedAt: string;
  transcriptPath: string;
  /** Annotation file path, or `null` when the sidecar is absent. */
  annotationPath: string | null;
  /** `true` when `annotations/<id>.pbtxt` exists. */
  hasAnnotation: boolean;
  /** Background agent / worktree conversation that must never be followed automatically. */
  isSubagent: boolean;
};

export type DiscoverOptions = {
  /** Keep only the freshest N conversations. */
  limit?: number;
};

export type ResolveActiveOptions = {
  /** Explicit conversation requested by the tool caller. */
  conversationId?: string | null;
  /** Conversation pinned by the user in the UI. */
  pinnedConversationId?: string | null;
  /** Override for `process.env.ANTIGRAVITY_CONVERSATION_ID` (tests). */
  envConversationId?: string | null;
};

const TITLE_FIELDS = ["title"] as const;
const VIEW_TIME_FIELDS = ["last_user_view_time", "lastUserViewTime"] as const;
/** Maximum value accepted by `Date` (ECMA-262 range). */
const MAX_DATE_MS = 8_640_000_000_000_000;

type DecodedString = { value: string; end: number };

/**
 * Decodes a quoted protobuf-text string starting at `start` (the opening
 * quote). Handles `\"`, `\\`, `\n`, `\r`, `\t`, `\xNN`, `\uXXXX` and octal.
 */
function decodeEscapedString(source: string, start: number): DecodedString | null {
  const quote = source[start];
  if (quote !== '"' && quote !== "'") return null;

  let value = "";
  let index = start + 1;

  while (index < source.length) {
    const character = source[index];

    if (character === "\\") {
      const next = source[index + 1];
      if (next === undefined) break;

      switch (next) {
        case '"':
        case "'":
        case "\\":
        case "?":
          value += next;
          index += 2;
          break;
        case "n":
          value += "\n";
          index += 2;
          break;
        case "t":
          value += "\t";
          index += 2;
          break;
        case "r":
          value += "\r";
          index += 2;
          break;
        case "b":
          value += "\b";
          index += 2;
          break;
        case "f":
          value += "\f";
          index += 2;
          break;
        case "v":
          value += "\v";
          index += 2;
          break;
        case "a":
          value += "\x07";
          index += 2;
          break;
        case "u": {
          const hex = source.slice(index + 2, index + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            value += String.fromCharCode(Number.parseInt(hex, 16));
            index += 6;
          } else {
            value += next;
            index += 2;
          }
          break;
        }
        case "x": {
          // Protobuf text format allows one or two hex digits, so `\x9` and
          // `\x41` are both valid; a malformed escape keeps the `x` literal.
          const hex = /^[0-9a-fA-F]{1,2}/.exec(source.slice(index + 2, index + 4));
          if (hex) {
            value += String.fromCharCode(Number.parseInt(hex[0], 16));
            index += 2 + hex[0].length;
          } else {
            value += next;
            index += 2;
          }
          break;
        }
        default: {
          if (/[0-7]/.test(next)) {
            // Up to three octal digits, per protobuf text format.
            const octal = /^[0-7]{1,3}/.exec(source.slice(index + 1, index + 4));
            if (octal) {
              value += String.fromCharCode(Number.parseInt(octal[0], 8));
              index += 1 + octal[0].length;
              break;
            }
          }
          value += next;
          index += 2;
        }
      }
      continue;
    }

    if (character === quote) return { value, end: index + 1 };
    value += character;
    index += 1;
  }

  return null; // Unterminated string literal.
}

/** Characters that continue a pbtxt identifier. */
const WORD_CHARACTER = /[A-Za-z0-9_]/;

function isWordCharacter(character: string | undefined): boolean {
  return character !== undefined && WORD_CHARACTER.test(character);
}

/**
 * Finds the first **top-level** string field in `names` and decodes it.
 *
 * A regex cannot tell a top-level `title:` from one nested in `meta { ... }` or
 * from one inside a string literal / comment, so this walks the source once,
 * tracking message depth (`{}`/`<>`) and skipping literals and `#` comments.
 */
function findStringField(source: string, names: readonly string[]): string | null {
  let depth = 0;
  let index = 0;

  while (index < source.length) {
    const character = source[index];

    if (character === "#") {
      // Comment runs to the end of the line; the newline is left for the loop.
      const newline = source.indexOf("\n", index);
      if (newline < 0) break;
      index = newline;
      continue;
    }

    if (character === '"' || character === "'") {
      // Skip any complete string literal (including escaped quotes inside it).
      const decoded = decodeEscapedString(source, index);
      if (!decoded) break; // Unterminated literal: stop instead of looping.
      index = decoded.end;
      continue;
    }

    if (character === "{" || character === "<") {
      depth += 1;
      index += 1;
      continue;
    }
    if (character === "}" || character === ">") {
      if (depth > 0) depth -= 1;
      index += 1;
      continue;
    }

    if (
      depth === 0 &&
      isWordCharacter(character) &&
      !isWordCharacter(source[index - 1])
    ) {
      for (const name of names) {
        if (!source.startsWith(name, index)) continue;

        let cursor = index + name.length;
        if (isWordCharacter(source[cursor])) continue; // `titles`, `title_x`, …

        while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
        if (source[cursor] !== ":" && source[cursor] !== "=") continue;
        cursor += 1;
        while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
        if (source[cursor] !== '"' && source[cursor] !== "'") continue;

        const decoded = decodeEscapedString(source, cursor);
        return decoded ? decoded.value : null;
      }
    }

    index += 1;
  }

  return null;
}

/** Returns the body of the first message field in `names` (braces removed). */
function findMessageBlock(source: string, names: readonly string[]): string | null {
  for (const name of names) {
    const pattern = new RegExp(`(?:^|[\\s{,])(?:${name})\\s*[:=]?\\s*\\{`);
    const match = pattern.exec(source);
    if (!match) continue;

    const open = source.indexOf("{", match.index);
    if (open < 0) continue;

    let depth = 0;
    let index = open;
    while (index < source.length) {
      const character = source[index];

      if (character === '"' || character === "'") {
        const decoded = decodeEscapedString(source, index);
        if (!decoded) return null;
        index = decoded.end;
        continue;
      }

      if (character === "{") depth += 1;
      else if (character === "}") {
        depth -= 1;
        if (depth === 0) return source.slice(open + 1, index);
      }
      index += 1;
    }
  }
  return null;
}

/** Finds an integer field inside a message body. */
function findIntegerField(source: string, name: string): number | null {
  const pattern = new RegExp(`(?:^|[\\s{,])${name}\\s*[:=]\\s*(-?\\d+)`);
  const match = pattern.exec(source);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

/**
 * Parses one `annotations/<id>.pbtxt` file. Never throws on malformed input.
 *
 * The returned `title` is decoded but **not** sanitized; `buildEntry` is the
 * boundary that applies {@link sanitizeTitle} before anything leaves the module.
 */
export function parseAnnotationPbtxt(content: string): AnnotationData {
  const title = findStringField(content, TITLE_FIELDS);

  const block = findMessageBlock(content, VIEW_TIME_FIELDS);
  let lastUserViewMs: number | null = null;

  if (block !== null) {
    const seconds = findIntegerField(block, "seconds");
    const nanos = findIntegerField(block, "nanos");
    if (seconds !== null) {
      const millis = seconds * 1000 + Math.floor(Math.max(0, nanos ?? 0) / 1e6);
      lastUserViewMs =
        Number.isFinite(millis) && millis >= 0 && millis <= MAX_DATE_MS ? millis : null;
    }
  }

  return { title, lastUserViewMs };
}

type AnnotationCacheEntry = {
  mtimeMs: number;
  size: number;
  exists: boolean;
  data: AnnotationData | null;
};

/**
 * Per-file annotation cache keyed by `(mtimeMs, size)`.
 *
 * A refresh previously re-read and re-parsed every `annotations/*.pbtxt` file
 * (17–37 ms of synchronous I/O on a real profile); now unchanged files only
 * cost one `stat` apiece.
 */
const annotationCache = new Map<string, AnnotationCacheEntry>();

/** Clears the annotation cache (mainly for tests and explicit refreshes). */
export function clearDiscoveryCache(): void {
  annotationCache.clear();
}

function readAnnotation(file: string): { exists: boolean; data: AnnotationData | null } {
  let stats;
  try {
    stats = statSync(file);
  } catch {
    annotationCache.delete(file);
    return { exists: false, data: null };
  }
  if (!stats.isFile()) {
    annotationCache.delete(file);
    return { exists: false, data: null };
  }

  const cached = annotationCache.get(file);
  if (cached && cached.exists && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return { exists: true, data: cached.data };
  }

  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    annotationCache.delete(file);
    return { exists: false, data: null };
  }

  const data = parseAnnotationPbtxt(content);
  annotationCache.set(file, {
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    exists: true,
    data,
  });
  return { exists: true, data };
}

/** Titles that identify background agents / worktrees. */
const SUBAGENT_TITLE_MARKERS = /(?:worktree|swarm|subagent|sub-agent)/i;

/** `true` when a conversation is a background agent or worktree. */
export function isSubagentConversation(hasAnnotation: boolean, title: string): boolean {
  return !hasAnnotation || SUBAGENT_TITLE_MARKERS.test(title);
}

/** ISO-8601 with a safe fallback: a corrupt timestamp must never throw. */
function toIsoString(primaryMs: number, fallbackMs: number): string {
  for (const candidate of [primaryMs, fallbackMs]) {
    if (Number.isFinite(candidate) && candidate >= 0 && candidate <= MAX_DATE_MS) {
      return new Date(candidate).toISOString();
    }
  }
  return new Date(0).toISOString();
}

function buildEntry(
  paths: GeminiPaths,
  conversationId: string,
  transcriptMtimeMs: number,
): ConversationEntry {
  const annotationFile = annotationPath(paths, conversationId);
  const annotation = readAnnotation(annotationFile);

  const rawTitle = annotation.data?.title?.trim() ?? "";
  const sanitized = rawTitle.length > 0 ? sanitizeTitle(rawTitle) : "";
  const title = sanitized.length > 0 ? sanitized : `Conversation ${conversationId.slice(0, 8)}`;

  const lastUserViewMs = annotation.data?.lastUserViewMs ?? null;
  // A background chat that keeps appending to its transcript must never look
  // fresher than a chat the user opened, so the transcript mtime is only a
  // fallback (never `max(view, mtime)`).
  const activityMs = lastUserViewMs ?? transcriptMtimeMs;
  const hasAnnotation = annotation.exists;

  return {
    id: conversationId,
    title,
    lastUserViewMs,
    transcriptMtimeMs,
    updatedAt: toIsoString(activityMs, transcriptMtimeMs),
    transcriptPath: transcriptPath(paths, conversationId),
    annotationPath: hasAnnotation ? annotationFile : null,
    hasAnnotation,
    // Subagent detection must see the untruncated title: a ` (worktree)`
    // suffix beyond the 80-character sanitize limit still marks the chat.
    isSubagent: isSubagentConversation(hasAnnotation, rawTitle),
  };
}

/** Builds the entry for one known conversation id, or `null` if it is absent. */
export function describeConversation(
  paths: GeminiPaths,
  conversationId: string,
): ConversationEntry | null {
  if (!isSafeConversationId(conversationId)) return null;

  const file = transcriptPath(paths, conversationId);
  let stats;
  try {
    stats = statSync(file);
  } catch {
    return null;
  }
  if (!stats.isFile()) return null;

  return buildEntry(paths, conversationId, stats.mtimeMs);
}

/** Locale-independent ascending comparison (order must not follow the machine locale). */
function compareIds(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Lists conversations that have a transcript, newest activity first.
 *
 * Sorting follows the strict `last_user_view_time` priority: annotated chats
 * the user actually opened always rank above chats without a view timestamp,
 * which fall back to their transcript mtime. A background agent writing to
 * `transcript.jsonl` therefore cannot steal the auto-followed chat from the one
 * on screen.
 *
 * Files without `.pbtxt` annotations are included with a synthetic title and
 * their transcript mtime as the activity timestamp.
 */
export function discoverConversations(
  paths: GeminiPaths,
  options: DiscoverOptions = {},
): ConversationEntry[] {
  let dirents: Dirent[];
  try {
    dirents = readdirSync(paths.brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const entries: ConversationEntry[] = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;

    const conversationId = dirent.name;
    if (!isSafeConversationId(conversationId)) continue;

    const file = transcriptPath(paths, conversationId);
    let stats;
    try {
      stats = statSync(file);
    } catch {
      continue;
    }
    if (!stats.isFile()) continue;

    entries.push(buildEntry(paths, conversationId, stats.mtimeMs));
  }

  entries.sort((left, right) => {
    const leftViewed = left.lastUserViewMs;
    const rightViewed = right.lastUserViewMs;

    if (leftViewed !== null && rightViewed !== null) {
      if (rightViewed !== leftViewed) return rightViewed - leftViewed;
    } else if (leftViewed !== null) {
      return -1; // Viewed chats always outrank unannotated ones.
    } else if (rightViewed !== null) {
      return 1;
    } else if (right.transcriptMtimeMs !== left.transcriptMtimeMs) {
      return right.transcriptMtimeMs - left.transcriptMtimeMs;
    }
    return compareIds(left.id, right.id);
  });

  const limit = options.limit;
  if (typeof limit === "number" && Number.isFinite(limit)) {
    if (limit <= 0) return [];
    return entries.slice(0, Math.floor(limit));
  }
  return entries;
}

/**
 * Picks the conversation the UI should show.
 *
 * Priority: explicit tool argument → user-pinned conversation →
 * `ANTIGRAVITY_CONVERSATION_ID` → newest non-subagent conversation. If only
 * unannotated (background) conversations exist, the newest one is returned so
 * the panel is never empty.
 */
export function resolveActiveConversation(
  paths: GeminiPaths,
  options: ResolveActiveOptions = {},
): ConversationEntry | null {
  const explicit = options.conversationId;
  if (typeof explicit === "string" && isSafeConversationId(explicit)) {
    const requested = describeConversation(paths, explicit);
    if (requested) return requested;
  }

  const pinned = options.pinnedConversationId;
  if (typeof pinned === "string" && isSafeConversationId(pinned)) {
    const requested = describeConversation(paths, pinned);
    if (requested) return requested;
  }

  const environment =
    typeof options.envConversationId === "string"
      ? options.envConversationId
      : process.env.ANTIGRAVITY_CONVERSATION_ID;
  if (typeof environment === "string" && isSafeConversationId(environment)) {
    const requested = describeConversation(paths, environment);
    if (requested) return requested;
  }

  const entries = discoverConversations(paths);
  return entries.find((entry) => !entry.isSubagent) ?? entries[0] ?? null;
}

