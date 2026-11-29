/**
 * Secret redaction for anything that leaves the local machine / process.
 *
 * Titles and notes are the only free-form strings Context Lens displays, so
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
 */
const STRIPPED_PATTERNS = SECRET_PATTERNS.map(({ pattern }) => ({
  anchored: pattern.source.startsWith("\\b"),
  pattern: new RegExp(pattern.source.replace(/^\\b/, ""), pattern.flags),
}));

/** Regex `\w`; the word character set behind the `\b` anchors above. */
const WORD_CHARACTERS = /[A-Za-z0-9_]/;

/** Replaces every known secret pattern with {@link REDACTED}. */
export function redactText(text: string): string {
  if (text.length === 0) return text;
  let result = text;
  for (const { pattern } of SECRET_PATTERNS) {
    // `String#replace` with a global regex starts from index 0 and resets
    // `lastIndex`, so the shared pattern objects are safe to reuse.
    result = result.replace(pattern, REDACTED);
  }
  // Without whitespace the stripped copy equals `result`, which the pass
  // above has already matched.
  if (!/\s/.test(result)) return result;
  return redactSplitSecrets(result);
}

/**
 * Redacts secrets that only become adjacent once whitespace is removed.
 *
 * Matches are found on a copy of `text` without whitespace and spliced back
 * into the original through the kept offsets, whitespace included.
 */
function redactSplitSecrets(text: string): string {
  const offsets: number[] = [];
  let compact = "";
  for (let index = 0; index < text.length; index += 1) {
    if (/\s/.test(text[index])) continue;
    compact += text[index];
    offsets.push(index);
  }
  if (offsets.length === 0) return text;

  const spans: Array<[number, number]> = [];
  for (const { anchored, pattern } of STRIPPED_PATTERNS) {
    pattern.lastIndex = 0;
    for (;;) {
      const match = pattern.exec(compact);
      if (!match) break;
      const start = offsets[match.index];
      // The stripped copy hides the whitespace around the token, so an
      // anchored pattern re-checks its `\b` against the original string.
      if (anchored && start > 0 && WORD_CHARACTERS.test(text[start - 1])) continue;
      const end = offsets[match.index + match[0].length - 1] + 1;
      spans.push([start, end]);
    }
  }
  if (spans.length === 0) return text;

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
  return result;
}

/**
 * Collapses whitespace, redacts secrets, and truncates by Unicode code points.
 *
 * Truncation uses the spread operator so surrogate pairs (emoji) are never
 * split in half, which would produce invalid UTF-16.
 */
export function sanitizeTitle(title: string, maxCodePoints = 80): string {
  const limit = Number.isFinite(maxCodePoints) ? Math.max(0, Math.floor(maxCodePoints)) : 80;

  // Redact first: a secret split by a newline becomes one "Bearer <token>"
  // after whitespace collapsing, and must not survive that transformation.
  const redacted = redactText(title);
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
