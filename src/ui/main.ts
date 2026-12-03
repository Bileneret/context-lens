/**
 * Context Tally view bootstrap.
 *
 * Responsibilities split cleanly:
 *
 * - host wiring: handlers are attached **before** `app.connect()`, the theme and
 *   host style variables are re-applied on every `onhostcontextchanged`, and
 *   host capabilities are read once connected so optional features stay gated;
 * - state: one payload snapshot plus small view preferences (scale, bar/grid,
 *   pause) and the idle-backoff polling state;
 * - rendering: delegated to the components in `./components`.
 *
 * Polling follows the plan: 3 s while data changes, backing off 3 → 6 → 12 → 15 s
 * on consecutive `unchanged` replies, reset on any change, conversation switch,
 * manual refresh or settings save; paused when the view is hidden or the user
 * pressed Pause; at most one request in flight.
 *
 * This module never builds HTML strings: every value goes through
 * `textContent` or a CSS class, so host-supplied text stays inert.
 */

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  SCHEMA_VERSION,
  type CategoryId,
  type ContextTallyPayload,
  type HandoffMode,
  type HandoffScope,
  type Language,
  type TallySettingsPatch,
} from "../shared/types.ts";
import { diagnosticsKindForTimelineTab } from "../shared/diagnostics.ts";
import { APP_VERSION } from "../shared/version.ts";
import { appendHostCapabilities, hostCapabilityKeys } from "./capabilities.ts";
import { createAlertStrip } from "./components/AlertStrip.ts";
import { createCacheFooter } from "./components/CacheFooter.ts";
import { createCategoryList } from "./components/CategoryList.ts";
import { createContextHeader, type ScaleMode } from "./components/ContextHeader.ts";
import { createControlsBar } from "./components/ControlsBar.ts";
import { createCorpusPanel } from "./components/CorpusPanel.ts";
import { createEfficiencyPanel } from "./components/EfficiencyPanel.ts";
import { createHandoffPanel } from "./components/HandoffPanel.ts";
import { createHygienePanel, type HygieneTab } from "./components/HygienePanel.ts";
import { createSparklineCard } from "./components/SparklineCard.ts";
import { createStackedBar, type BarView } from "./components/StackedBar.ts";
import { createTaxonomyPanel } from "./components/TaxonomyPanel.ts";
import { createTracePanel, type TracePanelTab } from "./components/TracePanel.ts";
import { createWhatIfPanel } from "./components/WhatIfPanel.ts";
import { createMiniView, type MiniView } from "./components/MiniView.ts";
import { el, setHidden, setText } from "./components/dom.ts";
import {
  computeNextMiniBounds,
  createMiniBridge,
  parseMiniLaunchParams,
  scrubTokenFromUrl,
  type MiniBounds,
  type MiniBridge,
  type MiniOnTopMode,
} from "./mini-bridge.ts";
import {
  backgroundConversationId,
  buildAiHandoffPrompt,
  buildHandoffToolArgs,
  classifyToolResult,
  formatContextSummaryText,
  formatRelativeTime,
  isInlineSurface,
  t,
} from "./i18n.ts";

/** Grace period for the host to deliver the opening `ontoolresult`. */
const BOOTSTRAP_DELAY_MS = 900;

/** Polling cadence while the conversation is growing. */
const POLL_START_MS = 3_000;
/** Slowest cadence once nothing changes. */
const POLL_MAX_MS = 15_000;

type ViewState = {
  payload: ContextTallyPayload | null;
  locale: Language;
  scale: ScaleMode;
  view: BarView;
  paused: boolean;
};

const state: ViewState = {
  payload: null,
  locale: "en",
  scale: "compaction",
  view: "bar",
  paused: false,
};

/**
 * Locale the What-If panel was last localised with.
 *
 * Its rows are rebuilt on every render, so re-labelling on every poll would
 * throw away focus and scroll position inside the open simulator; only a real
 * language switch needs to reach it.
 */
let whatIfLocale: Language = "en";
/** Locale the Corpus panel was last localised with (same focus-preserving rule). */
let corpusLocale: Language = "en";
/** Locale the Timeline panel was last localised with. */
let traceLocale: Language = "en";
/** Locale the Hygiene panel was last localised with. */
let hygieneLocale: Language = "en";
/** Locale the Taxonomy panel was last localised with. */
let taxonomyLocale: Language = "en";
/** Locale the Efficiency panel was last localised with. */
let efficiencyLocale: Language = "en";

/* -------------------------------------------------------------------------- */
/* DOM slots                                                                  */
/* -------------------------------------------------------------------------- */

function requireElement(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`Context Tally view is missing #${id}`);
  return node;
}

const tallyShell = requireElement("tally");
const connectionStatus = requireElement("connection-status");
const banner = requireElement("banner");
const footer = requireElement("footer");
const primaryColumn = requireElement("primary-column");
const secondaryColumn = requireElement("secondary-column");

/**
 * Footer contents: the timestamp/cadence line and the 1-click diagnostic dump.
 *
 * They are built once and only re-labelled, because `updateFooter()` runs on
 * every poll and replacing the button would drop focus and any click in flight.
 */
const footerText = el("span", { className: "tally-footer__text" });

function createMiniMastheadButton(): HTMLButtonElement {
  const svgNs = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(svgNs, "svg");
  icon.setAttribute("viewBox", "0 0 16 16");
  icon.setAttribute("width", "15");
  icon.setAttribute("height", "15");
  icon.setAttribute("aria-hidden", "true");
  icon.setAttribute("focusable", "false");

  const frame = document.createElementNS(svgNs, "rect");
  frame.setAttribute("x", "1.5");
  frame.setAttribute("y", "2.5");
  frame.setAttribute("width", "13");
  frame.setAttribute("height", "11");
  frame.setAttribute("rx", "2");
  frame.setAttribute("fill", "none");
  frame.setAttribute("stroke", "currentColor");
  frame.setAttribute("stroke-width", "1.4");

  const inset = document.createElementNS(svgNs, "rect");
  inset.setAttribute("x", "7.5");
  inset.setAttribute("y", "7");
  inset.setAttribute("width", "5");
  inset.setAttribute("height", "4");
  inset.setAttribute("rx", "1");
  inset.setAttribute("fill", "currentColor");

  icon.append(frame, inset);

  const button = el("button", {
    className: "tally-masthead__mini",
    attrs: {
      type: "button",
      "aria-label": t(state.locale, "controls.miniWindow"),
      title: t(state.locale, "controls.miniWindow"),
    },
  });
  button.append(icon);
  setHidden(button, true);
  button.addEventListener("click", () => {
    void openMiniWindowAction();
  });
  tallyShell.querySelector(".tally__masthead")?.append(button);
  return button;
}

const miniMastheadButton = createMiniMastheadButton();
const diagButton = el("button", {
  className: "tally-footer__diag",
  attrs: { type: "button" },
});
setHidden(diagButton, true);
diagButton.addEventListener("click", () => {
  // Explicit gesture only: the anonymized dump is never fetched in the background.
  void copyDiagnosticInfo();
});
footer.append(footerText, diagButton);

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function showBanner(text: string): void {
  setText(banner, text);
  setHidden(banner, false);
}

function hideBanner(): void {
  setText(banner, "");
  setHidden(banner, true);
}

/** Applies host theme + style variables; safe on partial contexts. */
function applyHostContext(context: unknown): void {
  // Checked before the shape guard: the inline signal comes from
  // `containerDimensions.maxHeight`, which must be read even if theming is absent.
  syncInlineSurface(context);

  if (!isRecord(context)) return;

  if (context.theme === "light" || context.theme === "dark") {
    applyDocumentTheme(context.theme);
  }

  const styles = context.styles;
  if (isRecord(styles) && isRecord(styles.variables)) {
    applyHostStyleVariables(
      styles.variables as Parameters<typeof applyHostStyleVariables>[0],
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Host capabilities and polling state                                        */
/* -------------------------------------------------------------------------- */

/** Host can proxy `tools/call` to this server (refresh, polling, settings). */
let canRefresh = false;
/** Host accepts `ui/update-model-context`; absent in the `global` surface. */
let canAttach = false;
/**
 * Host accepts `ui/message`; gates "Start new chat" and "Ask chat for AI
 * summary". Optional in the protocol, so both buttons stay hidden without it.
 */
let canSendMessage = false;

/** Conversation the user picked in the selector (disables auto-follow). */
let selectedConversationId: string | null = null;
/** Revision of the last rendered snapshot, used for the `unchanged` fast path. */
let currentRevision: string | null = null;
/** Current idle-backoff delay. */
let backoffMs = POLL_START_MS;

let pollTimer: number | null = null;
let inFlight = false;
let pendingRefresh = false;
let busy = false;
let restartRequired = false;
let miniOpening = false;
let miniOnTopMode: MiniOnTopMode = "off";
let miniAlwaysOnTopSupported = false;
let miniHideBorder = false;
let miniHideBorderSupported = false;
let miniConnected = true;
let lastMiniRequestSeq = 0;
let lastMiniPollAt = 0;
let miniStateTickCounter = 0;
let miniView: MiniView | null = null;

const MINI_TOKEN_STORAGE_KEY = "context-tally:mini-token";

function readStoredMiniToken(): string | null {
  try {
    return window.sessionStorage?.getItem(MINI_TOKEN_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

const miniParams = parseMiniLaunchParams(
  window.location.search,
  window.location.hostname,
  readStoredMiniToken(),
);
const miniSurface = miniParams.isMini;
const miniBridge: MiniBridge | null = miniSurface ? createMiniBridge(miniParams) : null;

function syncMiniView(): void {
  if (!miniSurface || miniView === null) return;
  miniView.update({
    payload: state.payload,
    locale: state.locale,
    scale: state.scale,
    autoFollow: selectedConversationId === null,
    busy,
    connected: miniConnected,
    onTopMode: miniOnTopMode,
    alwaysOnTopSupported: miniAlwaysOnTopSupported,
    hideBorder: miniHideBorder,
    hideBorderSupported: miniHideBorderSupported,
  });
}

function showNotice(text: string): void {
  if (miniSurface) {
    miniView?.showNotice(text);
    return;
  }
  controls.showNotice(text);
}

/**
 * Latched `true` once the frame is known to be the inline chat card.
 *
 * The decision is one-way for the lifetime of the iframe: a historical card in
 * the chat scrollback must stay a frozen point-in-time snapshot, so it never
 * regains background polling once the inline surface is detected.
 */
let inlineSurface = false;

/** Detects the inline surface and applies the one-way latch + shell marker. */
function syncInlineSurface(hostContext?: unknown): void {
  if (inlineSurface) return;
  if (!isInlineSurface(state.payload, hostContext)) return;

  inlineSurface = true;
  document.documentElement.dataset.surface = "inline";
  // No background polling in a chat-history card: the snapshot is frozen.
  clearPollTimer();
}

function clearPollTimer(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function schedulePoll(delayMs: number): void {
  clearPollTimer();
  // Inline cards are frozen snapshots: never schedule background refreshes.
  if (inlineSurface) return;
  if (miniSurface) return;
  if (!canRefresh || state.paused || document.visibilityState !== "visible") return;

  pollTimer = window.setTimeout(() => {
    pollTimer = null;
    void poll();
  }, Math.max(500, delayMs));
}

function updateFooter(): void {
  // The diagnostic button needs a proxying host and is pointless on the frozen
  // inline card, so it follows the same gates as the rest of the panel chrome.
  setText(diagButton, t(state.locale, "footer.copyDiag"));
  setHidden(diagButton, inlineSurface || !canRefresh);

  const payload = state.payload;
  if (payload === null) {
    setText(footerText, "");
    return;
  }

  const parts = [
    t(state.locale, "status.updated", {
      time: formatRelativeTime(payload.generatedAt, state.locale),
    }),
  ];

  // The cadence only makes sense on a live, pollable surface.
  if (!inlineSurface) {
    if (!canRefresh) {
      parts.push(t(state.locale, "status.static"));
    } else {
      parts.push(
        state.paused
          ? t(state.locale, "status.paused")
          : t(state.locale, "status.polling", {
              seconds: Math.round(backoffMs / 1000),
            }),
      );
    }
  }

  parts.push(`v${APP_VERSION}`);

  setText(footerText, parts.join(" · "));
}

/* -------------------------------------------------------------------------- */
/* Components                                                                 */
/* -------------------------------------------------------------------------- */

const header = createContextHeader({
  onScaleChange: (scale) => {
    state.scale = scale;
    render();
  },
});

const bar = createStackedBar({
  onViewChange: (view) => {
    state.view = view;
    render();
  },
});

const sparkline = createSparklineCard();

const categories = createCategoryList({
  // The list is the single source of category labels; hovering/focusing a row
  // previews its slice in the bar above and clicking pins the highlight.
  onHighlight: (id) => bar.setHighlight(id),
  // The drilldown is fetched lazily: a click pins the row, then the request
  // either fills the drawer or leaves an inline error/empty note in place.
  onInspectCategory: (id) => {
    void inspectCategory(id);
  },
  onOpenFile: (fileUri) => {
    void openLocalFile(fileUri);
  },
});
const cache = createCacheFooter({
  onInspectCache: (open) => {
    void inspectCache(open);
  },
});

const handoffPanel = createHandoffPanel({
  onClose: () => closeHandoffPanel(),
  onModeChange: (mode) => {
    handoffMode = mode;
    void requestHandoff();
  },
  onScopeChange: (scope) => {
    handoffScope = scope;
    // A member id belongs to one group extraction; never reuse it for another.
    handoffMemberId = null;
    void requestHandoff();
  },
  onMemberSelect: (memberId) => {
    // Only a group bundle has members; a conversation request ignores the id.
    handoffMemberId = handoffScope === "group" ? memberId : null;
    void requestHandoff();
  },
  onCopy: (markdown) => {
    void copyHandoff(markdown);
  },
  onCopyPath: (path) => {
    void copyTextWithNotice(path, t(state.locale, "handoff.pathCopied"));
  },
  onStartNewChat: (markdown) => {
    void startHandoffChat(markdown);
  },
  onAskAiSummary: () => {
    void askAiForSummary();
  },
});

const whatIfPanel = createWhatIfPanel({
  onClose: () => closeWhatIfPanel(),
  onCopyText: (text, notice) => {
    void copyTextWithNotice(text, notice);
  },
  onOpenFile: (fileUri) => {
    void openLocalFile(fileUri);
  },
});

const corpusPanel = createCorpusPanel({
  onClose: () => closeCorpusPanel(),
  onRefresh: (refresh) => {
    void inspectCorpus(refresh);
  },
});

/** Tabs already fetched for the open Timeline panel (lazy per tab). */
const traceLoaded: Record<TracePanelTab, boolean> = {
  timeline: false,
  autopsy: false,
};

const tracePanel = createTracePanel({
  onClose: () => closeTracePanel(),
  onRefresh: (tab) => {
    void inspectTrace(tab);
  },
  onTabChange: (tab) => {
    // A tab is fetched lazily the first time it becomes visible.
    if (!traceLoaded[tab]) void inspectTrace(tab);
  },
});

/** Tabs already fetched for the open Hygiene panel (lazy per tab). */
const hygieneLoaded: Record<HygieneTab, boolean> = {
  waste: false,
  unused: false,
  skill_tax: false,
};

const hygienePanel = createHygienePanel({
  onClose: () => closeHygienePanel(),
  onRefresh: (tab) => {
    void inspectHygiene(tab);
  },
  onTabChange: (tab) => {
    if (!hygieneLoaded[tab]) void inspectHygiene(tab);
  },
});

const taxonomyPanel = createTaxonomyPanel({
  onClose: () => closeTaxonomyPanel(),
  onRefresh: () => {
    void inspectTaxonomy();
  },
});

const efficiencyPanel = createEfficiencyPanel({
  onClose: () => closeEfficiencyPanel(),
  onRefresh: () => {
    void inspectEfficiency();
  },
});

const alertStrip = createAlertStrip({
  onAction: (action) => {
    if (miniSurface) return;
    switch (action) {
      case "handoff":
        openHandoffPanel();
        return;
      case "cache_diag":
        // The footer owns the drawer and requests its data through the callback.
        cache.openDiagnostics();
        return;
      case "inspect_messages":
        categories.openCategory("messages");
        return;
    }
  },
});

const controls = createControlsBar({
  onSelectConversation: (conversationId) => {
    selectedConversationId = conversationId;
    currentRevision = null;
    backoffMs = POLL_START_MS;
    // A handoff describes one conversation: never leave the previous one on screen.
    closeHandoffPanel();
    // Invalidate replies queued for the previous chat and reload open drawers.
    categoryReqSeq += 1;
    cacheReqSeq += 1;
    whatIfReqSeq += 1;
    // The simulation belongs to one chat: switching chats returns it to the
    // measured baseline instead of stitching numbers from two conversations.
    whatIfPanel.reset();
    traceReqSeq += 1;
    traceLoaded.timeline = false;
    traceLoaded.autopsy = false;
    drawersStale = true;
    if (openCategoryId !== null) {
      categories.setDrilldownState({ status: "loading", categoryId: openCategoryId });
    }
    if (cacheDiagOpen) {
      cache.setDiagnosticsState({ status: "loading" });
      cache.setDynamicsState({ status: "loading" });
    }
    if (whatIfPanel.isOpen()) whatIfPanel.setState({ status: "loading" });
    if (tracePanel.isOpen()) {
      const tab = tracePanel.getActiveTab();
      if (tab === "timeline") tracePanel.setTimelineState({ status: "loading" });
      else tracePanel.setAutopsyState({ status: "loading" });
      void inspectTrace(tab);
    }
    hygieneReqSeq += 1;
    hygieneLoaded.waste = false;
    hygieneLoaded.unused = false;
    hygieneLoaded.skill_tax = false;
    if (hygienePanel.isOpen()) {
      const tab = hygienePanel.getActiveTab();
      hygieneLoading(tab, { status: "loading" });
      void inspectHygiene(tab);
    }
    taxonomyReqSeq += 1;
    if (taxonomyPanel.isOpen()) {
      taxonomyPanel.setState({ status: "loading" });
      void inspectTaxonomy();
    }
    efficiencyReqSeq += 1;
    if (efficiencyPanel.isOpen()) {
      efficiencyPanel.setState({ status: "loading" });
      void inspectEfficiency();
    }
    void poll({ force: true });
  },
  onTogglePin: () => {
    togglePin();
  },
  onRefresh: () => {
    backoffMs = POLL_START_MS;
    void poll({ force: true });
  },
  onTogglePause: () => {
    togglePause();
  },
  onCopy: () => {
    void copyContextReport();
  },
  onAttach: () => {
    void attachSummary();
  },
  onSaveSettings: (patch) => {
    void saveSettings(patch);
  },
  onToggleHandoff: () => {
    if (handoffPanel.isOpen()) closeHandoffPanel();
    else openHandoffPanel();
  },
  onToggleWhatIf: () => {
    if (whatIfPanel.isOpen()) closeWhatIfPanel();
    else openWhatIfPanel();
  },
  onToggleCorpus: () => {
    if (corpusPanel.isOpen()) closeCorpusPanel();
    else openCorpusPanel();
  },
  onToggleTimeline: () => {
    if (tracePanel.isOpen()) closeTracePanel();
    else openTracePanel();
  },
  onToggleHygiene: () => {
    if (hygienePanel.isOpen()) closeHygienePanel();
    else openHygienePanel();
  },
  onToggleTaxonomy: () => {
    if (taxonomyPanel.isOpen()) closeTaxonomyPanel();
    else openTaxonomyPanel();
  },
  onToggleEfficiency: () => {
    if (efficiencyPanel.isOpen()) closeEfficiencyPanel();
    else openEfficiencyPanel();
  },
});

primaryColumn.append(
  header.element,
  alertStrip.element,
  bar.element,
  sparkline.element,
  categories.element,
  taxonomyPanel.element,
);
secondaryColumn.append(
  cache.element,
  categories.heavyElement,
  controls.element,
  handoffPanel.element,
  whatIfPanel.element,
  corpusPanel.element,
  tracePanel.element,
  hygienePanel.element,
  efficiencyPanel.element,
);

function syncMiniMastheadButton(): void {
  const show = !miniSurface && !inlineSurface && canRefresh;
  setHidden(miniMastheadButton, !show);
  miniMastheadButton.disabled = miniOpening;
  const label = t(state.locale, miniOpening ? "controls.miniOpening" : "controls.miniWindow");
  miniMastheadButton.title = label;
  miniMastheadButton.setAttribute("aria-label", label);
}

function syncControls(): void {
  syncMiniMastheadButton();
  const payload = state.payload;
  if (payload === null) return;
  controls.update(payload, state.locale, {
    paused: state.paused,
    autoFollow: selectedConversationId === null,
    canRefresh,
    canAttach,
    busy,
    restartRequired,
    handoffOpen: handoffPanel.isOpen(),
    whatIfOpen: whatIfPanel.isOpen(),
    corpusOpen: corpusPanel.isOpen(),
    timelineOpen: tracePanel.isOpen(),
    hygieneOpen: hygienePanel.isOpen(),
    taxonomyOpen: taxonomyPanel.isOpen(),
    efficiencyOpen: efficiencyPanel.isOpen(),
  });
}

function setBusy(next: boolean): void {
  if (busy === next) return;
  busy = next;
  syncControls();
}

function render(): void {
  const payload = state.payload;
  if (payload === null) return;

  header.update(payload, state.locale, { scale: state.scale });
  // The strip is fed the server's snapshot: the view never re-evaluates thresholds.
  alertStrip.update(payload.alerts, state.locale);
  bar.update(payload, state.locale, { scale: state.scale, view: state.view });
  sparkline.update(payload, state.locale, state.scale);
  categories.update(payload, state.locale);
  cache.update(payload, state.locale);
  handoffPanel.updateContext(state.locale, {
    canSendMessage,
    usedFraction: payload.usedFraction,
  });
  if (whatIfLocale !== state.locale) {
    whatIfLocale = state.locale;
    whatIfPanel.updateLocale(state.locale);
  }
  if (corpusLocale !== state.locale) {
    corpusLocale = state.locale;
    corpusPanel.updateLocale(state.locale);
  }
  if (traceLocale !== state.locale) {
    traceLocale = state.locale;
    tracePanel.updateLocale(state.locale);
  }
  if (hygieneLocale !== state.locale) {
    hygieneLocale = state.locale;
    hygienePanel.updateLocale(state.locale);
  }
  if (taxonomyLocale !== state.locale) {
    taxonomyLocale = state.locale;
    taxonomyPanel.updateLocale(state.locale);
  }
  if (efficiencyLocale !== state.locale) {
    efficiencyLocale = state.locale;
    efficiencyPanel.updateLocale(state.locale);
  }
  syncControls();
  syncMiniView();
  updateFooter();
}

/** Accepts a raw `structuredContent` value and renders it if it is a snapshot. */
function applyPayload(raw: unknown): boolean {
  const classified = classifyToolResult(raw);
  if (classified.kind !== "payload") {
    showBanner(t(state.locale, "status.noData"));
    return false;
  }

  const payload = classified.payload;
  if (payload.schemaVersion !== SCHEMA_VERSION) {
    showBanner(
      t(state.locale, "status.schemaMismatch", {
        actual: payload.schemaVersion,
        expected: SCHEMA_VERSION,
      }),
    );
    return false;
  }

  // The open drawers describe the previous snapshot; re-issue only when the
  // revision or the conversation actually moved.
  const prevRevision = state.payload?.revision ?? null;
  const prevConversationId = state.payload?.conversation?.id ?? null;
  const nextConversationId = payload.conversation?.id ?? null;
  const prevGoalsKey = JSON.stringify(state.payload?.settings?.efficiencyGoals ?? null);

  state.payload = payload;
  // The payload's own `surface` marker is the deterministic inline signal; it
  // must be current before a chat switch decides whether to reload the panel.
  syncInlineSurface();
  // The snapshot's language must be current before the chat-switch branch can
  // fire `requestHandoff()`, otherwise the request leaves with the old locale.
  state.locale = payload.settings?.language === "ru" ? "ru" : "en";
  // Keep the document language in sync for screen readers and hyphenation.
  document.documentElement.lang = state.locale;
  // A payload that lands on another chat (auto-follow, host reroute) is just as
  // much a chat switch as a picker click: the simulation must not leak across.
  if (prevConversationId !== nextConversationId) {
    whatIfPanel.reset();
    // Scope and member selection described the previous chat's group. Dropping
    // them keeps the next request from carrying the old `memberId`; an open
    // panel is reloaded against the new chat instead of keeping stale text.
    handoffReqSeq += 1;
    handoffScope = "conversation";
    handoffMemberId = null;
    handoffPanel.setBackgroundConversationId(null);
    if (handoffPanel.isOpen()) {
      void requestHandoff();
    } else {
      handoffPanel.setState({ status: "idle" });
    }
  }
  // Auto-follow stays on unless the user picked a chat explicitly; the payload
  // itself must never latch the selection.

  // Keep the header scale honest after a payload swap: a stale "native" choice
  // must not point at a window that no longer exists.
  if (
    state.scale === "native" &&
    (payload.effectiveLimitTokens === null ||
      payload.nativeWindowTokens === null ||
      payload.nativeWindowTokens <= payload.effectiveLimitTokens)
  ) {
    state.scale = "compaction";
  }

  // An inline chat card stays a single compact block: no grid toggle, and the
  // compaction scale is the only meaningful denominator there.
  if (inlineSurface) {
    state.view = "bar";
    if (payload.effectiveLimitTokens !== null) state.scale = "compaction";
  }

  hideBanner();
  // A snapshot always means the host bridge is alive: replace the transient
  // "Connecting…" line that `ontoolinput` may have set.
  setText(connectionStatus, t(state.locale, "status.connected"));
  render();

  const needsDrawerRefresh =
    drawersStale ||
    prevRevision !== payload.revision ||
    prevConversationId !== (payload.conversation?.id ?? null);
  if (!inlineSurface && canRefresh && needsDrawerRefresh) {
    drawersStale = false;
    if (openCategoryId !== null) void inspectCategory(openCategoryId);
    if (cacheDiagOpen) void inspectCache(true);
    // What-If is catalog-only (no conversation text); a changed config or chat
    // makes the open simulation stale, so it is re-fetched lazily.
    if (whatIfPanel.isOpen()) void inspectWhatIf();
  }

  // The efficiency verdict depends on the goals and the chat, not on the
  // snapshot revision alone: a settings save bumps the revision, but so does an
  // ordinary turn, and only the first two must re-fetch the open panel.
  const currentConversationId = nextConversationId;
  const goalsChanged =
    prevGoalsKey !== JSON.stringify(payload.settings?.efficiencyGoals ?? null);
  if (
    !inlineSurface &&
    canRefresh &&
    efficiencyPanel.isOpen() &&
    (goalsChanged || prevConversationId !== currentConversationId)
  ) {
    void inspectEfficiency();
  }

  return true;
}

/* -------------------------------------------------------------------------- */
/* Actions                                                                    */
/* -------------------------------------------------------------------------- */

async function poll(options: { force?: boolean } = {}): Promise<void> {
  if (inFlight) {
    if (options.force) pendingRefresh = true;
    return;
  }
  if (!canRefresh) return;
  if (!options.force && (state.paused || (!miniSurface && document.visibilityState !== "visible"))) {
    return;
  }

  lastMiniPollAt = Date.now();
  inFlight = true;
  setBusy(true);

  try {
    const args: Record<string, unknown> = {};
    if (selectedConversationId !== null) args.conversationId = selectedConversationId;
    // Background polls may take the fast path; a manual refresh must always
    // produce a full snapshot.
    if (!options.force && currentRevision !== null) args.lastRevision = currentRevision;

    const result = await invokeServerTool({
      name: "refresh_context_usage",
      arguments: args,
    });

    if (result.isError) {
      if (options.force) {
        showNotice(t(state.locale, "status.error"));
      } else {
        // A failing background poll backs off instead of hammering the host.
        backoffMs = Math.min(Math.max(POLL_START_MS, backoffMs * 2), POLL_MAX_MS);
        updateFooter();
      }
    } else {
      const classified = classifyToolResult(result.structuredContent);
      if (classified.kind === "unchanged") {
        currentRevision = classified.payload.revision;
        // Nothing changed: skip the DOM entirely and slow the next poll down.
        backoffMs = Math.min(Math.max(POLL_START_MS, backoffMs * 2), POLL_MAX_MS);
        if (miniSurface) {
          miniConnected = true;
          setText(connectionStatus, t(state.locale, "status.connected"));
          syncMiniView();
        }
        updateFooter();
      } else if (applyPayload(result.structuredContent)) {
        miniConnected = true;
        currentRevision = state.payload?.revision ?? currentRevision;
        backoffMs = POLL_START_MS;
        syncMiniView();
      }
    }
  } catch {
    if (miniSurface) {
      miniConnected = false;
      setText(connectionStatus, t(state.locale, "status.disconnected"));
      syncMiniView();
    }
    if (options.force) {
      showNotice(t(state.locale, "status.waiting"));
    } else {
      // Transport failure: same backoff as a reported error.
      backoffMs = Math.min(Math.max(POLL_START_MS, backoffMs * 2), POLL_MAX_MS);
      updateFooter();
    }
  } finally {
    inFlight = false;
    setBusy(false);

    if (pendingRefresh) {
      pendingRefresh = false;
      void poll({ force: true });
    } else {
      schedulePoll(backoffMs);
    }
  }
}

function togglePause(): void {
  state.paused = !state.paused;

  if (state.paused) {
    clearPollTimer();
  } else {
    backoffMs = POLL_START_MS;
    void poll();
  }

  syncControls();
  syncMiniView();
  updateFooter();
}

function togglePin(): void {
  const payload = state.payload;
  const currentId = payload?.conversation?.id ?? null;
  if (payload === null || currentId === null) return;

  const isPinned = payload.settings.pinnedConversationId === currentId;
  // Dropping the pin resumes auto-follow right away: without clearing the
  // manual selection the poll would keep asking for the old chat.
  if (isPinned) selectedConversationId = null;
  void saveSettings({ pinnedConversationId: isPinned ? null : currentId });
}

async function saveSettings(patch: TallySettingsPatch): Promise<void> {
  if (!canRefresh) {
    showNotice(t(state.locale, "status.disconnected"));
    return;
  }

  try {
    const args: Record<string, unknown> = { ...patch };
    if (selectedConversationId !== null) args.conversationId = selectedConversationId;

    const result = await invokeServerTool({
      name: "save_view_settings",
      arguments: args,
    });

    if (result.isError) {
      showNotice(t(state.locale, "status.error"));
      return;
    }

    const classified = classifyToolResult(result.structuredContent);
    if (classified.kind !== "payload") {
      showBanner(t(state.locale, "status.noData"));
      return;
    }

    // F-31: surface changes only take effect after a server restart.
    restartRequired = classified.payload.restartRequired === true;

    if (applyPayload(classified.payload)) {
      currentRevision = state.payload?.revision ?? null;
      backoffMs = POLL_START_MS;
      showNotice(t(state.locale, "controls.saved"));
      schedulePoll(backoffMs);
    }
  } catch {
    showNotice(t(state.locale, "status.error"));
  }
}

/** Clipboard with a `textarea` fallback for sandboxed iframes. */
async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Sandboxed frames reject the async Clipboard API; try the legacy path.
  }

  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "-1000px";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();

  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  }
  area.remove();
  return copied;
}

async function copyContextReport(): Promise<void> {
  const payload = state.payload;
  if (payload === null) return;

  const text = formatContextSummaryText(payload, state.locale);
  if (await writeClipboard(text)) {
    controls.showFallbackText(null);
    showNotice(t(state.locale, "controls.copyDone"));
    return;
  }

  // Everything was blocked: leave the report selected for a manual copy.
  showNotice(t(state.locale, "controls.copyFailed"));
  controls.showFallbackText(text);
}

async function attachSummary(): Promise<void> {
  const payload = state.payload;
  if (payload === null) return;

  // Strict capability gate: `global` has no `updateModelContext`, and the
  // summary is only ever attached after an explicit user click.
  if (!canAttach) return;

  const text = formatContextSummaryText(payload, state.locale);
  try {
    await app.updateModelContext({ content: [{ type: "text", text }] });
    showNotice(t(state.locale, "controls.attached"));
  } catch {
    showNotice(t(state.locale, "controls.attachFailed"));
  }
}

/* -------------------------------------------------------------------------- */
/* Lazy diagnostics                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Which diagnostics the user currently has open. Both are lazy: closing a
 * drawer resets the seq so any reply already in flight is discarded.
 */
let openCategoryId: CategoryId | null = null;
let categoryReqSeq = 0;
let cacheDiagOpen = false;
let cacheReqSeq = 0;
/** Forces open drawers to reload on the next snapshot even if the revision stayed equal. */
let drawersStale = false;

/** Chat the diagnostics belong to: the manual pick wins over the snapshot. */
function activeDiagnosticsConversationId(): string | null {
  return selectedConversationId ?? state.payload?.conversation?.id ?? null;
}

/**
 * `true` when a diagnostics reply still describes the chat the drawer shows.
 * An absent id means an older server that never echoed one, so it is accepted.
 */
function matchesActiveConversation(payloadConvId: string | null | undefined): boolean {
  if (payloadConvId === undefined) return true;
  const expected = activeDiagnosticsConversationId();
  return expected === null || payloadConvId === expected;
}

async function inspectCategory(categoryId: CategoryId | null): Promise<void> {
  if (miniSurface) return;
  openCategoryId = categoryId;
  categoryReqSeq += 1;
  const seq = categoryReqSeq;

  // The inline card is a frozen, read-only snapshot: never call the server.
  if (categoryId === null || inlineSurface || !canRefresh) {
    categories.setDrilldownState({ status: "idle" });
    return;
  }

  categories.setDrilldownState({ status: "loading", categoryId });
  const convId = activeDiagnosticsConversationId();

  try {
    const result = await invokeServerTool({
      name: "get_context_diagnostics",
      arguments: {
        kind: "category",
        categoryId,
        ...(convId !== null ? { conversationId: convId } : {}),
      },
    });

    // A newer click or a closed drawer wins over this reply.
    if (seq !== categoryReqSeq || openCategoryId !== categoryId) return;

    const classified = classifyToolResult(result.structuredContent);
    if (result.isError || classified.kind !== "category") {
      categories.setDrilldownState({ status: "error", categoryId });
      return;
    }
    // A reply built for the previous chat must not overwrite the new drawer.
    if (!matchesActiveConversation(classified.payload.conversationId)) return;

    categories.setDrilldownState({
      status: "loaded",
      categoryId,
      payload: classified.payload,
    });
  } catch {
    if (seq === categoryReqSeq && openCategoryId === categoryId) {
      categories.setDrilldownState({ status: "error", categoryId });
    }
  }
}

async function inspectCache(open: boolean): Promise<void> {
  if (miniSurface) return;
  cacheDiagOpen = open;
  cacheReqSeq += 1;
  const seq = cacheReqSeq;

  if (!open || inlineSurface || !canRefresh) {
    cache.setDiagnosticsState({ status: "idle" });
    cache.setDynamicsState({ status: "idle" });
    return;
  }

  cache.setDiagnosticsState({ status: "loading" });
  cache.setDynamicsState({ status: "loading" });
  const convId = activeDiagnosticsConversationId();
  const baseArgs = convId !== null ? { conversationId: convId } : {};

  try {
    // Drops and the per-step timeline are independent reads of the same
    // window: one round-trip each, in parallel.
    const [dropsResult, dynamicsResult] = await Promise.all([
      invokeServerTool({
        name: "get_context_diagnostics",
        arguments: { kind: "cache", ...baseArgs },
      }),
      invokeServerTool({
        name: "get_context_diagnostics",
        arguments: { kind: "cache_dynamics", ...baseArgs },
      }),
    ]);

    if (seq !== cacheReqSeq || !cacheDiagOpen) return;

    const classified = classifyToolResult(dropsResult.structuredContent);
    if (dropsResult.isError || classified.kind !== "cache") {
      cache.setDiagnosticsState({ status: "error" });
    } else if (matchesActiveConversation(classified.payload.conversationId)) {
      cache.setDiagnosticsState({ status: "loaded", payload: classified.payload });
    }

    const dynamics = classifyToolResult(dynamicsResult.structuredContent);
    if (dynamicsResult.isError || dynamics.kind !== "cache_dynamics") {
      cache.setDynamicsState({ status: "error" });
    } else if (matchesActiveConversation(dynamics.payload.conversationId)) {
      cache.setDynamicsState({ status: "loaded", payload: dynamics.payload });
    }
  } catch {
    if (seq === cacheReqSeq && cacheDiagOpen) {
      cache.setDiagnosticsState({ status: "error" });
      cache.setDynamicsState({ status: "error" });
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Handoff ("fake compact")                                                   */
/* -------------------------------------------------------------------------- */

/** Extraction mode the next `build_handoff_summary` call asks for. */
let handoffMode: HandoffMode = "standard";
/** One conversation (default) or the active root plus its direct children. */
let handoffScope: HandoffScope = "conversation";
/** Optional single-member extraction; only meaningful while `scope:"group"`. */
let handoffMemberId: string | null = null;
/** Bumped per request so a reply for an older mode or chat is discarded. */
let handoffReqSeq = 0;

/** Scrolls a panel into view when the host allows it; never fatal. */
function scrollIntoViewSafe(node: HTMLElement): void {
  if (typeof node.scrollIntoView !== "function") return;
  node.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

/**
 * Opens the panel and asks for a fresh summary.
 *
 * This is the only entry point that calls `build_handoff_summary`, so the
 * redacted extract is strictly on demand: it never runs in the background poll
 * and never runs while the inline card is a frozen snapshot.
 */
function openHandoffPanel(): void {
  if (inlineSurface) return;
  handoffPanel.setOpen(true);
  syncControls();
  void requestHandoff();
  scrollIntoViewSafe(handoffPanel.element);
}

function closeHandoffPanel(): void {
  // Invalidate a reply in flight: it belongs to a panel that is now closed.
  handoffReqSeq += 1;
  handoffPanel.setOpen(false);
  handoffPanel.setState({ status: "idle" });
  // Scope and member selection belong to one panel session; the next open
  // starts from the single-conversation default.
  handoffScope = "conversation";
  handoffMemberId = null;
  // The background chat id describes one handoff; never carry it into the next
  // conversation the panel is opened from.
  handoffPanel.setBackgroundConversationId(null);
  syncControls();
}

async function requestHandoff(): Promise<void> {
  handoffReqSeq += 1;
  const seq = handoffReqSeq;
  // A background chat id describes the handoff that produced it; a fresh
  // request must not keep the previous one on screen.
  handoffPanel.setBackgroundConversationId(null);

  if (inlineSurface || !canRefresh) {
    handoffPanel.setState({ status: "error", mode: handoffMode, scope: handoffScope });
    return;
  }

  const mode = handoffMode;
  const scope = handoffScope;
  handoffPanel.setState({ status: "loading", mode, scope, memberId: handoffMemberId });

  const convId = activeDiagnosticsConversationId();

  try {
    const result = await invokeServerTool({
      name: "build_handoff_summary",
      arguments: buildHandoffToolArgs({
        mode,
        locale: state.locale,
        scope,
        conversationId: convId,
        memberId: handoffMemberId,
      }),
    });

    // A newer mode switch, a chat switch or a closed panel wins over this reply.
    if (seq !== handoffReqSeq) return;

    const classified = classifyToolResult(result.structuredContent);
    if (
      result.isError ||
      (classified.kind !== "handoff" && classified.kind !== "handoff_bundle")
    ) {
      handoffPanel.setState({ status: "error", mode, scope, memberId: handoffMemberId });
      return;
    }
    if (!matchesActiveConversation(classified.payload.conversationId)) return;

    handoffPanel.setState({
      status: "ready",
      payload: classified.payload,
      memberId: handoffMemberId,
    });
  } catch {
    if (seq === handoffReqSeq) {
      handoffPanel.setState({ status: "error", mode, scope, memberId: handoffMemberId });
    }
  }
}

async function copyHandoff(markdown: string): Promise<void> {
  if (await writeClipboard(markdown)) {
    controls.showFallbackText(null);
    showNotice(t(state.locale, "handoff.copied"));
    return;
  }

  // Everything was blocked: leave the text selected for a manual copy.
  showNotice(t(state.locale, "handoff.copyFailed"));
  controls.showFallbackText(markdown);
}

/* -------------------------------------------------------------------------- */
/* Host chat bridge                                                           */
/* -------------------------------------------------------------------------- */

/**
 * `app.sendMessage` is typed to the plain `ui/message` params, but Antigravity
 * reads an extra `_meta` entry to decide whether the text opens a new chat. One
 * narrow helper keeps that cast in a single place.
 */
type ChatSendParams = {
  role: "user";
  content: Array<{ type: "text"; text: string }>;
  _meta?: Record<string, unknown>;
};

type ChatSendResult = {
  isError?: boolean;
  /** F-7 contract: the host may report the background chat id here. */
  conversationId?: string;
  _meta?: unknown;
};

function sendChatMessage(params: ChatSendParams): Promise<ChatSendResult> {
  const send = app.sendMessage.bind(app) as unknown as (
    input: ChatSendParams,
  ) => Promise<ChatSendResult>;
  return send(params);
}

async function startHandoffChat(markdown: string): Promise<void> {
  // Strict capability gate: the `global` surface cannot post messages.
  if (!canSendMessage) return;

  // Until the host confirms the new chat, the previous handoff's id is stale;
  // this also covers the error and clipboard-fallback paths below.
  handoffPanel.setBackgroundConversationId(null);

  try {
    const result = await sendChatMessage({
      role: "user",
      content: [{ type: "text", text: markdown }],
      _meta: { "com.google.antigravity/message": { target: "new" } },
    });
    if (result.isError !== true) {
      // The host may report the background chat id at the top level or inside
      // the passthrough `_meta`; keep it in the panel's persistent status (the
      // toast lasts 4 s).
      handoffPanel.setBackgroundConversationId(backgroundConversationId(result));
      // Neutral wording only: a background chat is not the foreground one.
      showNotice(t(state.locale, "handoff.newChatSent"));
      return;
    }
  } catch {
    // An unsupported host is not a user-facing failure: fall back to copying.
  }

  if (await writeClipboard(markdown)) {
    showNotice(t(state.locale, "handoff.newChatFallback"));
    return;
  }

  showNotice(t(state.locale, "handoff.copyFailed"));
  controls.showFallbackText(markdown);
}

async function askAiForSummary(): Promise<void> {
  if (!canSendMessage) return;

  const payload = state.payload;

  // Optional: window stats let the model judge how much room is left, but a
  // host without `updateModelContext` must still receive the request.
  if (canAttach && payload !== null) {
    try {
      await app.updateModelContext({
        content: [
          { type: "text", text: formatContextSummaryText(payload, state.locale) },
        ],
      });
    } catch {
      // The prompt alone still carries the instruction.
    }
  }

  try {
    const result = await sendChatMessage({
      role: "user",
      content: [{ type: "text", text: buildAiHandoffPrompt(payload, state.locale) }],
    });
    showNotice(
      t(
        state.locale,
        result.isError === true ? "handoff.aiSummaryFailed" : "handoff.aiSummarySent",
      ),
    );
  } catch {
    showNotice(t(state.locale, "handoff.aiSummaryFailed"));
  }
}

/* -------------------------------------------------------------------------- */
/* What-If catalog                                                            */
/* -------------------------------------------------------------------------- */

let whatIfReqSeq = 0;

function openWhatIfPanel(): void {
  if (inlineSurface) return;
  whatIfPanel.setOpen(true);
  syncControls();
  void inspectWhatIf();
  scrollIntoViewSafe(whatIfPanel.element);
}

function closeWhatIfPanel(): void {
  whatIfReqSeq += 1;
  whatIfPanel.setOpen(false);
  whatIfPanel.setState({ status: "idle" });
  syncControls();
}

async function inspectWhatIf(): Promise<void> {
  whatIfReqSeq += 1;
  const seq = whatIfReqSeq;

  if (inlineSurface || !canRefresh) {
    whatIfPanel.setState({ status: "error" });
    return;
  }

  whatIfPanel.setState({ status: "loading" });
  const convId = activeDiagnosticsConversationId();

  try {
    const result = await invokeServerTool({
      name: "get_context_diagnostics",
      arguments: {
        kind: "what_if",
        ...(convId !== null ? { conversationId: convId } : {}),
      },
    });

    if (seq !== whatIfReqSeq || !whatIfPanel.isOpen()) return;

    const classified = classifyToolResult(result.structuredContent);
    if (result.isError || classified.kind !== "what_if") {
      whatIfPanel.setState({ status: "error" });
      return;
    }
    if (!matchesActiveConversation(classified.payload.conversationId)) return;

    whatIfPanel.setState({ status: "ready", catalog: classified.payload });
  } catch {
    if (seq === whatIfReqSeq) whatIfPanel.setState({ status: "error" });
  }
}

async function copyTextWithNotice(text: string, notice: string): Promise<void> {
  if (await writeClipboard(text)) {
    controls.showFallbackText(null);
    showNotice(notice);
    return;
  }

  showNotice(t(state.locale, "controls.copyFailed"));
  controls.showFallbackText(text);
}

/* -------------------------------------------------------------------------- */
/* Corpus overview                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Corpus is global (not per conversation), so it has no conversation id and is
 * never reloaded by a chat switch. It is the only caller of `get_corpus_overview`
 * and therefore the only trigger of the index write (S4).
 */
let corpusReqSeq = 0;

function openCorpusPanel(): void {
  if (inlineSurface) return;
  corpusPanel.setOpen(true);
  syncControls();
  void inspectCorpus(false);
  scrollIntoViewSafe(corpusPanel.element);
}

function closeCorpusPanel(): void {
  corpusReqSeq += 1;
  corpusPanel.setOpen(false);
  syncControls();
}

async function inspectCorpus(refresh: boolean): Promise<void> {
  corpusReqSeq += 1;
  const seq = corpusReqSeq;

  if (inlineSurface || !canRefresh) {
    corpusPanel.setState({ status: "error" });
    return;
  }

  corpusPanel.setState({ status: "loading" });

  try {
    const result = await invokeServerTool({
      name: "get_corpus_overview",
      arguments: refresh ? { refresh: true } : {},
    });

    if (seq !== corpusReqSeq || !corpusPanel.isOpen()) return;

    const classified = classifyToolResult(result.structuredContent);
    if (result.isError || classified.kind !== "corpus") {
      corpusPanel.setState({ status: "error" });
      return;
    }

    corpusPanel.setState({ status: "ready", payload: classified.payload });
  } catch {
    if (seq === corpusReqSeq) corpusPanel.setState({ status: "error" });
  }
}

/* -------------------------------------------------------------------------- */
/* Timeline: trace + compaction autopsy                                       */
/* -------------------------------------------------------------------------- */

let traceReqSeq = 0;

function openTracePanel(): void {
  if (inlineSurface) return;
  traceLoaded.timeline = false;
  traceLoaded.autopsy = false;
  tracePanel.setOpen(true);
  syncControls();
  void inspectTrace("timeline");
  scrollIntoViewSafe(tracePanel.element);
}

function closeTracePanel(): void {
  traceReqSeq += 1;
  traceLoaded.timeline = false;
  traceLoaded.autopsy = false;
  tracePanel.setOpen(false);
  syncControls();
}

async function inspectTrace(tab: TracePanelTab): Promise<void> {
  traceReqSeq += 1;
  const seq = traceReqSeq;

  if (inlineSurface || !canRefresh) {
    if (tab === "timeline") tracePanel.setTimelineState({ status: "error" });
    else tracePanel.setAutopsyState({ status: "error" });
    return;
  }

  if (tab === "timeline") tracePanel.setTimelineState({ status: "loading" });
  else tracePanel.setAutopsyState({ status: "loading" });

  const convId = activeDiagnosticsConversationId();

  try {
    const result = await invokeServerTool({
      name: "get_context_diagnostics",
      arguments: {
        // The panel tab is "timeline"; the payload kind is "trace".
        kind: diagnosticsKindForTimelineTab(tab),
        ...(convId !== null ? { conversationId: convId } : {}),
      },
    });

    if (seq !== traceReqSeq || !tracePanel.isOpen()) return;

    const classified = classifyToolResult(result.structuredContent);
    const failed = result.isError;

    if (tab === "timeline") {
      if (failed || classified.kind !== "trace") {
        tracePanel.setTimelineState({ status: "error" });
        return;
      }
      if (!matchesActiveConversation(classified.payload.conversationId)) return;
      traceLoaded.timeline = true;
      tracePanel.setTimelineState({ status: "ready", payload: classified.payload });
      return;
    }

    if (failed || classified.kind !== "autopsy") {
      tracePanel.setAutopsyState({ status: "error" });
      return;
    }
    if (!matchesActiveConversation(classified.payload.conversationId)) return;
    traceLoaded.autopsy = true;
    tracePanel.setAutopsyState({ status: "ready", payload: classified.payload });
  } catch {
    if (seq !== traceReqSeq) return;
    if (tab === "timeline") tracePanel.setTimelineState({ status: "error" });
    else tracePanel.setAutopsyState({ status: "error" });
  }
}

/* -------------------------------------------------------------------------- */
/* Hygiene: waste + unused + skill tax                                        */
/* -------------------------------------------------------------------------- */

let hygieneReqSeq = 0;

function openHygienePanel(): void {
  if (inlineSurface) return;
  hygieneLoaded.waste = false;
  hygieneLoaded.unused = false;
  hygieneLoaded.skill_tax = false;
  hygienePanel.setOpen(true);
  syncControls();
  void inspectHygiene("waste");
  scrollIntoViewSafe(hygienePanel.element);
}

function closeHygienePanel(): void {
  hygieneReqSeq += 1;
  hygieneLoaded.waste = false;
  hygieneLoaded.unused = false;
  hygieneLoaded.skill_tax = false;
  hygienePanel.setOpen(false);
  syncControls();
}

function hygieneLoading(tab: HygieneTab, state: { status: "loading" } | { status: "error" }): void {
  switch (tab) {
    case "waste":
      hygienePanel.setWasteState(state);
      return;
    case "unused":
      hygienePanel.setUnusedState(state);
      return;
    case "skill_tax":
      hygienePanel.setSkillTaxState(state);
      return;
  }
}

async function inspectHygiene(tab: HygieneTab): Promise<void> {
  hygieneReqSeq += 1;
  const seq = hygieneReqSeq;

  if (inlineSurface || !canRefresh) {
    hygieneLoading(tab, { status: "error" });
    return;
  }

  hygieneLoading(tab, { status: "loading" });
  const convId = activeDiagnosticsConversationId();

  try {
    const result = await invokeServerTool({
      name: "get_context_diagnostics",
      arguments: {
        kind: tab,
        ...(convId !== null ? { conversationId: convId } : {}),
      },
    });

    if (seq !== hygieneReqSeq || !hygienePanel.isOpen()) return;

    const classified = classifyToolResult(result.structuredContent);
    const matchesTab =
      (tab === "waste" && classified.kind === "waste") ||
      (tab === "unused" && classified.kind === "unused") ||
      (tab === "skill_tax" && classified.kind === "skill_tax");
    if (result.isError || !matchesTab) {
      hygieneLoading(tab, { status: "error" });
      return;
    }

    if (classified.kind === "waste") {
      if (!matchesActiveConversation(classified.payload.conversationId)) return;
      hygieneLoaded[tab] = true;
      hygienePanel.setWasteState({ status: "ready", payload: classified.payload });
      return;
    }
    if (classified.kind === "unused") {
      if (!matchesActiveConversation(classified.payload.conversationId)) return;
      hygieneLoaded[tab] = true;
      hygienePanel.setUnusedState({ status: "ready", payload: classified.payload });
      return;
    }
    if (classified.kind === "skill_tax") {
      // Skill tax is config-scoped: it carries no conversation id to compare.
      hygieneLoaded[tab] = true;
      hygienePanel.setSkillTaxState({ status: "ready", payload: classified.payload });
      return;
    }
  } catch {
    if (seq !== hygieneReqSeq) return;
    hygieneLoading(tab, { status: "error" });
  }
}

/* -------------------------------------------------------------------------- */
/* Taxonomy (8 groups on request)                                             */
/* -------------------------------------------------------------------------- */

let taxonomyReqSeq = 0;

function openTaxonomyPanel(): void {
  if (inlineSurface) return;
  taxonomyPanel.setOpen(true);
  syncControls();
  void inspectTaxonomy();
  scrollIntoViewSafe(taxonomyPanel.element);
}

function closeTaxonomyPanel(): void {
  taxonomyReqSeq += 1;
  taxonomyPanel.setOpen(false);
  syncControls();
}

async function inspectTaxonomy(): Promise<void> {
  taxonomyReqSeq += 1;
  const seq = taxonomyReqSeq;

  if (inlineSurface || !canRefresh) {
    taxonomyPanel.setState({ status: "error" });
    return;
  }

  taxonomyPanel.setState({ status: "loading" });
  const convId = activeDiagnosticsConversationId();

  try {
    const result = await invokeServerTool({
      name: "get_context_diagnostics",
      arguments: {
        kind: "taxonomy",
        ...(convId !== null ? { conversationId: convId } : {}),
      },
    });

    if (seq !== taxonomyReqSeq || !taxonomyPanel.isOpen()) return;

    const classified = classifyToolResult(result.structuredContent);
    if (result.isError || classified.kind !== "taxonomy") {
      taxonomyPanel.setState({ status: "error" });
      return;
    }

    taxonomyPanel.setState({ status: "ready", payload: classified.payload });
  } catch {
    if (seq === taxonomyReqSeq) taxonomyPanel.setState({ status: "error" });
  }
}

/* -------------------------------------------------------------------------- */
/* Efficiency advisor (three metrics on request)                              */
/* -------------------------------------------------------------------------- */

let efficiencyReqSeq = 0;

function openEfficiencyPanel(): void {
  if (inlineSurface) return;
  efficiencyPanel.setOpen(true);
  syncControls();
  void inspectEfficiency();
  scrollIntoViewSafe(efficiencyPanel.element);
}

function closeEfficiencyPanel(): void {
  efficiencyReqSeq += 1;
  efficiencyPanel.setOpen(false);
  syncControls();
}

async function inspectEfficiency(): Promise<void> {
  efficiencyReqSeq += 1;
  const seq = efficiencyReqSeq;

  if (inlineSurface || !canRefresh) {
    efficiencyPanel.setState({ status: "error" });
    return;
  }

  efficiencyPanel.setState({ status: "loading" });
  const convId = activeDiagnosticsConversationId();

  try {
    const result = await invokeServerTool({
      name: "get_context_diagnostics",
      arguments: {
        kind: "efficiency",
        ...(convId !== null ? { conversationId: convId } : {}),
      },
    });

    if (seq !== efficiencyReqSeq || !efficiencyPanel.isOpen()) return;

    const classified = classifyToolResult(result.structuredContent);
    if (result.isError || classified.kind !== "efficiency") {
      efficiencyPanel.setState({ status: "error" });
      return;
    }

    // A reply for a chat the user already left must not replace the panel.
    if (!matchesActiveConversation(classified.payload.conversationId)) return;

    efficiencyPanel.setState({ status: "ready", payload: classified.payload });
  } catch {
    if (seq === efficiencyReqSeq) efficiencyPanel.setState({ status: "error" });
  }
}

/* -------------------------------------------------------------------------- */
/* Anonymized diagnostic dump                                                 */
/* -------------------------------------------------------------------------- */

async function copyDiagnosticInfo(): Promise<void> {
  if (inlineSurface || !canRefresh) return;

  const convId = activeDiagnosticsConversationId();

  try {
    const result = await invokeServerTool({
      name: "get_context_diagnostics",
      arguments: {
        kind: "env",
        ...(convId !== null ? { conversationId: convId } : {}),
      },
    });

    const classified = classifyToolResult(result.structuredContent);
    if (result.isError || classified.kind !== "env") {
      showNotice(t(state.locale, "footer.diagFailed"));
      return;
    }

    // `text` is preformatted and anonymized on the server: append the client
    // capability names (never values) and copy the result verbatim.
    const capabilities = hostCapabilityKeys(app.getHostCapabilities());
    const text = appendHostCapabilities(classified.payload.text, capabilities);
    if (await writeClipboard(text)) {
      controls.showFallbackText(null);
      showNotice(t(state.locale, "footer.diagCopied"));
      return;
    }

    showNotice(t(state.locale, "footer.diagFailed"));
    controls.showFallbackText(text);
  } catch {
    showNotice(t(state.locale, "footer.diagFailed"));
  }
}

/* -------------------------------------------------------------------------- */
/* Opening local files                                                        */
/* -------------------------------------------------------------------------- */

/** Turns a `file://` URI into a readable local path (best effort). */
function fileUriToDisplayPath(uri: string): string {
  let decoded = uri;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    decoded = uri;
  }

  // `file://` and `file:///` both leave the rest of the path intact.
  let path = decoded.replace(/^file:\/\//i, "");

  // `file:///C:/...` becomes `/C:/...`: drop the slash in front of the drive.
  if (/^\/[a-zA-Z]:[\\/]/.test(path)) path = path.slice(1);

  // A drive-letter path is Windows: normalise the separators.
  if (/^[a-zA-Z]:[\\/]/.test(path)) path = path.replace(/\//g, "\\");

  return path;
}

type HostRequest = (request: {
  method: string;
  params?: Record<string, unknown>;
}) => Promise<unknown>;

/**
 * Sends a host request that is not part of `AppRequest`.
 *
 * `app.request` is typed down to the app protocol, so a custom
 * `com.google.antigravity/...` method needs a narrow cast. `ResultSchema` is
 * loose (passthrough), which keeps fields like `isError` visible in the reply.
 */
async function requestHost(request: Parameters<HostRequest>[0]): Promise<unknown> {
  const send = app.request.bind(app) as unknown as (
    req: Parameters<HostRequest>[0],
    schema: typeof ResultSchema,
  ) => Promise<unknown>;
  return send(request, ResultSchema);
}

/** Asks the host to reveal a file; falls back to copying its path. */
async function openLocalFile(fileUri: string): Promise<void> {
  const displayPath = fileUriToDisplayPath(fileUri);

  try {
    const response = await requestHost({
      method: "com.google.antigravity/toggle-aux-pane",
      params: { tabType: "fileView", uri: fileUri },
    });
    // Anything but an explicit failure means the host handled the request.
    if (!isRecord(response) || response.isError !== true) return;
  } catch {
    // Fall through to the clipboard fallback.
  }

  if (await writeClipboard(displayPath)) {
    showNotice(t(state.locale, "drilldown.pathCopied"));
    return;
  }

  showNotice(t(state.locale, "controls.copyFailed"));
  controls.showFallbackText(displayPath);
}

/* -------------------------------------------------------------------------- */
/* Host wiring                                                                */
/* -------------------------------------------------------------------------- */

const app = new App({ name: "context-tally", version: APP_VERSION }, {});

async function invokeServerTool(req: {
  name: string;
  arguments?: Record<string, unknown>;
}): Promise<{ isError?: boolean; structuredContent?: unknown }> {
  if (miniBridge !== null) {
    return miniBridge.callServerTool(req);
  }
  return app.callServerTool(req);
}

async function openMiniWindowAction(): Promise<void> {
  if (miniSurface || inlineSurface || !canRefresh || miniOpening) return;
  miniOpening = true;
  syncControls();
  try {
    const theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    const args: Record<string, unknown> = { theme };
    if (selectedConversationId !== null) args.conversationId = selectedConversationId;
    const result = await app.callServerTool({
      name: "open_mini_window",
      arguments: args,
    });
    if (result.isError) {
      showNotice(t(state.locale, "controls.miniFailed"));
    }
  } catch {
    showNotice(t(state.locale, "controls.miniFailed"));
  } finally {
    miniOpening = false;
    syncControls();
  }
}

/**
 * Set as soon as any tool result arrives, so the post-`connect()` bootstrap can
 * never overwrite a snapshot the host already delivered.
 */
let hasReceivedResult = false;

// Handlers must be attached before `connect()` so early notifications are kept.
app.ontoolinput = () => {
  // Only the opening call is worth a "connecting" state; self-initiated polls
  // may also surface here and must not flicker the status line.
  if (!hasReceivedResult) {
    setText(connectionStatus, t(state.locale, "status.connecting"));
  }
};

app.ontoolresult = (result) => {
  hasReceivedResult = true;
  if (result.isError) {
    showBanner(t(state.locale, "status.error"));
    return;
  }

  const classified = classifyToolResult(result.structuredContent);
  switch (classified.kind) {
    case "unchanged":
      currentRevision = classified.payload.revision;
      // Nothing changed: skip the DOM and slow the next poll down.
      backoffMs = Math.min(Math.max(POLL_START_MS, backoffMs * 2), POLL_MAX_MS);
      hideBanner();
      setText(connectionStatus, t(state.locale, "status.connected"));
      updateFooter();
      schedulePoll(backoffMs);
      return;
    case "category":
    case "cache":
    case "what_if":
    case "env":
    case "handoff":
    case "handoff_bundle":
    case "corpus":
    case "trace":
    case "autopsy":
    case "cache_dynamics":
    case "waste":
    case "unused":
    case "skill_tax":
    case "taxonomy":
    case "efficiency":
      // Fetched by their own callServerTool flows: never render them here.
      return;
    case "payload":
      if (applyPayload(classified.payload)) {
        currentRevision = state.payload?.revision ?? null;
        // The opening result is not a poll: restart the cadence at 3 s.
        backoffMs = POLL_START_MS;
        schedulePoll(backoffMs);
      }
      return;
    case "unknown":
      showBanner(t(state.locale, "status.noData"));
      return;
  }
};

app.ontoolcancelled = () => {
  setText(connectionStatus, t(state.locale, "status.connected"));
};

app.onhostcontextchanged = (context) => {
  applyHostContext(context);
};

document.addEventListener("visibilitychange", () => {
  if (miniSurface) {
    if (document.visibilityState === "visible") {
      backoffMs = POLL_START_MS;
      void poll();
    }
    return;
  }
  if (document.visibilityState === "visible") {
    // Returning to the tab must not refresh a frozen inline snapshot.
    if (inlineSurface) return;
    backoffMs = POLL_START_MS;
    void poll();
  } else {
    clearPollTimer();
  }
});

/**
 * Reuses the bundled upstream SVG brand mark (`svg.tally__mark`) as the mini
 * window's favicon, rasterising a 64×64 PNG data URL so Chromium `--app=`
 * updates the native OS window titlebar and taskbar icon reliably at any DPI.
 */
function installMiniFavicon(): void {
  const mark = document.querySelector("svg.tally__mark");
  if (!(mark instanceof SVGElement)) return;
  const clone = mark.cloneNode(true) as SVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", "128");
  clone.setAttribute("height", "128");
  clone.removeAttribute("class");
  clone.removeAttribute("aria-hidden");
  clone.removeAttribute("focusable");

  const svgMarkup = new XMLSerializer().serializeToString(clone);
  const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;

  const setIconLink = (href: string, type: string, sizes?: string): void => {
    let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!link) {
      link = document.createElement("link");
      link.rel = "icon";
      document.head.append(link);
    }
    link.type = type;
    if (sizes) link.setAttribute("sizes", sizes);
    else link.removeAttribute("sizes");
    link.href = href;
  };

  setIconLink(svgUrl, "image/svg+xml");

  const img = new Image();
  img.onload = () => {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 64;
      canvas.height = 64;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, 64, 64);
      const pngUrl = canvas.toDataURL("image/png");
      if (pngUrl.startsWith("data:image/png")) {
        setIconLink(pngUrl, "image/png", "64x64");
      }
    } catch {
      // SVG favicon above remains active.
    }
  };
  img.src = svgUrl;
}

function syncMiniThemeColor(theme: "light" | "dark"): void {
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.append(meta);
  }
  meta.content = theme === "dark" ? "#0f1115" : "#ffffff";
}

async function startMiniMode(bridge: MiniBridge): Promise<void> {
  document.documentElement.dataset.surface = "mini";
  document.title = "Context Tally Mini";
  installMiniFavicon();

  try {
    if (bridge.params.token) {
      window.sessionStorage?.setItem(MINI_TOKEN_STORAGE_KEY, bridge.params.token);
    }
  } catch {
    // Ignore restricted storage APIs.
  }

  try {
    window.history.replaceState(null, "", scrubTokenFromUrl(window.location.href));
  } catch {
    // Ignore restricted history APIs.
  }

  const darkQuery =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : null;
  const initialTheme =
    bridge.params.theme ?? (darkQuery?.matches ? "dark" : "light");
  applyDocumentTheme(initialTheme);
  syncMiniThemeColor(initialTheme);
  if (bridge.params.theme === null && darkQuery) {
    darkQuery.addEventListener?.("change", (ev) => {
      const nextTheme = ev.matches ? "dark" : "light";
      applyDocumentTheme(nextTheme);
      syncMiniThemeColor(nextTheme);
    });
  }

  if (bridge.params.conversationId !== null) {
    selectedConversationId = bridge.params.conversationId;
  }

  canRefresh = true;
  canAttach = false;
  canSendMessage = false;
  setText(connectionStatus, t(state.locale, "status.connected"));

  const initialState = await bridge.getMiniState();
  let configuredBounds: MiniBounds = initialState?.bounds ?? { width: 360, height: 420 };
  if (initialState !== null) {
    miniAlwaysOnTopSupported = initialState.alwaysOnTopSupported;
    miniOnTopMode = initialState.onTopMode;
    miniHideBorderSupported = initialState.hideBorderSupported;
    miniHideBorder = initialState.hideBorder;
    lastMiniRequestSeq = initialState.requestSeq;
  }
  let lastSentPrefs = JSON.stringify(initialState?.prefs ?? null);

  miniView = createMiniView({
    initialPrefs: initialState?.prefs,
    onPrefsChange: (prefs) => {
      const key = JSON.stringify(prefs);
      if (key === lastSentPrefs) return;
      lastSentPrefs = key;
      void bridge.saveMiniPrefs(prefs);
    },
    onScaleChange: (scale) => {
      state.scale = scale;
      syncMiniView();
    },
    onSelectConversation: (conversationId) => {
      selectedConversationId = conversationId;
      currentRevision = null;
      backoffMs = POLL_START_MS;
      void poll({ force: true });
    },
    onTogglePinChat: () => {
      togglePin();
    },
    onRefresh: () => {
      backoffMs = POLL_START_MS;
      void poll({ force: true });
    },
    onSetOnTopMode: (mode) => {
      void bridge.setOnTopMode(mode).then((res) => {
        if (res.ok) {
          miniOnTopMode = res.mode;
          syncMiniView();
        } else {
          miniView?.showNotice(t(state.locale, "mini.pinFailed"));
        }
      });
    },
    onWindowAction: (action, hideBorder) => {
      void bridge.windowAction(action, hideBorder).then((res) => {
        if (action === "border" && res.ok && typeof res.hideBorder === "boolean") {
          miniHideBorder = res.hideBorder;
          syncMiniView();
        }
      });
    },
  });
  tallyShell.append(miniView.element);
  miniView.toolsSlot.append(
    controls.element,
    handoffPanel.element,
    whatIfPanel.element,
    corpusPanel.element,
    tracePanel.element,
    hygienePanel.element,
    taxonomyPanel.element,
    efficiencyPanel.element,
  );

  syncMiniView();

  // Persist user-chosen mini-window dimensions across reopens on all OSes.
  // Absorb initial OS placement/DPI adjustments during the first 1.2s before
  // tracking viewport resize deltas so reopened windows never drift in size.
  const boundsStartupDeadline = Date.now() + 1_200;
  let baselineViewport: MiniBounds = {
    width: window.innerWidth,
    height: window.innerHeight,
  };
  let boundsSaveTimer: number | null = null;
  window.addEventListener("resize", () => {
    const currentViewport: MiniBounds = {
      width: window.innerWidth,
      height: window.innerHeight,
    };
    if (Date.now() < boundsStartupDeadline) {
      if (currentViewport.width >= 180 && currentViewport.height >= 100) {
        baselineViewport = currentViewport;
      }
      return;
    }
    if (boundsSaveTimer !== null) window.clearTimeout(boundsSaveTimer);
    boundsSaveTimer = window.setTimeout(() => {
      boundsSaveTimer = null;
      const latestViewport: MiniBounds = {
        width: window.innerWidth,
        height: window.innerHeight,
      };
      const nextBounds = computeNextMiniBounds({
        configured: configuredBounds,
        baselineViewport,
        currentViewport: latestViewport,
      });
      if (nextBounds === null) return;
      baselineViewport = latestViewport;
      configuredBounds = nextBounds;
      void bridge.saveWindowBounds(nextBounds).then((res) => {
        if (res.ok && res.bounds) configuredBounds = res.bounds;
      });
    }, 400);
  });

  await poll({ force: true });

  bridge.startHeartbeat((now) => {
    if (!inFlight && !state.paused && now - lastMiniPollAt >= backoffMs) {
      void poll();
    }
    miniStateTickCounter += 1;
    if (miniStateTickCounter % 2 === 0) {
      void bridge.getMiniState().then((nextState) => {
        if (!nextState) return;
        miniAlwaysOnTopSupported = nextState.alwaysOnTopSupported;
        miniOnTopMode = nextState.onTopMode;
        miniHideBorderSupported = nextState.hideBorderSupported;
        miniHideBorder = nextState.hideBorder;
        const prefsKey = JSON.stringify(nextState.prefs);
        if (prefsKey !== lastSentPrefs) {
          lastSentPrefs = prefsKey;
          miniView?.setPrefs(nextState.prefs);
        }
        syncMiniView();
        if (nextState.requestSeq > lastMiniRequestSeq) {
          lastMiniRequestSeq = nextState.requestSeq;
          selectedConversationId = nextState.requestedConversationId;
          currentRevision = null;
          backoffMs = POLL_START_MS;
          void poll({ force: true });
        }
      });
    }
  }, 1_000);
}

async function start(): Promise<void> {
  if (miniBridge !== null) {
    await startMiniMode(miniBridge);
    return;
  }
  try {
    await app.connect();
    applyHostContext(app.getHostContext());

    const capabilities = app.getHostCapabilities();
    canRefresh = Boolean(capabilities?.serverTools);
    canAttach = Boolean(capabilities?.updateModelContext);
    canSendMessage = Boolean(capabilities?.message);

    setText(connectionStatus, t(state.locale, "status.connected"));
    syncControls();
    render();
    updateFooter();

    if (!hasReceivedResult) {
      // Last-resort fetch if the host never delivered the opening result.
      window.setTimeout(() => {
        if (!hasReceivedResult && !inlineSurface) void poll({ force: true });
      }, BOOTSTRAP_DELAY_MS);
    } else {
      // `schedulePoll` is a no-op on the inline surface.
      schedulePoll(backoffMs);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    setText(connectionStatus, t(state.locale, "status.disconnected"));
    showBanner(`${t(state.locale, "status.disconnected")}: ${reason}`);
  }
}

void start();
