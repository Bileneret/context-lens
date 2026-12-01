/**
 * Cache footer: the two honest hit-rate metrics plus the compaction summary,
 * an inline cache-diagnostics drawer and the session totals.
 *
 * The server computes both rates with the same formula the plan fixes:
 * `cache_read / (input + cache_read)`, once for the newest request and once
 * aggregated over the active window (after the last `CHECKPOINT`). The view
 * only formats them, so a missing value stays `—` instead of becoming `0%`.
 */

import type {
  CacheDiagnosticsPayload,
  CacheDynamicsPayload,
  CacheDropReason,
  ContextTallyPayload,
  Language,
} from "../../shared/types.ts";
import { DASH, formatPercent, formatTokens, t } from "../i18n.ts";
import { clamp, clear, el, setHidden, setText } from "./dom.ts";

/** State of the cache-diagnostics request shown inside the drawer. */
export type CacheDiagState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error" }
  | { status: "loaded"; payload: CacheDiagnosticsPayload };

/** State of the per-step cache timeline shown below the drops. */
export type CacheDynamicsState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error" }
  | { status: "loaded"; payload: CacheDynamicsPayload };

/** Callbacks the owner of the footer may hook into. */
export type CacheFooterOptions = {
  onInspectCache?: (open: boolean) => void;
};

export type CacheFooter = {
  element: HTMLElement;
  update(payload: ContextTallyPayload, locale: Language): void;
  setDiagnosticsState(state: CacheDiagState): void;
  /** Per-step cache timeline shown in the same drawer (v0.6.0). */
  setDynamicsState(state: CacheDynamicsState): void;
  /** Opens the cache-diagnostics drawer and scrolls the card into view. */
  openDiagnostics(): void;
};

type Meter = {
  row: HTMLButtonElement;
  value: HTMLElement;
  fill: HTMLElement;
};

const DIAG_ID = "tally-cache-diag";

function createMeter(labelText: string): Meter {
  const value = el("span", { className: "tally-cache__value", text: DASH });
  const fill = el("span", { className: "tally-meter__fill" });
  const meter = el("span", {
    className: "tally-meter",
    attrs: { "aria-hidden": "true" },
    children: [fill],
  });
  const row = el("button", {
    className: "tally-cache__row tally-cache__row--interactive",
    attrs: {
      type: "button",
      "aria-expanded": "false",
      "aria-controls": DIAG_ID,
    },
    children: [
      el("span", { className: "tally-cache__label", text: labelText }),
      value,
      meter,
    ],
  });
  return { row, value, fill };
}

/** Localised explanation for one cache-drop reason. */
function formatDropReason(locale: Language, reason: CacheDropReason): string {
  switch (reason.kind) {
    case "checkpoint":
      return t(locale, "cache.reason.checkpoint");
    case "model_switch":
      return reason.detail
        ? t(locale, "cache.reason.model_switch", { detail: reason.detail })
        : t(locale, "cache.reason.model_switch_plain");
    case "ttl_pause":
      return reason.detail
        ? t(locale, "cache.reason.ttl_pause", { detail: reason.detail })
        : t(locale, "cache.reason.ttl_pause_plain");
    case "config_changed":
      return t(locale, "cache.reason.config_changed");
    case "system_message":
      return t(locale, "cache.reason.system_message");
    case "prefix_shift":
      return t(locale, "cache.reason.prefix_shift");
  }
}

export function createCacheFooter(options: CacheFooterOptions = {}): CacheFooter {
  const lastTurn = createMeter("");
  const activeWindow = createMeter("");

  const diagDrawer = el("div", {
    className: "tally-cache-diag",
    attrs: { id: DIAG_ID },
  });
  setHidden(diagDrawer, true);

  const note = el("p", { className: "tally-card__note" });
  setHidden(note, true);

  const compactionTitle = el("span", {
    className: "tally-cache__label",
    text: t("en", "compaction.title"),
  });
  const compactionCount = el("span", { className: "tally-cache__value", text: DASH });
  const compactionDetail = el("span", { className: "tally-cache__meta" });
  const compactionRow = el("div", {
    className: "tally-cache__row tally-cache__row--compaction",
    children: [compactionTitle, compactionCount, compactionDetail],
  });
  setHidden(compactionRow, true);

  const sessionTitle = el("span", {
    className: "tally-cache__label",
    text: t("en", "session.title"),
  });
  const sessionValue = el("span", { className: "tally-cache__value" });
  const sessionDetail = el("span", { className: "tally-cache__meta" });
  const sessionRow = el("div", {
    className: "tally-cache__row tally-cache__row--compaction tally-session-totals",
    children: [sessionTitle, sessionValue, sessionDetail],
  });
  setHidden(sessionRow, true);

  const element = el("section", {
    className: "tally-card tally-cache",
    children: [
      lastTurn.row,
      activeWindow.row,
      diagDrawer,
      note,
      compactionRow,
      sessionRow,
    ],
  });

  let diagOpen = false;
  let currentLocale: Language = "en";
  let currentDiagState: CacheDiagState = { status: "idle" };
  let currentDynamicsState: CacheDynamicsState = { status: "idle" };

  /** The single place that keeps `aria-expanded` in sync with `diagOpen`. */
  function syncExpanded(): void {
    const expanded = diagOpen ? "true" : "false";
    lastTurn.row.setAttribute("aria-expanded", expanded);
    activeWindow.row.setAttribute("aria-expanded", expanded);
  }

  function renderDynamics(locale: Language): void {
    const state = currentDynamicsState;
    if (state.status === "idle") return;

    diagDrawer.append(
      el("p", { className: "tally-cache-diag__title", text: t(locale, "cache.dynTitle") }),
    );

    if (state.status === "loading") {
      diagDrawer.append(
        el("p", {
          className: "tally-cache-diag__status",
          text: t(locale, "cache.dynLoading"),
        }),
      );
      return;
    }
    if (state.status === "error") {
      diagDrawer.append(
        el("p", {
          className: "tally-cache-diag__status tally-cache-diag__status--error",
          text: t(locale, "cache.dynError"),
        }),
      );
      return;
    }

    const payload = state.payload;
    // S2 is not closed: say so instead of dressing the TTL up as a fact.
    diagDrawer.append(
      el("p", { className: "tally-cache-diag__status", text: t(locale, "cache.dynTtl") }),
      el("p", {
        className: "tally-cache-diag__status",
        text: t(locale, "cache.dynCoverage", {
          paired: payload.coverage.stepsWithPair,
          total: payload.steps.length,
        }),
      }),
    );

    if (payload.statuses.length === 0) {
      diagDrawer.append(
        el("p", {
          className: "tally-cache-diag__status",
          text: t(locale, "cache.dynNoSteps"),
        }),
      );
      return;
    }

    const byIndex = new Map(payload.steps.map((step) => [step.stepIndex, step]));
    const eventByIndex = new Map(
      (payload.events ?? []).map((entry) => [entry.stepIndex, entry.event]),
    );
    const list = el("ul", { className: "tally-cache-diag__list" });
    // Newest step first, capped so a long window cannot flood the drawer.
    for (const status of [...payload.statuses].reverse().slice(0, 30)) {
      const step = byIndex.get(status.stepIndex);
      const event = eventByIndex.get(status.stepIndex);
      const headline = `${t(locale, "cache.dynLine", {
        index: status.stepIndex,
        status: status.status,
      })}${event === undefined ? "" : ` · ${event}`}`;

      const details = [t(locale, "cache.dynRate", { rate: formatPercent(step?.hitRate ?? null) })];
      if (step?.pauseMs !== null && step?.pauseMs !== undefined) {
        details.push(t(locale, "cache.dynPause", { seconds: Math.round(step.pauseMs / 1000) }));
      }
      if (step?.modelChanged === true) details.push(t(locale, "cache.dynModelChanged"));
      if (step?.postCheckpoint === true) details.push(t(locale, "cache.dynPostCheckpoint"));

      list.append(
        el("li", {
          className: "tally-cache-diag__item",
          children: [
            el("p", { className: "tally-cache-diag__headline", text: headline }),
            el("p", { className: "tally-cache-diag__status", text: details.join(" · ") }),
          ],
        }),
      );
    }
    diagDrawer.append(list);
  }

  function renderDiag(): void {
    clear(diagDrawer);

    const visible = diagOpen && currentDiagState.status !== "idle";
    setHidden(diagDrawer, !visible);
    if (!visible) return;

    const locale = currentLocale;
    const state = currentDiagState;

    switch (state.status) {
      case "loading":
        diagDrawer.append(
          el("p", {
            className: "tally-cache-diag__status",
            text: t(locale, "cache.diagLoading"),
          }),
        );
        return;
      case "error":
        diagDrawer.append(
          el("p", {
            className: "tally-cache-diag__status tally-cache-diag__status--error",
            text: t(locale, "cache.diagError"),
          }),
        );
        return;
      case "loaded": {
        const payload = state.payload;
        diagDrawer.append(
          el("p", {
            className: "tally-cache-diag__title",
            text: t(locale, "cache.diagTitle"),
          }),
        );

        // Explains the mismatch between the sparkline window and the full
        // drop scan; shown for both the empty and non-empty drop lists.
        if (payload.burnRateWindowed === true) {
          diagDrawer.append(
            el("p", {
              className: "tally-cache-diag__status",
              text: t(locale, "cache.burnRateWindowed"),
            }),
          );
        }

        if (payload.drops.length === 0) {
          diagDrawer.append(
            el("p", {
              className: "tally-cache-diag__status",
              text: t(locale, "cache.noDrops"),
            }),
          );
        } else {
          const list = el("ul", { className: "tally-cache-diag__list" });
          // Newest drop first: the user opens the drawer right after noticing it.
          for (const drop of [...payload.drops].reverse()) {
            const reasons = el("div", { className: "tally-cache-diag__reasons" });
            for (const reason of drop.reasons) {
              reasons.append(
                el("div", {
                  className: "tally-cache-diag__reason",
                  children: [
                    el("span", {
                      className: `tally-reason-pill tally-reason-pill--${reason.confidence}`,
                      text: t(
                        locale,
                        reason.confidence === "exact"
                          ? "cache.confidence.exact"
                          : "cache.confidence.heuristic",
                      ),
                    }),
                    el("span", {
                      className: "tally-reason-text",
                      text: formatDropReason(locale, reason),
                    }),
                  ],
                }),
              );
            }

            const headline =
              drop.fromHitRate === null
                ? t(locale, "cache.dropPostCheckpoint", {
                    index: drop.stepIndex,
                    to: formatPercent(drop.toHitRate),
                  })
                : t(locale, "cache.dropLine", {
                    index: drop.stepIndex,
                    from: formatPercent(drop.fromHitRate),
                    to: formatPercent(drop.toHitRate),
                    points: drop.dropPoints,
                  });

            list.append(
              el("li", {
                className: "tally-cache-diag__item",
                children: [
                  el("p", { className: "tally-cache-diag__headline", text: headline }),
                  reasons,
                ],
              }),
            );
          }
          diagDrawer.append(list);
        }

        renderDynamics(locale);
        return;
      }
      case "idle":
        return;
    }
  }

  function toggleDiag(): void {
    diagOpen = !diagOpen;
    syncExpanded();
    renderDiag();
    options.onInspectCache?.(diagOpen);
  }

  lastTurn.row.addEventListener("click", toggleDiag);
  activeWindow.row.addEventListener("click", toggleDiag);

  function applyMeter(meter: Meter, rate: number | null, detail: string): void {
    if (rate === null) {
      setText(meter.value, DASH);
      meter.fill.style.setProperty("width", "0%");
      meter.row.title = "";
      setHidden(meter.row, false);
      return;
    }

    setText(meter.value, formatPercent(rate));
    meter.fill.style.setProperty("width", `${clamp(rate * 100, 0, 100)}%`);
    meter.row.title = detail;
  }

  function applySessionTotals(payload: ContextTallyPayload, locale: Language): void {
    const totals = payload.sessionTotals;
    if (totals === null || totals === undefined || totals.plannerSteps <= 0) {
      setHidden(sessionRow, true);
      setText(sessionValue, "");
      setText(sessionDetail, "");
      return;
    }

    const saved = formatTokens(totals.cacheSavedTokens);
    setText(sessionTitle, t(locale, "session.title"));
    setText(
      sessionValue,
      totals.partial
        ? t(locale, "session.linePartial", {
            steps: totals.plannerSteps,
            saved,
          })
        : t(locale, "session.line", {
            steps: totals.plannerSteps,
            saved,
          }),
    );
    setText(
      sessionDetail,
      t(locale, "session.detail", {
        input: formatTokens(totals.inputTokens),
        cache: formatTokens(totals.cacheReadTokens),
        output: formatTokens(totals.outputTokens),
      }),
    );
    setHidden(sessionRow, false);
  }

  function update(payload: ContextTallyPayload, locale: Language): void {
    currentLocale = locale;

    setText(lastTurn.row.querySelector(".tally-cache__label"), t(locale, "cache.lastTurn"));
    setText(
      activeWindow.row.querySelector(".tally-cache__label"),
      t(locale, "cache.activeWindow"),
    );

    const promptTokens =
      payload.cache.inputTokens !== null
        ? payload.cache.inputTokens + (payload.cache.cacheReadTokens ?? 0)
        : null;

    const lastTurnDetail =
      promptTokens === null
        ? ""
        : `${formatTokens(payload.cache.cacheReadTokens)} / ${formatTokens(promptTokens)}`;

    applyMeter(lastTurn, payload.cache.lastTurnHitRate, lastTurnDetail);
    applyMeter(activeWindow, payload.cache.activeWindowHitRate, "");

    // `applyMeter` owns the title for its own cases; re-assert it here so both
    // rows always advertise the drawer, including the `null`-rate branch.
    const inspectHint = t(locale, "cache.inspectHint");
    lastTurn.row.title =
      lastTurnDetail.length > 0
        ? `${lastTurnDetail} · ${inspectHint}`
        : inspectHint;
    activeWindow.row.title = inspectHint;

    const hasAnyMetric =
      payload.cache.lastTurnHitRate !== null ||
      payload.cache.activeWindowHitRate !== null;
    setHidden(lastTurn.row, payload.cache.lastTurnHitRate === null);
    setHidden(activeWindow.row, payload.cache.activeWindowHitRate === null);
    setHidden(note, hasAnyMetric);
    if (!hasAnyMetric) setText(note, t(locale, "cache.noData"));

    const compaction = payload.compaction;
    setHidden(compactionRow, compaction.count <= 0);
    if (compaction.count > 0) {
      setText(compactionTitle, t(locale, "compaction.title"));
      setText(
        compactionCount,
        t(locale, "compaction.count", { count: compaction.count }),
      );

      const parts: string[] = [];
      if (
        compaction.lastBeforeTokens !== null &&
        compaction.lastAfterTokens !== null
      ) {
        parts.push(
          t(locale, "compaction.lastSaved", {
            before: formatTokens(compaction.lastBeforeTokens),
            after: formatTokens(compaction.lastAfterTokens),
          }),
        );
      } else if (compaction.lastBeforeTokens !== null) {
        parts.push(formatTokens(compaction.lastBeforeTokens));
      }
      if (compaction.totalSavedTokens > 0) {
        parts.push(
          t(locale, "compaction.totalSaved", {
            tokens: formatTokens(compaction.totalSavedTokens),
          }),
        );
      }
      setText(compactionDetail, parts.join(" · "));
    }

    // Session totals are independent of compaction: a checkpoint may have just
    // reset the active window while the whole-session numbers keep growing.
    applySessionTotals(payload, locale);

    renderDiag();
  }

  function setDiagnosticsState(state: CacheDiagState): void {
    currentDiagState = state;
    renderDiag();
  }

  function setDynamicsState(state: CacheDynamicsState): void {
    currentDynamicsState = state;
    renderDiag();
  }

  /**
   * Opens the drawer on behalf of another part of the view (for example a
   * "why did the cache drop" affordance elsewhere on the card). It is safe to
   * call while the drawer is already open: the flag is set to the same value,
   * and the sync/render pair only re-asserts the current state.
   */
  function openDiagnostics(): void {
    diagOpen = true;
    syncExpanded();
    renderDiag();
    // The owner treats this as a lazy request and drops stale responses by
    // sequence number, so repeating it while the drawer is open stays safe.
    options.onInspectCache?.(true);
    // The card can sit outside the viewport when the caller acts from a
    // different panel; guard the method so non-DOM test doubles still work.
    if (typeof element.scrollIntoView === "function") {
      element.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }

  return { element, update, setDiagnosticsState, setDynamicsState, openDiagnostics };
}
