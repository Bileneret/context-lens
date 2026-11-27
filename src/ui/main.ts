/**
 * Context Lens view bootstrap.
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
import {
  SCHEMA_VERSION,
  type ContextLensPayload,
  type Language,
  type LensSettingsPatch,
} from "../shared/types.ts";
import { createCacheFooter } from "./components/CacheFooter.ts";
import { createCategoryList } from "./components/CategoryList.ts";
import { createContextHeader, type ScaleMode } from "./components/ContextHeader.ts";
import { createControlsBar } from "./components/ControlsBar.ts";
import { createStackedBar, type BarView } from "./components/StackedBar.ts";
import { setHidden, setText } from "./components/dom.ts";
import { formatContextSummaryText, formatRelativeTime, isInlineSurface, t } from "./i18n.ts";

const APP_VERSION = "0.1.0";

/** Grace period for the host to deliver the opening `ontoolresult`. */
const BOOTSTRAP_DELAY_MS = 900;

/** Polling cadence while the conversation is growing. */
const POLL_START_MS = 3_000;
/** Slowest cadence once nothing changes. */
const POLL_MAX_MS = 15_000;

type ViewState = {
  payload: ContextLensPayload | null;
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

/* -------------------------------------------------------------------------- */
/* DOM slots                                                                  */
/* -------------------------------------------------------------------------- */

function requireElement(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`Context Lens view is missing #${id}`);
  return node;
}

const connectionStatus = requireElement("connection-status");
const banner = requireElement("banner");
const footer = requireElement("footer");
const primaryColumn = requireElement("primary-column");
const secondaryColumn = requireElement("secondary-column");

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPayload(value: unknown): value is ContextLensPayload {
  return (
    isRecord(value) &&
    typeof value.schemaVersion === "number" &&
    typeof value.status === "string" &&
    Array.isArray(value.categories)
  );
}

function isUnchanged(
  value: unknown,
): value is { unchanged: true; revision: string; generatedAt: string } {
  return (
    isRecord(value) &&
    value.unchanged === true &&
    typeof value.revision === "string"
  );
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
  if (!canRefresh || state.paused || document.visibilityState !== "visible") return;

  pollTimer = window.setTimeout(() => {
    pollTimer = null;
    void poll();
  }, Math.max(500, delayMs));
}

function updateFooter(): void {
  const payload = state.payload;
  if (payload === null) {
    setText(footer, "");
    return;
  }

  const parts = [
    t(state.locale, "status.updated", {
      time: formatRelativeTime(payload.generatedAt, state.locale),
    }),
  ];

  parts.push(
    state.paused
      ? t(state.locale, "status.paused")
      : t(state.locale, "status.polling", {
          seconds: Math.round(backoffMs / 1000),
        }),
  );

  setText(footer, parts.join(" · "));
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

const categories = createCategoryList({
  // The list is the single source of category labels; hovering/focusing a row
  // previews its slice in the bar above and clicking pins the highlight.
  onHighlight: (id) => bar.setHighlight(id),
});
const cache = createCacheFooter();

const controls = createControlsBar({
  onSelectConversation: (conversationId) => {
    selectedConversationId = conversationId;
    currentRevision = null;
    backoffMs = POLL_START_MS;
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
});

primaryColumn.append(header.element, bar.element, categories.element);
secondaryColumn.append(cache.element, categories.heavyElement, controls.element);

function syncControls(): void {
  const payload = state.payload;
  if (payload === null) return;
  controls.update(payload, state.locale, {
    paused: state.paused,
    autoFollow: selectedConversationId === null,
    canRefresh,
    canAttach,
    busy,
    restartRequired,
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
  bar.update(payload, state.locale, { scale: state.scale, view: state.view });
  categories.update(payload, state.locale);
  cache.update(payload, state.locale);
  syncControls();
  updateFooter();
}

/** Accepts a raw `structuredContent` value and renders it if it is a snapshot. */
function applyPayload(raw: unknown): boolean {
  if (!isPayload(raw)) {
    showBanner(t(state.locale, "status.noData"));
    return false;
  }

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    showBanner(
      t(state.locale, "status.schemaMismatch", {
        actual: raw.schemaVersion,
        expected: SCHEMA_VERSION,
      }),
    );
    return false;
  }

  state.payload = raw;
  // The payload's own `surface` marker is the deterministic inline signal.
  syncInlineSurface();
  state.locale = raw.settings?.language === "ru" ? "ru" : "en";
  // Keep the document language in sync for screen readers and hyphenation.
  document.documentElement.lang = state.locale;
  // Auto-follow stays on unless the user picked a chat explicitly; the payload
  // itself must never latch the selection.

  // Keep the header scale honest after a payload swap: a stale "native" choice
  // must not point at a window that no longer exists.
  if (
    state.scale === "native" &&
    (raw.effectiveLimitTokens === null ||
      raw.nativeWindowTokens === null ||
      raw.nativeWindowTokens <= raw.effectiveLimitTokens)
  ) {
    state.scale = "compaction";
  }

  // An inline chat card stays a single compact block: no grid toggle, and the
  // compaction scale is the only meaningful denominator there.
  if (inlineSurface) {
    state.view = "bar";
    if (raw.effectiveLimitTokens !== null) state.scale = "compaction";
  }

  hideBanner();
  // A snapshot always means the host bridge is alive: replace the transient
  // "Connecting…" line that `ontoolinput` may have set.
  setText(connectionStatus, t(state.locale, "status.connected"));
  render();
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
  if (!options.force && (state.paused || document.visibilityState !== "visible")) {
    return;
  }

  inFlight = true;
  setBusy(true);

  try {
    const args: Record<string, unknown> = {};
    if (selectedConversationId !== null) args.conversationId = selectedConversationId;
    // Background polls may take the fast path; a manual refresh must always
    // produce a full snapshot.
    if (!options.force && currentRevision !== null) args.lastRevision = currentRevision;

    const result = await app.callServerTool({
      name: "refresh_context_lens",
      arguments: args,
    });

    if (result.isError) {
      if (options.force) controls.showNotice(t(state.locale, "status.error"));
    } else if (isUnchanged(result.structuredContent)) {
      currentRevision = result.structuredContent.revision;
      // Nothing changed: skip the DOM entirely and slow the next poll down.
      backoffMs = Math.min(Math.max(POLL_START_MS, backoffMs * 2), POLL_MAX_MS);
      updateFooter();
    } else if (applyPayload(result.structuredContent)) {
      currentRevision = state.payload?.revision ?? currentRevision;
      backoffMs = POLL_START_MS;
    }
  } catch {
    if (options.force) controls.showNotice(t(state.locale, "status.waiting"));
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

async function saveSettings(patch: LensSettingsPatch): Promise<void> {
  if (!canRefresh) {
    controls.showNotice(t(state.locale, "status.disconnected"));
    return;
  }

  try {
    const args: Record<string, unknown> = { ...patch };
    if (selectedConversationId !== null) args.conversationId = selectedConversationId;

    const result = await app.callServerTool({
      name: "save_lens_settings",
      arguments: args,
    });

    if (result.isError) {
      controls.showNotice(t(state.locale, "status.error"));
      return;
    }

    const raw = result.structuredContent;
    restartRequired = isRecord(raw) && raw.restartRequired === true;

    if (applyPayload(raw)) {
      currentRevision = state.payload?.revision ?? null;
      backoffMs = POLL_START_MS;
      controls.showNotice(t(state.locale, "controls.saved"));
      schedulePoll(backoffMs);
    }
  } catch {
    controls.showNotice(t(state.locale, "status.error"));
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
    controls.showNotice(t(state.locale, "controls.copyDone"));
    return;
  }

  // Everything was blocked: leave the report selected for a manual copy.
  controls.showNotice(t(state.locale, "controls.copyFailed"));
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
    controls.showNotice(t(state.locale, "controls.attached"));
  } catch {
    controls.showNotice(t(state.locale, "controls.attachFailed"));
  }
}

/* -------------------------------------------------------------------------- */
/* Host wiring                                                                */
/* -------------------------------------------------------------------------- */

const app = new App({ name: "context-lens", version: APP_VERSION }, {});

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

  if (applyPayload(result.structuredContent)) {
    currentRevision = state.payload?.revision ?? null;
    // The opening result is not a poll: restart the cadence at 3 s.
    backoffMs = POLL_START_MS;
    schedulePoll(backoffMs);
  }
};

app.ontoolcancelled = () => {
  setText(connectionStatus, t(state.locale, "status.connected"));
};

app.onhostcontextchanged = (context) => {
  applyHostContext(context);
};

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    // Returning to the tab must not refresh a frozen inline snapshot.
    if (inlineSurface) return;
    backoffMs = POLL_START_MS;
    void poll();
  } else {
    clearPollTimer();
  }
});

async function start(): Promise<void> {
  try {
    await app.connect();
    applyHostContext(app.getHostContext());

    const capabilities = app.getHostCapabilities();
    canRefresh = Boolean(capabilities?.serverTools);
    canAttach = Boolean(capabilities?.updateModelContext);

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
