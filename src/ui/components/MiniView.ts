/**
 * Dedicated floating mini-window view for Context Tally.
 *
 * Reuses Context Tally's exact payload, formatting helpers, i18n dictionary,
 * and `--cl-*` CSS tokens in a compact, resizable two-page layout:
 * - Page 1: context summary, Compaction/Native switch, stacked bar, 5-category
 *   breakdown, compact cache line, alerts, and conversation selector/pin;
 * - Page 2: per-section visibility toggles, Smart/Always/Off On-Top mode, and
 *   frameless toggle (persisted in localStorage).
 */

import {
  CATEGORY_IDS,
  type CategoryId,
  type ContextAlert,
  type ContextTallyPayload,
  type Language,
} from "../../shared/types.ts";
import {
  allocateGridCells,
  categoryLabel,
  DASH,
  formatDeltaTokens,
  formatPercent,
  formatTokens,
  hasDrawableBreakdown,
  scaleLimit,
  statusHeadline,
  stepKindLabel,
  t,
} from "../i18n.ts";
import type { MiniOnTopMode, MiniWindowAction } from "../mini-bridge.ts";
import { createCacheFooter } from "./CacheFooter.ts";
import type { ScaleMode } from "./ContextHeader.ts";
import { createSparklineCard } from "./SparklineCard.ts";
import { sliceWidthPercent, type BarView } from "./StackedBar.ts";
import { clear, el, setHidden, setPressed, setText } from "./dom.ts";

export type MiniPrefs = {
  showBar: boolean;
  barStyle: BarView;
  showGrowth: boolean;
  showCategories: boolean;
  showBadges: boolean;
  showScaleSwitch: boolean;
  showCache: boolean;
  showCacheDetails: boolean;
  showHeavySteps: boolean;
  showAlerts: boolean;
  showControls: boolean;
  borderPx: number;
};

export const MINI_BORDER_MIN_PX = 0;
export const MINI_BORDER_MAX_PX = 10;

export function clampMiniBorderPx(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(MINI_BORDER_MAX_PX, Math.max(MINI_BORDER_MIN_PX, Math.round(value)));
}

export const DEFAULT_MINI_PREFS: Readonly<MiniPrefs> = Object.freeze({
  showBar: true,
  barStyle: "bar",
  showGrowth: false,
  showCategories: true,
  showBadges: true,
  showScaleSwitch: true,
  showCache: true,
  showCacheDetails: false,
  showHeavySteps: false,
  showAlerts: true,
  showControls: true,
  borderPx: 0,
});

const PREFS_STORAGE_KEY = "context-tally:mini-prefs-v1";

type MiniBooleanPrefKey = Exclude<keyof MiniPrefs, "barStyle" | "borderPx">;

const BOOLEAN_PREF_KEYS: readonly MiniBooleanPrefKey[] = [
  "showBar",
  "showGrowth",
  "showCategories",
  "showBadges",
  "showScaleSwitch",
  "showCache",
  "showCacheDetails",
  "showHeavySteps",
  "showAlerts",
  "showControls",
];

export function loadMiniPrefs(storage?: Pick<Storage, "getItem"> | null): MiniPrefs {
  const defaults: MiniPrefs = { ...DEFAULT_MINI_PREFS };
  if (!storage) return defaults;
  try {
    const raw = storage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<Record<keyof MiniPrefs, unknown>>;
    if (!parsed || typeof parsed !== "object") return defaults;
    for (const key of BOOLEAN_PREF_KEYS) {
      if (typeof parsed[key] === "boolean") defaults[key] = parsed[key];
    }
    if (parsed.barStyle === "bar" || parsed.barStyle === "grid") {
      defaults.barStyle = parsed.barStyle;
    }
    if (typeof parsed.borderPx === "number" && Number.isFinite(parsed.borderPx)) {
      defaults.borderPx = clampMiniBorderPx(parsed.borderPx);
    }
  } catch {
    // Ignore malformed stored preferences.
  }
  return defaults;
}

export function saveMiniPrefs(
  prefs: MiniPrefs,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  if (!storage) return;
  try {
    storage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export type MiniViewOptions = {
  onScaleChange: (scale: ScaleMode) => void;
  onSelectConversation: (conversationId: string | null) => void;
  onTogglePinChat: () => void;
  onRefresh: () => void;
  onSetOnTopMode: (mode: MiniOnTopMode) => void;
  onWindowAction: (action: MiniWindowAction, frameless?: boolean) => void;
};

export type MiniViewState = {
  payload: ContextTallyPayload | null;
  locale: Language;
  scale: ScaleMode;
  autoFollow: boolean;
  busy: boolean;
  connected: boolean;
  onTopMode: MiniOnTopMode;
  alwaysOnTopSupported: boolean;
  frameless: boolean;
  framelessSupported: boolean;
};

export type MiniView = {
  element: HTMLElement;
  update(view: MiniViewState): void;
  showNotice(text: string | null): void;
};

const INTERACTIVE_SELECTOR =
  "button, select, option, input, label, a, textarea, summary, .tally-mini__resize";

function alertSummaryText(alert: ContextAlert, locale: Language): string {
  switch (alert.kind) {
    case "compaction_near":
      return t(locale, "alerts.compaction_near.title", { percent: `${alert.value}%` });
    case "broken_cache":
      return t(locale, "alerts.broken_cache.title", { percent: `${alert.value}%` });
    case "tier_200k":
      return t(locale, "alerts.tier_200k.title", { tokens: formatTokens(alert.value) });
    case "heavy_step":
      return t(locale, "alerts.heavy_step.title", { delta: `+${formatTokens(alert.value)}` });
  }
}

export const MINI_WINDOW_TITLE_SUFFIX = "Context Tally Mini";

/**
 * Formats the native OS window titlebar text for the mini window.
 * Keeps the active conversation title at the front for compact titlebars
 * while preserving the {@link MINI_WINDOW_TITLE_SUFFIX} suffix so platform
 * window helpers can still locate the window reliably.
 */
export function formatMiniWindowTitle(chatTitle: string | null | undefined): string {
  const clean = (chatTitle ?? "").replace(/[\r\n\t]+/g, " ").trim();
  if (!clean) return MINI_WINDOW_TITLE_SUFFIX;
  const capped = clean.length > 96 ? `${clean.slice(0, 95).trimEnd()}…` : clean;
  if (capped.toLowerCase() === MINI_WINDOW_TITLE_SUFFIX.toLowerCase()) {
    return MINI_WINDOW_TITLE_SUFFIX;
  }
  return `${capped} — ${MINI_WINDOW_TITLE_SUFFIX}`;
}

export function createMiniView(options: MiniViewOptions): MiniView {
  let prefs = loadMiniPrefs(typeof window !== "undefined" ? window.localStorage : null);
  let settingsOpen = false;
  let lastView: MiniViewState | null = null;
  let lastConversationKey = "";

  /* --------------------------------------------------------------- top bar */

  const statusDot = el("span", { className: "tally-mini__dot", attrs: { "aria-hidden": "true" } });
  const titleEl = el("span", { className: "tally-mini__title", text: "Context Tally" });
  const deltaBadge = el("span", { className: "tally-mini__delta" });
  setHidden(deltaBadge, true);

  const scaleCompactionBtn = el("button", {
    className: "tally-segmented__button",
    attrs: { type: "button", "aria-pressed": "true" },
  });
  const scaleNativeBtn = el("button", {
    className: "tally-segmented__button",
    attrs: { type: "button", "aria-pressed": "false" },
  });
  scaleCompactionBtn.addEventListener("click", () => options.onScaleChange("compaction"));
  scaleNativeBtn.addEventListener("click", () => options.onScaleChange("native"));

  const scaleGroup = el("div", {
    className: "tally-segmented tally-segmented--compact tally-mini__scale",
    attrs: { role: "group" },
    children: [scaleCompactionBtn, scaleNativeBtn],
  });

  const settingsBtn = el("button", {
    className: "tally-mini__icon-btn",
    text: "⚙",
    attrs: { type: "button", "aria-pressed": "false" },
  });
  settingsBtn.addEventListener("click", () => {
    settingsOpen = !settingsOpen;
    if (lastView) renderView(lastView);
  });

  const closeBtn = el("button", {
    className: "tally-mini__icon-btn tally-mini__close",
    text: "×",
    attrs: { type: "button" },
  });
  closeBtn.addEventListener("click", () => options.onWindowAction("close"));

  const topBar = el("header", {
    className: "tally-mini__topbar",
    children: [
      el("div", { className: "tally-mini__ident", children: [statusDot, titleEl, deltaBadge] }),
      scaleGroup,
      el("div", { className: "tally-mini__win-btns", children: [settingsBtn, closeBtn] }),
    ],
  });

  /* --------------------------------------------------------------- page 1 */

  const headlineLeft = el("span", { className: "tally-mini__pct", text: DASH });
  const headlineRight = el("span", { className: "tally-mini__ratio", text: "" });
  const headlineRow = el("div", {
    className: "tally-mini__headline",
    children: [headlineLeft, headlineRight],
  });

  const barSlices = new Map<CategoryId, HTMLElement>();
  const sliceNodes: HTMLElement[] = [];
  for (const id of CATEGORY_IDS) {
    const slice = el("span", { className: `tally-mini__slice tally-bar__slice--${id}` });
    barSlices.set(id, slice);
    sliceNodes.push(slice);
  }
  const barTrack = el("div", {
    className: "tally-mini__bar",
    attrs: { role: "img" },
    children: sliceNodes,
  });

  const gridTrack = el("div", {
    className: "tally-mini__grid",
    attrs: { role: "img" },
  });
  setHidden(gridTrack, true);

  const sparkline = createSparklineCard();

  type CatRowNodes = {
    row: HTMLElement;
    label: HTMLElement;
    tokens: HTMLElement;
    pct: HTMLElement;
    badge: HTMLElement;
  };
  const catRows = new Map<CategoryId, CatRowNodes>();
  const catList = el("ul", { className: "tally-mini__cats" });
  for (const id of CATEGORY_IDS) {
    const dot = el("span", {
      className: `tally-dot tally-dot--${id}`,
      attrs: { "aria-hidden": "true" },
    });
    const label = el("span", { className: "tally-mini__cat-label" });
    const tokens = el("span", { className: "tally-mini__cat-tokens", text: DASH });
    const pct = el("span", { className: "tally-mini__cat-pct", text: DASH });
    const badge = el("span", { className: "tally-badge tally-badge--exact tally-mini__cat-badge" });
    const row = el("li", {
      className: "tally-mini__cat-row",
      children: [dot, label, tokens, pct, badge],
    });
    catRows.set(id, { row, label, tokens, pct, badge });
    catList.append(row);
  }

  const alertsBox = el("div", { className: "tally-mini__alerts" });

  const cacheLabel = el("span", { className: "tally-mini__cache-label" });
  const cacheValues = el("span", { className: "tally-mini__cache-val", text: DASH });
  const cacheRow = el("div", {
    className: "tally-mini__cache",
    children: [cacheLabel, cacheValues],
  });

  const convSelect = el("select", { className: "tally-select tally-mini__select" });
  convSelect.addEventListener("change", () => {
    options.onSelectConversation(convSelect.value.length > 0 ? convSelect.value : null);
  });

  const pinChatBtn = el("button", {
    className: "tally-button tally-button--ghost tally-mini__ctl-btn",
    attrs: { type: "button", "aria-pressed": "false" },
  });
  pinChatBtn.addEventListener("click", () => options.onTogglePinChat());

  const refreshBtn = el("button", {
    className: "tally-button tally-button--ghost tally-mini__ctl-btn",
    text: "↻",
    attrs: { type: "button" },
  });
  refreshBtn.addEventListener("click", () => options.onRefresh());

  const controlsRow = el("div", {
    className: "tally-mini__controls",
    children: [convSelect, pinChatBtn, refreshBtn],
  });

  const noticeEl = el("p", {
    className: "tally-mini__notice",
    attrs: { role: "status", "aria-live": "polite" },
  });
  setHidden(noticeEl, true);

  const cacheDetails = createCacheFooter();
  setHidden(cacheDetails.element, true);

  const heavyList = el("ol", { className: "tally-heavy__list" });
  const heavySummary = el("summary", {
    className: "tally-heavy__summary",
    text: t("en", "heavy.title"),
  });
  const heavyDetails = el("details", {
    className: "tally-card tally-heavy tally-mini__heavy",
    attrs: { open: "" },
    children: [heavySummary, heavyList],
  });
  setHidden(heavyDetails, true);

  const mainPage = el("div", {
    className: "tally-mini__page",
    children: [
      headlineRow,
      barTrack,
      gridTrack,
      sparkline.element,
      catList,
      alertsBox,
      cacheRow,
      cacheDetails.element,
      heavyDetails,
      controlsRow,
      noticeEl,
    ],
  });

  /* --------------------------------------------------------------- page 2 */

  const backBtn = el("button", {
    className: "tally-button tally-button--ghost tally-mini__ctl-btn",
    attrs: { type: "button" },
  });
  backBtn.addEventListener("click", () => {
    settingsOpen = false;
    if (lastView) renderView(lastView);
  });
  const settingsHeading = el("span", { className: "tally-mini__settings-title" });
  const settingsHeader = el("div", {
    className: "tally-mini__settings-head",
    children: [backBtn, settingsHeading],
  });

  const sectionKeys: ReadonlyArray<MiniBooleanPrefKey> = [
    "showBar",
    "showGrowth",
    "showCategories",
    "showBadges",
    "showScaleSwitch",
    "showCache",
    "showCacheDetails",
    "showHeavySteps",
    "showAlerts",
    "showControls",
  ];
  const sectionCheckboxes = new Map<
    MiniBooleanPrefKey,
    { input: HTMLInputElement; text: HTMLElement }
  >();
  const sectionsLegend = el("legend", { className: "tally-settings__legend" });
  const sectionItems: HTMLElement[] = [];

  for (const key of sectionKeys) {
    const input = el("input", { attrs: { type: "checkbox" } });
    input.checked = prefs[key];
    input.addEventListener("change", () => {
      prefs = { ...prefs, [key]: input.checked };
      saveMiniPrefs(prefs, typeof window !== "undefined" ? window.localStorage : null);
      if (lastView) renderView(lastView);
    });
    const text = el("span", { className: "tally-check__text" });
    sectionCheckboxes.set(key, { input, text });
    sectionItems.push(el("label", { className: "tally-check", children: [input, text] }));
  }

  const barStyleLabel = el("span", { className: "tally-mini__field-label" });
  const barStyleBarBtn = el("button", {
    className: "tally-segmented__button",
    attrs: { type: "button", "aria-pressed": "true" },
  });
  const barStyleGridBtn = el("button", {
    className: "tally-segmented__button",
    attrs: { type: "button", "aria-pressed": "false" },
  });
  const setBarStyle = (next: BarView): void => {
    prefs = { ...prefs, barStyle: next };
    saveMiniPrefs(prefs, typeof window !== "undefined" ? window.localStorage : null);
    if (lastView) renderView(lastView);
  };
  barStyleBarBtn.addEventListener("click", () => setBarStyle("bar"));
  barStyleGridBtn.addEventListener("click", () => setBarStyle("grid"));
  const barStyleRow = el("div", {
    className: "tally-mini__setting-row",
    children: [
      barStyleLabel,
      el("div", {
        className: "tally-segmented tally-segmented--compact",
        attrs: { role: "group" },
        children: [barStyleBarBtn, barStyleGridBtn],
      }),
    ],
  });

  const sectionsGroup = el("fieldset", {
    className: "tally-settings__group",
    children: [sectionsLegend, ...sectionItems, barStyleRow],
  });

  const windowLegend = el("legend", { className: "tally-settings__legend" });
  const onTopLabel = el("span", { className: "tally-mini__field-label" });
  const onTopModes: readonly MiniOnTopMode[] = ["smart", "always", "off"];
  const onTopBtns = new Map<MiniOnTopMode, HTMLButtonElement>();
  const onTopBtnNodes: HTMLButtonElement[] = [];
  for (const mode of onTopModes) {
    const btn = el("button", {
      className: "tally-segmented__button",
      attrs: { type: "button", "aria-pressed": "false" },
    });
    btn.addEventListener("click", () => options.onSetOnTopMode(mode));
    onTopBtns.set(mode, btn);
    onTopBtnNodes.push(btn);
  }
  const onTopGroup = el("div", {
    className: "tally-segmented tally-segmented--compact",
    attrs: { role: "group" },
    children: onTopBtnNodes,
  });
  const onTopRow = el("div", {
    className: "tally-mini__setting-row",
    children: [onTopLabel, onTopGroup],
  });

  const framelessInput = el("input", { attrs: { type: "checkbox" } });
  framelessInput.addEventListener("change", () => {
    options.onWindowAction("frameless", framelessInput.checked);
  });
  const framelessText = el("span", { className: "tally-check__text" });
  const framelessLabel = el("label", {
    className: "tally-check",
    children: [framelessInput, framelessText],
  });

  const borderLabel = el("span", { className: "tally-mini__field-label" });
  const borderValue = el("span", {
    className: "tally-mini__range-val",
    text: `${prefs.borderPx} px`,
  });
  const borderInput = el("input", {
    className: "tally-mini__range",
    attrs: {
      type: "range",
      min: String(MINI_BORDER_MIN_PX),
      max: String(MINI_BORDER_MAX_PX),
      step: "1",
      value: String(prefs.borderPx),
    },
  });
  borderInput.addEventListener("input", () => {
    const nextPx = clampMiniBorderPx(Number(borderInput.value));
    prefs = { ...prefs, borderPx: nextPx };
    saveMiniPrefs(prefs, typeof window !== "undefined" ? window.localStorage : null);
    if (lastView) renderView(lastView);
  });
  const borderRow = el("div", {
    className: "tally-mini__setting-row",
    children: [
      borderLabel,
      el("div", {
        className: "tally-mini__range-wrap",
        children: [borderInput, borderValue],
      }),
    ],
  });

  const windowGroup = el("fieldset", {
    className: "tally-settings__group",
    children: [windowLegend, onTopRow, borderRow, framelessLabel],
  });

  const settingsPage = el("div", {
    className: "tally-mini__page tally-mini__settings-page",
    children: [settingsHeader, sectionsGroup, windowGroup],
  });
  setHidden(settingsPage, true);

  const resizeGrip = el("div", {
    className: "tally-mini__resize",
    attrs: { "aria-hidden": "true" },
  });
  resizeGrip.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    options.onWindowAction("resize");
  });

  const element = el("section", {
    className: "tally-mini",
    children: [topBar, mainPage, settingsPage, resizeGrip],
  });

  // Drag the floating window by grabbing any non-interactive inner surface.
  element.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    const target = ev.target as Element | null;
    if (target && target.closest(INTERACTIVE_SELECTOR)) return;
    ev.preventDefault();
    options.onWindowAction("drag");
  });

  function renderView(view: MiniViewState): void {
    const { payload, locale } = view;

    statusDot.className = `tally-mini__dot ${
      view.connected ? "tally-mini__dot--ok" : "tally-mini__dot--off"
    }`;
    if (typeof document !== "undefined") {
      document.title = formatMiniWindowTitle(payload?.conversation?.title);
    }
    const modelLabel = payload?.conversation?.model?.trim() || "Context Tally";
    setText(titleEl, modelLabel);
    titleEl.title = modelLabel;

    const delta = payload?.delta;
    if (
      payload !== null &&
      delta !== undefined &&
      delta !== null &&
      payload.status !== "empty" &&
      payload.status !== "post_compaction"
    ) {
      const formattedDelta = formatDeltaTokens(delta.tokens);
      const tone = delta.tokens > 0 ? "up" : delta.tokens < 0 ? "down" : "flat";
      setHidden(deltaBadge, false);
      setText(deltaBadge, formattedDelta);
      deltaBadge.className = `tally-mini__delta tally-header__delta--${tone}`;
      deltaBadge.title = delta.driverLabel
        ? t(locale, "header.deltaDriver", { delta: formattedDelta, driver: delta.driverLabel })
        : t(locale, "header.deltaTitle", { delta: formattedDelta });
    } else {
      setHidden(deltaBadge, true);
      setText(deltaBadge, "");
      deltaBadge.removeAttribute("title");
    }

    setPressed(settingsBtn, settingsOpen);
    settingsBtn.title = t(locale, "mini.settings");
    settingsBtn.setAttribute("aria-label", t(locale, "mini.settings"));
    closeBtn.title = t(locale, "mini.close");
    closeBtn.setAttribute("aria-label", t(locale, "mini.close"));
    setHidden(closeBtn, !view.framelessSupported);
    setHidden(resizeGrip, !(view.framelessSupported && view.frameless));

    setHidden(mainPage, settingsOpen);
    setHidden(settingsPage, !settingsOpen);

    // Scale switch (Compaction / Native)
    const hasNativeChoice =
      payload !== null &&
      payload.effectiveLimitTokens !== null &&
      payload.nativeWindowTokens !== null &&
      payload.nativeWindowTokens > payload.effectiveLimitTokens;
    setHidden(scaleGroup, settingsOpen || !prefs.showScaleSwitch || !hasNativeChoice);
    setText(scaleCompactionBtn, t(locale, "header.scale.compaction"));
    setText(scaleNativeBtn, t(locale, "mini.scale.native"));
    setPressed(scaleCompactionBtn, view.scale === "compaction");
    setPressed(scaleNativeBtn, view.scale === "native");

    // Settings page localization & state
    setText(backBtn, `← ${t(locale, "mini.back")}`);
    setText(settingsHeading, t(locale, "mini.settings"));
    setText(sectionsLegend, t(locale, "mini.sectionsTitle"));
    const labelKeys: Record<MiniBooleanPrefKey, Parameters<typeof t>[1]> = {
      showBar: "mini.section.bar",
      showGrowth: "mini.section.growth",
      showCategories: "mini.section.categories",
      showBadges: "mini.section.badges",
      showScaleSwitch: "mini.section.scale",
      showCache: "mini.section.cache",
      showCacheDetails: "mini.section.cacheDetails",
      showHeavySteps: "mini.section.heavySteps",
      showAlerts: "mini.section.alerts",
      showControls: "mini.section.controls",
    };
    for (const key of sectionKeys) {
      const pair = sectionCheckboxes.get(key);
      if (!pair) continue;
      pair.input.checked = prefs[key];
      setText(pair.text, t(locale, labelKeys[key]));
    }
    setText(barStyleLabel, t(locale, "mini.barStyle"));
    setText(barStyleBarBtn, t(locale, "bar.view.bar"));
    setText(barStyleGridBtn, t(locale, "bar.view.grid"));
    setPressed(barStyleBarBtn, prefs.barStyle === "bar");
    setPressed(barStyleGridBtn, prefs.barStyle === "grid");
    setHidden(barStyleRow, !prefs.showBar);
    setHidden(windowGroup, false);
    setText(windowLegend, t(locale, "mini.windowTitle"));
    setText(onTopLabel, t(locale, "mini.onTopLabel"));
    setHidden(onTopRow, !view.alwaysOnTopSupported);
    setText(onTopBtns.get("smart") ?? null, t(locale, "mini.onTop.smart"));
    setText(onTopBtns.get("always") ?? null, t(locale, "mini.onTop.always"));
    setText(onTopBtns.get("off") ?? null, t(locale, "mini.onTop.off"));
    for (const mode of onTopModes) {
      setPressed(onTopBtns.get(mode) ?? null, view.onTopMode === mode);
    }
    setText(borderLabel, t(locale, "mini.borderLabel"));
    borderInput.setAttribute("aria-label", t(locale, "mini.borderLabel"));
    borderInput.value = String(prefs.borderPx);
    setText(borderValue, `${prefs.borderPx} px`);
    element.style.borderWidth = `${prefs.borderPx}px`;
    element.style.borderStyle = prefs.borderPx > 0 ? "solid" : "none";
    element.style.borderColor = prefs.borderPx > 0 ? "var(--cl-border)" : "transparent";
    setHidden(framelessLabel, !view.framelessSupported);
    framelessInput.checked = view.frameless;
    setText(framelessText, t(locale, "mini.frameless"));

    if (payload === null) {
      setText(headlineLeft, t(locale, "status.waiting"));
      setText(headlineRight, "");
      setHidden(barTrack, true);
      setHidden(gridTrack, true);
      setHidden(sparkline.element, true);
      setHidden(catList, true);
      setHidden(alertsBox, true);
      setHidden(cacheRow, true);
      setHidden(cacheDetails.element, true);
      setHidden(heavyDetails, true);
      setHidden(controlsRow, true);
      return;
    }

    // Headline readout
    const limit = scaleLimit(payload, view.scale);
    const tokens = payload.totalPromptTokens;
    if (tokens !== null && limit !== null && limit > 0) {
      const ratio = tokens / limit;
      setText(headlineLeft, t(locale, "mini.usedPercent", { percent: formatPercent(ratio) }));
      setText(headlineRight, `${formatTokens(tokens)} / ${formatTokens(limit)}`);
    } else if (tokens !== null) {
      setText(headlineLeft, t(locale, "header.exactTokens", { tokens: formatTokens(tokens) }));
      setText(headlineRight, t(locale, "header.noLimit"));
    } else {
      setText(headlineLeft, statusHeadline(locale, payload.status) || DASH);
      setText(headlineRight, "");
    }

    // Stacked bar or compact 20×5 dot-grid
    const drawable = hasDrawableBreakdown(payload);
    const showVisualBar = prefs.showBar && drawable;
    const usedRatio =
      tokens !== null && limit !== null && limit > 0 ? Math.min(1, Math.max(0, tokens / limit)) : null;

    setHidden(barTrack, !showVisualBar || prefs.barStyle !== "bar");
    setHidden(gridTrack, !showVisualBar || prefs.barStyle !== "grid");
    if (showVisualBar && prefs.barStyle === "bar") {
      const fill = usedRatio ?? 1;
      for (const id of CATEGORY_IDS) {
        const node = barSlices.get(id);
        const cat = payload.categories.find((c) => c.id === id);
        if (!node) continue;
        const pctWidth = cat ? sliceWidthPercent(cat.share, fill) : 0;
        node.style.width = `${pctWidth}%`;
      }
    } else if (showVisualBar && prefs.barStyle === "grid") {
      const allocation = allocateGridCells(payload.categories, usedRatio, 100);
      clear(gridTrack);
      payload.categories.forEach((category, index) => {
        const count = allocation.cells[index] ?? 0;
        for (let cell = 0; cell < count; cell += 1) {
          gridTrack.append(
            el("span", {
              className: `tally-grid__cell tally-grid__cell--${category.id}`,
              attrs: { "aria-hidden": "true" },
            }),
          );
        }
      });
      for (let cell = allocation.filled; cell < 100; cell += 1) {
        gridTrack.append(
          el("span", {
            className: "tally-grid__cell tally-grid__cell--free",
            attrs: { "aria-hidden": "true" },
          }),
        );
      }
    }

    // Context growth sparkline (reuses upstream SparklineCard)
    if (prefs.showGrowth) {
      sparkline.update(payload, locale, view.scale);
    } else {
      setHidden(sparkline.element, true);
    }

    // Category breakdown list
    setHidden(catList, !prefs.showCategories || !drawable);
    if (prefs.showCategories && drawable) {
      const catById = new Map(payload.categories.map((c) => [c.id, c]));
      for (const id of CATEGORY_IDS) {
        const nodes = catRows.get(id);
        const cat = catById.get(id);
        if (!nodes) continue;
        setText(nodes.label, categoryLabel(locale, id));
        if (!cat) {
          setHidden(nodes.row, true);
          continue;
        }
        setHidden(nodes.row, false);
        setText(nodes.tokens, formatTokens(cat.tokens));
        // On Native scale with known limit, show share of the selected window; otherwise share of prompt.
        const rowFraction =
          limit !== null && limit > 0 ? cat.tokens / limit : cat.share;
        setText(nodes.pct, formatPercent(rowFraction));
        setHidden(nodes.badge, !prefs.showBadges);
        nodes.badge.className = `tally-badge tally-badge--${cat.estimated ? "estimated" : "exact"} tally-mini__cat-badge`;
        setText(nodes.badge, t(locale, cat.estimated ? "category.estimated" : "category.exact"));
      }
    }

    // Alerts
    const alerts = payload.alerts ?? [];
    setHidden(alertsBox, !prefs.showAlerts || alerts.length === 0);
    if (prefs.showAlerts && alerts.length > 0) {
      clear(alertsBox);
      for (const alert of alerts.slice(0, 2)) {
        alertsBox.append(
          el("div", {
            className: `tally-mini__alert tally-mini__alert--${alert.severity}`,
            text: alertSummaryText(alert, locale),
          }),
        );
      }
    }

    // Cache: compact 1-line bar (superseded when full Cache/Compaction/Session card is enabled)
    const showCompactCache = prefs.showCache && !prefs.showCacheDetails;
    setHidden(cacheRow, !showCompactCache);
    if (showCompactCache) {
      setText(cacheLabel, t(locale, "cache.title"));
      const lastHit = payload.cache.lastTurnHitRate;
      const winHit = payload.cache.activeWindowHitRate;
      if (lastHit === null && winHit === null) {
        setText(cacheValues, t(locale, "cache.noData"));
      } else {
        setText(
          cacheValues,
          t(locale, "mini.cacheCompact", {
            last: lastHit === null ? DASH : formatPercent(lastHit),
            window: winHit === null ? DASH : formatPercent(winHit),
          }),
        );
      }
    }

    // Detailed Cache, Compaction & Session totals card (reuses upstream CacheFooter)
    setHidden(cacheDetails.element, !prefs.showCacheDetails);
    if (prefs.showCacheDetails) {
      cacheDetails.update(payload, locale);
    }

    // Top-5 heaviest steps card (reuses upstream topHeavySteps data & badges)
    const steps = payload.topHeavySteps.slice(0, 5);
    setHidden(heavyDetails, !prefs.showHeavySteps || steps.length === 0);
    if (prefs.showHeavySteps && steps.length > 0) {
      setText(heavySummary, t(locale, "heavy.title"));
      clear(heavyList);
      for (const step of steps) {
        heavyList.append(
          el("li", {
            className: "tally-heavy__item",
            children: [
              el("span", {
                className: `tally-badge tally-badge--kind tally-badge--${step.kind}`,
                text: stepKindLabel(locale, step.kind),
              }),
              el("span", {
                className: "tally-heavy__label",
                text: step.label,
                attrs: { title: step.label },
              }),
              el("span", {
                className: "tally-heavy__meta",
                text: `${t(locale, "heavy.step", { index: step.stepIndex })} · ${formatTokens(step.tokens)}`,
              }),
            ],
          }),
        );
      }
    }

    // Controls (chat selector + Pin chat + Refresh)
    setHidden(controlsRow, !prefs.showControls);
    if (prefs.showControls) {
      const convKey =
        `${locale}|${payload.conversation?.id ?? ""}|${view.autoFollow}|` +
        payload.conversations.map((c) => `${c.id}:${c.title}`).join("|");
      if (convKey !== lastConversationKey && document.activeElement !== convSelect) {
        lastConversationKey = convKey;
        clear(convSelect);
        convSelect.append(
          el("option", {
            text: t(locale, "controls.autoLatest"),
            attrs: { value: "" },
          }),
        );
        for (const conv of payload.conversations) {
          convSelect.append(
            el("option", {
              text: conv.title,
              attrs: { value: conv.id },
            }),
          );
        }
        convSelect.value = view.autoFollow ? "" : (payload.conversation?.id ?? "");
      }
      const currentId = payload.conversation?.id ?? null;
      const isPinned = currentId !== null && payload.settings.pinnedConversationId === currentId;
      setText(pinChatBtn, t(locale, isPinned ? "controls.unpin" : "controls.pin"));
      setPressed(pinChatBtn, isPinned);
      pinChatBtn.disabled = currentId === null;
      refreshBtn.disabled = view.busy;
      refreshBtn.title = t(locale, "controls.refresh");
      refreshBtn.setAttribute("aria-label", t(locale, "controls.refresh"));
    }
  }

  let noticeTimer: number | null = null;

  return {
    element,
    update(view: MiniViewState): void {
      lastView = view;
      renderView(view);
    },
    showNotice(text: string | null): void {
      if (noticeTimer !== null) {
        window.clearTimeout(noticeTimer);
        noticeTimer = null;
      }
      if (!text) {
        setText(noticeEl, "");
        setHidden(noticeEl, true);
        return;
      }
      setText(noticeEl, text);
      setHidden(noticeEl, false);
      noticeTimer = window.setTimeout(() => {
        noticeTimer = null;
        setText(noticeEl, "");
        setHidden(noticeEl, true);
      }, 3500);
    },
  };
}
