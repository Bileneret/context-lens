/**
 * Alert strip: the compact banner of threshold alerts computed on the server.
 *
 * The server is the only place that evaluates thresholds, so the numbers in
 * `value` / `threshold` arrive already final and mean different units per
 * `kind` (percents for compaction and cache, tokens for the 200K tier and
 * heavy steps). The view never re-derives them: it only picks the localized
 * copy for the active locale and forwards the row action to the owner.
 *
 * Rows are rebuilt on every update because the server's order is meaningful.
 * Each node comes from the `el` / `clear` / `setHidden` helpers, so host text
 * can never turn into markup and no `style` attribute is ever written.
 */

import type {
  ContextAlert,
  ContextAlertAction,
  Language,
} from "../../shared/types.ts";
import { formatDeltaTokens, formatTokens, t } from "../i18n.ts";
import { clear, el, setHidden } from "./dom.ts";

/** Callbacks the owner of the strip may hook into. */
export type AlertStripCallbacks = {
  onAction: (action: ContextAlertAction) => void;
};

export type AlertStripView = {
  element: HTMLElement;
  update: (alerts: readonly ContextAlert[] | undefined, locale: Language) => void;
};

/** Localized strings for one alert row. */
type AlertCopy = {
  title: string;
  body: string;
};

/**
 * Localized title and body for one alert.
 *
 * The switch is exhaustive over {@link ContextAlert["kind"]}, so adding a new
 * rule to the server union becomes a compile-time error here.
 */
function copyFor(alert: ContextAlert, locale: Language): AlertCopy {
  switch (alert.kind) {
    case "compaction_near":
      // Both values are integer percents (0..100).
      return {
        title: t(locale, "alerts.compaction_near.title", {
          percent: `${alert.value}%`,
        }),
        body: t(locale, "alerts.compaction_near.body", {
          threshold: alert.threshold,
        }),
      };
    case "broken_cache":
      // `value` is the latest hit-rate percent, `threshold` the configured one.
      return {
        title: t(locale, "alerts.broken_cache.title", {
          percent: `${alert.value}%`,
        }),
        body: t(locale, "alerts.broken_cache.body", {
          streak: alert.streakCount ?? 0,
          threshold: alert.threshold,
        }),
      };
    case "tier_200k":
      // `value` is a token count; the body is threshold-free.
      return {
        title: t(locale, "alerts.tier_200k.title", {
          tokens: formatTokens(alert.value),
        }),
        body: t(locale, "alerts.tier_200k.body"),
      };
    case "heavy_step": {
      // `value` is the step delta; `detail` is an already-sanitized driver label.
      const detail = alert.detail;
      return {
        title: t(locale, "alerts.heavy_step.title", {
          delta: formatDeltaTokens(alert.value),
        }),
        body:
          detail !== undefined && detail.length > 0
            ? t(locale, "alerts.heavy_step.bodyDriver", {
                driver: detail,
                threshold: formatTokens(alert.threshold),
              })
            : t(locale, "alerts.heavy_step.body", {
                threshold: formatTokens(alert.threshold),
              }),
      };
    }
  }
}

/** Localized label for the row button, per action. */
function actionLabel(locale: Language, action: ContextAlertAction): string {
  switch (action) {
    case "handoff":
      return t(locale, "alerts.action.handoff");
    case "cache_diag":
      return t(locale, "alerts.action.cache_diag");
    case "inspect_messages":
      return t(locale, "alerts.action.inspect_messages");
  }
}

export function createAlertStrip(callbacks: AlertStripCallbacks): AlertStripView {
  const list = el("div", { className: "tally-alerts__list" });

  const root = el("section", {
    className: "tally-alerts",
    attrs: { role: "region" },
    children: [list],
  });
  setHidden(root, true);

  function update(alerts: readonly ContextAlert[] | undefined, locale: Language): void {
    // The accessible name is localized, so it follows the current locale.
    root.setAttribute("aria-label", t(locale, "alerts.regionLabel"));
    clear(list);

    if (alerts === undefined || alerts.length === 0) {
      setHidden(root, true);
      return;
    }

    for (const alert of alerts) {
      const copy = copyFor(alert, locale);

      const action = el("button", {
        className: "tally-alert__action",
        text: actionLabel(locale, alert.action),
        attrs: { type: "button" },
      });
      action.addEventListener("click", () => callbacks.onAction(alert.action));

      list.append(
        el("div", {
          className: `tally-alert tally-alert--${alert.severity}`,
          children: [
            el("span", { className: "tally-alert__title", text: copy.title }),
            el("span", { className: "tally-alert__body", text: copy.body }),
            action,
          ],
        }),
      );
    }

    setHidden(root, false);
  }

  return { element: root, update };
}
