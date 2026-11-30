/**
 * Secret redaction for anything that leaves the local machine / process.
 *
 * Titles and notes are the only free-form strings Context Tally displays, so
 * they are scrubbed before they reach the MCP payload, stderr, or disk.
 */

/** Replacement for every masked secret. */
export const REDACTED = "[redacted]";

export type SecretPattern = {
  /** Stable identifier, useful in tests and diagnostics. */
  name: string;
  pattern: RegExp;
};

/**
 * Patterns for tokens that occasionally end up inside conversation titles
 * (for example when a user pastes an API key into the first message).
 */
export const SECRET_PATTERNS: readonly SecretPattern[] = Object.freeze([
  // JWT: three URL-safe base64url segments, the first always starts with `eyJ`.
  { name: "jwt", pattern: /eyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{4,}){0,2}/g },
  // OpenAI / Anthropic style keys.
  { name: "openai_key", pattern: /\bsk-[A-Za-z0-9_-]{8,}/g },
  // Google API keys.
  { name: "google_api_key", pattern: /\bAIza[A-Za-z0-9_-]{6,}/g },
  // GitHub personal access tokens (classic and fine-grained).
  { name: "github_pat", pattern: /\bgithub_pat_[A-Za-z0-9_]{10,}/g },
  // GitHub tokens: ghp_ (classic) plus the gho_ / ghu_ / ghs_ / ghr_ forms.
  { name: "github_token", pattern: /\bgh[opusr]_[A-Za-z0-9]{10,}/g },
  // Antigravity support / topic codes.
  { name: "agw_topic", pattern: /\bagw-[A-Za-z0-9_-]{6,}/g },
  // `Authorization: Bearer <token>` headers pasted into a message.
  { name: "bearer", pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{1,}/gi },
]);

/**
 * Whitespace-stripped variants of {@link SECRET_PATTERNS} for catching
 * secrets whose characters got separated by a newline or tab. Their leading
 * `\b` anchor is dropped: stripping can weld a neighbouring word onto the
 * match start ("leaked sk-" becomes "leakedsk-"), so the boundary is
 * re-checked against the original string instead.
 *
 * The JWT pattern has no `\b` anchor of its own, but needs the same check:
 * without it `"hey\nJSON"` welds into `"heyJSON"`, whose `eyJSON` tail looks
 * like the start of a token.
 */
const STRIPPED_PATTERNS = SECRET_PATTERNS.map(({ name, pattern }) => ({
  anchored: pattern.source.startsWith("\\b") || name === "jwt",
  pattern: new RegExp(pattern.source.replace(/^\\b/, ""), pattern.flags),
}));

/** Regex `\w`; the word character set behind the `\b` anchors above. */
const WORD_CHARACTERS = /[A-Za-z0-9_]/;

/** {@link SECRET_PATTERNS} pinned to the first character of the input. */
const START_ANCHORED_PATTERNS = SECRET_PATTERNS.map(
  ({ pattern }) => new RegExp(`^(?:${pattern.source})`, pattern.flags.replace(/g/g, "")),
);

/** True when a complete secret begins exactly at `position`. */
function startsSecretAt(text: string, position: number): boolean {
  if (position >= text.length) return false;
  const rest = text.slice(position);
  return START_ANCHORED_PATTERNS.some((pattern) => pattern.test(rest));
}

/** Line breaks together with the horizontal whitespace hugging them. */
const LINE_BREAK_RUNS = /[ \t]*[\r\n]+[ \t]*/g;

/**
 * Replaces every known secret pattern with {@link REDACTED} and reports how
 * many matches were masked.
 */
export function redactTextWithCount(text: string): { text: string; count: number } {
  if (text.length === 0) return { text, count: 0 };
  let result = text;
  let count = 0;
  // Split secrets go first: the direct pass below would otherwise mask only
  // the fragment on the first line of a line-wrapped token, and the rest of
  // it would then no longer look like a complete match (`eyJhbGci` on one
  // line, `OiJIUzI1NiJ9...` on the next).
  if (/[\r\n]/.test(result)) {
    const merged = redactSplitSecrets(result);
    result = merged.text;
    count += merged.count;
  }
  for (const { pattern } of SECRET_PATTERNS) {
    // Count before replacing: `String#replace` with a global regex starts
    // from index 0 and resets `lastIndex`, so the shared pattern objects are
    // safe to reuse.
    const matches = result.match(pattern);
    if (matches !== null) count += matches.length;
    result = result.replace(pattern, REDACTED);
  }
  return { text: result, count };
}

/** Replaces every known secret pattern with {@link REDACTED}. */
export function redactText(text: string): string {
  return redactTextWithCount(text).text;
}

/**
 * Redacts secrets that only become adjacent once line breaks are removed.
 *
 * Matches are found on a copy of `text` with line breaks (and the spaces or
 * tabs around them) removed, and spliced back into the original through the
 * kept offsets, whitespace included. Ordinary spaces inside a single line are
 * left alone, otherwise `"hey JSON parser"` would compact to `"heyJSONparser"`
 * and lose its real spacing (or worse, look like a token).
 */
function redactSplitSecrets(text: string): { text: string; count: number } {
  if (!/[\r\n]/.test(text)) return { text, count: 0 };

  const offsets: number[] = [];
  // Removed runs, so a cross-break match can be split back at each line end.
  const breakRuns: Array<[number, number]> = [];
  let compact = "";
  let cursor = 0;
  LINE_BREAK_RUNS.lastIndex = 0;
  for (const match of text.matchAll(LINE_BREAK_RUNS)) {
    const start = match.index ?? 0;
    for (let index = cursor; index < start; index += 1) {
      compact += text[index];
      offsets.push(index);
    }
    cursor = start + match[0].length;
    breakRuns.push([start, cursor]);
  }
  for (let index = cursor; index < text.length; index += 1) {
    compact += text[index];
    offsets.push(index);
  }
  if (offsets.length === 0) return { text, count: 0 };

  const spans: Array<[number, number]> = [];
  for (const { anchored, pattern } of STRIPPED_PATTERNS) {
    pattern.lastIndex = 0;
    for (;;) {
      const match = pattern.exec(compact);
      if (!match) break;
      if (match[0].length === 0) break;
      const start = offsets[match.index];
      // The compacted copy hides the whitespace around the token, so an
      // anchored pattern re-checks its `\b` against the original string.
      if (anchored && start > 0 && WORD_CHARACTERS.test(text[start - 1])) continue;
      const end = offsets[match.index + match[0].length - 1] + 1;
      // Only a span that actually crosses a line break is a split secret;
      // anything else was already handled by the direct pass.
      const inside = breakRuns.filter(([breakStart, breakEnd]) => breakStart >= start && breakEnd <= end);
      if (inside.length === 0) continue;
      // A line break that starts a complete secret of its own is a separator,
      // not a split inside one token: `sk-...\r\neyJ...` is two secrets and
      // stays two redactions, while `eyJhbGci\noiJ...` is one.
      let pieceStart = start;
      let crossesBreak = false;
      for (const [breakStart, breakEnd] of inside) {
        if (startsSecretAt(text, breakEnd)) {
          if (crossesBreak) spans.push([pieceStart, breakStart]);
          pieceStart = breakEnd;
          crossesBreak = false;
        } else {
          crossesBreak = true;
        }
      }
      if (crossesBreak) spans.push([pieceStart, end]);
    }
  }
  if (spans.length === 0) return { text, count: 0 };

  // A greedy match can swallow a shorter one (a JWT running into `sk-...`);
  // overlaps merge so every splice works on a disjoint original range.
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of spans) {
    const previous = merged[merged.length - 1];
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end);
    else merged.push([start, end]);
  }

  let result = text;
  for (let index = merged.length - 1; index >= 0; index -= 1) {
    const [start, end] = merged[index];
    result = result.slice(0, start) + REDACTED + result.slice(end);
  }
  return { text: result, count: merged.length };
}

/**
 * Strips invisible control sequences that could spoof or garble a title:
 * ANSI escapes (OSC then CSI), remaining C0/C1 controls, bidi overrides, and
 * zero-width / BOM characters. `\r\n\t` are kept for the redaction and
 * whitespace passes that follow.
 */
function stripInvisibleCharacters(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "");
}

/**
 * Collapses whitespace, redacts secrets, and truncates by Unicode code points.
 *
 * Truncation uses the spread operator so surrogate pairs (emoji) are never
 * split in half, which would produce invalid UTF-16.
 */
export function sanitizeTitle(title: string, maxCodePoints = 80): string {
  const limit = Number.isFinite(maxCodePoints) ? Math.max(0, Math.floor(maxCodePoints)) : 80;

  // Strip control sequences first: a zero-width character can sit inside a
  // secret and hide it from every pattern.
  const visible = stripInvisibleCharacters(title);

  // Redact before collapsing: a secret split by a newline becomes one
  // "Bearer <token>" after whitespace collapsing, and must not survive that
  // transformation.
  const redacted = redactText(visible);
  const collapsed = redacted
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  // `[...string]` iterates code points, keeping surrogate pairs intact.
  const codePoints = [...collapsed];
  if (codePoints.length <= limit) return collapsed;

  // Never cut through the `[redacted]` marker: that would leak a fragment and
  // leave a confusing partial token in the UI.
  const nextCharacter = codePoints[limit] ?? "";
  let cutAt = limit;
  const maxSuffix = Math.min(REDACTED.length - 1, limit);
  for (let length = maxSuffix; length > 0; length -= 1) {
    const suffix = codePoints.slice(limit - length, limit).join("");
    if (REDACTED.startsWith(suffix) && nextCharacter === REDACTED[length]) {
      cutAt = limit - length;
      break;
    }
  }

  return codePoints.slice(0, cutAt).join("").trimEnd();
}
