/**
 * Segmented stacked bar and its 10×10 dot-grid twin.
 *
 * Both views describe the same numbers:
 *
 * - slice width = `fillFraction * share` and cell count = the same fraction of
 *   100, where `fillFraction` is `totalPromptTokens / denominator` and the
 *   denominator is the compaction budget or the native window (never a
 *   fabricated value). Scaling by the clamped fill (instead of
 *   `tokens / denominator`) keeps bar, grid and header percentage identical even
 *   in `exact_db` mode, where the sum of the top-level groups can differ
 *   slightly from `totalPromptTokens`;
 * - the remaining cells are free space, drawn as subtle empty cells;
 * - every non-empty category keeps at least one cell (see `allocateGridCells`).
 *
 * Markers are decorations only: the accessible name and value live on the
 * `role="progressbar"` element, so screen readers never hear a tick label.
 */

import type { BreakdownCategory, ContextLensPayload, Language } from "../../shared/types.ts";
import {
  allocateGridCells,
  categoryLabel,
  formatPercent,
  formatTokens,
  hasDrawableBreakdown,
  scaleLimit,
  t,
} from "../i18n.ts";
import type { ScaleMode } from "./ContextHeader.ts";
import { clamp, clear, el, setHidden, setPressed, setText } from "./dom.ts";

/** Which presentation of the same breakdown is visible. */
export type BarView = "bar" | "grid";

export type StackedBarView = {
  view: BarView;
  scale: ScaleMode;
};

export type StackedBar = {
  element: HTMLElement;
  update(payload: ContextLensPayload, locale: Language, view: StackedBarView): void;
};

export type StackedBarOptions = {
  onViewChange: (view: BarView) => void;
};

/** Token tier Antigravity starts charging long-context rates for. */
const LONG_CONTEXT_TIER_TOKENS = 200_000;

/** Total number of cells in the dot grid. */
const GRID_CELLS = 100;

/**
 * Width of one category slice, in percent of the whole track.
 *
 * The share is scaled by the already-clamped fill fraction, so the slices add
 * up to exactly the header percentage (and to the filled cells of the grid),
 * never overflow 100 %, and stay consistent when the native group sum differs
 * from `totalPromptTokens`.
 */
export function sliceWidthPercent(fillFraction: number, share: number): number {
  return clamp(fillFraction * share * 100, 0, 100);
}

/** Stable display order of the five categories. */
const CATEGORY_IDS: readonly BreakdownCategory["id"][] = [
  "messages",
  "mcp_tools",
  "skills",
  "meta_context",
  "system_base",
];

type CategoryRow = {
  slice: HTMLElement;
  label: HTMLElement;
  value: HTMLElement;
  button: HTMLElement;
};

export function createStackedBar(options: StackedBarOptions): StackedBar {
  const barButton = el("button", {
    className: "lens-segmented__button",
    attrs: { type: "button", "aria-pressed": "true" },
  });
  const gridButton = el("button", {
    className: "lens-segmented__button",
    attrs: { type: "button", "aria-pressed": "false" },
  });
  barButton.addEventListener("click", () => options.onViewChange("bar"));
  gridButton.addEventListener("click", () => options.onViewChange("grid"));

  const toggle = el("div", {
    className: "lens-segmented lens-segmented--compact",
    attrs: { role: "group" },
    children: [barButton, gridButton],
  });

  const bar = el("div", {
    className: "lens-bar__track",
    attrs: {
      role: "progressbar",
      "aria-valuemin": "0",
      "aria-valuemax": "100",
      "aria-valuenow": "0",
    },
  });

  const compactionMarker = el("span", {
    className: "lens-bar__marker",
    attrs: { "aria-hidden": "true" },
  });
  const tierMarker = el("span", {
    className: "lens-bar__marker lens-bar__marker--tier",
    attrs: { "aria-hidden": "true" },
  });
  bar.append(compactionMarker, tierMarker);

  const grid = el("div", {
    className: "lens-grid",
    attrs: { role: "img" },
  });
  setHidden(grid, true);

  const note = el("p", { className: "lens-bar__note" });
  setHidden(note, true);

  const legend = el("ul", { className: "lens-legend" });
  const rows: CategoryRow[] = [];

  for (const id of CATEGORY_IDS) {
    const slice = el("span", {
      className: `lens-bar__slice lens-bar__slice--${id}`,
      attrs: { "aria-hidden": "true" },
    });
    slice.style.setProperty("width", "0%");
    bar.insertBefore(slice, compactionMarker);

    const dot = el("span", {
      className: `lens-dot lens-dot--${id}`,
      attrs: { "aria-hidden": "true" },
    });
    const label = el("span", { className: "lens-legend__label" });
    const value = el("span", { className: "lens-legend__value" });
    const button = el("button", {
      className: "lens-legend__item",
      attrs: { type: "button", "aria-pressed": "false" },
      children: [dot, label, value],
    });

    rows.push({ slice, label, value, button });
    legend.append(el("li", { className: "lens-legend__row", children: [button] }));
  }

  const element = el("section", {
    className: "lens-card lens-bar",
    children: [
      el("div", { className: "lens-bar__head", children: [toggle] }),
      bar,
      grid,
      note,
      legend,
    ],
  });

  let pinned: BreakdownCategory["id"] | null = null;
  let hovered: BreakdownCategory["id"] | null = null;

  function applyHighlight(): void {
    const effective = hovered ?? pinned;
    if (effective === null) delete bar.dataset.highlight;
    else bar.dataset.highlight = effective;

    rows.forEach((row, index) => {
      setPressed(row.button, CATEGORY_IDS[index] === pinned);
    });
  }

  rows.forEach((row, index) => {
    const id = CATEGORY_IDS[index];
    if (id === undefined) return;

    // Hover and keyboard focus preview the slice; clicking pins the highlight.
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
    });
  });

  function renderGrid(
    payload: ContextLensPayload,
    fillFraction: number | null,
    locale: Language,
    denominator: number,
  ): void {
    const allocation = allocateGridCells(payload.categories, fillFraction, GRID_CELLS);
    clear(grid);

    payload.categories.forEach((category, index) => {
      const count = allocation.cells[index] ?? 0;
      for (let cell = 0; cell < count; cell += 1) {
        grid.append(
          el("span", {
            className: `lens-grid__cell lens-grid__cell--${category.id}`,
            attrs: { "aria-hidden": "true" },
          }),
        );
      }
    });

    for (let cell = allocation.filled; cell < GRID_CELLS; cell += 1) {
      grid.append(
        el("span", {
          className: "lens-grid__cell lens-grid__cell--free",
          attrs: { "aria-hidden": "true" },
        }),
      );
    }

    grid.setAttribute(
      "aria-label",
      `${t(locale, "bar.aria", {
        percent: Math.round((allocation.filled / GRID_CELLS) * 100),
        limit: formatTokens(denominator),
      })} ${t(locale, "bar.free")}: ${allocation.empty}.`,
    );
  }

  function update(
    payload: ContextLensPayload,
    locale: Language,
    view: StackedBarView,
  ): void {
    setText(barButton, t(locale, "bar.view.bar"));
    setText(gridButton, t(locale, "bar.view.grid"));
    toggle.setAttribute("aria-label", t(locale, "bar.viewLabel"));
    setPressed(barButton, view.view === "bar");
    setPressed(gridButton, view.view === "grid");

    const denominator = scaleLimit(payload, view.scale);
    const total = payload.totalPromptTokens;
    const drawable =
      hasDrawableBreakdown(payload) &&
      denominator !== null &&
      denominator > 0 &&
      total !== null;

    bar.setAttribute("aria-valuenow", "0");
    setHidden(compactionMarker, true);
    setHidden(tierMarker, true);
    setHidden(bar, !(drawable && view.view === "bar"));
    setHidden(grid, !(drawable && view.view === "grid"));

    if (!drawable || denominator === null || total === null) {
      setHidden(note, false);
      setText(
        note,
        payload.categories.length === 0
          ? t(locale, "bar.empty")
          : t(locale, "state.unknownLimit.title"),
      );
      legend.hidden = true;
      bar.setAttribute("aria-label", t(locale, "bar.empty"));
      return;
    }

    setHidden(note, true);
    legend.hidden = false;

    const byId = new Map<BreakdownCategory["id"], BreakdownCategory>();
    for (const category of payload.categories) byId.set(category.id, category);

    const fillFraction = clamp(total / denominator, 0, 1);
    const percentValue = Math.round(fillFraction * 100);

    bar.setAttribute("aria-valuenow", String(percentValue));
    bar.setAttribute(
      "aria-label",
      t(locale, "bar.aria", {
        percent: percentValue,
        limit: formatTokens(denominator),
      }),
    );

    rows.forEach((row, index) => {
      const id = CATEGORY_IDS[index];
      const category = id === undefined ? undefined : byId.get(id);
      const tokens = category?.tokens ?? 0;

      const share = category?.share ?? 0;
      row.slice.style.setProperty("width", `${sliceWidthPercent(fillFraction, share)}%`);
      row.slice.dataset.empty = tokens > 0 ? "false" : "true";

      setText(row.label, categoryLabel(locale, id ?? "messages"));
      setText(
        row.value,
        category === undefined
          ? "—"
          : `${formatTokens(category.tokens)} · ${formatPercent(category.share)}`,
      );
    });

    // The compaction tick only means something on the native scale, where the
    // two caps disagree.
    const compactionLimit = payload.effectiveLimitTokens;
    const showCompactionMark =
      view.scale === "native" &&
      compactionLimit !== null &&
      compactionLimit < denominator;
    setHidden(compactionMarker, !showCompactionMark);
    if (showCompactionMark && compactionLimit !== null) {
      compactionMarker.style.setProperty(
        "left",
        `${clamp((compactionLimit / denominator) * 100, 0, 100)}%`,
      );
      compactionMarker.title = t(locale, "bar.compactionMark");
    }

    const showTierMark = denominator > LONG_CONTEXT_TIER_TOKENS;
    setHidden(tierMarker, !showTierMark);
    if (showTierMark) {
      tierMarker.style.setProperty(
        "left",
        `${clamp((LONG_CONTEXT_TIER_TOKENS / denominator) * 100, 0, 100)}%`,
      );
      tierMarker.title = t(locale, "bar.tierMark");
    }

    if (view.view === "grid") {
      renderGrid(payload, fillFraction, locale, denominator);
    }
  }

  return { element, update };
}
