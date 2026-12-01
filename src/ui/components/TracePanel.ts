/**
 * Timeline panel: the diagnostic trace and the compaction autopsy
 * (F-0.6.0.2).
 *
 * Two tabs, two payload kinds (`trace`, `autopsy`), one panel: the roadmap
 * groups the seven v0.6.0 kinds into a few panels instead of seven screens.
 * Both tabs are fetched on demand; neither is polled.
 */

import type { AutopsyPayload, Language, TracePayload } from "../../shared/types.ts";
import { DASH, formatPercent, formatTokens, t } from "../i18n.ts";
import { clear, el, setHidden, setPressed, setText } from "./dom.ts";
import { createReportPanel, type ReportPanel } from "./ReportPanel.ts";

/** Async state of one tab. */
export type TraceTabState<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; payload: T };

export type TracePanelTab = "timeline" | "autopsy";

export type TracePanelCallbacks = {
  onClose: () => void;
  onRefresh: (tab: TracePanelTab) => void;
  onTabChange: (tab: TracePanelTab) => void;
};

export type TracePanelView = {
  element: HTMLElement;
  isOpen: () => boolean;
  /** Tab currently visible (used when invalidating on a chat switch). */
  getActiveTab: () => TracePanelTab;
  setOpen: (open: boolean) => void;
  setTimelineState: (state: TraceTabState<TracePayload>) => void;
  setAutopsyState: (state: TraceTabState<AutopsyPayload>) => void;
  updateLocale: (locale: Language) => void;
};

/** `82` → `82 ms`, `1450` → `1.45 s`. Milliseconds stay honest. */
function formatMs(value: number | null): string {
  if (value === null || !Number.isFinite(value) || value < 0) return DASH;
  if (value < 1_000) return `${Math.round(value)} ms`;
  return `${(value / 1_000).toFixed(2)} s`;
}

export function createTracePanel(callbacks: TracePanelCallbacks): TracePanelView {
  const panel: ReportPanel = createReportPanel({
    className: "tally-timeline",
    idPrefix: "tally-timeline",
    labels: (locale) => ({
      title: t(locale, "trace.title"),
      close: t(locale, "trace.close"),
      refresh: t(locale, "trace.refresh"),
    }),
    onClose: callbacks.onClose,
    onRefresh: () => callbacks.onRefresh(active),
  });

  const tabs = el("div", {
    className: "tally-report__tabs",
    attrs: { role: "tablist" },
  });
  const timelineTab = el("button", {
    className: "tally-report__tab",
    attrs: { type: "button", role: "tab" },
  });
  const autopsyTab = el("button", {
    className: "tally-report__tab",
    attrs: { type: "button", role: "tab" },
  });
  tabs.append(timelineTab, autopsyTab);

  const tabBody = el("div", { className: "tally-report__tab-body" });
  // The shell body receives the tabs first, then the per-tab content.
  panel.body.append(tabs, tabBody);

  let locale: Language = "en";
  let active: TracePanelTab = "timeline";
  let timeline: TraceTabState<TracePayload> = { status: "idle" };
  let autopsy: TraceTabState<AutopsyPayload> = { status: "idle" };

  timelineTab.addEventListener("click", () => setActive("timeline"));
  autopsyTab.addEventListener("click", () => setActive("autopsy"));

  function setActive(next: TracePanelTab): void {
    if (active === next) return;
    active = next;
    callbacks.onTabChange(next);
    render();
  }

  function statusOf(state: TraceTabState<unknown>): string | null {
    switch (state.status) {
      case "idle":
        return null;
      case "loading":
        return t(locale, "trace.loading");
      case "error":
        return t(locale, "trace.error");
      case "ready":
        return null;
    }
  }

  function renderTimeline(payload: TracePayload): void {
    if (payload.steps.length === 0) {
      tabBody.append(el("p", { className: "tally-report__empty", text: t(locale, "trace.empty") }));
      return;
    }

    if (payload.omitted > 0) {
      tabBody.append(
        el("p", {
          className: "tally-report__hint",
          text: t(locale, "trace.omitted", { count: payload.omitted }),
        }),
      );
    }

    const coverage = payload.coverage.total > 0
      ? formatPercent(payload.coverage.withF11 / payload.coverage.total, 0)
      : DASH;
    tabBody.append(
      el("p", {
        className: "tally-report__line",
        text: t(locale, "trace.coverage", {
          f11: payload.coverage.withF11,
          f8: payload.coverage.withF8,
          total: payload.coverage.total,
          percent: coverage,
        }),
      }),
      el("p", {
        className: "tally-report__line",
        text: t(locale, "trace.overlaps", {
          toolModel: payload.overlaps.toolModel,
          stepStart: payload.overlaps.stepStart,
        }),
      }),
    );

    const section = el("div", { className: "tally-report__section" });
    for (const step of payload.steps) {
      const metaParts = [
        `${t(locale, "trace.ttft")} ${formatMs(step.ttftMs)}`,
        `${t(locale, "trace.stream")} ${formatMs(step.streamMs)}`,
      ];
      if (step.toolMs !== null) {
        metaParts.push(`${t(locale, "trace.tool")} ${formatMs(step.toolMs)}`);
      }
      const row = el("div", {
        className: "tally-report__row",
        children: [
          el("span", {
            className: "tally-report__name",
            text: `#${step.stepIndex}${step.at === null ? "" : ` · ${step.at}`}`,
          }),
          el("span", { className: "tally-report__meta", text: metaParts.join(" · ") }),
        ],
      });
      if (step.overlap) {
        row.append(
          el("span", { className: "tally-report__warning", text: t(locale, "trace.overlap") }),
        );
      }
      section.append(row);
    }
    tabBody.append(section);
  }

  function renderAutopsy(payload: AutopsyPayload): void {
    if (payload.checkpoints.length === 0) {
      tabBody.append(
        el("p", { className: "tally-report__empty", text: t(locale, "autopsy.none") }),
      );
    } else {
      const section = el("div", {
        className: "tally-report__section",
        children: [
          el("h4", {
            className: "tally-report__section-title",
            text: t(locale, "autopsy.checkpoints"),
          }),
        ],
      });
      for (const checkpoint of payload.checkpoints) {
        const before = formatTokens(checkpoint.beforeTokens);
        const after = formatTokens(checkpoint.afterTokens);
        const saved = formatTokens(checkpoint.savedTokens);
        section.append(
          el("div", {
            className: "tally-report__row",
            children: [
              el("span", {
                className: "tally-report__name",
                text: checkpoint.stepIndex === null ? DASH : `#${checkpoint.stepIndex}`,
              }),
              el("span", {
                className: "tally-report__meta",
                text: t(locale, "autopsy.delta", { before, after, saved }),
              }),
            ],
          }),
        );
      }
      tabBody.append(section);
    }

    const diffText =
      payload.diff === null
        ? t(locale, "autopsy.diffUnavailable")
        : t(locale, "autopsy.diff", {
            main: payload.diff.linesMain,
            full: payload.diff.linesFull,
            missingInFull: payload.diff.missingInFull,
            missingInMain: payload.diff.missingInMain,
          });
    tabBody.append(
      el("p", { className: "tally-report__line", text: diffText }),
      el("p", {
        className: "tally-report__hint",
        text: t(locale, "autopsy.fullAvailable", {
          value: payload.fullAvailable ? t(locale, "autopsy.yes") : t(locale, "autopsy.no"),
        }),
      }),
      el("p", {
        className: "tally-report__line",
        text: `${t(locale, "autopsy.evidence")} ${payload.evidence.join(" · ")}`,
      }),
    );
  }

  function render(): void {
    panel.updateLocale(locale);
    setText(timelineTab, t(locale, "trace.tab.timeline"));
    setText(autopsyTab, t(locale, "trace.tab.autopsy"));
    setPressed(timelineTab, active === "timeline");
    setPressed(autopsyTab, active === "autopsy");
    timelineTab.setAttribute("aria-selected", active === "timeline" ? "true" : "false");
    autopsyTab.setAttribute("aria-selected", active === "autopsy" ? "true" : "false");

    clear(tabBody);
    const current = active === "timeline" ? timeline : autopsy;
    const status = statusOf(current);
    panel.setStatus(status);
    panel.setBusy(current.status === "loading");
    setHidden(tabBody, status !== null);

    if (current.status !== "ready") return;
    if (active === "timeline") renderTimeline((current as { payload: TracePayload }).payload);
    else renderAutopsy((current as { payload: AutopsyPayload }).payload);
  }

  render();

  return {
    element: panel.element,
    isOpen: panel.isOpen,
    getActiveTab: () => active,
    setOpen(open: boolean): void {
      panel.setOpen(open);
      if (!open) {
        timeline = { status: "idle" };
        autopsy = { status: "idle" };
        render();
      }
    },
    setTimelineState(next: TraceTabState<TracePayload>): void {
      timeline = next;
      render();
    },
    setAutopsyState(next: TraceTabState<AutopsyPayload>): void {
      autopsy = next;
      render();
    },
    updateLocale(next: Language): void {
      locale = next;
      render();
    },
  };
}
