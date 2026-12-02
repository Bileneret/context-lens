/**
 * Group handoff bundle (v0.7.0, F-0.7.0.1 / F-0.7.0.2).
 *
 * Builds the active conversation plus its direct children into one payload.
 * Each member contributes two bounded, redacted blocks:
 *
 * - `summary` — {@link buildHandoffSummary} output, cut to
 *   {@link MAX_MEMBER_SUMMARY_CHARS} on a line boundary;
 * - `transcript` — role-tagged Markdown produced from `USER_INPUT` /
 *   `PLANNER_RESPONSE` records in the tail of `transcript.jsonl`, cut to
 *   {@link MAX_MEMBER_TRANSCRIPT_CHARS}. Raw JSONL never leaves this module.
 *
 * The serialized payload is measured twice (the second time with `totalBytes`
 * already present, exactly like `handoff.ts`). Above the inline limit the
 * redacted JSON is written to `${PLUGIN_DATA}/handoff/`; if that fails the
 * response degrades to a trimmed inline bundle. Every filesystem/JSON failure
 * is swallowed and never throws.
 */

import { existsSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { REDACTED, redactTextWithCount, sanitizeTitle } from "../shared/redact.ts";
import {
  SCHEMA_VERSION,
  type HandoffBundlePayload,
  type HandoffMember,
  type HandoffMemberSection,
  type HandoffMode,
  type Language,
} from "../shared/types.ts";
import type { ConversationEntry } from "./discovery.ts";
import {
  HANDOFF_ENVELOPE_BYTES,
  INLINE_HANDOFF_BYTES,
  MAX_HANDOFF_BYTES,
  buildHandoffSummary,
  fitMarkdownToBytes,
  readTranscriptTail,
  stripUserWrappers,
} from "./handoff.ts";
import { isSafeConversationId, transcriptPath, type GeminiPaths } from "./paths.ts";
import {
  resolveDirectChildren,
  subagentManifestPath,
  type DirectChildren,
} from "./subagents.ts";
import { writeHandoffBundle } from "./storage.ts";
import type { SummaryRow, SummariesStatus } from "./summaries.ts";
import { estimateTokensFromChars } from "./tokens.ts";

/** Summary block cap per member. */
export const MAX_MEMBER_SUMMARY_CHARS = 12_000;

/** Transcript block cap per member. */
export const MAX_MEMBER_TRANSCRIPT_CHARS = 48_000;

/** Upper bound of a member title (code points), same as the summary heading. */
const TITLE_MAX_CODE_POINTS = 80;

/** True when both the inline and the absolute envelope budgets are met. */
function fitsInline(bytes: number): boolean {
  return (
    bytes <= INLINE_HANDOFF_BYTES &&
    bytes + HANDOFF_ENVELOPE_BYTES <= MAX_HANDOFF_BYTES
  );
}

/* -------------------------------------------------------------------------- */
/* Bounded text cuts                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Cuts `text` to at most `maxChars` without splitting `[redacted]` or a
 * surrogate pair. Used when a single oversized line has no line boundary.
 */
export function cutTextAtBoundary(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;

  let cut = maxChars;
  const nextCharacter = text[cut] ?? "";
  const maxSuffix = Math.min(REDACTED.length - 1, cut);
  for (let length = maxSuffix; length > 0; length -= 1) {
    const suffix = text.slice(cut - length, cut);
    if (REDACTED.startsWith(suffix) && nextCharacter === REDACTED[length]) {
      cut -= length;
      break;
    }
  }

  // Never leave half of a surrogate pair at the cut.
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return text.slice(0, cut);
}

/** Cuts `text` on a line boundary, falling back to a safe character cut. */
export function cutAtLineBoundary(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };

  const newline = text.lastIndexOf("\n", Math.max(0, maxChars - 1));
  if (newline > 0) return { text: text.slice(0, newline), truncated: true };
  return { text: cutTextAtBoundary(text, maxChars), truncated: true };
}

/* -------------------------------------------------------------------------- */
/* Transcript tail                                                            */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export type TranscriptMarkdown = {
  markdown: string;
  truncated: boolean;
  redactionCount: number;
};

/**
 * Role-tagged Markdown from the conversation tail.
 *
 * Only `USER_INPUT` / `PLANNER_RESPONSE` text is emitted, one `**User:**` /
 * `**Assistant:**` line per record. The strongest bound wins: at most
 * `MAX_ACTIVE_READ_BYTES` of raw tail and at most `maxChars` characters
 * of formatted text (whole lines, keeping the newest ones). A trimmed tail
 * counts as truncation even when the kept text fits `maxChars`.
 */
export function readTranscriptMarkdown(
  filePath: string,
  maxChars: number = MAX_MEMBER_TRANSCRIPT_CHARS,
): TranscriptMarkdown {
  const formatted: Array<{ text: string; count: number }> = [];
  const tail = readTranscriptTail(filePath);

  for (const line of tail.lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let record: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isRecord(parsed)) continue;
      record = parsed;
    } catch {
      continue;
    }

    const type = record.type;
    const role =
      type === "USER_INPUT" ? "**User:**" : type === "PLANNER_RESPONSE" ? "**Assistant:**" : null;
    if (role === null) continue;

    const content = record.content;
    if (typeof content !== "string") continue;
    // Host prompt wrappers are boilerplate, not conversation text; strip them
    // exactly like `handoff.ts` does before anything reaches the Markdown.
    const stripped = stripUserWrappers(content);
    // Redact before collapsing: line breaks are what reveal a secret split
    // across lines, and `collapseWhitespace` would glue the halves into one
    // unbounded run after the redactor had already seen two harmless pieces.
    const redacted = redactTextWithCount(stripped);
    const body = collapseWhitespace(redacted.text);
    if (body.length === 0) continue;

    formatted.push({ text: `${role} ${body}`, count: redacted.count });
  }

  if (formatted.length === 0) {
    return { markdown: "", truncated: tail.tailTrimmed, redactionCount: 0 };
  }

  const joinedLength = formatted.reduce((total, row) => total + row.text.length, 0) +
    Math.max(0, formatted.length - 1);

  if (joinedLength <= maxChars) {
    return {
      markdown: formatted.map((row) => row.text).join("\n"),
      truncated: tail.tailTrimmed,
      redactionCount: formatted.reduce((total, row) => total + row.count, 0),
    };
  }

  // Too long: keep the newest whole lines that fit.
  const kept: Array<{ text: string; count: number }> = [];
  let length = 0;
  for (let index = formatted.length - 1; index >= 0; index -= 1) {
    const row = formatted[index];
    const added = kept.length === 0 ? row.text.length : row.text.length + 1;
    if (length + added > maxChars) break;
    kept.push(row);
    length += added;
  }

  if (kept.length === 0) {
    // One pathological line larger than the cap: safe character cut.
    const last = formatted[formatted.length - 1];
    return {
      markdown: cutTextAtBoundary(last.text, maxChars),
      truncated: true,
      redactionCount: last.count,
    };
  }

  kept.reverse();
  return {
    markdown: kept.map((row) => row.text).join("\n"),
    truncated: true,
    redactionCount: kept.reduce((total, row) => total + row.count, 0),
  };
}

/* -------------------------------------------------------------------------- */
/* Titles                                                                     */
/* -------------------------------------------------------------------------- */

function manifestTitle(paths: GeminiPaths, parentId: string, id: string): string | null {
  if (!isSafeConversationId(parentId) || !isSafeConversationId(id)) return null;
  try {
    const raw = readFileSync(subagentManifestPath(paths, parentId, id), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    const title = parsed.title;
    return typeof title === "string" ? title : null;
  } catch {
    return null;
  }
}

type ResolvedTitle = {
  title: string;
  titleSource: "summaries" | "manifest" | "none";
  /**
   * Secrets masked in the *original* title.
   *
   * `sanitizeTitle` already replaces them with `[redacted]`, so counting the
   * sanitized string would always report zero and hide the redaction badge.
   */
  redactionCount: number;
};

function resolveTitle(
  id: string,
  role: "root" | "child",
  input: BuildHandoffBundleInput,
  summaryById: ReadonlyMap<string, SummaryRow>,
  groupSource: DirectChildren["groupSource"],
): ResolvedTitle {
  const row = summaryById.get(id);
  const summaryTitleUsable = row !== undefined && row.title.trim().length > 0;
  if (summaryTitleUsable) {
    const title = sanitizeTitle(row.title, TITLE_MAX_CODE_POINTS);
    if (title.length > 0) {
      return {
        title,
        titleSource: "summaries",
        redactionCount: redactTextWithCount(row.title).count,
      };
    }
  }

  // Manifest titles are the only source when the group itself came from
  // manifests, and they fill the gap when a summaries row has no usable title.
  if (
    role === "child" &&
    input.conversation !== null &&
    (groupSource === "manifests" || !summaryTitleUsable)
  ) {
    const raw = manifestTitle(input.paths, input.conversation.id, id);
    if (raw !== null) {
      const title = sanitizeTitle(raw, TITLE_MAX_CODE_POINTS);
      if (title.length > 0) {
        return {
          title,
          titleSource: "manifest",
          redactionCount: redactTextWithCount(raw).count,
        };
      }
    }
  }

  const rawFallback =
    role === "root" && input.conversation !== null ? input.conversation.title : "";
  const fallback = sanitizeTitle(rawFallback, TITLE_MAX_CODE_POINTS);
  return {
    title: fallback.length > 0 ? fallback : "Untitled conversation",
    titleSource: "none",
    redactionCount: fallback.length > 0 ? redactTextWithCount(rawFallback).count : 0,
  };
}

/* -------------------------------------------------------------------------- */
/* Public builder                                                             */
/* -------------------------------------------------------------------------- */

export type HandoffBundleAnalysis = {
  model: string | null;
  compactionCount?: number;
  detectedWorkspaceDir?: string | null;
};

export type BuildHandoffBundleInput = {
  /** Active conversation (root); `null` means a bundle without a root member. */
  conversation: ConversationEntry | null;
  analysis: HandoffBundleAnalysis;
  /** Latest DB snapshot of the root, used for `model` only. */
  db: { model: string | null } | null;
  summaries: readonly SummaryRow[];
  /** Status of the summaries read; distinguishes an empty DB from a missing one. */
  summariesStatus?: SummariesStatus;
  paths: GeminiPaths;
  /** `${PLUGIN_DATA}`, or `null` when the host did not provide one. */
  dataDir: string | null;
  mode?: HandoffMode;
  includeTranscript?: boolean;
  locale?: Language;
  /** When set, the bundle contains exactly this member (must be in the group). */
  memberId?: string;
  generatedAt?: string;
  totalPromptTokens?: number | null;
  effectiveLimitTokens?: number | null;
};

export type HandoffBundleOutcome =
  | { ok: true; payload: HandoffBundlePayload }
  | { ok: false; reason: "member_not_allowed" };

/** Process-monotonic suffix so two bundles in the same millisecond differ. */
let bundleCounter = 0;

/**
 * Longest conversation-id prefix kept in a bundle id.
 *
 * Conversation ids may be 200 characters (`MAX_CONVERSATION_ID_LENGTH`), and
 * the stored file name adds the temp-file pid/epoch/counter/random tail on top
 * of the bundle id. Keeping the whole id would push the temp path past the
 * Windows `MAX_PATH` limit for a `%TEMP%`-based plugin directory, so only a
 * readable prefix survives; the timestamp/counter/random tail still keeps the
 * id unique.
 */
const BUNDLE_ID_PREFIX_MAX = 64;

/** Four hex characters; collisions only matter within the same millisecond. */
function randomSuffix(): string {
  return randomBytes(2).toString("hex");
}

/** `${conversationPrefix ?? "none"}-${epochMs}-${counter}-${random4}`. */
export function makeBundleId(conversationId: string | null, now: number = Date.now()): string {
  bundleCounter += 1;
  const prefix =
    conversationId === null ? "none" : conversationId.slice(0, BUNDLE_ID_PREFIX_MAX);
  return `${prefix}-${now}-${bundleCounter}-${randomSuffix()}`;
}

type MemberDraft = HandoffMember;

function buildMember(
  id: string,
  role: "root" | "child",
  input: BuildHandoffBundleInput,
  state: {
    mode: HandoffMode;
    includeTranscript: boolean;
    locale: Language;
    generatedAt: string;
    children: DirectChildren;
    rootModel: string | null;
    summaryById: ReadonlyMap<string, SummaryRow>;
  },
): { member: MemberDraft; redactionCount: number } {
  const { title, titleSource, redactionCount: titleRedactionCount } = resolveTitle(
    id,
    role,
    input,
    state.summaryById,
    state.children.groupSource,
  );
  const killed =
    role === "root"
      ? state.summaryById.get(id)?.killed ?? false
      : state.children.killed.get(id) ?? false;
  const model = role === "root" ? state.rootModel : null;

  const file = isSafeConversationId(id) ? transcriptPath(input.paths, id) : null;
  const readable = file !== null && existsSync(file);

  const sections: HandoffMemberSection[] = [];
  let redactionCount = titleRedactionCount;
  let summaryMarkdown = "";
  let summaryTruncated = false;

  if (readable && file !== null) {
    const summary = buildHandoffSummary({
      conversationId: id,
      title,
      model,
      transcriptPath: file,
      artifactsDir: path.join(input.paths.brainDir, id),
      mode: state.mode,
      locale: state.locale,
      totalPromptTokens: role === "root" ? input.totalPromptTokens ?? null : null,
      effectiveLimitTokens: role === "root" ? input.effectiveLimitTokens ?? null : null,
      compactionCount: role === "root" ? input.analysis.compactionCount : 0,
      detectedWorkspaceDir:
        role === "root" ? input.analysis.detectedWorkspaceDir ?? null : null,
      generatedAt: state.generatedAt,
    });
    redactionCount += summary.redactionCount;
    const cut = cutAtLineBoundary(summary.markdown, MAX_MEMBER_SUMMARY_CHARS);
    summaryMarkdown = cut.text;
    summaryTruncated = cut.truncated;
    sections.push({
      id: "summary",
      chars: summaryMarkdown.length,
      truncated: summaryTruncated,
    });
  }

  let transcriptMarkdown = "";
  let transcriptTruncated = false;
  let transcriptIncluded = false;
  if (readable && file !== null && state.includeTranscript) {
    const transcript = readTranscriptMarkdown(file);
    redactionCount += transcript.redactionCount;
    if (transcript.markdown.length > 0) {
      transcriptMarkdown = transcript.markdown;
      transcriptTruncated = transcript.truncated;
      transcriptIncluded = true;
      sections.push({
        id: "transcript",
        chars: transcriptMarkdown.length,
        truncated: transcriptTruncated,
      });
    }
  }

  const pieces = [summaryMarkdown, transcriptMarkdown].filter((piece) => piece.length > 0);
  const markdown = pieces.length > 0 ? pieces.join("\n\n") : null;

  return {
    member: {
      conversationId: id,
      role,
      title,
      model,
      killed,
      titleSource,
      summarySource: readable ? "transcript" : "none",
      transcriptIncluded,
      markdown,
      sections,
    },
    redactionCount,
  };
}

function aggregateSections(members: readonly HandoffMember[]): HandoffMemberSection[] {
  const summary = members.reduce(
    (acc, member) => {
      const section = member.sections.find((row) => row.id === "summary");
      if (section === undefined) return acc;
      return {
        chars: acc.chars + section.chars,
        truncated: acc.truncated || section.truncated,
      };
    },
    { chars: 0, truncated: false },
  );
  const transcript = members.reduce(
    (acc, member) => {
      const section = member.sections.find((row) => row.id === "transcript");
      if (section === undefined) return acc;
      return {
        chars: acc.chars + section.chars,
        truncated: acc.truncated || section.truncated,
      };
    },
    { chars: 0, truncated: false },
  );

  const sections: HandoffMemberSection[] = [];
  if (summary.chars > 0) {
    sections.push({ id: "summary", chars: summary.chars, truncated: summary.truncated });
  }
  if (transcript.chars > 0) {
    sections.push({
      id: "transcript",
      chars: transcript.chars,
      truncated: transcript.truncated,
    });
  }
  return sections;
}

function bundleMarkdown(
  members: readonly HandoffMember[],
  state: {
    mode: HandoffMode;
    includeTranscript: boolean;
    generatedAt: string;
    conversationId: string | null;
    children: DirectChildren;
  },
): string {
  const root = members.find((member) => member.role === "root");
  const heading = root !== undefined ? `# Handoff bundle — ${root.title}` : "# Handoff bundle";
  const lines: string[] = [
    heading,
    "",
    `- Generated: ${state.generatedAt}`,
    `- Mode: ${state.mode}`,
    `- Conversation: ${state.conversationId ?? "none"}`,
    `- Members: ${members.length} (children total ${state.children.childrenTotal})`,
    `- Transcripts: ${state.includeTranscript ? "included" : "omitted"}`,
  ];

  for (const member of members) {
    lines.push("", "---", `## ${member.role === "root" ? "Root" : "Child"} — ${member.title}`);
    if (member.markdown !== null) {
      lines.push("", member.markdown);
    } else {
      lines.push("", "_No readable transcript._");
    }
  }

  return lines.join("\n");
}

/**
 * Builds the group handoff. Never throws: unreadable members degrade to
 * metadata, a failed store degrades to a trimmed inline payload.
 */
export function buildHandoffBundle(input: BuildHandoffBundleInput): HandoffBundleOutcome {
  const mode: HandoffMode = input.mode === "structural" ? "structural" : "standard";
  // Structural mode never carries free-form conversation text.
  const includeTranscript = mode === "structural" ? false : input.includeTranscript !== false;
  const locale: Language = input.locale === "ru" ? "ru" : "en";
  const generatedAt =
    typeof input.generatedAt === "string" ? input.generatedAt : new Date().toISOString();
  const conversationId =
    input.conversation !== null && isSafeConversationId(input.conversation.id)
      ? input.conversation.id
      : null;

  const children = resolveDirectChildren({
    activeId: conversationId,
    summaries: input.summaries,
    summariesStatus: input.summariesStatus,
    paths: input.paths,
  });

  const allowed = new Set<string>();
  if (conversationId !== null) allowed.add(conversationId);
  for (const id of children.ids) allowed.add(id);

  let selected: Array<{ id: string; role: "root" | "child" }>;
  if (typeof input.memberId === "string" && input.memberId.length > 0) {
    if (!isSafeConversationId(input.memberId) || !allowed.has(input.memberId)) {
      return { ok: false, reason: "member_not_allowed" };
    }
    selected = [
      {
        id: input.memberId,
        role: input.memberId === conversationId ? "root" : "child",
      },
    ];
  } else {
    selected = [];
    if (conversationId !== null) selected.push({ id: conversationId, role: "root" });
    for (const id of children.ids) selected.push({ id, role: "child" });
  }

  const summaryById = new Map(input.summaries.map((row) => [row.id, row]));
  const rootModel = input.db?.model ?? input.analysis.model ?? null;
  const memberState = {
    mode,
    includeTranscript,
    locale,
    generatedAt,
    children,
    rootModel,
    summaryById,
  };

  const members: HandoffMember[] = [];
  let redactionCount = 0;
  for (const entry of selected) {
    const built = buildMember(entry.id, entry.role, input, memberState);
    members.push(built.member);
    // `buildMember` already folds in the redactions found in the original
    // title; `member.title` is sanitized and would always count zero here.
    redactionCount += built.redactionCount;
  }

  const memberTexts = members.map((member) => member.markdown);
  const fullMarkdown = bundleMarkdown(members, {
    mode,
    includeTranscript,
    generatedAt,
    conversationId,
    children,
  });
  const sections = aggregateSections(members);
  const membersTruncated = members.some((member) =>
    member.sections.some((section) => section.truncated),
  );
  const bundleId = makeBundleId(conversationId);

  const assemble = (options: {
    markdown: string | null;
    memberMarkdowns: Array<string | null>;
    inline: boolean;
    storedPath: string | null;
    truncated: boolean;
    totalBytes: number;
  }): HandoffBundlePayload => ({
    schemaVersion: SCHEMA_VERSION,
    kind: "handoff_bundle",
    scope: "group",
    mode,
    conversationId,
    generatedAt,
    // Always the Markdown actually put in this payload: the trimmed fallback
    // must not advertise the token count of the full extract.
    estimatedTokens: estimateTokensFromChars(options.markdown?.length ?? 0),
    markdown: options.markdown,
    members: members.map((member, index) => ({
      ...member,
      markdown: options.memberMarkdowns[index] ?? null,
    })),
    bundleId,
    sections,
    totalBytes: options.totalBytes,
    truncated: options.truncated,
    inline: options.inline,
    storedPath: options.storedPath,
    redactionCount,
    groupSource: children.groupSource,
    childrenTotal: children.childrenTotal,
    membersTruncated,
  });

  /** Serialized size with a freshly measured `totalBytes` (two passes). */
  const measured = (payload: HandoffBundlePayload): HandoffBundlePayload => {
    const first = Buffer.byteLength(JSON.stringify(payload), "utf8");
    const withTotal = { ...payload, totalBytes: first };
    const second = Buffer.byteLength(JSON.stringify(withTotal), "utf8");
    return second === first ? withTotal : { ...withTotal, totalBytes: second };
  };

  // Inline responses already carry every member through `markdown`, and the UI
  // reads only that field; repeating each member text in `members[i].markdown`
  // would double the serialized size for nothing.
  const inlinePayload = measured(
    assemble({
      markdown: fullMarkdown,
      memberMarkdowns: members.map(() => null),
      inline: true,
      storedPath: null,
      truncated: membersTruncated,
      totalBytes: 0,
    }),
  );

  if (fitsInline(inlinePayload.totalBytes)) {
    return { ok: true, payload: inlinePayload };
  }

  // Too large for one tool result: persist the redacted JSON.
  const diskPayload = measured(
    assemble({
      markdown: fullMarkdown,
      memberMarkdowns: memberTexts,
      inline: false,
      storedPath: null,
      truncated: membersTruncated,
      totalBytes: 0,
    }),
  );
  const diskRecord: Record<string, unknown> = { ...diskPayload };
  // The stored file never carries its own absolute path (or any raw secret).
  delete diskRecord.storedPath;
  // Dropping `storedPath` changes the serialization, so the previously measured
  // value no longer describes the bytes on disk. Measure the exact record that
  // is written (two passes, like `measured` above) instead of leaving a stale
  // number in the file.
  diskRecord.totalBytes = 0;
  const diskFirst = Buffer.byteLength(JSON.stringify(diskRecord), "utf8");
  diskRecord.totalBytes = diskFirst;
  const diskSecond = Buffer.byteLength(JSON.stringify(diskRecord), "utf8");
  if (diskSecond !== diskFirst) diskRecord.totalBytes = diskSecond;
  const storedPath = writeHandoffBundle(input.dataDir, bundleId, JSON.stringify(diskRecord));

  if (storedPath !== null) {
    const response = measured(
      assemble({
        markdown: null,
        memberMarkdowns: members.map(() => null),
        inline: false,
        storedPath,
        truncated: membersTruncated,
        totalBytes: 0,
      }),
    );
    return { ok: true, payload: response };
  }

  // Store failed (`dataDir=null`, read-only disk): trimmed inline fallback.
  const lines = fullMarkdown.split("\n");
  const fits = (candidate: string): boolean => {
    const probe = measured(
      assemble({
        markdown: candidate,
        memberMarkdowns: members.map(() => null),
        inline: true,
        storedPath: null,
        truncated: true,
        totalBytes: 0,
      }),
    );
    return fitsInline(probe.totalBytes);
  };
  const fitted = fitMarkdownToBytes(lines, fits);
  const fallback = measured(
    assemble({
      markdown: fitted.markdown,
      memberMarkdowns: members.map(() => null),
      inline: true,
      storedPath: null,
      truncated: true,
      totalBytes: 0,
    }),
  );
  return { ok: true, payload: fallback };
}
