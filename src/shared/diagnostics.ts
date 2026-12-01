/**
 * Mapping between the UI panel tabs and the diagnostics payload kinds.
 *
 * The Timeline panel has two tabs; the server enum calls them `trace` and
 * `autopsy`. Keeping the mapping in one pure function prevents the UI from
 * sending `kind: "timeline"`, which the server rejects as invalid input.
 */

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
