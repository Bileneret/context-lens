/**
 * Category list and the compact Top-5 heaviest steps list.
 *
 * The two cards are separate elements on purpose: the wide dashboard places the
 * categories in the left column and the Top-5 list in the right one, while the
 * narrow pane stacks them. Both are owned here so the row markup and the
 * "Exact" / "Est." badges stay consistent.
 */

import type {
  BreakdownCategory,
  CategoryDrilldownPayload,
  CategoryId,
  ContextTallyPayload,
  DrilldownItem,
  Language,
} from "../../shared/types.ts";
import { CATEGORY_IDS } from "../../shared/types.ts";
import {
  categoryLabel,
  DASH,
  formatPercent,
  formatTokens,
  provenanceTooltip,
  stepKindLabel,
  t,
} from "../i18n.ts";
import { clear, el, setHidden, setPressed, setText } from "./dom.ts";

/** Async state of the per-category drilldown drawer. */
export type DrilldownState =
  | { status: "idle" }
  | { status: "loading"; categoryId: CategoryId }
  | { status: "error"; categoryId: CategoryId }
  | { status: "loaded"; categoryId: CategoryId; payload: CategoryDrilldownPayload };

export type CategoryList = {
  /** The five-category card. */
  element: HTMLElement;
  /** The collapsible Top-5 heaviest steps card (empty list hides it). */
  heavyElement: HTMLElement;
  update(payload: ContextTallyPayload, locale: Language): void;
  /** Replaces the drawer contents of the pinned category (no-op when unpinned). */
  setDrilldownState(state: DrilldownState): void;
  /** Pins and expands one category, as if the user clicked its row. */
  openCategory(id: CategoryId): void;
};

export type CategoryListOptions = {
  /**
   * Hover/focus previews a category and `null` clears the preview; clicking a
   * row pins it until the next click. The callback drives the bar highlight.
   */
  onHighlight: (id: BreakdownCategory["id"] | null) => void;
  /** Fires after a click: the newly pinned category id, or `null` when unpinned. */
  onInspectCategory?: (id: CategoryId | null) => void;
  /** Opens one local config/rule/skill file from a drilldown row. */
  onOpenFile?: (fileUri: string) => void;
};

type Row = {
  item: HTMLElement;
  button: HTMLButtonElement;
  /** Collapsible drilldown container, always the button's next sibling. */
  drawer: HTMLElement;
  label: HTMLElement;
  tokens: HTMLElement;
  percent: HTMLElement;
  badge: HTMLElement;
};

export function createCategoryList(options: CategoryListOptions): CategoryList {
  const list = el("ul", { className: "tally-cats" });
  const emptyNote = el("p", { className: "tally-card__note", text: DASH });
  setHidden(emptyNote, true);

  const rows: Row[] = [];
  for (const id of CATEGORY_IDS) {
    const label = el("span", { className: "tally-cat__label" });
    const tokens = el("span", { className: "tally-cat__tokens", text: DASH });
    const percent = el("span", { className: "tally-cat__percent", text: DASH });
    const badge = el("span", { className: "tally-badge tally-badge--muted" });

    // The whole row is one button: keyboard focus previews the slice and Enter
    // pins it, so the list replaces the old duplicated legend inside the bar.
    const button = el("button", {
      className: "tally-cat",
      attrs: {
        type: "button",
        "aria-pressed": "false",
        "aria-expanded": "false",
        "aria-controls": `tally-drilldown-${id}`,
      },
      children: [
        el("span", {
          className: `tally-dot tally-dot--${id}`,
          attrs: { "aria-hidden": "true" },
        }),
        label,
        tokens,
        percent,
        badge,
      ],
    });

    // The drawer is a sibling of the row button so its own buttons never
    // toggle the pin. It starts hidden and is filled on demand.
    const drawer = el("div", {
      className: "tally-drilldown",
      attrs: { id: `tally-drilldown-${id}` },
    });
    setHidden(drawer, true);

    const item = el("li", { className: "tally-cat__row", children: [button, drawer] });

    rows.push({ item, button, drawer, label, tokens, percent, badge });
    list.append(item);
  }

  let pinned: BreakdownCategory["id"] | null = null;
  let hovered: BreakdownCategory["id"] | null = null;
  /** Locale of the last payload; drawers are re-localised in `update()`. */
  let currentLocale: Language = "en";
  let currentDrilldown: DrilldownState = { status: "idle" };

  function applyHighlight(): void {
    options.onHighlight(hovered ?? pinned);
    rows.forEach((row, index) => {
      const isPinned = CATEGORY_IDS[index] === pinned;
      setPressed(row.button, isPinned);
      row.button.setAttribute("aria-expanded", isPinned ? "true" : "false");
    });
  }

  /** Builds one drilldown row in the order the CSS grid expects. */
  function drilldownItemNode(item: DrilldownItem, locale: Language): HTMLElement {
    const mainChildren: HTMLElement[] = [
      el("span", { className: "tally-drilldown__label", text: item.label }),
    ];
    if (typeof item.meta === "string" && item.meta.length > 0) {
      mainChildren.push(el("span", { className: "tally-drilldown__meta", text: item.meta }));
    }

    const children: HTMLElement[] = [
      el("span", { className: "tally-drilldown__main", children: mainChildren }),
    ];

    const fileUri = item.fileUri;
    if (typeof fileUri === "string" && fileUri.length > 0) {
      const openButton = el("button", {
        className: "tally-drilldown__open",
        text: t(locale, "drilldown.openFile"),
        attrs: { type: "button", title: fileUri },
      });
      openButton.addEventListener("click", (event) => {
        event.stopPropagation();
        options.onOpenFile?.(fileUri);
      });
      children.push(openButton);
    }

    children.push(
      el("span", { className: "tally-drilldown__tokens", text: formatTokens(item.tokens) }),
      el("span", {
        className: `tally-badge tally-badge--${item.estimated ? "estimated" : "exact"}`,
        text: item.estimated ? t(locale, "category.estimated") : t(locale, "category.exact"),
      }),
    );

    return el("li", { className: "tally-drilldown__item", children });
  }

  /** Fills a drawer; the container itself is never recreated. */
  function renderDrilldown(
    drawer: HTMLElement,
    state: DrilldownState,
    locale: Language,
  ): void {
    clear(drawer);

    if (state.status === "idle") return;

    if (state.status === "loading") {
      drawer.append(
        el("p", { className: "tally-drilldown__status", text: t(locale, "drilldown.loading") }),
      );
      return;
    }

    if (state.status === "error") {
      drawer.append(
        el("p", {
          className: "tally-drilldown__status tally-drilldown__status--error",
          text: t(locale, "drilldown.error"),
        }),
      );
      return;
    }

    const { payload } = state;
    if (payload.items.length === 0) {
      drawer.append(
        el("p", { className: "tally-drilldown__status", text: t(locale, "drilldown.empty") }),
      );
    } else {
      const listNode = el("ul", { className: "tally-drilldown__list" });
      for (const item of payload.items) listNode.append(drilldownItemNode(item, locale));
      drawer.append(listNode);
    }

    if (payload.hasEstimatedMismatchNote) {
      drawer.append(
        el("p", { className: "tally-drilldown__note", text: t(locale, "drilldown.mismatchNote") }),
      );
    }
  }

  /** Shows the drawer only for the pinned category with a non-idle state. */
  function renderDrilldowns(): void {
    const drilldown = currentDrilldown;
    const pinnedId = pinned;
    const locale = currentLocale;

    rows.forEach((row, index) => {
      const id = CATEGORY_IDS[index];
      if (
        id === undefined ||
        pinnedId === null ||
        pinnedId !== id ||
        drilldown.status === "idle" ||
        drilldown.categoryId !== id
      ) {
        clear(row.drawer);
        setHidden(row.drawer, true);
        return;
      }

      renderDrilldown(row.drawer, drilldown, locale);
      setHidden(row.drawer, false);
    });
  }

  rows.forEach((row, index) => {
    const id = CATEGORY_IDS[index];
    if (id === undefined) return;

    row.button.addEventListener("mouseenter", () => {
      hovered = id;
      applyHighlight();
    });
    row.button.addEventListener("mouseleave", () => {
      hovered = null;
      applyHighlight();
    });
    row.button.addEventListener("focus", () => {
      hovered = id;
      applyHighlight();
    });
    row.button.addEventListener("blur", () => {
      hovered = null;
      applyHighlight();
    });
    row.button.addEventListener("click", () => {
      pinned = pinned === id ? null : id;
      applyHighlight();
      renderDrilldowns();
      options.onInspectCategory?.(pinned);
    });
  });

  const element = el("section", {
    className: "tally-card tally-cats-card",
    children: [list, emptyNote],
  });

  const heavyList = el("ol", { className: "tally-heavy__list" });
  const heavySummary = el("summary", {
    className: "tally-heavy__summary",
    text: t("en", "heavy.title"),
  });
  const heavyDetails = el("details", {
    className: "tally-card tally-heavy",
    children: [heavySummary, heavyList],
  });
  setHidden(heavyDetails, true);

  function update(payload: ContextTallyPayload, locale: Language): void {
    currentLocale = locale;

    const byId = new Map<BreakdownCategory["id"], BreakdownCategory>();
    for (const category of payload.categories) byId.set(category.id, category);

    // One provenance line for every row: the rows share a single source, so a
    // per-row tooltip would repeat the same sentence five times.
    const categoriesProvenance = payload.provenance?.categories;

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
      row.badge.className = `tally-badge tally-badge--${category.estimated ? "estimated" : "exact"}`;
      if (categoriesProvenance === undefined) {
        row.badge.removeAttribute("title");
        row.badge.removeAttribute("aria-label");
      } else {
        const tooltip = provenanceTooltip(locale, categoriesProvenance);
        row.badge.setAttribute("title", tooltip);
        row.badge.setAttribute("aria-label", tooltip);
      }
    });

    const hasCategories = payload.categories.length > 0;

    // An empty / post-compaction snapshot drops the pinned category; without
    // this reset the bar would keep a ghost highlight and an orphan drawer.
    if (pinned !== null && !byId.has(pinned)) {
      pinned = null;
      currentDrilldown = { status: "idle" };
      applyHighlight();
      options.onInspectCategory?.(null);
    }

    setHidden(list, !hasCategories);
    setHidden(emptyNote, hasCategories);
    if (!hasCategories) setText(emptyNote, t(locale, "bar.empty"));

    // Re-render with the new locale so an open drawer follows EN/RU switches.
    renderDrilldowns();

    setText(heavySummary, t(locale, "heavy.title"));
    clear(heavyList);

    const steps = payload.topHeavySteps.slice(0, 5);
    setHidden(heavyDetails, steps.length === 0);
    if (steps.length === 0) return;

    steps.forEach((step) => {
      heavyList.append(
        el("li", {
          className: "tally-heavy__item",
          children: [
            el("span", {
              className: `tally-badge tally-badge--kind tally-badge--${step.kind}`,
              text: stepKindLabel(locale, step.kind),
            }),
            el("span", { className: "tally-heavy__label", text: step.label }),
            el("span", {
              className: "tally-heavy__meta",
              // Numbers and a step index only: no raw message text.
              text: `${t(locale, "heavy.step", { index: step.stepIndex })} · ${formatTokens(step.tokens)}`,
            }),
          ],
        }),
      );
    });
  }

  function setDrilldownState(state: DrilldownState): void {
    currentDrilldown = state;
    renderDrilldowns();
  }

  /**
   * Pins `id` and replays the click path so external triggers (the bar, a host
   * command) open the same drawer the row button would. The `onInspectCategory`
   * call is what starts the lazy fetch in `main.ts`, so it follows the repaint.
   */
  function openCategory(id: CategoryId): void {
    const index = CATEGORY_IDS.indexOf(id);
    if (index === -1) return;

    pinned = id;
    applyHighlight();
    renderDrilldowns();
    options.onInspectCategory?.(id);

    // Hosts may have no layout yet and test doubles may expose only a partial
    // element; scrolling is a nicety, so a missing implementation is not fatal.
    const row = rows[index];
    if (row && typeof row.item.scrollIntoView === "function") {
      row.item.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }

  return { element, heavyElement: heavyDetails, update, setDrilldownState, openCategory };
}
