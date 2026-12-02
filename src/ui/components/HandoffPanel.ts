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

import type {
  HandoffBundlePayload,
  HandoffMode,
  HandoffScope,
  HandoffSummaryPayload,
  Language,
} from "../../shared/types.ts";
import { formatPercent, formatTokens, resolveHandoffView, t } from "../i18n.ts";
import { clear, el, setHidden, setPressed, setText } from "./dom.ts";

/** Payloads the panel can render: one conversation or a group bundle. */
export type HandoffPanelPayload = HandoffSummaryPayload | HandoffBundlePayload;

/** Render state of the handoff panel. */
export type HandoffPanelState =
  | { status: "idle" }
  | { status: "loading"; mode: HandoffMode; scope?: HandoffScope; memberId?: string | null }
  | {
      status: "error";
      mode: HandoffMode;
      scope?: HandoffScope;
      memberId?: string | null;
      message?: string;
    }
  | { status: "ready"; payload: HandoffPanelPayload; memberId?: string | null };

/** Host capabilities that gate the chat actions and the fill hint. */
export type HandoffPanelCapabilities = {
  canSendMessage: boolean;
  usedFraction: number | null;
};

/** Callbacks the owner of the panel may hook into. */
export type HandoffPanelCallbacks = {
  onClose: () => void;
  onModeChange: (mode: HandoffMode) => void;
  onScopeChange: (scope: HandoffScope) => void;
  /** `null` clears the selection and asks for the whole group again. */
  onMemberSelect: (memberId: string | null) => void;
  onCopy: (markdown: string) => void;
  onCopyPath: (path: string) => void;
  onStartNewChat: (markdown: string) => void;
  onAskAiSummary: () => void;
};

export type HandoffPanelView = {
  element: HTMLElement;
  isOpen: () => boolean;
  setOpen: (open: boolean) => void;
  setState: (state: HandoffPanelState) => void;
  updateContext: (locale: Language, caps: HandoffPanelCapabilities) => void;
  /**
   * Persistent line naming the background chat created by "start new chat".
   * Unlike `showNotice` it survives until the panel is closed, so the user can
   * still see where the handoff went after the toast is gone.
   */
  setBackgroundConversationId: (conversationId: string | null) => void;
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

/**
 * Scope currently shown by the toggle group: a ready payload decides it, while
 * an in-flight request falls back to the scope that was asked for.
 */
function activeScope(state: HandoffPanelState): HandoffScope {
  if (state.status === "ready") {
    return "kind" in state.payload && state.payload.kind === "handoff_bundle"
      ? "group"
      : "conversation";
  }
  if (state.status === "loading" || state.status === "error") {
    return state.scope ?? "conversation";
  }
  return "conversation";
}

/** Localised label for one handoff scope. */
function scopeLabel(locale: Language, scope: HandoffScope): string {
  return scope === "group"
    ? t(locale, "handoff.scope.group")
    : t(locale, "handoff.scope.conversation");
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
  const conversationScopeButton = toggleButton(t("en", "handoff.scope.conversation"), true);
  const groupScopeButton = toggleButton(t("en", "handoff.scope.group"), false);
  const scopes = el("div", {
    className: "tally-handoff__modes",
    attrs: { role: "group", "aria-label": t("en", "handoff.scopeLabel") },
    children: [conversationScopeButton, groupScopeButton],
  });
  const closeButton = el("button", {
    className: "tally-button tally-button--ghost",
    text: t("en", "handoff.close"),
    attrs: { type: "button" },
  });
  const header = el("div", {
    className: "tally-handoff__header",
    children: [title, modes, scopes, closeButton],
  });

  const status = el("p", {
    className: "tally-handoff__status",
    attrs: { role: "status", "aria-live": "polite" },
  });
  setHidden(status, true);

  // Where the handoff actually went; the id is only shown when the host
  // reported one, otherwise the neutral toast remains the only note.
  const backgroundStatus = el("p", { className: "tally-handoff__background" });
  setHidden(backgroundStatus, true);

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

  // Stored-bundle branch (`inline:false`): the payload has no Markdown, only a
  // path inside the plugin data directory. CSP forbids reading the file, so the
  // panel shows and copies the path instead of the text.
  const storedHint = el("p", { className: "tally-handoff__stored-hint" });
  setHidden(storedHint, true);
  const storedLabel = el("span", { className: "tally-handoff__stored-label" });
  const storedPathText = el("code", { className: "tally-handoff__stored-path" });
  const copyPathButton = actionButton(t("en", "handoff.copyPath"));
  const storedRow = el("div", {
    className: "tally-handoff__stored",
    children: [storedLabel, storedPathText, copyPathButton],
  });
  setHidden(storedRow, true);

  // Group-only member selector: one button per member plus "all members".
  const membersRow = el("div", { className: "tally-handoff__members" });
  setHidden(membersRow, true);
  let membersSignature = "";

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
    children: [
      header,
      status,
      badges,
      backgroundStatus,
      storedHint,
      storedRow,
      membersRow,
      preview,
      actions,
    ],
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
  let backgroundConversationId: string | null = null;

  /* ----------------------------------------------------------------- render */

  /** The only place that mutates text and visibility; idempotent and cheap. */
  function render(): void {
    const locale = currentLocale;
    const state = currentState;
    const mode = activeMode(state);
    const scope = activeScope(state);
    const payload = state.status === "ready" ? state.payload : null;
    const ready = payload !== null;
    const view = payload === null ? null : resolveHandoffView(payload);
    const emptyMarkdown = view?.showEmpty ?? false;
    const bundle =
      payload !== null && "kind" in payload && payload.kind === "handoff_bundle"
        ? payload
        : null;
    const activeMemberId = state.status === "idle" ? null : state.memberId ?? null;

    setText(title, t(locale, "handoff.title"));
    setText(closeButton, t(locale, "handoff.close"));
    modes.setAttribute("aria-label", t(locale, "handoff.modeLabel"));
    setText(standardButton, modeLabel(locale, "standard"));
    setText(structuralButton, modeLabel(locale, "structural"));
    setPressed(standardButton, mode === "standard");
    setPressed(structuralButton, mode === "structural");
    // A mode or scope switch is a fresh extraction request; both toggle groups
    // stay readable but inert until the response lands.
    standardButton.disabled = state.status === "loading";
    structuralButton.disabled = state.status === "loading";
    scopes.setAttribute("aria-label", t(locale, "handoff.scopeLabel"));
    setText(conversationScopeButton, scopeLabel(locale, "conversation"));
    setText(groupScopeButton, scopeLabel(locale, "group"));
    setPressed(conversationScopeButton, scope === "conversation");
    setPressed(groupScopeButton, scope === "group");
    conversationScopeButton.disabled = state.status === "loading";
    groupScopeButton.disabled = state.status === "loading";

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

    /* Background chat id ------------------------------------------------ */

    setText(
      backgroundStatus,
      backgroundConversationId === null
        ? ""
        : t(locale, "handoff.backgroundChatId", { id: backgroundConversationId }),
    );
    setHidden(backgroundStatus, backgroundConversationId === null);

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
    if (bundle !== null) {
      const source =
        bundle.groupSource === "summaries"
          ? t(locale, "handoff.groupSource.summaries")
          : bundle.groupSource === "manifests"
            ? t(locale, "handoff.groupSource.manifests")
            : t(locale, "handoff.groupSource.none");
      setText(
        meta,
        `${t(locale, "handoff.membersBadge", { count: bundle.members.length })} · ${t(
          locale,
          "handoff.groupMeta",
          { children: bundle.childrenTotal, source },
        )}`,
      );
    } else if (payload !== null && !("kind" in payload)) {
      // `bundle === null` does not narrow `payload` on its own: only the
      // `kind` discriminant proves this is a single-conversation summary.
      setText(
        meta,
        t(locale, "handoff.metaCounts", {
          files: payload.filesCount,
          commands: payload.commandsCount,
          artifacts: payload.artifactsIncluded.length,
        }),
      );
    } else {
      setText(meta, "");
    }

    /* Stored bundle (`inline:false`) -------------------------------------- */

    const storedPath = view?.storedPath ?? null;
    setHidden(storedHint, storedPath === null);
    setHidden(storedRow, storedPath === null);
    // The button starts hidden (see `actionButton`), so a stored bundle must
    // reveal it explicitly and an inline handoff must hide it again.
    setHidden(copyPathButton, storedPath === null);
    setText(storedHint, storedPath === null ? "" : t(locale, "handoff.storedHint"));
    setText(storedLabel, storedPath === null ? "" : t(locale, "handoff.storedPathLabel"));
    setText(storedPathText, storedPath ?? "");
    setText(copyPathButton, t(locale, "handoff.copyPath"));

    /* Member selector (group only) ---------------------------------------- */

    renderMembers(bundle, activeMemberId);

    /* Preview ------------------------------------------------------------- */

    const markdown = view?.markdown ?? "";
    // Assign only on change so an open selection or scroll offset survives a
    // refresh that produced byte-identical content.
    if (preview.value !== markdown) preview.value = markdown;
    preview.setAttribute("aria-label", t(locale, "handoff.title"));
    setHidden(preview, !ready || !(view?.showMarkdown ?? false));

    /* Actions ------------------------------------------------------------- */

    const canSend = ready && currentCaps.canSendMessage;
    // A stored bundle has no inline Markdown: the copy-Markdown and new-chat
    // actions are hidden, and "copy path" takes their place.
    const hasMarkdown = view?.markdown !== null && view?.markdown !== undefined;
    setText(copyButton, t(locale, "handoff.copy"));
    setHidden(copyButton, !ready || !hasMarkdown);
    setText(newChatButton, t(locale, "handoff.startNewChat"));
    setHidden(newChatButton, !canSend || !hasMarkdown);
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

  /**
   * Rebuilds the group member chips only when the member set or the active
   * selection changes, so clicking one chip does not rebuild (and blur) the
   * others on every render.
   */
  function renderMembers(
    bundle: HandoffBundlePayload | null,
    activeMemberId: string | null,
  ): void {
    const visible =
      bundle !== null && (bundle.members.length > 1 || activeMemberId !== null);
    setHidden(membersRow, !visible);
    if (!visible || bundle === null) {
      membersSignature = "";
      return;
    }

    const signature = `${currentLocale}|${activeMemberId ?? ""}|${bundle.members
      .map((member) => `${member.conversationId}:${member.role}:${member.title}`)
      .join("|")}`;
    if (signature === membersSignature) return;
    membersSignature = signature;

    clear(membersRow);
    for (const member of bundle.members) {
      const pressed = activeMemberId === member.conversationId;
      const title = member.title.trim().length > 0 ? member.title : member.conversationId;
      const button = el("button", {
        className: "tally-handoff__mode",
        text: title,
        attrs: {
          type: "button",
          "aria-pressed": pressed ? "true" : "false",
          title: t(currentLocale, "handoff.memberSelectAria"),
        },
      });
      button.addEventListener("click", () => callbacks.onMemberSelect(member.conversationId));
      membersRow.append(button);
    }

    if (activeMemberId !== null) {
      const all = el("button", {
        className: "tally-handoff__mode",
        text: t(currentLocale, "handoff.memberAll"),
        attrs: { type: "button", "aria-pressed": "false" },
      });
      all.addEventListener("click", () => callbacks.onMemberSelect(null));
      membersRow.append(all);
    }
  }

  /* --------------------------------------------------------------- handlers */

  /** Ignores a click on the already active mode (no redundant requests). */
  function requestMode(mode: HandoffMode): void {
    if (activeMode(currentState) === mode) return;
    callbacks.onModeChange(mode);
  }

  /** Ignores a click on the already active scope (no redundant requests). */
  function requestScope(scope: HandoffScope): void {
    if (activeScope(currentState) === scope) return;
    callbacks.onScopeChange(scope);
  }

  standardButton.addEventListener("click", () => requestMode("standard"));
  structuralButton.addEventListener("click", () => requestMode("structural"));
  conversationScopeButton.addEventListener("click", () => requestScope("conversation"));
  groupScopeButton.addEventListener("click", () => requestScope("group"));
  closeButton.addEventListener("click", () => callbacks.onClose());

  copyButton.addEventListener("click", () => {
    if (currentState.status !== "ready") return;
    const view = resolveHandoffView(currentState.payload);
    if (view.markdown !== null) callbacks.onCopy(view.markdown);
  });
  copyPathButton.addEventListener("click", () => {
    if (currentState.status !== "ready") return;
    const view = resolveHandoffView(currentState.payload);
    if (view.storedPath !== null) callbacks.onCopyPath(view.storedPath);
  });
  newChatButton.addEventListener("click", () => {
    if (currentState.status !== "ready") return;
    const view = resolveHandoffView(currentState.payload);
    if (view.markdown !== null) callbacks.onStartNewChat(view.markdown);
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

  function setBackgroundConversationId(conversationId: string | null): void {
    backgroundConversationId = conversationId;
    render();
  }

  return {
    element, isOpen: () => open, setOpen, setState, updateContext, setBackgroundConversationId,
  };
}
