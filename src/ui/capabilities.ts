/**
 * Client-side host capability reporting for the diagnostic dump.
 *
 * `app.getHostCapabilities()` only exists inside the iframe; the server never
 * sees it. The dump therefore appends the *names* of the returned keys (never
 * their values) so an issue report can show what the host actually exposed on
 * this surface (closes S5 without DevTools).
 */

/** Sorted key names, or `null` when the host exposes no capabilities object. */
export function hostCapabilityKeys(capabilities: unknown): string[] | null {
  if (capabilities === null || typeof capabilities !== "object") return null;
  try {
    return Object.keys(capabilities as Record<string, unknown>).sort();
  } catch {
    return null;
  }
}

/**
 * Appends one `Host capabilities:` line to the preformatted dump.
 *
 * `null` means "the host exposed nothing we could inspect"; an empty array
 * means "the host returned an object with no keys". Both are reported
 * explicitly instead of omitted.
 */
export function appendHostCapabilities(
  text: string,
  keys: string[] | null,
): string {
  const label =
    keys === null
      ? "unavailable"
      : keys.length > 0
        ? keys.join(", ")
        : "none";
  return `${text}\n- Host capabilities: ${label}`;
}
