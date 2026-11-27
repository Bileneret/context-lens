/**
 * Category list and the compact Top-5 heaviest steps list.
 *
 * The two cards are separate elements on purpose: the wide dashboard places the
 * categories in the left column and the Top-5 list in the right one, while the
 * narrow pane stacks them. Both are owned here so the row markup and the
 * "Exact" / "Est." badges stay consistent.
 */

import type { BreakdownCategory, ContextLensPayload, Language } from "../../shared/types.ts";
import {
  categoryLabel,
  DASH,
  formatPercent,
  formatTokens,
  stepKindLabel,
  t,
} from "../i18n.ts";
import { clear, el, setHidden, setText } from "./dom.ts";

export type CategoryList = {
  /** The five-category card. */
  element: HTMLElement;
  /** The collapsible Top-5 heaviest steps card (empty list hides it). */
  heavyElement: HTMLElement;
  update(payload: ContextLensPayload, locale: Language): void;
};

const CATEGORY_IDS: readonly BreakdownCategory["id"][] = [
  "messages",
  "mcp_tools",
  "skills",
  "meta_context",
  "system_base",
];

type Row = {
  item: HTMLElement;
  label: HTMLElement;
  tokens: HTMLElement;
  percent: HTMLElement;
  badge: HTMLElement;
};

export function createCategoryList(): CategoryList {
  const list = el("ul", { className: "lens-cats" });
  const emptyNote = el("p", { className: "lens-card__note", text: DASH });
  setHidden(emptyNote, true);

  const rows: Row[] = [];
  for (const id of CATEGORY_IDS) {
    const label = el("span", { className: "lens-cat__label" });
    const tokens = el("span", { className: "lens-cat__tokens", text: DASH });
    const percent = el("span", { className: "lens-cat__percent", text: DASH });
    const badge = el("span", { className: "lens-badge lens-badge--muted" });

    const item = el("li", {
      className: "lens-cat",
      children: [
        el("span", {
          className: `lens-dot lens-dot--${id}`,
          attrs: { "aria-hidden": "true" },
        }),
        label,
        tokens,
        percent,
        badge,
      ],
    });

    rows.push({ item, label, tokens, percent, badge });
    list.append(item);
  }

  const element = el("section", {
    className: "lens-card lens-cats-card",
    children: [list, emptyNote],
  });

  const heavyList = el("ol", { className: "lens-heavy__list" });
  const heavySummary = el("summary", {
    className: "lens-heavy__summary",
    text: t("en", "heavy.title"),
  });
  const heavyDetails = el("details", {
    className: "lens-card lens-heavy",
    children: [heavySummary, heavyList],
  });
  setHidden(heavyDetails, true);

  function update(payload: ContextLensPayload, locale: Language): void {
    const byId = new Map<BreakdownCategory["id"], BreakdownCategory>();
    for (const category of payload.categories) byId.set(category.id, category);

    rows.forEach((row, index) => {
      const id = CATEGORY_IDS[index] ?? "messages";
      const category = byId.get(id);

      if (category === undefined) {
        setHidden(row.item, true);
        return;
      }

      setHidden(row.item, false);
      setText(row.label, categoryLabel(locale, id));
      setText(row.tokens, formatTokens(category.tokens));
      setText(row.percent, formatPercent(category.share));
      setText(
        row.badge,
        category.estimated ? t(locale, "category.estimated") : t(locale, "category.exact"),
      );
      row.badge.className = `lens-badge lens-badge--${category.estimated ? "estimated" : "exact"}`;
    });

    const hasCategories = payload.categories.length > 0;
    setHidden(list, !hasCategories);
    setHidden(emptyNote, hasCategories);
    if (!hasCategories) setText(emptyNote, t(locale, "bar.empty"));

    setText(heavySummary, t(locale, "heavy.title"));
    clear(heavyList);

    const steps = payload.topHeavySteps.slice(0, 5);
    setHidden(heavyDetails, steps.length === 0);
    if (steps.length === 0) return;

    steps.forEach((step) => {
      heavyList.append(
        el("li", {
          className: "lens-heavy__item",
          children: [
            el("span", {
              className: `lens-badge lens-badge--kind lens-badge--${step.kind}`,
              text: stepKindLabel(locale, step.kind),
            }),
            el("span", { className: "lens-heavy__label", text: step.label }),
            el("span", {
              className: "lens-heavy__meta",
              // Numbers and a step index only: no raw message text.
              text: `${t(locale, "heavy.step", { index: step.stepIndex })} · ${formatTokens(step.tokens)}`,
            }),
          ],
        }),
      );
    });
  }

  return { element, heavyElement: heavyDetails, update };
}
