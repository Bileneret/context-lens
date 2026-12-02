/**
 * Mapping between the UI panel tabs and the diagnostics payload kinds.
 *
 * The Timeline panel has two tabs; the server enum calls them `trace` and
 * `autopsy`. Keeping the mapping in one pure function prevents the UI from
 * sending `kind: "timeline"`, which the server rejects as invalid input.
 */

/**
 * Every `kind` accepted by `get_context_diagnostics`, in server enum order.
 *
 * This tuple is the single source of truth: the server builds its Zod enum
 * from it and `test/quota-boundary.test.ts` pins the exact list, so a quota or
 * runway kind cannot be added without updating both on purpose.
 */
export const DIAGNOSTICS_KINDS = [
  "category",
  "cache",
  "what_if",
  "env",
  "trace",
  "autopsy",
  "cache_dynamics",
  "waste",
  "unused",
  "skill_tax",
  "taxonomy",
  "efficiency",
] as const;

/** One accepted `get_context_diagnostics` kind. */
export type DiagnosticsKind = (typeof DIAGNOSTICS_KINDS)[number];

/** Tabs of the Timeline panel. */
export type TimelineTab = "timeline" | "autopsy";

/** Payload kinds accepted by `get_context_diagnostics`. */
export type TimelineDiagnosticsKind = "trace" | "autopsy";

/** `timeline` → `trace`; `autopsy` stays `autopsy`. */
export function diagnosticsKindForTimelineTab(
  tab: TimelineTab,
): TimelineDiagnosticsKind {
  return tab === "timeline" ? "trace" : "autopsy";
}
