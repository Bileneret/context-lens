/**
 * Shared token estimation helpers.
 *
 * Everything Context Lens derives from characters is deliberately labelled as
 * an estimate in the payload; the only exact numbers come from transcripts or
 * the conversation database.
 */

/** Roughly four characters per token, rounded up. */
export function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / 4);
}

/** Convenience wrapper for raw strings. */
export function estimateTokensFromText(text: string | null | undefined): number {
  return typeof text === "string" ? estimateTokensFromChars(text.length) : 0;
}
