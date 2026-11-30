/**
 * Header card: conversation identity, Dual Cap readout and the scale toggle.
 *
 * The primary readout always describes one explicit denominator, so the
 * percentage can never be mistaken for the wrong cap:
 *
 * - `compaction` — `totalPromptTokens / effectiveLimitTokens` (the real
 *   distance to the next `CHECKPOINT`);
 * - `native` — `totalPromptTokens / nativeWindowTokens`.
 *
 * Unknown limits never produce a fabricated percentage: the readout falls back
 * to the exact token count plus a note.
 */

import type {
  ContextAlertSeverity,
  ContextTallyPayload,
  Language,
} from "../../shared/types.ts";
import {
  accuracyBadge,
  DASH,
  formatDeltaTokens,
  formatPercent,
  formatTokens,
  formatWarningCode,
  limitSourceLabel,
  remainingBeforeCompaction,
  scaleLimit,
  t,
} from "../i18n.ts";
import { el, setHidden, setPressed, setText } from "./dom.ts";

/** Which cap the primary readout is measured against. */
export type ScaleMode = "compaction" | "native";

export type ContextHeaderView = {
  scale: ScaleMode;
};

export type ContextHeader = {
  element: HTMLElement;
  update(payload: ContextTallyPayload, locale: Language, view: ContextHeaderView): void;
};

export type ContextHeaderOptions = {
  onScaleChange: (scale: ScaleMode) => void;
};

/** `true` when the two caps differ and a scale toggle is meaningful. */
export function canSwitchScale(payload: ContextTallyPayload): boolean {
  return (
    payload.nativeWindowTokens !== null &&
    payload.effectiveLimitTokens !== null &&
    payload.nativeWindowTokens > payload.effectiveLimitTokens
  );
}

/**
 * Ranks alert severities so a single pill can represent many alerts: the tone
 * always follows the most urgent one present. Kept exhaustive over
 * {@link ContextAlertSeverity} so a new severity cannot silently rank lowest.
 */
function severityRank(severity: ContextAlertSeverity): number {
  switch (severity) {
    case "info":
      return 0;
    case "warn":
      return 1;
    case "danger":
      return 2;
  }
}

export function createContextHeader(options: ContextHeaderOptions): ContextHeader {
  const title = el("h2", { className: "tally-header__title" });
  const modelBadge = el("span", { className: "tally-badge tally-badge--neutral" });
  const accuracy = el("span", { className: "tally-badge tally-badge--muted" });
  // Aggregate hint kept next to the identity badges; hidden until the snapshot
  // carries at least one alert, so quiet sessions stay visually unchanged.
  const alertPill = el("span", { className: "tally-header__alert" });
  setHidden(alertPill, true);
  const identity = el("div", {
    className: "tally-header__identity",
    children: [
      title,
      el("p", {
        className: "tally-header__badges",
        children: [modelBadge, accuracy, alertPill],
      }),
    ],
  });

  const compactionButton = el("button", {
    className: "tally-segmented__button",
    text: "",
    attrs: { type: "button", "aria-pressed": "true" },
  });
  const nativeButton = el("button", {
    className: "tally-segmented__button",
    text: "",
    attrs: { type: "button", "aria-pressed": "false" },
  });
  const scaleGroup = el("div", {
    className: "tally-segmented",
    attrs: { role: "group" },
    children: [compactionButton, nativeButton],
  });

  compactionButton.addEventListener("click", () => options.onScaleChange("compaction"));
  nativeButton.addEventListener("click", () => options.onScaleChange("native"));

  const usedText = el("span", { className: "tally-header__used", text: DASH });
  const limitText = el("span", { className: "tally-header__limit", text: `/ ${DASH}` });
  const percentText = el("span", { className: "tally-header__percent", text: `(${DASH})` });
  // Compact badge for the growth of the newest active step. It is suppressed
  // for `empty` / `post_compaction` snapshots, where there is no previous
  // measurement worth comparing against.
  const deltaBadge = el("span", { className: "tally-header__delta" });
  setHidden(deltaBadge, true);
  const readout = el("p", {
    className: "tally-header__readout",
    children: [usedText, limitText, percentText, deltaBadge],
  });

  const nativePill = el("span", { className: "tally-pill" });
  const sourcePill = el("span", { className: "tally-pill tally-pill--quiet" });
  const remainingPill = el("span", { className: "tally-pill tally-pill--accent" });
  const outputText = el("span", { className: "tally-header__output" });
  const secondary = el("p", {
    className: "tally-header__secondary",
    children: [remainingPill, nativePill, sourcePill, outputText],
  });

  const note = el("p", { className: "tally-header__note" });
  setHidden(note, true);

  const element = el("section", {
    className: "tally-card tally-header",
    attrs: { "aria-live": "polite" },
    children: [
      el("div", { className: "tally-header__top", children: [identity, scaleGroup] }),
      readout,
      secondary,
      note,
    ],
  });

  function update(
    payload: ContextTallyPayload,
    locale: Language,
    view: ContextHeaderView,
  ): void {
    const toggleAvailable = canSwitchScale(payload);
    const activeScale: ScaleMode =
      view.scale === "native" && toggleAvailable ? "native" : "compaction";

    setText(compactionButton, t(locale, "header.scale.compaction"));
    setText(nativeButton, t(locale, "header.scale.native"));
    scaleGroup.setAttribute("aria-label", t(locale, "header.scale"));
    setPressed(compactionButton, activeScale === "compaction");
    setPressed(nativeButton, activeScale === "native");
    setHidden(scaleGroup, !toggleAvailable);

    setText(title, payload.conversation?.title ?? t(locale, "summary.title"));

    const model = payload.conversation?.model;
    setText(modelBadge, model ?? DASH);

    const badge = accuracyBadge(locale, payload);
    setText(accuracy, badge.label);
    accuracy.className = `tally-badge tally-badge--${badge.tone}`;

    const alerts = payload.alerts ?? [];
    if (alerts.length === 0) {
      setHidden(alertPill, true);
      setText(alertPill, "");
      alertPill.removeAttribute("title");
      alertPill.removeAttribute("aria-label");
    } else {
      // One compact pill stands in for every alert: the tone carries the worst
      // severity, the text just the count, and the tooltip the full wording.
      let tone: ContextAlertSeverity = alerts[0].severity;
      for (const alert of alerts) {
        if (severityRank(alert.severity) > severityRank(tone)) tone = alert.severity;
      }
      alertPill.className = `tally-header__alert tally-header__alert--${tone}`;
      setText(alertPill, `! ${alerts.length}`);
      const tooltip = t(locale, "alerts.badgeTooltip", { count: alerts.length });
      alertPill.setAttribute("title", tooltip);
      alertPill.setAttribute("aria-label", tooltip);
      setHidden(alertPill, false);
    }

    const denominator = scaleLimit(payload, activeScale);
    const total = payload.totalPromptTokens;

    if (total === null) {
      setText(usedText, DASH);
      setText(limitText, `/ ${denominator === null ? DASH : formatTokens(denominator)}`);
      setText(percentText, `(${DASH})`);
    } else {
      setText(usedText, formatTokens(total));
      setText(limitText, `/ ${denominator === null ? DASH : formatTokens(denominator)}`);
      setText(
        percentText,
        denominator !== null && denominator > 0
          ? `(${formatPercent(total / denominator)})`
          : `(${DASH})`,
      );
    }

    const delta = payload.delta;
    if (
      delta !== undefined &&
      delta !== null &&
      payload.status !== "empty" &&
      payload.status !== "post_compaction"
    ) {
      const formatted = formatDeltaTokens(delta.tokens);
      const tone = delta.tokens > 0 ? "up" : delta.tokens < 0 ? "down" : "flat";
      setHidden(deltaBadge, false);
      setText(deltaBadge, formatted);
      deltaBadge.className = `tally-header__delta tally-header__delta--${tone}`;
      const tooltip = delta.driverLabel
        ? t(locale, "header.deltaDriver", { delta: formatted, driver: delta.driverLabel })
        : t(locale, "header.deltaTitle", { delta: formatted });
      deltaBadge.setAttribute("title", tooltip);
    } else {
      setHidden(deltaBadge, true);
      setText(deltaBadge, "");
      deltaBadge.removeAttribute("title");
    }

    const remaining = remainingBeforeCompaction(payload);
    if (remaining === null) {
      setHidden(remainingPill, true);
    } else {
      setHidden(remainingPill, false);
      setText(remainingPill, t(locale, "header.remaining", {
        tokens: formatTokens(remaining),
      }));
    }

    if (payload.nativeWindowTokens === null) {
      setHidden(nativePill, true);
      nativePill.removeAttribute("title");
      nativePill.removeAttribute("aria-label");
    } else {
      setHidden(nativePill, false);
      setText(
        nativePill,
        `${t(locale, "header.nativeWindow")}: ${formatTokens(payload.nativeWindowTokens)}`,
      );
      // The window comes from a product table, not from the host: label it as
      // an assumption instead of presenting it as measured (F-0.5.0.10).
      const assumption = t(locale, "header.nativeWindowAssumption");
      nativePill.setAttribute("title", assumption);
      nativePill.setAttribute("aria-label", assumption);
    }

    if (payload.effectiveLimitSource === "unknown") {
      setHidden(sourcePill, true);
      sourcePill.removeAttribute("title");
      sourcePill.removeAttribute("aria-label");
    } else {
      setHidden(sourcePill, false);
      setText(sourcePill, limitSourceLabel(locale, payload.effectiveLimitSource));
      if (payload.effectiveLimitSource === "builtin") {
        const assumption = t(locale, "header.builtinAssumption");
        sourcePill.setAttribute("title", assumption);
        sourcePill.setAttribute("aria-label", assumption);
      } else {
        sourcePill.removeAttribute("title");
        sourcePill.removeAttribute("aria-label");
      }
    }

    if (payload.outputTokens === null) {
      setHidden(outputText, true);
    } else {
      setHidden(outputText, false);
      // `textContent` keeps the label as text; the value is numeric.
      setText(
        outputText,
        `${t(locale, "header.output")}: ${formatTokens(payload.outputTokens)}`,
      );
    }

    const notes: string[] = [];
    const warningCodes = payload.warningCodes ?? [];
    if (payload.status === "empty") notes.push(t(locale, "state.empty.body"));
    if (payload.status === "post_compaction") {
      notes.push(t(locale, "state.postCompaction.body"));
    }
    if (
      payload.status === "no_tokens" &&
      !warningCodes.includes("transcript_read_failed")
    ) {
      notes.push(t(locale, "state.noTokens.body"));
    }
    if (payload.status === "partial") notes.push(t(locale, "state.partial.body"));
    if (
      payload.totalPromptTokens !== null &&
      payload.effectiveLimitTokens === null &&
      payload.status !== "post_compaction"
    ) {
      notes.push(
        `${t(locale, "state.unknownLimit.title")}: ${t(locale, "state.unknownLimit.body")}`,
      );
    }
    // Warning codes explain degraded data; a code shown twice adds no value.
    for (const code of new Set(warningCodes)) {
      notes.push(formatWarningCode(locale, code));
    }

    if (notes.length === 0) {
      setHidden(note, true);
      setText(note, "");
    } else {
      setHidden(note, false);
      setText(note, notes.join(" · "));
    }
  }

  return { element, update };
}
