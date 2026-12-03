/**
 * Controls: conversation selector, Pin, manual actions and the settings drawer.
 *
 * Everything here is a thin view over callback props — the polling loop, the
 * clipboard fallback and the `save_view_settings` round-trips live in
 * `main.ts`, so this module stays about markup, labels and input validation.
 *
 * The settings drawer persists on change (Antigravity never sends
 * `ui/resource-teardown`, so nothing can be flushed at close time); limit
 * fields therefore have explicit Apply/Clear buttons and reject anything that
 * is not a positive integer before calling back.
 */

import {
  DEFAULT_ALERT_SETTINGS,
  type ContextTallyPayload,
  type Language,
  type TallySettingsPatch,
  type SurfaceSettings,
} from "../../shared/types.ts";
import { DASH, t } from "../i18n.ts";
import { el, setHidden, setPressed, setText } from "./dom.ts";

export type ControlsBarView = {
  /** User-paused auto polling. */
  paused: boolean;
  /** The selector follows the latest chat instead of a manual pick. */
  autoFollow: boolean;
  /** Host supports `callServerTool` (refresh/poll/save). */
  canRefresh: boolean;
  /** Host supports `updateModelContext`. */
  canAttach: boolean;
  /** A request is currently in flight. */
  busy: boolean;
  /** The last save changed a surface, so a server restart is required. */
  restartRequired: boolean;
  /** The Handoff panel is currently open. */
  handoffOpen?: boolean;
  /** The What-If panel is currently open. */
  whatIfOpen?: boolean;
  /** The Corpus overview panel is currently open. */
  corpusOpen?: boolean;
  /** The Timeline panel is currently open. */
  timelineOpen?: boolean;
  /** The Hygiene panel is currently open. */
  hygieneOpen?: boolean;
  /** The Taxonomy panel is currently open. */
  taxonomyOpen?: boolean;
  /** The Efficiency panel is currently open. */
  efficiencyOpen?: boolean;
  /** Floating mini-window launch is currently in flight. */
  miniOpening?: boolean;
  /** The view itself is rendered inside the floating mini window. */
  isMini?: boolean;
};

export type ControlsBarOptions = {
  /** `null` switches back to auto-following the latest chat. */
  onSelectConversation: (conversationId: string | null) => void;
  onTogglePin: () => void;
  onRefresh: () => void;
  onTogglePause: () => void;
  onCopy: () => void;
  onAttach: () => void;
  onSaveSettings: (patch: TallySettingsPatch) => void;
  /** Toggles the Handoff panel. */
  onToggleHandoff?: () => void;
  /** Toggles the What-If optimizer panel. */
  onToggleWhatIf?: () => void;
  /** Toggles the corpus overview panel. */
  onToggleCorpus?: () => void;
  /** Toggles the Timeline panel (trace + autopsy). */
  onToggleTimeline?: () => void;
  /** Toggles the Hygiene panel (waste, unused, skill tax). */
  onToggleHygiene?: () => void;
  /** Toggles the eight-row taxonomy view. */
  onToggleTaxonomy?: () => void;
  /** Toggles the model-efficiency advisor panel. */
  onToggleEfficiency?: () => void;
  /** Opens the floating mini companion window. */
  onOpenMiniWindow?: () => void;
};

export type ControlsBar = {
  element: HTMLElement;
  update(payload: ContextTallyPayload, locale: Language, view: ControlsBarView): void;
  /** Shows (or clears with `null`) the transient status line. */
  showNotice(text: string | null): void;
  /** Shows a readonly textarea with the report for manual copying. */
  showFallbackText(text: string | null): void;
};

const SURFACE_KEYS: ReadonlyArray<keyof SurfaceSettings> = ["auxPane", "global", "inline"];

/** Parses a positive integer, or returns `null` for invalid input. */
export function readPositiveInteger(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  const safe = Number.isFinite(parsed) && parsed > 0 && parsed <= Number.MAX_SAFE_INTEGER;
  return safe ? parsed : null;
}

/** Upper bound of `tokensPerStepMax`, matching `storage.ts`. */
const GOAL_TOKENS_MAX = 10_000_000;

/**
 * Parses a percent goal field.
 *
 * Returns `null` for an empty field (the goal is cleared), `undefined` for an
 * unusable value, and the persisted ratio (`0..1`) otherwise.
 */
export function readGoalPercent(value: string): number | null | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) return undefined;
  return parsed / 100;
}

/**
 * Parses a tokens-per-step goal field.
 *
 * Returns `null` for an empty field (the goal is cleared), `undefined` for an
 * unusable value, and the token count otherwise.
 */
export function readGoalTokens(value: string): number | null | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const parsed = readPositiveInteger(trimmed);
  if (parsed === null || parsed > GOAL_TOKENS_MAX) return undefined;
  return parsed;
}

/** Formats a persisted ratio as a percent input value (`0.3` → `30`). */
function formatGoalPercent(value: number): string {
  return String(Math.round(value * 10_000) / 100);
}

/** Splits the comma-separated Eager server field into trimmed names. */
export function parseEagerServers(value: string): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const part of value.split(",")) {
    const name = part.trim();
    if (name.length === 0 || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

function createButton(label: string, extraClass = ""): HTMLButtonElement {
  return el("button", {
    className: `tally-button${extraClass ? ` ${extraClass}` : ""}`,
    text: label,
    attrs: { type: "button" },
  });
}

/**
 * Parses a non-negative integer for the alert thresholds.
 *
 * Separate from {@link readPositiveInteger} because these fields legitimately
 * accept `0` ("disabled") and reserve range checks for the caller.
 */
function readIntegerField(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function createControlsBar(options: ControlsBarOptions): ControlsBar {
  /* ---------------------------------------------------------------- actions */

  const select = el("select", { className: "tally-select" });
  select.addEventListener("change", () => {
    // "" is the explicit auto-follow option: `null` drops the manual pick so
    // the next poll follows the latest chat again.
    options.onSelectConversation(select.value.length > 0 ? select.value : null);
  });

  const pinButton = createButton("", "tally-button--ghost");
  pinButton.addEventListener("click", () => options.onTogglePin());

  const refreshButton = createButton("", "tally-button--refresh");
  refreshButton.addEventListener("click", () => options.onRefresh());

  const pauseButton = createButton("", "tally-button--ghost");
  pauseButton.addEventListener("click", () => options.onTogglePause());

  const copyButton = createButton("", "tally-button--ghost");
  copyButton.addEventListener("click", () => options.onCopy());

  const attachButton = createButton("");
  setHidden(attachButton, true);
  attachButton.addEventListener("click", () => options.onAttach());

  // Panel toggles are wired once here (not in `update()`) so a re-render never
  // stacks duplicate listeners; only their labels and pressed state move.
  const handoffButton = createButton("", "tally-button--ghost");
  handoffButton.addEventListener("click", () => options.onToggleHandoff?.());

  const whatIfButton = createButton("", "tally-button--ghost");
  whatIfButton.addEventListener("click", () => options.onToggleWhatIf?.());

  const corpusButton = createButton("", "tally-button--ghost");
  corpusButton.addEventListener("click", () => options.onToggleCorpus?.());

  const timelineButton = createButton("", "tally-button--ghost");
  timelineButton.addEventListener("click", () => options.onToggleTimeline?.());

  const hygieneButton = createButton("", "tally-button--ghost");
  hygieneButton.addEventListener("click", () => options.onToggleHygiene?.());

  const taxonomyButton = createButton("", "tally-button--ghost");
  taxonomyButton.addEventListener("click", () => options.onToggleTaxonomy?.());

  const efficiencyButton = createButton("", "tally-button--ghost");
  efficiencyButton.addEventListener("click", () => options.onToggleEfficiency?.());

  const miniButton = createButton("", "tally-button--ghost tally-button--mini");
  miniButton.addEventListener("click", () => options.onOpenMiniWindow?.());

  const notice = el("p", {
    className: "tally-controls__notice",
    attrs: { role: "status", "aria-live": "polite" },
  });
  setHidden(notice, true);

  const fallback = el("textarea", {
    className: "tally-controls__fallback",
    attrs: { readonly: true, rows: 6, "aria-label": "Context report" },
  });
  setHidden(fallback, true);

  const conversationLabel = el("span", { className: "tally-controls__label" });
  const controlsRow = el("div", {
    className: "tally-controls__row",
    children: [
      // The span inside the `<label>` names the native select.
      el("label", {
        className: "tally-controls__field",
        children: [conversationLabel, select],
      }),
      pinButton,
    ],
  });

  const actionsRow = el("div", {
    className: "tally-controls__actions",
    children: [
      refreshButton,
      pauseButton,
      copyButton,
      attachButton,
      handoffButton,
      whatIfButton,
      corpusButton,
      timelineButton,
      hygieneButton,
      taxonomyButton,
      efficiencyButton,
      miniButton,
    ],
  });

  /* --------------------------------------------------------------- settings */

  const languageEn = el("button", {
    className: "tally-segmented__button",
    text: "EN",
    attrs: { type: "button", "aria-pressed": "true" },
  });
  const languageRu = el("button", {
    className: "tally-segmented__button",
    text: "RU",
    attrs: { type: "button", "aria-pressed": "false" },
  });
  languageEn.addEventListener("click", () => options.onSaveSettings({ language: "en" }));
  languageRu.addEventListener("click", () => options.onSaveSettings({ language: "ru" }));

  const languageLegend = el("legend", { className: "tally-settings__legend" });
  const languageGroup = el("fieldset", {
    className: "tally-settings__group",
    children: [
      languageLegend,
      el("div", {
        className: "tally-segmented tally-segmented--compact",
        attrs: { role: "group" },
        children: [languageEn, languageRu],
      }),
    ],
  });

  const surfaceInputs = new Map<keyof SurfaceSettings, HTMLInputElement>();
  const surfaceLabels = new Map<keyof SurfaceSettings, HTMLElement>();
  const surfaceItems: HTMLElement[] = [];

  for (const key of SURFACE_KEYS) {
    const input = el("input", {
      attrs: { type: "checkbox" },
    });
    input.addEventListener("change", () => {
      options.onSaveSettings({ surfaces: { [key]: input.checked } });
    });
    const text = el("span", { className: "tally-check__text" });
    surfaceInputs.set(key, input);
    surfaceLabels.set(key, text);
    surfaceItems.push(
      el("label", { className: "tally-check", children: [input, text] }),
    );
  }

  const surfacesLegend = el("legend", { className: "tally-settings__legend" });
  const surfacesGroup = el("fieldset", {
    className: "tally-settings__group",
    children: [surfacesLegend, ...surfaceItems],
  });

  const restartWarning = el("p", { className: "tally-settings__warning" });
  setHidden(restartWarning, true);

  /* Limit fields ---------------------------------------------------------- */

  type LimitField = {
    group: HTMLElement;
    input: HTMLInputElement;
    apply: HTMLButtonElement;
    clear: HTMLButtonElement;
    error: HTMLElement;
    legend: HTMLElement;
  };

  function createLimitField(onValue: (value: number | null) => void): LimitField {
    const input = el("input", {
      className: "tally-input",
      attrs: { type: "number", min: "1", step: "1000", inputmode: "numeric" },
    });
    const apply = createButton("");
    const clear = createButton("", "tally-button--ghost");
    const error = el("p", { className: "tally-settings__error" });
    setHidden(error, true);

    const legend = el("legend", { className: "tally-settings__legend" });

    apply.addEventListener("click", () => {
      const value = readPositiveInteger(input.value);
      if (value === null) {
        setHidden(error, false);
        input.setAttribute("aria-invalid", "true");
        return;
      }
      setHidden(error, true);
      input.removeAttribute("aria-invalid");
      onValue(value);
    });

    clear.addEventListener("click", () => {
      setHidden(error, true);
      input.removeAttribute("aria-invalid");
      onValue(null);
    });

    const group = el("fieldset", {
      className: "tally-settings__group",
      children: [
        legend,
        el("div", {
          className: "tally-settings__inline",
          children: [input, apply, clear],
        }),
        error,
      ],
    });

    return { group, input, apply, clear, error, legend };
  }

  const conversationLimit = createLimitField((value) => {
    const id = activeConversationId;
    if (id === null) return;
    options.onSaveSettings({
      windowLimitOverrides: { [id]: value },
    });
  });

  const modelLimit = createLimitField((value) => {
    const model = activeModel;
    if (model === null) return;
    options.onSaveSettings({ modelWindowOverrides: { [model]: value } });
  });

  /* Eager servers --------------------------------------------------------- */

  const eagerInput = el("input", {
    className: "tally-input tally-input--wide",
    attrs: { type: "text", spellcheck: "false", autocomplete: "off" },
  });
  const eagerApply = createButton("");
  eagerApply.addEventListener("click", () => {
    options.onSaveSettings({ eagerMcpServers: parseEagerServers(eagerInput.value) });
  });

  const eagerLegend = el("legend", { className: "tally-settings__legend" });
  const eagerHint = el("p", { className: "tally-settings__hint" });
  const eagerGroup = el("fieldset", {
    className: "tally-settings__group",
    children: [
      eagerLegend,
      el("div", {
        className: "tally-settings__inline",
        children: [eagerInput, eagerApply],
      }),
      eagerHint,
    ],
  });

  /* Alerts ---------------------------------------------------------------- */

  // Every node is declared up front so `update()` can relabel it on a locale
  // switch without rebuilding the drawer (and losing focus or an open dropdown).
  const alertsLegend = el("legend", { className: "tally-settings__legend" });

  const alertsEnabledInput = el("input", { attrs: { type: "checkbox" } });
  const alertsEnabledText = el("span", { className: "tally-check__text" });
  alertsEnabledInput.addEventListener("change", () => {
    options.onSaveSettings({ alerts: { enabled: alertsEnabledInput.checked } });
  });

  const alertsTier200kInput = el("input", { attrs: { type: "checkbox" } });
  const alertsTier200kText = el("span", { className: "tally-check__text" });
  alertsTier200kInput.addEventListener("change", () => {
    options.onSaveSettings({ alerts: { tier200kWarn: alertsTier200kInput.checked } });
  });

  /** One labelled numeric threshold inside the alerts grid. */
  function createAlertField(
    attrs: Record<string, string>,
  ): { label: HTMLElement; input: HTMLInputElement; text: HTMLElement } {
    const input = el("input", {
      className: "tally-input",
      attrs: { type: "number", inputmode: "numeric", ...attrs },
    });
    const text = el("span", { className: "tally-settings__alert-label" });
    const label = el("label", {
      className: "tally-settings__alert-field",
      children: [text, input],
    });
    return { label, input, text };
  }

  const alertsCompaction = createAlertField({ min: "50", max: "98", step: "1" });
  const alertsHeavyStep = createAlertField({ min: "0", step: "1000" });
  const alertsBrokenCache = createAlertField({ min: "0", max: "95", step: "1" });
  const alertsFields = [alertsCompaction, alertsHeavyStep, alertsBrokenCache];

  const alertsApply = createButton("");
  const alertsError = el("p", { className: "tally-settings__error" });
  setHidden(alertsError, true);

  alertsApply.addEventListener("click", () => {
    const compactionWarnPercent = readIntegerField(alertsCompaction.input.value);
    const heavyStepTokens = readIntegerField(alertsHeavyStep.input.value);
    const brokenCacheHitPercent = readIntegerField(alertsBrokenCache.input.value);

    // Each field carries its own bounds; a `null` result already means "not an
    // integer", so the range check can be written as one inclusive comparison.
    const compactionOk =
      compactionWarnPercent !== null &&
      compactionWarnPercent >= 50 &&
      compactionWarnPercent <= 98;
    const heavyStepOk =
      heavyStepTokens !== null && heavyStepTokens >= 0 && heavyStepTokens <= 10_000_000;
    const brokenCacheOk =
      brokenCacheHitPercent !== null &&
      brokenCacheHitPercent >= 0 &&
      brokenCacheHitPercent <= 95;

    const validity = [
      { input: alertsCompaction.input, ok: compactionOk },
      { input: alertsHeavyStep.input, ok: heavyStepOk },
      { input: alertsBrokenCache.input, ok: brokenCacheOk },
    ];

    let allValid = true;
    for (const entry of validity) {
      if (entry.ok) {
        entry.input.removeAttribute("aria-invalid");
      } else {
        entry.input.setAttribute("aria-invalid", "true");
        allValid = false;
      }
    }

    if (!allValid) {
      setHidden(alertsError, false);
      return;
    }
    setHidden(alertsError, true);
    // TypeScript does not narrow the tuple through the loop above, so the
    // nullable values are re-checked once before they reach the patch.
    if (
      compactionWarnPercent === null ||
      heavyStepTokens === null ||
      brokenCacheHitPercent === null
    ) {
      return;
    }
    options.onSaveSettings({
      alerts: { compactionWarnPercent, heavyStepTokens, brokenCacheHitPercent },
    });
  });

  const alertsGroup = el("fieldset", {
    className: "tally-settings__group",
    children: [
      alertsLegend,
      el("label", {
        className: "tally-check",
        children: [alertsEnabledInput, alertsEnabledText],
      }),
      el("label", {
        className: "tally-check",
        children: [alertsTier200kInput, alertsTier200kText],
      }),
      el("div", {
        className: "tally-settings__alerts-grid",
        children: alertsFields.map((field) => field.label),
      }),
      el("div", { className: "tally-settings__inline", children: [alertsApply] }),
      alertsError,
    ],
  });

  /* Efficiency goals ------------------------------------------------------ */

  type GoalField = {
    group: HTMLElement;
    input: HTMLInputElement;
    apply: HTMLButtonElement;
    clear: HTMLButtonElement;
    error: HTMLElement;
    label: HTMLElement;
  };

  function createGoalField(options: {
    percent: boolean;
    onValue: (value: number | null) => void;
  }): GoalField {
    const input = el("input", {
      className: "tally-input",
      attrs: {
        type: "number",
        min: options.percent ? "0" : "1",
        max: options.percent ? "100" : String(GOAL_TOKENS_MAX),
        step: options.percent ? "0.1" : "1000",
        inputmode: options.percent ? "decimal" : "numeric",
      },
    });
    const apply = createButton("");
    const clear = createButton("", "tally-button--ghost");
    const error = el("p", { className: "tally-settings__error" });
    setHidden(error, true);
    const label = el("span", { className: "tally-settings__alert-label" });

    apply.addEventListener("click", () => {
      const value = options.percent
        ? readGoalPercent(input.value)
        : readGoalTokens(input.value);
      if (value === undefined) {
        setHidden(error, false);
        input.setAttribute("aria-invalid", "true");
        return;
      }
      setHidden(error, true);
      input.removeAttribute("aria-invalid");
      options.onValue(value);
    });

    clear.addEventListener("click", () => {
      input.value = "";
      setHidden(error, true);
      input.removeAttribute("aria-invalid");
      options.onValue(null);
    });

    return {
      group: el("div", {
        className: "tally-settings__alert-field",
        children: [
          el("label", {
            className: "tally-settings__alert-field",
            children: [label, input],
          }),
          el("div", { className: "tally-settings__inline", children: [apply, clear] }),
          error,
        ],
      }),
      input,
      apply,
      clear,
      error,
      label,
    };
  }

  const tokensGoal = createGoalField({
    percent: false,
    onValue: (value) =>
      options.onSaveSettings({ efficiencyGoals: { tokensPerStepMax: value } }),
  });
  const cacheShareGoal = createGoalField({
    percent: true,
    onValue: (value) =>
      options.onSaveSettings({ efficiencyGoals: { cacheShareMin: value } }),
  });
  const tpsCoverageGoal = createGoalField({
    percent: true,
    onValue: (value) =>
      options.onSaveSettings({ efficiencyGoals: { tpsCoverageMin: value } }),
  });
  const goalFields = [tokensGoal, cacheShareGoal, tpsCoverageGoal];

  const goalsLegend = el("legend", { className: "tally-settings__legend" });
  const goalsHint = el("p", { className: "tally-settings__hint" });
  const goalsGroup = el("fieldset", {
    className: "tally-settings__group",
    children: [
      goalsLegend,
      el("div", {
        className: "tally-settings__alerts-grid",
        children: goalFields.map((field) => field.group),
      }),
      goalsHint,
    ],
  });

  /* Corpus index ---------------------------------------------------------- */

  // `auto` is the checked state; unchecking persists `off`, which keeps the
  // corpus scan in memory and never writes to `${PLUGIN_DATA}` (S4).
  const cacheIndexInput = el("input", { attrs: { type: "checkbox" } });
  const cacheIndexText = el("span", { className: "tally-check__text" });
  const cacheIndexHint = el("p", { className: "tally-settings__hint" });
  cacheIndexInput.addEventListener("change", () => {
    options.onSaveSettings({ cacheIndex: cacheIndexInput.checked ? "auto" : "off" });
  });

  const cacheIndexLegend = el("legend", { className: "tally-settings__legend" });
  const cacheIndexGroup = el("fieldset", {
    className: "tally-settings__group",
    children: [
      cacheIndexLegend,
      el("label", {
        className: "tally-check",
        children: [cacheIndexInput, cacheIndexText],
      }),
      cacheIndexHint,
    ],
  });

  const settingsSummary = el("summary", { className: "tally-settings__summary" });
  const settings = el("details", {
    className: "tally-settings",
    children: [
      settingsSummary,
      el("div", {
        className: "tally-settings__body",
        children: [
          languageGroup,
          surfacesGroup,
          restartWarning,
          conversationLimit.group,
          modelLimit.group,
          eagerGroup,
          alertsGroup,
          goalsGroup,
          cacheIndexGroup,
        ],
      }),
    ],
  });

  const element = el("section", {
    className: "tally-card tally-controls",
    children: [controlsRow, actionsRow, notice, fallback, settings],
  });

  /* ----------------------------------------------------------------- update */

  let activeConversationId: string | null = null;
  let activeModel: string | null = null;

  let selectSignature = "";

  function syncSelectValue(autoFollow: boolean, currentId: string): void {
    // Auto-follow shows the dedicated option; a manual pick shows that chat.
    select.value = autoFollow ? "" : currentId;
  }

  function updateSelect(
    payload: ContextTallyPayload,
    locale: Language,
    autoFollow: boolean,
  ): void {
    const currentId = payload.conversation?.id ?? "";
    const entries = payload.conversations.slice(0, 15);
    const known = entries.some((entry) => entry.id === currentId);

    // Rebuilding the <select> on every poll would close an open dropdown and
    // drop focus; only touch the DOM when the option set really changed.
    const signature = [
      locale,
      currentId,
      autoFollow ? "auto" : "picked",
      known ? "1" : "0",
      payload.conversation?.isSubagent === true ? "1" : "0",
      entries.map((entry) => `${entry.id}:${entry.title}:${entry.isSubagent ? 1 : 0}`).join(","),
    ].join("|");

    if (signature === selectSignature) {
      syncSelectValue(autoFollow, currentId);
      return;
    }
    selectSignature = signature;

    select.replaceChildren();
    // Auto-follow comes first: it is the default mode and the way back from a
    // manually picked older chat.
    select.append(
      el("option", {
        text: t(locale, "controls.autoLatest"),
        attrs: { value: "" },
      }),
    );
    for (const entry of entries) {
      const marker = entry.isSubagent ? ` ${t(locale, "controls.subagent")}` : "";
      select.append(
        el("option", {
          text: `${entry.title}${marker}`,
          attrs: { value: entry.id },
        }),
      );
    }

    if (currentId.length > 0 && !known) {
      const marker =
        payload.conversation?.isSubagent === true
          ? ` ${t(locale, "controls.subagent")}`
          : "";
      select.append(
        el("option", {
          text: `${payload.conversation?.title ?? DASH}${marker}`,
          attrs: { value: currentId },
        }),
      );
    }

    syncSelectValue(autoFollow, currentId);
  }

  function setValueWhenIdle(input: HTMLInputElement, value: string): void {
    if (document.activeElement !== input) input.value = value;
  }

  function setCheckedWhenIdle(input: HTMLInputElement, checked: boolean): void {
    if (document.activeElement !== input) input.checked = checked;
  }

  function update(
    payload: ContextTallyPayload,
    locale: Language,
    view: ControlsBarView,
  ): void {
    activeConversationId = payload.conversation?.id ?? null;
    activeModel = payload.conversation?.model ?? null;

    setText(conversationLabel, t(locale, "controls.conversation"));
    updateSelect(payload, locale, view.autoFollow);

    const pinnedId = payload.settings.pinnedConversationId;
    const isPinned = pinnedId !== null && pinnedId === activeConversationId;
    setText(pinButton, isPinned ? t(locale, "controls.unpin") : t(locale, "controls.pin"));
    setPressed(pinButton, isPinned);
    pinButton.disabled = activeConversationId === null;

    setText(refreshButton, t(locale, "controls.refresh"));
    // Polling runs every few seconds; disabling Refresh while a request is in
    // flight would make the button flicker. `poll()` already coalesces manual
    // refreshes, so only the capability gates the button.
    refreshButton.disabled = !view.canRefresh;
    setHidden(refreshButton, !view.canRefresh);
    element.setAttribute("aria-busy", view.busy ? "true" : "false");

    setText(pauseButton, view.paused ? t(locale, "controls.resume") : t(locale, "controls.pause"));
    setPressed(pauseButton, view.paused);
    pauseButton.disabled = !view.canRefresh;
    setHidden(pauseButton, !view.canRefresh);

    setText(copyButton, t(locale, "controls.copy"));
    copyButton.disabled = payload.conversation === null;
    fallback.setAttribute("aria-label", t(locale, "controls.copy"));

    // The killer MCP App feature is strictly gated: `global` has no
    // `updateModelContext` capability, so the button disappears there.
    setText(attachButton, t(locale, "controls.attach"));
    setHidden(attachButton, !view.canAttach);
    attachButton.disabled = payload.conversation === null;

    // Panel toggles exist only where polling works, because both panels are
    // built from the same host round-trips as Refresh.
    const handoffOpen = Boolean(view.handoffOpen);
    setText(handoffButton, t(locale, "controls.handoff"));
    setPressed(handoffButton, handoffOpen);
    handoffButton.setAttribute("aria-expanded", handoffOpen ? "true" : "false");
    handoffButton.disabled = payload.conversation === null;
    setHidden(handoffButton, !view.canRefresh);

    // What-If reads a config-scoped catalog, so it stays usable without a chat.
    const whatIfOpen = Boolean(view.whatIfOpen);
    setText(whatIfButton, t(locale, "controls.whatIf"));
    setPressed(whatIfButton, whatIfOpen);
    whatIfButton.setAttribute("aria-expanded", whatIfOpen ? "true" : "false");
    setHidden(whatIfButton, !view.canRefresh);

    // The corpus is global: it does not need an active conversation.
    const corpusOpen = Boolean(view.corpusOpen);
    setText(corpusButton, t(locale, "controls.corpus"));
    setPressed(corpusButton, corpusOpen);
    corpusButton.setAttribute("aria-expanded", corpusOpen ? "true" : "false");
    setHidden(corpusButton, !view.canRefresh);

    // Timeline describes one conversation, so it needs an active one.
    const timelineOpen = Boolean(view.timelineOpen);
    setText(timelineButton, t(locale, "controls.timeline"));
    setPressed(timelineButton, timelineOpen);
    timelineButton.setAttribute("aria-expanded", timelineOpen ? "true" : "false");
    timelineButton.disabled = payload.conversation === null;
    setHidden(timelineButton, !view.canRefresh);

    // Hygiene mixes per-conversation rows with a config-scoped skill tax, so it
    // stays available without an active chat.
    const hygieneOpen = Boolean(view.hygieneOpen);
    setText(hygieneButton, t(locale, "controls.hygiene"));
    setPressed(hygieneButton, hygieneOpen);
    hygieneButton.setAttribute("aria-expanded", hygieneOpen ? "true" : "false");
    setHidden(hygieneButton, !view.canRefresh);

    // Taxonomy is a database-only view; it needs a conversation but no text.
    const taxonomyOpen = Boolean(view.taxonomyOpen);
    setText(taxonomyButton, t(locale, "controls.taxonomy"));
    setPressed(taxonomyButton, taxonomyOpen);
    taxonomyButton.setAttribute("aria-expanded", taxonomyOpen ? "true" : "false");
    setHidden(taxonomyButton, !view.canRefresh);

    // Efficiency describes one conversation and needs the full DB row read.
    const efficiencyOpen = Boolean(view.efficiencyOpen);
    setText(efficiencyButton, t(locale, "controls.efficiency"));
    setPressed(efficiencyButton, efficiencyOpen);
    efficiencyButton.setAttribute("aria-expanded", efficiencyOpen ? "true" : "false");
    efficiencyButton.disabled = payload.conversation === null;
    setHidden(efficiencyButton, !view.canRefresh);

    setText(
      miniButton,
      t(locale, view.miniOpening ? "controls.miniOpening" : "controls.miniWindow"),
    );
    miniButton.disabled = Boolean(view.miniOpening);
    setHidden(miniButton, !view.canRefresh || Boolean(view.isMini));

    setText(settingsSummary, t(locale, "controls.settings"));
    setText(languageLegend, t(locale, "controls.language"));
    setPressed(languageEn, locale === "en");
    setPressed(languageRu, locale === "ru");

    setText(surfacesLegend, t(locale, "controls.surfaces"));
    setText(surfaceLabels.get("auxPane") ?? null, t(locale, "controls.surface.auxPane"));
    setText(surfaceLabels.get("global") ?? null, t(locale, "controls.surface.global"));
    setText(surfaceLabels.get("inline") ?? null, t(locale, "controls.surface.inline"));
    for (const key of SURFACE_KEYS) {
      const input = surfaceInputs.get(key);
      if (input) setCheckedWhenIdle(input, payload.settings.surfaces[key]);
    }

    setText(restartWarning, t(locale, "controls.restartRequired"));
    setHidden(restartWarning, !view.restartRequired);

    setText(conversationLimit.legend, t(locale, "controls.conversationLimit"));
    setText(conversationLimit.apply, t(locale, "controls.apply"));
    setText(conversationLimit.clear, t(locale, "controls.clear"));
    setText(conversationLimit.error, t(locale, "controls.invalidLimit"));
    const conversationOverride =
      activeConversationId === null
        ? null
        : payload.settings.windowLimitOverrides[activeConversationId] ?? null;
    conversationLimit.input.placeholder =
      payload.effectiveLimitTokens === null
        ? DASH
        : String(payload.effectiveLimitTokens);
    setValueWhenIdle(
      conversationLimit.input,
      conversationOverride === null ? "" : String(conversationOverride),
    );
    conversationLimit.input.disabled = activeConversationId === null;
    conversationLimit.apply.disabled = activeConversationId === null;
    conversationLimit.clear.disabled = activeConversationId === null;

    setText(modelLimit.legend, t(locale, "controls.modelLimit"));
    setText(modelLimit.apply, t(locale, "controls.apply"));
    setText(modelLimit.clear, t(locale, "controls.clear"));
    setText(modelLimit.error, t(locale, "controls.invalidLimit"));
    const modelOverride =
      activeModel === null ? null : payload.settings.modelWindowOverrides[activeModel] ?? null;
    modelLimit.input.placeholder =
      payload.nativeWindowTokens === null ? DASH : String(payload.nativeWindowTokens);
    setValueWhenIdle(
      modelLimit.input,
      modelOverride === null ? "" : String(modelOverride),
    );
    modelLimit.input.disabled = activeModel === null;
    modelLimit.apply.disabled = activeModel === null;
    modelLimit.clear.disabled = activeModel === null;

    setText(eagerLegend, t(locale, "controls.eagerServers"));
    setText(eagerApply, t(locale, "controls.apply"));
    setText(eagerHint, t(locale, "controls.eagerHint"));
    setValueWhenIdle(eagerInput, payload.settings.eagerMcpServers.join(", "));

    // `alerts` is optional in the payload only for backwards compatibility;
    // the defaults keep the drawer honest when an older server omits it.
    const alerts = payload.settings.alerts ?? DEFAULT_ALERT_SETTINGS;
    setText(alertsLegend, t(locale, "controls.alertsTitle"));
    setText(alertsEnabledText, t(locale, "controls.alertsEnabled"));
    setText(alertsTier200kText, t(locale, "controls.alertsTier200k"));
    setText(alertsCompaction.text, t(locale, "controls.alertsCompactionPercent"));
    setText(alertsHeavyStep.text, t(locale, "controls.alertsHeavyStepTokens"));
    setText(alertsBrokenCache.text, t(locale, "controls.alertsBrokenCachePercent"));
    setText(alertsApply, t(locale, "controls.apply"));
    setText(alertsError, t(locale, "controls.alertsInvalid"));

    setCheckedWhenIdle(alertsEnabledInput, alerts.enabled);
    setCheckedWhenIdle(alertsTier200kInput, alerts.tier200kWarn);
    setValueWhenIdle(alertsCompaction.input, String(alerts.compactionWarnPercent));
    setValueWhenIdle(alertsHeavyStep.input, String(alerts.heavyStepTokens));
    setValueWhenIdle(alertsBrokenCache.input, String(alerts.brokenCacheHitPercent));

    // Only the threshold fields depend on the master switch; the two checkboxes
    // stay live so alerts can be switched back on.
    for (const field of alertsFields) field.input.disabled = !alerts.enabled;
    alertsApply.disabled = !alerts.enabled;

    // Efficiency goals are stored as `null` ("unset") or a threshold; the two
    // ratio goals are edited in percent and converted to `0..1` on save.
    const goals = payload.settings.efficiencyGoals;
    setText(goalsLegend, t(locale, "controls.goalsTitle"));
    setText(goalsHint, t(locale, "controls.goalsHint"));
    setText(tokensGoal.label, t(locale, "efficiency.goal.tokens_per_step_max"));
    setText(cacheShareGoal.label, t(locale, "efficiency.goal.cache_share_min"));
    setText(tpsCoverageGoal.label, t(locale, "efficiency.goal.tps_coverage_min"));
    for (const field of goalFields) {
      setText(field.apply, t(locale, "controls.apply"));
      setText(field.clear, t(locale, "controls.clear"));
      setText(field.error, t(locale, "controls.goalInvalid"));
    }
    const tokensPerStepMax = goals?.tokensPerStepMax ?? null;
    setValueWhenIdle(
      tokensGoal.input,
      tokensPerStepMax === null ? "" : String(tokensPerStepMax),
    );
    const cacheShareMin = goals?.cacheShareMin ?? null;
    setValueWhenIdle(
      cacheShareGoal.input,
      cacheShareMin === null ? "" : formatGoalPercent(cacheShareMin),
    );
    const tpsCoverageMin = goals?.tpsCoverageMin ?? null;
    setValueWhenIdle(
      tpsCoverageGoal.input,
      tpsCoverageMin === null ? "" : formatGoalPercent(tpsCoverageMin),
    );

    setText(cacheIndexLegend, t(locale, "controls.cacheIndex"));
    setText(cacheIndexText, t(locale, "controls.cacheIndex"));
    setText(cacheIndexHint, t(locale, "controls.cacheIndexHint"));
    setCheckedWhenIdle(cacheIndexInput, (payload.settings.cacheIndex ?? "auto") === "auto");
  }

  let noticeTimer: number | null = null;

  function showNotice(text: string | null): void {
    if (noticeTimer !== null) {
      window.clearTimeout(noticeTimer);
      noticeTimer = null;
    }

    if (text === null || text.length === 0) {
      setText(notice, "");
      setHidden(notice, true);
      return;
    }

    setText(notice, text);
    setHidden(notice, false);
    noticeTimer = window.setTimeout(() => {
      noticeTimer = null;
      setText(notice, "");
      setHidden(notice, true);
    }, 4000);
  }

  function showFallbackText(text: string | null): void {
    if (text === null || text.length === 0) {
      fallback.value = "";
      setHidden(fallback, true);
      return;
    }

    fallback.value = text;
    setHidden(fallback, false);
    fallback.focus();
    fallback.select();
  }

  return { element, update, showNotice, showFallbackText };
}
