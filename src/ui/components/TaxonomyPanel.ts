/**
 * Taxonomy panel: the eight token-group types as their own rows.
 *
 * This is the "8 groups on request" view. It has its own row ids and never
 * touches `CATEGORY_IDS`; `unattributed` stays a separate row, and a group type
 * the mapping does not know makes the whole view `unavailable` instead of a
 * guessed bucket.
 */

import type { Language, TaxonomyPayload, TaxonomyRowId } from "../../shared/types.ts";
import { DASH, formatPercent, formatTokens, t } from "../i18n.ts";
import { clear, el } from "./dom.ts";
import { createReportPanel, type ReportPanel } from "./ReportPanel.ts";

export type TaxonomyPanelState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; payload: TaxonomyPayload };

export type TaxonomyPanelCallbacks = {
  onClose: () => void;
  onRefresh: () => void;
};

export type TaxonomyPanelView = {
  element: HTMLElement;
  isOpen: () => boolean;
  setOpen: (open: boolean) => void;
  setState: (state: TaxonomyPanelState) => void;
  updateLocale: (locale: Language) => void;
};

/** Localisation key for one row id (exhaustive over the eight ids). */
function rowLabel(locale: Language, id: TaxonomyRowId): string {
  switch (id) {
    case "system_prompt":
      return t(locale, "taxonomy.row.system_prompt");
    case "system_tools":
      return t(locale, "taxonomy.row.system_tools");
    case "rules":
      return t(locale, "taxonomy.row.rules");
    case "mcp_tools":
      return t(locale, "taxonomy.row.mcp_tools");
    case "skills":
      return t(locale, "taxonomy.row.skills");
    case "subagents":
      return t(locale, "taxonomy.row.subagents");
    case "chat_messages":
      return t(locale, "taxonomy.row.chat_messages");
    case "plugins":
      return t(locale, "taxonomy.row.plugins");
  }
}

export function createTaxonomyPanel(callbacks: TaxonomyPanelCallbacks): TaxonomyPanelView {
  const panel: ReportPanel = createReportPanel({
    className: "tally-taxonomy",
    idPrefix: "tally-taxonomy",
    labels: (locale) => ({
      title: t(locale, "taxonomy.title"),
      close: t(locale, "taxonomy.close"),
      refresh: t(locale, "taxonomy.refresh"),
    }),
    onClose: callbacks.onClose,
    onRefresh: callbacks.onRefresh,
  });

  let locale: Language = "en";
  let state: TaxonomyPanelState = { status: "idle" };

  function renderBody(payload: TaxonomyPayload): void {
    clear(panel.body);

    if (payload.state === "unavailable") {
      panel.body.append(
        el("span", {
          className: "tally-report__badge tally-report__badge--disabled",
          text: t(locale, "taxonomy.state.unavailable"),
        }),
        el("p", { className: "tally-report__hint", text: t(locale, "taxonomy.unavailable") }),
      );
      return;
    }

    panel.body.append(
      el("span", {
        className: "tally-report__badge tally-report__badge--ready",
        text: t(locale, "taxonomy.state.ok"),
      }),
      el("p", {
        className: "tally-report__line",
        text: t(locale, "taxonomy.sumCheck", {
          parts: formatTokens(payload.sumCheck.partsSum),
          total: formatTokens(payload.sumCheck.totalPromptTokens),
          ok: payload.sumCheck.ok ? t(locale, "taxonomy.ok") : t(locale, "taxonomy.notOk"),
        }),
      }),
      el("p", {
        className: "tally-report__line",
        text: t(locale, "taxonomy.coverage", {
          mapped: payload.coverage.mappedGroups,
          total: payload.coverage.totalGroups,
        }),
      }),
    );

    const section = el("div", { className: "tally-report__section" });
    for (const row of payload.rows) {
      section.append(
        el("div", {
          className: "tally-report__row",
          children: [
            el("span", {
              className: "tally-report__name",
              text: rowLabel(locale, row.id),
            }),
            el("span", {
              className: "tally-report__meta",
              text: row.share === null ? DASH : formatPercent(row.share),
            }),
            el("span", {
              className: "tally-report__value",
              text: row.tokens === null ? DASH : formatTokens(row.tokens),
            }),
          ],
        }),
      );
    }
    // `unattributed` is a side bucket, never a ninth row id.
    section.append(
      el("div", {
        className: "tally-report__row",
        children: [
          el("span", {
            className: "tally-report__name",
            text: t(locale, "taxonomy.unattributed"),
          }),
          el("span", {
            className: "tally-report__meta",
            text: t(locale, "taxonomy.groups", { count: payload.unattributed.groups }),
          }),
          el("span", {
            className: "tally-report__value",
            text: formatTokens(payload.unattributed.tokens),
          }),
        ],
      }),
    );
    panel.body.append(section);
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
        panel.setStatus(t(locale, "taxonomy.loading"));
        panel.setBusy(true);
        clear(panel.body);
        return;
      case "error":
        panel.setStatus(t(locale, "taxonomy.error"));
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
    setState(next: TaxonomyPanelState): void {
      state = next;
      render();
    },
    updateLocale(next: Language): void {
      locale = next;
      render();
    },
  };
}
