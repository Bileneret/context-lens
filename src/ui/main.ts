/**
 * Context Lens view bootstrap.
 *
 * Responsibilities split cleanly:
 *
 * - host wiring: handlers are attached **before** `app.connect()`, the theme and
 *   host style variables are re-applied on every `onhostcontextchanged`;
 * - state: one payload snapshot plus small view preferences (scale, bar/grid);
 * - rendering: delegated to the components in `./components`.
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
} from "../shared/types.ts";
import { createCacheFooter } from "./components/CacheFooter.ts";
import { createCategoryList } from "./components/CategoryList.ts";
import { createContextHeader, type ScaleMode } from "./components/ContextHeader.ts";
import { createStackedBar, type BarView } from "./components/StackedBar.ts";
import { setHidden, setText } from "./components/dom.ts";
import { formatRelativeTime, t } from "./i18n.ts";

const APP_VERSION = "0.1.0";

/** Grace period for the host to deliver the opening `ontoolresult`. */
const BOOTSTRAP_DELAY_MS = 900;

type ViewState = {
  payload: ContextLensPayload | null;
  locale: Language;
  scale: ScaleMode;
  view: BarView;
};

const state: ViewState = {
  payload: null,
  locale: "en",
  scale: "compaction",
  view: "bar",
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

function updateFooter(): void {
  const payload = state.payload;
  if (payload === null) {
    setText(footer, "");
    return;
  }
  setText(
    footer,
    t(state.locale, "status.updated", {
      time: formatRelativeTime(payload.generatedAt, state.locale),
    }),
  );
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

const categories = createCategoryList();
const cache = createCacheFooter();

primaryColumn.append(header.element, bar.element, categories.element);
secondaryColumn.append(cache.element, categories.heavyElement);

function render(): void {
  const payload = state.payload;
  if (payload === null) return;

  header.update(payload, state.locale, { scale: state.scale });
  bar.update(payload, state.locale, { scale: state.scale, view: state.view });
  categories.update(payload, state.locale);
  cache.update(payload, state.locale);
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
  state.locale = raw.settings?.language === "ru" ? "ru" : "en";

  // Keep the header scale honest after a payload swap.
  if (
    state.scale === "native" &&
    (raw.effectiveLimitTokens === null ||
      raw.nativeWindowTokens === null ||
      raw.nativeWindowTokens <= raw.effectiveLimitTokens)
  ) {
    state.scale = "compaction";
  }

  hideBanner();
  render();
  return true;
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
  setText(connectionStatus, t(state.locale, "status.connecting"));
};

app.ontoolresult = (result) => {
  hasReceivedResult = true;
  if (result.isError) {
    showBanner(t(state.locale, "status.error"));
    return;
  }
  applyPayload(result.structuredContent);
};

app.ontoolcancelled = () => {
  setText(connectionStatus, t(state.locale, "status.connected"));
};

app.onhostcontextchanged = (context) => {
  applyHostContext(context);
};

/**
 * One-shot fallback for the (rare) case where the panel is restored from a
 * cached resource and no opening `ontoolresult` arrives.
 */
async function bootstrap(): Promise<void> {
  try {
    const result = await app.callServerTool({
      name: "refresh_context_lens",
      arguments: {},
    });
    hasReceivedResult = true;
    if (result.isError) {
      showBanner(t(state.locale, "status.error"));
      return;
    }
    applyPayload(result.structuredContent);
  } catch {
    showBanner(t(state.locale, "status.waiting"));
  }
}

async function start(): Promise<void> {
  try {
    await app.connect();
    applyHostContext(app.getHostContext());
    setText(connectionStatus, t(state.locale, "status.connected"));
    render();

    window.setTimeout(() => {
      if (!hasReceivedResult) void bootstrap();
    }, BOOTSTRAP_DELAY_MS);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    setText(connectionStatus, t(state.locale, "status.disconnected"));
    showBanner(`${t(state.locale, "status.disconnected")}: ${reason}`);
  }
}

void start();
