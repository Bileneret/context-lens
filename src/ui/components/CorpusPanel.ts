/**
 * Corpus panel: every conversation database at a glance (F-0.6.0.1).
 *
 * The panel is the only place that asks for `get_corpus_overview`, which is
 * also the only place that writes the corpus index. Opening it is an explicit
 * user action; closing it cancels nothing server-side but drops the reply, so a
 * stale answer can never repaint a closed panel.
 */

import type { CorpusPayload, Language } from "../../shared/types.ts";
import { formatTokens, formatWarningCode, t } from "../i18n.ts";
import { clear, el } from "./dom.ts";
import { createReportPanel, type ReportPanel } from "./ReportPanel.ts";

export type CorpusPanelState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; payload: CorpusPayload };

export type CorpusPanelCallbacks = {
  onClose: () => void;
  /** `refresh: true` asks the server to re-decode every database. */
  onRefresh: (refresh: boolean) => void;
};

export type CorpusPanelView = {
  element: HTMLElement;
  isOpen: () => boolean;
  setOpen: (open: boolean) => void;
  setState: (state: CorpusPanelState) => void;
  updateLocale: (locale: Language) => void;
};

export function createCorpusPanel(callbacks: CorpusPanelCallbacks): CorpusPanelView {
  const panel: ReportPanel = createReportPanel({
    className: "tally-corpus",
    idPrefix: "tally-corpus",
    labels: (locale) => ({
      title: t(locale, "corpus.title"),
      close: t(locale, "corpus.close"),
      refresh: t(locale, "corpus.refresh"),
    }),
    onClose: callbacks.onClose,
    onRefresh: () => callbacks.onRefresh(true),
  });

  let locale: Language = "en";
  let state: CorpusPanelState = { status: "idle" };

  function stateLabel(payload: CorpusPayload): string {
    switch (payload.state) {
      case "ready":
        return t(locale, "corpus.state.ready");
      case "partial":
        return t(locale, "corpus.state.partial");
      case "disabled":
        return t(locale, "corpus.state.disabled");
    }
  }

  function renderStat(label: string, value: string): HTMLElement {
    return el("div", {
      className: "tally-report__stat",
      children: [
        el("span", { className: "tally-report__stat-label", text: label }),
        el("span", { className: "tally-report__stat-value", text: value }),
      ],
    });
  }

  function renderBody(payload: CorpusPayload): void {
    clear(panel.body);

    panel.body.append(
      el("span", {
        className: `tally-report__badge tally-report__badge--${payload.state}`,
        text: stateLabel(payload),
      }),
    );

    panel.body.append(
      el("div", {
        className: "tally-report__stats",
        children: [
          renderStat(t(locale, "corpus.dbs"), String(payload.totals.dbs)),
          renderStat(t(locale, "corpus.recorded"), String(payload.totals.recorded)),
          renderStat(t(locale, "corpus.tokens"), formatTokens(payload.totals.tokens)),
          renderStat(t(locale, "corpus.untyped"), String(payload.totals.untypedGroups)),
        ],
      }),
    );

    panel.body.append(
      el("p", {
        className: "tally-report__line",
        text: t(locale, "corpus.index", {
          hits: payload.index.hits,
          decoded: payload.index.decoded,
          stale: payload.index.stale,
          mode: t(locale, payload.index.mode === "off" ? "corpus.mode.off" : "corpus.mode.auto"),
        }),
      }),
      el("p", {
        className: "tally-report__line",
        text: t(locale, "corpus.coverage", {
          withGroups: payload.coverage.withGroups,
          total: payload.coverage.total,
        }),
      }),
    );

    if (payload.state === "partial" && payload.retryAfterMs !== undefined) {
      panel.body.append(
        el("p", {
          className: "tally-report__hint",
          text: t(locale, "corpus.retry", { seconds: Math.round(payload.retryAfterMs / 1000) }),
        }),
      );
    }

    for (const code of payload.warningCodes ?? []) {
      panel.body.append(
        el("p", {
          className: "tally-report__warning",
          text: formatWarningCode(locale, code),
        }),
      );
    }

    const modelSection = el("div", {
      className: "tally-report__section",
      children: [el("h4", { className: "tally-report__section-title", text: t(locale, "corpus.byModel") })],
    });
    if (payload.byModel.length === 0) {
      modelSection.append(
        el("p", { className: "tally-report__empty", text: t(locale, "corpus.empty") }),
      );
    } else {
      for (const row of payload.byModel) {
        modelSection.append(
          el("div", {
            className: "tally-report__row",
            children: [
              el("span", {
                className: "tally-report__name",
                text: row.model ?? t(locale, "corpus.modelUnknown"),
              }),
              el("span", { className: "tally-report__meta", text: `${row.dbs} ${t(locale, "corpus.dbsShort")}` }),
              el("span", { className: "tally-report__value", text: formatTokens(row.tokens) }),
            ],
          }),
        );
      }
    }
    panel.body.append(modelSection);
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
        panel.setStatus(t(locale, "corpus.loading"));
        panel.setBusy(true);
        clear(panel.body);
        return;
      case "error":
        panel.setStatus(t(locale, "corpus.error"));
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
        // A closed panel never keeps a stale "ready" body around.
        state = { status: "idle" };
        render();
      }
    },
    setState(next: CorpusPanelState): void {
      state = next;
      render();
    },
    updateLocale(next: Language): void {
      locale = next;
      render();
    },
  };
}
