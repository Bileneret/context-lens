/**
 * Hygiene panel: waste, unused surfaces and skill tax (F-0.6.0.3/4).
 *
 * Three tabs, three payload kinds, one panel. The panel only formats server
 * numbers: coverage, thresholds and confidence labels come straight from the
 * payload so the view cannot upgrade a heuristic into a fact.
 */

import type {
  Language,
  SkillTaxPayload,
  UnusedPayload,
  WastePayload,
} from "../../shared/types.ts";
import { DASH, formatTokens, t } from "../i18n.ts";
import { clear, el, setHidden, setPressed, setText } from "./dom.ts";
import { createReportPanel, type ReportPanel } from "./ReportPanel.ts";

export type HygieneTab = "waste" | "unused" | "skill_tax";

export type HygieneTabState<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; payload: T };

export type HygienePanelCallbacks = {
  onClose: () => void;
  onRefresh: (tab: HygieneTab) => void;
  onTabChange: (tab: HygieneTab) => void;
};

export type HygienePanelView = {
  element: HTMLElement;
  isOpen: () => boolean;
  getActiveTab: () => HygieneTab;
  setOpen: (open: boolean) => void;
  setWasteState: (state: HygieneTabState<WastePayload>) => void;
  setUnusedState: (state: HygieneTabState<UnusedPayload>) => void;
  setSkillTaxState: (state: HygieneTabState<SkillTaxPayload>) => void;
  updateLocale: (locale: Language) => void;
};

export function createHygienePanel(callbacks: HygienePanelCallbacks): HygienePanelView {
  const panel: ReportPanel = createReportPanel({
    className: "tally-hygiene",
    idPrefix: "tally-hygiene",
    labels: (locale) => ({
      title: t(locale, "hygiene.title"),
      close: t(locale, "hygiene.close"),
      refresh: t(locale, "hygiene.refresh"),
    }),
    onClose: callbacks.onClose,
    onRefresh: () => callbacks.onRefresh(active),
  });

  const tabs = el("div", { className: "tally-report__tabs", attrs: { role: "tablist" } });
  const tabButtons: Record<HygieneTab, HTMLButtonElement> = {
    waste: el("button", { className: "tally-report__tab", attrs: { type: "button", role: "tab" } }),
    unused: el("button", { className: "tally-report__tab", attrs: { type: "button", role: "tab" } }),
    skill_tax: el("button", { className: "tally-report__tab", attrs: { type: "button", role: "tab" } }),
  };
  tabs.append(tabButtons.waste, tabButtons.unused, tabButtons.skill_tax);

  const tabBody = el("div", { className: "tally-report__tab-body" });
  panel.body.append(tabs, tabBody);

  let locale: Language = "en";
  let active: HygieneTab = "waste";
  let waste: HygieneTabState<WastePayload> = { status: "idle" };
  let unused: HygieneTabState<UnusedPayload> = { status: "idle" };
  let skillTax: HygieneTabState<SkillTaxPayload> = { status: "idle" };

  for (const tab of ["waste", "unused", "skill_tax"] as const) {
    tabButtons[tab].addEventListener("click", () => {
      if (active === tab) return;
      active = tab;
      callbacks.onTabChange(tab);
      render();
    });
  }

  function row(name: string, meta: string, value: string): HTMLElement {
    return el("div", {
      className: "tally-report__row",
      children: [
        el("span", { className: "tally-report__name", text: name }),
        el("span", { className: "tally-report__meta", text: meta }),
        el("span", { className: "tally-report__value", text: value }),
      ],
    });
  }

  function wasteFindingLabel(finding: WastePayload["findings"][number]): string {
    switch (finding.kind) {
      case "large_tool_result":
        return t(locale, "waste.finding.large_tool_result");
      case "tool_output":
        return t(locale, "waste.finding.tool_output");
      case "media":
        return t(locale, "waste.finding.media");
      default:
        return finding.label;
    }
  }

  /**
   * `evidence` is a machine-readable counter from the server (`threshold:4000`,
   * `mapped_by_name:2`, ...); the panel must never print it raw.
   */
  function wasteEvidence(evidence: string): string {
    if (evidence.startsWith("threshold:")) {
      const tokens = Number(evidence.slice("threshold:".length));
      return Number.isFinite(tokens)
        ? t(locale, "waste.evidence.threshold", { tokens: formatTokens(tokens) })
        : t(locale, "waste.evidence.generic");
    }
    if (evidence.startsWith("mapped_by_name:")) {
      const count = Number(evidence.slice("mapped_by_name:".length));
      return Number.isFinite(count)
        ? t(locale, "waste.evidence.mappedByName", { count })
        : t(locale, "waste.evidence.generic");
    }
    if (evidence === "dimensions_estimated:1") {
      return t(locale, "waste.evidence.estimated");
    }
    return t(locale, "waste.evidence.generic");
  }

  function renderWaste(payload: WastePayload): void {
    tabBody.append(
      el("p", {
        className: "tally-report__line",
        text: t(locale, "waste.coverage", {
          calls: payload.coverage.calls,
          toolCalls: payload.coverage.toolCalls,
          mapped: payload.coverage.mapped ? t(locale, "waste.yes") : t(locale, "waste.no"),
        }),
      }),
      // S1 is unverified: say it instead of silently omitting repeats.
      el("p", { className: "tally-report__hint", text: t(locale, "waste.repeatsHidden") }),
    );

    if (payload.findings.length === 0) {
      tabBody.append(el("p", { className: "tally-report__empty", text: t(locale, "waste.empty") }));
      return;
    }

    const section = el("div", { className: "tally-report__section" });
    for (const finding of payload.findings) {
      section.append(
        row(
          wasteFindingLabel(finding),
          `${finding.count} × · ${wasteEvidence(finding.evidence)}`,
          formatTokens(finding.tokens),
        ),
      );
    }
    tabBody.append(section);
  }

  function unusedStatusLabel(status: UnusedPayload["items"][number]["status"]): string {
    switch (status) {
      case "observed":
        return t(locale, "unused.status.observed");
      case "declared_not_observed":
        return t(locale, "unused.status.notObserved");
      case "unknown":
        return t(locale, "unused.status.unknown");
    }
  }

  function renderUnused(payload: UnusedPayload): void {
    tabBody.append(
      el("p", {
        className: "tally-report__line",
        text: t(locale, "unused.coverage", {
          mapped: payload.coverage.mappedCalls,
          total: payload.coverage.totalCalls,
          minCalls: payload.thresholds.minCalls,
          minCoverage: Math.round(payload.thresholds.minCoverage * 100),
        }),
      }),
      el("p", { className: "tally-report__hint", text: t(locale, "unused.skillsUnknown") }),
    );

    if (payload.items.length === 0) {
      tabBody.append(el("p", { className: "tally-report__empty", text: t(locale, "unused.empty") }));
      return;
    }

    const section = el("div", { className: "tally-report__section" });
    for (const item of payload.items) {
      const calls =
        item.observedCalls === null ? DASH : String(item.observedCalls);
      section.append(
        row(item.name, unusedStatusLabel(item.status), `${calls} · ${formatTokens(item.costTokens)}`),
      );
    }
    tabBody.append(section);
  }

  function renderSkillTax(payload: SkillTaxPayload): void {
    const exact =
      payload.exact === null
        ? t(locale, "skilltax.exactUnavailable")
        : t(locale, "skilltax.exact", { tokens: formatTokens(payload.exact.skillsTokens) });

    tabBody.append(
      el("p", { className: "tally-report__line", text: exact }),
      el("p", {
        className: "tally-report__line",
        text: t(locale, "skilltax.index", {
          skills: payload.index.skills,
          indexTokens: formatTokens(payload.index.indexTokens),
          bodyTokens: formatTokens(payload.index.bodyReadTokens),
        }),
      }),
      el("p", {
        className: "tally-report__line",
        text: t(locale, "skilltax.tax", {
          tokens: formatTokens(payload.tax.estimateTokens),
          confidence: payload.tax.confidence,
        }),
      }),
    );

    const rules = el("div", {
      className: "tally-report__section",
      children: [
        el("h4", { className: "tally-report__section-title", text: t(locale, "skilltax.rules") }),
      ],
    });
    if (payload.rules.length === 0) {
      rules.append(el("p", { className: "tally-report__empty", text: t(locale, "skilltax.noRules") }));
    } else {
      for (const rule of payload.rules) {
        rules.append(row(rule.label, `${rule.bytes} B`, formatTokens(rule.tokens)));
      }
    }
    tabBody.append(rules);

    const large = el("div", {
      className: "tally-report__section",
      children: [
        el("h4", {
          className: "tally-report__section-title",
          text: t(locale, "skilltax.largeSkills"),
        }),
      ],
    });
    if (payload.largePluginSkills.length === 0) {
      large.append(
        el("p", { className: "tally-report__empty", text: t(locale, "skilltax.noLargeSkills") }),
      );
    } else {
      for (const skill of payload.largePluginSkills) {
        large.append(row(skill.name, `${skill.bytes} B`, ""));
      }
    }
    tabBody.append(large);
  }

  function statusOf(state: HygieneTabState<unknown>): string | null {
    switch (state.status) {
      case "idle":
        return null;
      case "loading":
        return t(locale, "hygiene.loading");
      case "error":
        return t(locale, "hygiene.error");
      case "ready":
        return null;
    }
  }

  function render(): void {
    panel.updateLocale(locale);
    setText(tabButtons.waste, t(locale, "hygiene.tab.waste"));
    setText(tabButtons.unused, t(locale, "hygiene.tab.unused"));
    setText(tabButtons.skill_tax, t(locale, "hygiene.tab.skillTax"));
    for (const tab of ["waste", "unused", "skill_tax"] as const) {
      setPressed(tabButtons[tab], active === tab);
      tabButtons[tab].setAttribute("aria-selected", active === tab ? "true" : "false");
    }

    clear(tabBody);
    const current =
      active === "waste" ? waste : active === "unused" ? unused : skillTax;
    const status = statusOf(current);
    panel.setStatus(status);
    panel.setBusy(current.status === "loading");
    setHidden(tabBody, status !== null);

    if (current.status !== "ready") return;
    if (active === "waste") renderWaste((current as { payload: WastePayload }).payload);
    else if (active === "unused") renderUnused((current as { payload: UnusedPayload }).payload);
    else renderSkillTax((current as { payload: SkillTaxPayload }).payload);
  }

  render();

  function reset(): void {
    waste = { status: "idle" };
    unused = { status: "idle" };
    skillTax = { status: "idle" };
  }

  return {
    element: panel.element,
    isOpen: panel.isOpen,
    getActiveTab: () => active,
    setOpen(open: boolean): void {
      panel.setOpen(open);
      if (!open) {
        reset();
        render();
      }
    },
    setWasteState(next: HygieneTabState<WastePayload>): void {
      waste = next;
      render();
    },
    setUnusedState(next: HygieneTabState<UnusedPayload>): void {
      unused = next;
      render();
    },
    setSkillTaxState(next: HygieneTabState<SkillTaxPayload>): void {
      skillTax = next;
      render();
    },
    updateLocale(next: Language): void {
      locale = next;
      render();
    },
  };
}
