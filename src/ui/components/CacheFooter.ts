/**
 * Cache footer: the two honest hit-rate metrics plus the compaction summary.
 *
 * The server computes both rates with the same formula the plan fixes:
 * `cache_read / (input + cache_read)`, once for the newest request and once
 * aggregated over the active window (after the last `CHECKPOINT`). The view
 * only formats them, so a missing value stays `—` instead of becoming `0%`.
 */

import type { ContextLensPayload, Language } from "../../shared/types.ts";
import { DASH, formatPercent, formatTokens, t } from "../i18n.ts";
import { clamp, el, setHidden, setText } from "./dom.ts";

export type CacheFooter = {
  element: HTMLElement;
  update(payload: ContextLensPayload, locale: Language): void;
};

type Meter = {
  row: HTMLElement;
  value: HTMLElement;
  fill: HTMLElement;
};

function createMeter(labelText: string): Meter {
  const value = el("span", { className: "lens-cache__value", text: DASH });
  const fill = el("span", { className: "lens-meter__fill" });
  const meter = el("span", {
    className: "lens-meter",
    attrs: { "aria-hidden": "true" },
    children: [fill],
  });
  const row = el("div", {
    className: "lens-cache__row",
    children: [
      el("span", { className: "lens-cache__label", text: labelText }),
      value,
      meter,
    ],
  });
  return { row, value, fill };
}

export function createCacheFooter(): CacheFooter {
  const lastTurn = createMeter("");
  const activeWindow = createMeter("");

  const note = el("p", { className: "lens-card__note" });
  setHidden(note, true);

  const compactionTitle = el("span", {
    className: "lens-cache__label",
    text: t("en", "compaction.title"),
  });
  const compactionCount = el("span", { className: "lens-cache__value", text: DASH });
  const compactionDetail = el("span", { className: "lens-cache__meta" });
  const compactionRow = el("div", {
    className: "lens-cache__row lens-cache__row--compaction",
    children: [compactionTitle, compactionCount, compactionDetail],
  });
  setHidden(compactionRow, true);

  const element = el("section", {
    className: "lens-card lens-cache",
    children: [lastTurn.row, activeWindow.row, note, compactionRow],
  });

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

  function update(payload: ContextLensPayload, locale: Language): void {
    setText(lastTurn.row.querySelector(".lens-cache__label"), t(locale, "cache.lastTurn"));
    setText(
      activeWindow.row.querySelector(".lens-cache__label"),
      t(locale, "cache.activeWindow"),
    );

    const promptTokens =
      payload.cache.inputTokens !== null
        ? payload.cache.inputTokens + (payload.cache.cacheReadTokens ?? 0)
        : null;

    applyMeter(
      lastTurn,
      payload.cache.lastTurnHitRate,
      promptTokens === null
        ? ""
        : `${formatTokens(payload.cache.cacheReadTokens)} / ${formatTokens(promptTokens)}`,
    );
    applyMeter(activeWindow, payload.cache.activeWindowHitRate, "");

    const hasAnyMetric =
      payload.cache.lastTurnHitRate !== null ||
      payload.cache.activeWindowHitRate !== null;
    setHidden(lastTurn.row, payload.cache.lastTurnHitRate === null);
    setHidden(activeWindow.row, payload.cache.activeWindowHitRate === null);
    setHidden(note, hasAnyMetric);
    if (!hasAnyMetric) setText(note, t(locale, "cache.noData"));

    const compaction = payload.compaction;
    setHidden(compactionRow, compaction.count <= 0);
    if (compaction.count <= 0) return;

    setText(compactionTitle, t(locale, "compaction.title"));
    setText(compactionCount, t(locale, "compaction.count", { count: compaction.count }));

    const parts: string[] = [];
    if (compaction.lastBeforeTokens !== null && compaction.lastAfterTokens !== null) {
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

  return { element, update };
}
