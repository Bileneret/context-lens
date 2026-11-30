/**
 * Shared token estimation helpers.
 *
 * Everything Context Tally derives from characters is deliberately labelled as
 * an estimate in the payload; the only exact numbers come from transcripts or
 * the conversation database.
 */

/** Roughly four characters per token, rounded up. */
export function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / 4);
}

/**
 * Counts Unicode code points without allocating an intermediate array.
 *
 * Walks the UTF-16 code units and folds a valid surrogate pair (high followed
 * by low) into a single code point. Lone surrogates are counted as one each so
 * malformed text never skews a character total downwards.
 */
export function countCodePoints(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    const high = text.charCodeAt(index);
    if (high >= 0xd800 && high <= 0xdbff && index + 1 < text.length) {
      const low = text.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) index += 1;
    }
    count += 1;
  }
  return count;
}

/** Convenience wrapper for raw strings. */
export function estimateTokensFromText(text: string | null | undefined): number {
  return typeof text === "string" ? estimateTokensFromChars(countCodePoints(text)) : 0;
}
