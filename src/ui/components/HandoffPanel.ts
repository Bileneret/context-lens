/**
 * Handoff panel: previews the zero-LLM context handoff and exposes the
 * copy / new-chat / ask-AI actions.
 *
 * Every node is created once with `el` and mutated through `setText` /
 * `setHidden` / `setPressed`. The Markdown preview is a real readonly
 * `<textarea>` whose `value` is assigned straight from the payload, so the
 * summary is never parsed as markup and the strict `default-src 'none'` CSP
 * holds. The action row is created once and only re-labelled in `render()`,
 * which keeps focus and any text selection in the preview stable.
 */

import type { HandoffMode, HandoffSummaryPayload, Language } from "../../shared/types.ts";
import { formatPercent, formatTokens, t } from "../i18n.ts";
import { el, setHidden, setPressed, setText } from "./dom.ts";

/** Render state of the handoff panel. */
export type HandoffPanelState =
  | { status: "idle" }
  | { status: "loading"; mode: HandoffMode }
  | { status: "error"; mode: HandoffMode; message?: string }
  | { status: "ready"; payload: HandoffSummaryPayload };

/** Host capabilities that gate the chat actions and the fill hint. */
export type HandoffPanelCapabilities = {
  canSendMessage: boolean;
  usedFraction: number | null;
};

/** Callbacks the owner of the panel may hook into. */
export type HandoffPanelCallbacks = {
  onClose: () => void;
  onModeChange: (mode: HandoffMode) => void;
  onCopy: (markdown: string) => void;
  onStartNewChat: (markdown: string) => void;
  onAskAiSummary: () => void;
};

export type HandoffPanelView = {
  element: HTMLElement;
  isOpen: () => boolean;
  setOpen: (open: boolean) => void;
  setState: (state: HandoffPanelState) => void;
  updateContext: (locale: Language, caps: HandoffPanelCapabilities) => void;
};

/** Fill levels above which the AI-summary request is worth recommending. */
const HINT_RECOMMENDED = 0.7;
const HINT_HIGH_FILL = 0.85;

/**
 * Mode currently shown by the toggle group: the payload wins in the ready
 * state, the request in flight wins while loading/failing, and idle means the
 * standard extraction.
 */
function activeMode(state: HandoffPanelState): HandoffMode {
  switch (state.status) {
    case "ready":
      return state.payload.mode;
    case "loading":
    case "error":
      return state.mode;
    case "idle":
      return "standard";
  }
}

/** Localised label for one extraction mode. */
function modeLabel(locale: Language, mode: HandoffMode): string {
  return mode === "structural"
    ? t(locale, "handoff.mode.structural")
    : t(locale, "handoff.mode.standard");
}

export function createHandoffPanel(callbacks: HandoffPanelCallbacks): HandoffPanelView {
  /** Toggle button for the mode group. */
  function toggleButton(label: string, pressed: boolean): HTMLButtonElement {
    return el("button", {
      className: "tally-handoff__mode",
      text: label,
      attrs: { type: "button", "aria-pressed": pressed ? "true" : "false" },
    });
  }

  /** Action button, hidden until its render branch enables it. */
  function actionButton(label: string): HTMLButtonElement {
    const button = el("button", {
      className: "tally-button",
      text: label,
      attrs: { type: "button" },
    });
    setHidden(button, true);
    return button;
  }

  const title = el("h3", {
    className: "tally-handoff__title",
    text: t("en", "handoff.title"),
    attrs: { id: "tally-handoff-title" },
  });
  const standardButton = toggleButton(t("en", "handoff.mode.standard"), true);
  const structuralButton = toggleButton(t("en", "handoff.mode.structural"), false);
  const modes = el("div", {
    className: "tally-handoff__modes",
    attrs: { role: "group", "aria-label": t("en", "handoff.modeLabel") },
    children: [standardButton, structuralButton],
  });
  const closeButton = el("button", {
    className: "tally-button tally-button--ghost",
    text: t("en", "handoff.close"),
    attrs: { type: "button" },
  });
  const header = el("div", {
    className: "tally-handoff__header",
    children: [title, modes, closeButton],
  });

  const status = el("p", {
    className: "tally-handoff__status",
    attrs: { role: "status", "aria-live": "polite" },
  });
  setHidden(status, true);

  const tokensBadge = el("span", { className: "tally-handoff__badge" });
  const zeroLlmBadge = el("span", {
    className: "tally-handoff__badge",
    text: t("en", "handoff.zeroLlmBadge"),
  });
  const redactedBadge = el("span", {
    className: "tally-handoff__badge tally-handoff__badge--redacted",
  });
  setHidden(redactedBadge, true);
  // Shown only when the byte limit cut the summary (F-0.6.0.5).
  const truncatedBadge = el("span", { className: "tally-handoff__badge" });
  setHidden(truncatedBadge, true);
  const meta = el("span", { className: "tally-handoff__meta" });
  const badges = el("div", {
    className: "tally-handoff__badges",
    children: [tokensBadge, zeroLlmBadge, redactedBadge, truncatedBadge, meta],
  });
  setHidden(badges, true);

  // The preview survives every state change: recreating it would drop the
  // user's selection and scroll position inside a long handoff.
  const preview = el("textarea", {
    className: "tally-handoff__preview",
    attrs: {
      readonly: true,
      rows: 12,
      spellcheck: "false",
      "aria-label": t("en", "handoff.title"),
    },
  });
  setHidden(preview, true);

  const copyButton = actionButton(t("en", "handoff.copy"));
  const newChatButton = actionButton(t("en", "handoff.startNewChat"));
  const askAiButton = actionButton(t("en", "handoff.askAiSummary"));
  const hint = el("p", { className: "tally-handoff__hint" });
  setHidden(hint, true);
  const actions = el("div", {
    className: "tally-handoff__actions",
    children: [copyButton, newChatButton, askAiButton, hint],
  });

  const element = el("section", {
    className: "tally-handoff",
    attrs: { "aria-labelledby": "tally-handoff-title" },
    children: [header, status, badges, preview, actions],
  });
  setHidden(element, true);

  /* ------------------------------------------------------------------ state */

  let currentState: HandoffPanelState = { status: "idle" };
  let currentLocale: Language = "en";
  let currentCaps: HandoffPanelCapabilities = {
    canSendMessage: false,
    usedFraction: null,
  };
  let open = false;

  /* ----------------------------------------------------------------- render */

  /** The only place that mutates text and visibility; idempotent and cheap. */
  function render(): void {
    const locale = currentLocale;
    const state = currentState;
    const mode = activeMode(state);
    const payload = state.status === "ready" ? state.payload : null;
    const ready = payload !== null;
    const emptyMarkdown = payload !== null && payload.markdown.trim().length === 0;

    setText(title, t(locale, "handoff.title"));
    setText(closeButton, t(locale, "handoff.close"));
    modes.setAttribute("aria-label", t(locale, "handoff.modeLabel"));
    setText(standardButton, modeLabel(locale, "standard"));
    setText(structuralButton, modeLabel(locale, "structural"));
    setPressed(standardButton, mode === "standard");
    setPressed(structuralButton, mode === "structural");
    // A mode switch is a fresh extraction request; the toggle group stays
    // readable but inert until the response lands.
    standardButton.disabled = state.status === "loading";
    structuralButton.disabled = state.status === "loading";

    /* Status line ---------------------------------------------------------- */

    let statusText = "";
    if (state.status === "loading") {
      statusText = t(locale, "handoff.loading");
    } else if (state.status === "error") {
      const base = t(locale, "handoff.error");
      const detail = state.message?.trim() ?? "";
      statusText = detail.length > 0 ? `${base} — ${detail}` : base;
    } else if (emptyMarkdown) {
      statusText = t(locale, "handoff.empty");
    }
    setText(status, statusText);
    setHidden(status, statusText.length === 0);

    /* Badges -------------------------------------------------------------- */

    setHidden(badges, !ready);
    setText(
      tokensBadge,
      payload === null
        ? ""
        : t(locale, "handoff.tokensBadge", {
            tokens: formatTokens(payload.estimatedTokens),
          }),
    );
    setText(zeroLlmBadge, payload === null ? "" : t(locale, "handoff.zeroLlmBadge"));
    setText(
      redactedBadge,
      payload === null
        ? ""
        : t(locale, "handoff.redactedBadge", { count: payload.redactionCount }),
    );
    setHidden(redactedBadge, payload === null || payload.redactionCount <= 0);
    setText(
      truncatedBadge,
      payload === null
        ? ""
        : t(locale, "handoff.truncatedBadge", { bytes: formatTokens(payload.totalBytes) }),
    );
    setHidden(truncatedBadge, payload === null || payload.truncated !== true);
    setText(
      meta,
      payload === null
        ? ""
        : t(locale, "handoff.metaCounts", {
            files: payload.filesCount,
            commands: payload.commandsCount,
            artifacts: payload.artifactsIncluded.length,
          }),
    );

    /* Preview ------------------------------------------------------------- */

    const markdown = payload?.markdown ?? "";
    // Assign only on change so an open selection or scroll offset survives a
    // refresh that produced byte-identical content.
    if (preview.value !== markdown) preview.value = markdown;
    preview.setAttribute("aria-label", t(locale, "handoff.title"));
    setHidden(preview, !ready || emptyMarkdown);

    /* Actions ------------------------------------------------------------- */

    const canSend = ready && currentCaps.canSendMessage;
    setText(copyButton, t(locale, "handoff.copy"));
    setHidden(copyButton, !ready);
    setText(newChatButton, t(locale, "handoff.startNewChat"));
    setHidden(newChatButton, !canSend);
    setText(askAiButton, t(locale, "handoff.askAiSummary"));
    setHidden(askAiButton, !canSend);

    /* Fill hint: only meaningful next to a live Ask-AI button. ------------- */

    const fraction = currentCaps.usedFraction;
    if (canSend && fraction !== null && fraction >= HINT_HIGH_FILL) {
      setText(
        hint,
        t(locale, "handoff.aiHintHighFill", { percent: formatPercent(fraction) }),
      );
      hint.classList.add("tally-handoff__hint--warn");
      setHidden(hint, false);
    } else if (canSend && fraction !== null && fraction >= HINT_RECOMMENDED) {
      setText(
        hint,
        t(locale, "handoff.aiHintRecommended", { percent: formatPercent(fraction) }),
      );
      hint.classList.remove("tally-handoff__hint--warn");
      setHidden(hint, false);
    } else {
      setText(hint, "");
      hint.classList.remove("tally-handoff__hint--warn");
      setHidden(hint, true);
    }
  }

  /* --------------------------------------------------------------- handlers */

  /** Ignores a click on the already active mode (no redundant requests). */
  function requestMode(mode: HandoffMode): void {
    if (activeMode(currentState) === mode) return;
    callbacks.onModeChange(mode);
  }

  standardButton.addEventListener("click", () => requestMode("standard"));
  structuralButton.addEventListener("click", () => requestMode("structural"));
  closeButton.addEventListener("click", () => callbacks.onClose());

  copyButton.addEventListener("click", () => {
    if (currentState.status === "ready") {
      callbacks.onCopy(currentState.payload.markdown);
    }
  });
  newChatButton.addEventListener("click", () => {
    if (currentState.status === "ready") {
      callbacks.onStartNewChat(currentState.payload.markdown);
    }
  });
  askAiButton.addEventListener("click", () => {
    if (currentState.status === "ready") callbacks.onAskAiSummary();
  });

  /* ------------------------------------------------------------------- API */

  function setOpen(next: boolean): void {
    open = next;
    setHidden(element, !open);
    render();
  }

  function setState(state: HandoffPanelState): void {
    currentState = state;
    render();
  }

  function updateContext(locale: Language, caps: HandoffPanelCapabilities): void {
    currentLocale = locale;
    currentCaps = caps;
    render();
  }

  return { element, isOpen: () => open, setOpen, setState, updateContext };
}
