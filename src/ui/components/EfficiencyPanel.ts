/**
 * Efficiency panel: three model-efficiency metrics, the advisor verdict and the
 * user's goals (F-0.7.0.3).
 *
 * Built on the shared {@link createReportPanel} shell (like Corpus/Timeline/
 * Hygiene), never on the What-If simulator: this panel is read-only and has no
 * per-row toggles. Every number comes straight from the server payload, so the
 * view cannot upgrade an `inferred` value into `exact` or turn `unavailable`
 * into zero.
 */

import type {
  EfficiencyGoalId,
  EfficiencyGoalResult,
  EfficiencyMetric,
  Language,
  ModelEfficiencyPayload,
} from "../../shared/types.ts";
import {
  DASH,
  efficiencyAdvisorText,
  efficiencyDirectionText,
  efficiencyGoalText,
  efficiencyStatusText,
  formatPercent,
  formatTokens,
  t,
  type MessageKey,
} from "../i18n.ts";
import { clear, el } from "./dom.ts";
import { createReportPanel, type ReportPanel } from "./ReportPanel.ts";

export type EfficiencyPanelState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; payload: ModelEfficiencyPayload };

export type EfficiencyPanelCallbacks = {
  onClose: () => void;
  onRefresh: () => void;
};

export type EfficiencyPanelView = {
  element: HTMLElement;
  isOpen: () => boolean;
  setOpen: (open: boolean) => void;
  setState: (state: EfficiencyPanelState) => void;
  updateLocale: (locale: Language) => void;
};

/** Formats the observed value of one metric or goal (percent vs tokens). */
function metricText(id: EfficiencyGoalId, value: number | null): string {
  if (value === null) return DASH;
  return id === "tokens_per_step_max"
    ? formatTokens(value)
    : formatPercent(value);
}

function efficiencyValueText(metric: EfficiencyMetric): string {
  if (metric.value === null) return DASH;
  return metric.unit === "ratio" ? formatPercent(metric.value) : formatTokens(metric.value);
}

function confidenceText(locale: Language, metric: EfficiencyMetric): string {
  return t(locale, `efficiency.confidence.${metric.confidence}` as MessageKey);
}

/**
 * Badge modifier for the advisor verdict.
 *
 * A neutral verdict is informational, not a failure: it gets the muted
 * `--neutral` badge instead of the red `--disabled` one, while
 * `less_efficient` keeps the warning colour.
 */
export function advisorBadgeClass(
  direction: "more_efficient" | "less_efficient" | "neutral",
): string {
  switch (direction) {
    case "more_efficient":
      return "tally-report__badge--ready";
    case "less_efficient":
      return "tally-report__badge--partial";
    case "neutral":
      return "tally-report__badge--neutral";
  }
}

export function createEfficiencyPanel(callbacks: EfficiencyPanelCallbacks): EfficiencyPanelView {
  const panel: ReportPanel = createReportPanel({
    className: "tally-efficiency",
    idPrefix: "tally-efficiency",
    labels: (locale) => ({
      title: t(locale, "efficiency.title"),
      close: t(locale, "efficiency.close"),
      refresh: t(locale, "efficiency.refresh"),
    }),
    onClose: callbacks.onClose,
    onRefresh: callbacks.onRefresh,
  });

  let locale: Language = "en";
  let state: EfficiencyPanelState = { status: "idle" };

  function metricRow(label: string, metric: EfficiencyMetric, meta: string): HTMLElement {
    return el("div", {
      className: "tally-report__row",
      children: [
        el("span", { className: "tally-report__name", text: label }),
        el("span", { className: "tally-report__meta", text: meta }),
        el("span", {
          className: "tally-report__value",
          text: efficiencyValueText(metric),
        }),
      ],
    });
  }

  function goalRow(goal: EfficiencyGoalResult): HTMLElement {
    const observed = metricText(goal.id, goal.observed);
    const meta =
      goal.threshold === null
        ? t(locale, "efficiency.goalRowUnset", { observed })
        : t(locale, "efficiency.goalRow", {
            observed,
            threshold: metricText(goal.id, goal.threshold),
          });

    return el("div", {
      className: "tally-report__row",
      children: [
        el("span", {
          className: "tally-report__name",
          text: efficiencyGoalText(locale, goal.id),
        }),
        el("span", { className: "tally-report__meta", text: meta }),
        el("span", {
          className: "tally-report__value",
          text: efficiencyStatusText(locale, goal.status),
        }),
      ],
    });
  }

  function renderBody(payload: ModelEfficiencyPayload): void {
    clear(panel.body);

    const direction = efficiencyDirectionText(locale, payload.advisor.direction);
    panel.body.append(
      el("span", {
        className: `tally-report__badge ${advisorBadgeClass(payload.advisor.direction)}`,
        text: direction,
      }),
      el("p", {
        className: "tally-report__line",
        text: efficiencyAdvisorText(locale, payload.advisor.code),
      }),
    );

    if (payload.partial) {
      panel.body.append(
        el("p", { className: "tally-report__hint", text: t(locale, "efficiency.partial") }),
      );
    }

    const tpsMeta =
      payload.tpsCoverage.coverage === null
        ? confidenceText(locale, payload.tpsCoverage)
        : t(locale, "efficiency.coverage", {
            n: payload.tpsCoverage.coverage.n,
            total: payload.tpsCoverage.coverage.total,
          });

    const metrics = el("div", {
      className: "tally-report__section",
      children: [
        metricRow(
          t(locale, "efficiency.tokensPerStep"),
          payload.tokensPerStep,
          confidenceText(locale, payload.tokensPerStep),
        ),
        metricRow(
          t(locale, "efficiency.cacheShare"),
          payload.cacheShare,
          confidenceText(locale, payload.cacheShare),
        ),
        metricRow(t(locale, "efficiency.tpsCoverage"), payload.tpsCoverage, tpsMeta),
      ],
    });
    panel.body.append(metrics);

    panel.body.append(
      el("p", {
        className: "tally-report__line",
        text: t(locale, "efficiency.tpsP50", {
          value: payload.tpsP50 === null ? DASH : payload.tpsP50.toFixed(1),
        }),
      }),
    );

    const goals = el("div", { className: "tally-report__section" });
    for (const goal of payload.goals) goals.append(goalRow(goal));
    panel.body.append(goals);

    if (payload.goals.every((goal) => goal.threshold === null)) {
      panel.body.append(
        el("p", { className: "tally-report__hint", text: t(locale, "efficiency.defaults") }),
      );
    }
  }

  function render(): void {
    panel.updateLocale(locale);
    switch (state.status) {
      case "idle":
        panel.setStatus(null);
        panel.setBusy(false);
        clear(panel.body);
        return;
      case "loading":
        panel.setStatus(t(locale, "efficiency.loading"));
        panel.setBusy(true);
        clear(panel.body);
        return;
      case "error":
        panel.setStatus(t(locale, "efficiency.error"));
        panel.setBusy(false);
        clear(panel.body);
        return;
      case "ready":
        panel.setStatus(null);
        panel.setBusy(false);
        renderBody(state.payload);
        return;
    }
  }

  render();

  return {
    element: panel.element,
    isOpen: panel.isOpen,
    setOpen(open: boolean): void {
      panel.setOpen(open);
      if (!open) {
        state = { status: "idle" };
        render();
      }
    },
    setState(next: EfficiencyPanelState): void {
      state = next;
      render();
    },
    updateLocale(next: Language): void {
      locale = next;
      render();
    },
  };
}
