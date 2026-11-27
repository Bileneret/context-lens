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
  { name: "github_token", pattern: /\bghp_[A-Za-z0-9]{10,}/g },
  // Antigravity support / topic codes.
  { name: "agw_topic", pattern: /\bagw-[A-Za-z0-9_-]{6,}/g },
  // `Authorization: Bearer <token>` headers pasted into a message.
  { name: "bearer", pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{1,}/gi },
]);

/** Replaces every known secret pattern with {@link REDACTED}. */
export function redactText(text: string): string {
  if (text.length === 0) return text;
  let result = text;
  for (const { pattern } of SECRET_PATTERNS) {
    // `String#replace` with a global regex starts from index 0 and resets
    // `lastIndex`, so the shared pattern objects are safe to reuse.
    result = result.replace(pattern, REDACTED);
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
