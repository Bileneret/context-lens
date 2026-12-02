/**
 * What-If optimizer panel: a read-only simulator over the active configuration.
 *
 * The panel never touches files or settings. It only flips an in-memory
 * simulation state (disabled plugins/servers/skills/rule files plus lazy-eager
 * overrides) and re-renders. Every number comes from `computeWhatIfSavings`, so
 * the banner, the Reset button and the rows can never disagree.
 *
 * Rows are rebuilt from scratch on each change: cheap for a config catalog and
 * safer than patching dozens of checkbox/aria nodes in place.
 */

import type { Language, WhatIfCatalogPayload, WhatIfMcpServer, WhatIfMetaFile } from "../../shared/types.ts";
import {
  computeWhatIfSavings, createEmptyWhatIfSimState, formatPercent, formatTokens, t,
  validManualBaselineTokens, whatIfMetaKey,
} from "../i18n.ts";
import { clear, el, setHidden, setPressed, setText } from "./dom.ts";

/** Async state of the catalog request driving the panel. */
export type WhatIfPanelState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; message?: string }
  | { status: "ready"; catalog: WhatIfCatalogPayload };

/** Host actions the panel delegates: closing, copying, opening a config file. */
export type WhatIfPanelCallbacks = {
  onClose: () => void;
  onCopyText: (text: string, notice: string) => void;
  onOpenFile: (fileUri: string) => void;
};

export type WhatIfPanelView = {
  element: HTMLElement;
  isOpen: () => boolean;
  setOpen: (open: boolean) => void;
  setState: (state: WhatIfPanelState) => void;
  reset: () => void;
  updateLocale: (locale: Language) => void;
};

/** Result of one simulation pass, reused by the banner and every row. */
type SavingsView = ReturnType<typeof computeWhatIfSavings>;
/** Catalog entry aliases keep row helpers typed without extra exports. */
type PluginItem = WhatIfCatalogPayload["plugins"][number];
type SkillItem = WhatIfCatalogPayload["skills"][number];

const TITLE_ID = "tally-whatif-title";

/** `true` when the catalog has nothing the user could toggle. */
function isCatalogEmpty(catalog: WhatIfCatalogPayload): boolean {
  return (
    catalog.plugins.length === 0 &&
    catalog.mcpServers.length === 0 &&
    catalog.skills.length === 0 &&
    catalog.metaFiles.length === 0
  );
}

/**
 * Whole tokens only; an empty or partially typed field means "no manual base
 * yet". The `/^\d+$/` gate mirrors `ControlsBar` and keeps `Number()` from
 * accepting exponential (`1e5`), hexadecimal (`0x10`) or signed spellings.
 */
export function parseBaselineInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!/^\d+$/.test(trimmed)) return null;
  return validManualBaselineTokens(Number(trimmed));
}

export function createWhatIfPanel(callbacks: WhatIfPanelCallbacks): WhatIfPanelView {
  /* -------------------------------------------------------------- structure */

  function createButton(label: string, ghost: boolean): HTMLButtonElement {
    return el("button", {
      className: ghost ? "tally-button tally-button--ghost" : "tally-button",
      text: label,
      attrs: { type: "button" },
    });
  }

  const title = el("h3", {
    className: "tally-whatif__title", text: t("en", "whatif.title"), attrs: { id: TITLE_ID },
  });
  const resetButton = createButton(t("en", "whatif.reset"), true);
  const closeButton = createButton(t("en", "whatif.close"), true);
  const header = el("div", {
    className: "tally-whatif__header", children: [title, resetButton, closeButton],
  });

  const savingsValue = el("strong", { className: "tally-whatif__savings-value" });
  const projected = el("span", { className: "tally-whatif__projected" });
  const changes = el("span", { className: "tally-whatif__changes" });
  const disclaimer = el("p", {
    className: "tally-whatif__disclaimer", text: t("en", "whatif.disclaimer"),
  });
  // The disclaimer stays outside the live region: it never changes, so
  // re-announcing it on every toggle would only add noise.
  const savingsBanner = el("div", {
    className: "tally-whatif__savings",
    attrs: { role: "status", "aria-live": "polite" },
    children: [savingsValue, projected, changes],
  });

  // The baseline form lives *outside* `body` on purpose: `renderBody` clears its
  // container on every toggle, which would destroy the focused input and the
  // caret position mid-typing.
  const baselineName = el("span", {
    className: "tally-whatif__name", text: t("en", "whatif.baseline.manual"),
  });
  const baselineToggle = el("input", { attrs: { type: "checkbox" } });
  const baselineLabel = el("label", {
    className: "tally-whatif__baseline-toggle", children: [baselineToggle, baselineName],
  });
  const baselineInput = el("input", {
    className: "tally-input tally-whatif__baseline-input",
    attrs: { type: "number", min: "0", step: "1", inputmode: "numeric" },
  });
  const baselineHint = el("span", { className: "tally-whatif__baseline-hint" });
  const baselineForm = el("div", {
    className: "tally-whatif__baseline",
    children: [baselineLabel, baselineInput, baselineHint],
  });

  const statusLine = el("p", {
    className: "tally-whatif__status", attrs: { role: "status" },
  });
  setHidden(statusLine, true);

  const body = el("div", { className: "tally-whatif__body" });
  const element = el("section", {
    className: "tally-whatif",
    attrs: { "aria-labelledby": TITLE_ID },
    children: [header, savingsBanner, baselineForm, disclaimer, statusLine, body],
  });
  setHidden(element, true);

  /* ------------------------------------------------------------------ state */

  let locale: Language = "en";
  let open = false;
  let state: WhatIfPanelState = { status: "idle" };
  // Deliberately un-annotated: the concrete `Set`/`Map` types keep `.add` /
  // `.delete` / `.set` available while staying assignable to `WhatIfSimState`.
  let sim = createEmptyWhatIfSimState();

  /* ---------------------------------------------------------------- helpers */

  function createOpenFileButton(fileUri: string | undefined): HTMLButtonElement | null {
    if (fileUri === undefined || fileUri.length === 0) return null;
    const button = createButton(t(locale, "whatif.openFile"), true);
    button.addEventListener("click", () => callbacks.onOpenFile(fileUri));
    return button;
  }

  /** Appends a whole section, or its "nothing here" note when it has no rows. */
  function appendSection(titleText: string, rows: HTMLElement[]): void {
    const section = el("div", {
      className: "tally-whatif__section",
      children: [el("h4", { className: "tally-whatif__section-title", text: titleText })],
    });
    if (rows.length === 0) {
      section.append(el("p", { className: "tally-whatif__empty", text: t(locale, "whatif.sectionEmpty") }));
    } else {
      for (const row of rows) section.append(row);
    }
    body.append(section);
  }

  /** Checkbox + name label shared by all four row kinds. */
  function createNameField(
    name: string, checked: boolean, disabled: boolean, onToggle: (checked: boolean) => void,
  ): HTMLLabelElement {
    const input = el("input", { attrs: { type: "checkbox" } });
    input.checked = checked;
    input.disabled = disabled;
    input.addEventListener("change", () => onToggle(input.checked));
    return el("label", { children: [input, el("span", { className: "tally-whatif__name", text: name })] });
  }

  function tokenSpan(tokens: number): HTMLElement {
    return el("span", { className: "tally-whatif__tokens", text: formatTokens(tokens) });
  }

  function measuredBaselineTokens(): number | null {
    if (state.status !== "ready") return null;
    const value = state.catalog.baselinePromptTokens;
    return value !== null && Number.isFinite(value) ? value : null;
  }

  /** Re-labels and re-syncs the persistent baseline form (never inside `body`). */
  function renderBaseline(): void {
    const manual = sim.baselineSource === "manual";
    baselineToggle.checked = manual;
    baselineInput.disabled = !manual;
    setText(baselineName, t(locale, "whatif.baseline.manual"));
    baselineInput.setAttribute("aria-label", t(locale, "whatif.baseline.aria"));

    // Never fight the caret: a re-render while the user types must not rewrite
    // the field. The value is only pushed when focus lives elsewhere.
    if (document.activeElement !== baselineInput) {
      const nextValue =
        manual && sim.manualBaselineTokens !== null ? String(sim.manualBaselineTokens) : "";
      if (baselineInput.value !== nextValue) baselineInput.value = nextValue;
    }

    const measured = measuredBaselineTokens();
    let hint: string;
    if (manual && sim.manualBaselineTokens === null) {
      // The active manual base has no usable value: the projection is
      // unavailable, so the hint asks for one instead of quoting the catalog.
      hint = t(locale, "whatif.baseline.invalid");
    } else if (measured === null) {
      hint = t(locale, "whatif.baseline.none");
    } else {
      hint = t(locale, "whatif.baseline.measured", { tokens: formatTokens(measured) });
    }
    setText(baselineHint, hint);
  }

  /* ------------------------------------------------------------------- rows */

  function createPluginRow(plugin: PluginItem): HTMLElement {
    return el("div", {
      className: "tally-whatif__row",
      children: [
        createNameField(plugin.name, !sim.disabledPlugins.has(plugin.name), false, (checked) => {
          if (checked) sim.disabledPlugins.delete(plugin.name);
          else sim.disabledPlugins.add(plugin.name);
          render();
        }),
        el("span", {
          className: "tally-whatif__meta",
          text: t(locale, "whatif.pluginSummary", {
            skills: plugin.skillNames.length, servers: plugin.mcpServerNames.length,
          }),
        }),
        tokenSpan(plugin.totalTokens),
        createOpenFileButton(plugin.configFileUri),
      ],
    });
  }

  function createMcpRow(server: WhatIfMcpServer, savings: SavingsView): HTMLElement {
    const parentDisabled = server.pluginName !== null && sim.disabledPlugins.has(server.pluginName);
    // The savings pass already folds in a disabled parent plugin, so the row's
    // "off" state and the banner agree by construction.
    const off = savings.effectiveDisabledMcpServers.has(server.name);
    const override = sim.mcpModeOverrides.get(server.name);
    const mode = override ?? (server.eager ? "eager" : "lazy");
    const target = mode === "eager" ? "lazy" : "eager";
    const targetLabel = t(locale, target === "eager" ? "whatif.modeEager" : "whatif.modeLazy");

    const modeButton = el("button", {
      className: "tally-whatif__mode",
      text: t(locale, mode === "eager" ? "whatif.modeEager" : "whatif.modeLazy"),
      attrs: {
        type: "button",
        "aria-label": t(locale, "whatif.modeToggleAria", { name: server.name, mode: targetLabel }),
      },
    });
    setPressed(modeButton, mode === "eager");
    modeButton.disabled = off;
    modeButton.addEventListener("click", () => {
      // Dropping an override that matches the real baseline keeps the
      // "simulated changes" count honest.
      if (target === (server.eager ? "eager" : "lazy")) sim.mcpModeOverrides.delete(server.name);
      else sim.mcpModeOverrides.set(server.name, target);
      render();
    });

    const copyButton = createButton(t(locale, "whatif.copyName"), true);
    copyButton.addEventListener("click", () => {
      callbacks.onCopyText(server.name, t(locale, "whatif.copiedName", { name: server.name }));
    });

    const row = el("div", {
      className: parentDisabled ? "tally-whatif__row tally-whatif__row--dimmed" : "tally-whatif__row",
      children: [
        createNameField(server.name, !off, parentDisabled, (checked) => {
          if (checked) sim.disabledMcpServers.delete(server.name);
          else sim.disabledMcpServers.add(server.name);
          render();
        }),
        tokenSpan(off ? 0 : mode === "eager" ? server.eagerTokens : server.lazyTokens),
        modeButton,
        copyButton,
        createOpenFileButton(server.configFileUri),
      ],
    });
    if (parentDisabled) {
      row.append(el("span", {
        className: "tally-whatif__hint",
        text: t(locale, "whatif.disabledByPlugin", { plugin: server.pluginName ?? "" }),
      }));
    }
    return row;
  }

  function createSkillRow(
    skill: SkillItem,
    parent: PluginItem | undefined,
    savings: SavingsView,
  ): HTMLElement {
    const parentDisabled = parent !== undefined && sim.disabledPlugins.has(parent.name);
    const off = savings.effectiveDisabledSkills.has(skill.name);
    const row = el("div", {
      className: parentDisabled ? "tally-whatif__row tally-whatif__row--dimmed" : "tally-whatif__row",
      children: [
        createNameField(skill.name, !off, parentDisabled, (checked) => {
          if (checked) sim.disabledSkills.delete(skill.name);
          else sim.disabledSkills.add(skill.name);
          render();
        }),
        // The source is a plain data tag ("plugin", "workspace", …), not prose.
        el("span", { className: "tally-whatif__meta", text: skill.source }),
        tokenSpan(off ? 0 : skill.tokens),
        createOpenFileButton(skill.fileUri),
      ],
    });
    if (parentDisabled && parent !== undefined) {
      row.append(el("span", {
        className: "tally-whatif__hint",
        text: t(locale, "whatif.disabledByPlugin", { plugin: parent.name }),
      }));
    }
    return row;
  }

  function createMetaRow(file: WhatIfMetaFile): HTMLElement {
    const key = whatIfMetaKey(file);
    return el("div", {
      className: "tally-whatif__row",
      children: [
        createNameField(file.label, !sim.disabledMetaFiles.has(key), false, (checked) => {
          if (checked) sim.disabledMetaFiles.delete(key);
          else sim.disabledMetaFiles.add(key);
          render();
        }),
        el("span", {
          className: "tally-whatif__meta",
          text: t(locale, file.scope === "global" ? "whatif.scope.global" : "whatif.scope.workspace"),
        }),
        tokenSpan(file.tokens),
        createOpenFileButton(file.fileUri),
      ],
    });
  }

  /* ---------------------------------------------------------------- render  */

  function renderBanner(savings: SavingsView | null): void {
    const activeChangesCount = savings?.activeChangesCount ?? 0;
    const savedTokens = savings?.savedTokens ?? 0;
    const projectedPromptTokens = savings?.projectedPromptTokens ?? null;
    const projectedFraction = savings?.projectedFraction ?? null;

    if (activeChangesCount === 0 || savedTokens === 0) {
      savingsValue.className = "tally-whatif__savings-value";
      setText(savingsValue, t(locale, "whatif.savingsZero"));
    } else if (savedTokens > 0) {
      savingsValue.className = "tally-whatif__savings-value tally-whatif__savings-value--save";
      setText(savingsValue, t(locale, "whatif.savingsPositive", { tokens: formatTokens(savedTokens) }));
    } else {
      savingsValue.className = "tally-whatif__savings-value tally-whatif__savings-value--cost";
      setText(savingsValue, t(locale, "whatif.savingsNegative", { tokens: formatTokens(Math.abs(savedTokens)) }));
    }

    setHidden(projected, projectedPromptTokens === null);
    if (projectedPromptTokens !== null) {
      setText(projected, projectedFraction !== null
        ? t(locale, "whatif.projected", {
            tokens: formatTokens(projectedPromptTokens), percent: formatPercent(projectedFraction),
          })
        : t(locale, "whatif.projectedNoLimit", { tokens: formatTokens(projectedPromptTokens) }));
    }

    setText(changes, t(locale, "whatif.changesCount", { count: activeChangesCount }));
  }

  function renderStatus(): void {
    switch (state.status) {
      case "idle":
        setText(statusLine, "");
        setHidden(statusLine, true);
        return;
      case "loading":
        setText(statusLine, t(locale, "whatif.loading"));
        setHidden(statusLine, false);
        return;
      case "error": {
        const message = state.message;
        const suffix = message !== undefined && message.length > 0 ? ` — ${message}` : "";
        setText(statusLine, `${t(locale, "whatif.error")}${suffix}`);
        setHidden(statusLine, false);
        return;
      }
      case "ready": {
        const empty = isCatalogEmpty(state.catalog);
        setText(statusLine, empty ? t(locale, "whatif.empty") : "");
        setHidden(statusLine, !empty);
        return;
      }
    }
  }

  function renderBody(catalog: WhatIfCatalogPayload, savings: SavingsView): void {
    clear(body);

    // Skills point back to their plugin through its declared skill list; the
    // first plugin that claims a skill owns it.
    const pluginBySkill = new Map<string, PluginItem>();
    for (const plugin of catalog.plugins) {
      for (const skillName of plugin.skillNames) {
        if (!pluginBySkill.has(skillName)) pluginBySkill.set(skillName, plugin);
      }
    }

    appendSection(t(locale, "whatif.section.plugins"), catalog.plugins.map(createPluginRow));
    appendSection(
      t(locale, "whatif.section.mcp"),
      catalog.mcpServers.map((server) => createMcpRow(server, savings)),
    );
    appendSection(
      t(locale, "whatif.section.skills"),
      catalog.skills.map((skill) =>
        createSkillRow(skill, pluginBySkill.get(skill.name), savings),
      ),
    );
    appendSection(t(locale, "whatif.section.meta"), catalog.metaFiles.map(createMetaRow));
  }

  function render(): void {
    setText(title, t(locale, "whatif.title"));
    setText(resetButton, t(locale, "whatif.reset"));
    setText(closeButton, t(locale, "whatif.close"));
    setText(disclaimer, t(locale, "whatif.disclaimer"));

    if (state.status === "ready") {
      // One simulation pass feeds the banner, the Reset button and the rows.
      const savings = computeWhatIfSavings(state.catalog, sim);
      renderBanner(savings);
      renderBaseline();
      resetButton.disabled =
        savings.activeChangesCount === 0 && sim.baselineSource !== "manual";
      renderStatus();
      // The status line already explains an empty catalog; four empty sections
      // would only repeat it.
      if (isCatalogEmpty(state.catalog)) clear(body);
      else renderBody(state.catalog, savings);
      return;
    }

    renderBanner(null);
    renderBaseline();
    resetButton.disabled = true;
    renderStatus();
    clear(body);
  }

  /* --------------------------------------------------------------- actions  */

  resetButton.addEventListener("click", () => {
    sim = createEmptyWhatIfSimState();
    render();
  });
  baselineToggle.addEventListener("change", () => {
    if (baselineToggle.checked) {
      sim.baselineSource = "manual";
      // Enabling with an empty field prefills it with the measured value so the
      // projection never silently jumps to "n/a".
      if (sim.manualBaselineTokens === null) {
        const parsed = parseBaselineInput(baselineInput.value);
        const measured = measuredBaselineTokens();
        sim.manualBaselineTokens =
          parsed ?? (measured !== null ? Math.round(measured) : null);
      }
    } else {
      sim.baselineSource = "measured";
    }
    render();
  });
  baselineInput.addEventListener("input", () => {
    sim.baselineSource = "manual";
    sim.manualBaselineTokens = parseBaselineInput(baselineInput.value);
    render();
  });
  closeButton.addEventListener("click", () => callbacks.onClose());

  /* ------------------------------------------------------------------- API  */

  function setOpen(next: boolean): void {
    open = next;
    setHidden(element, !open);
  }

  function setState(next: WhatIfPanelState): void {
    // Catalogs are owned by the parent; keeping `sim` here means a refreshed
    // catalog keeps the user's toggles until an explicit Reset.
    state = next;
    render();
  }

  function reset(): void {
    sim = createEmptyWhatIfSimState();
    render();
  }

  function updateLocale(next: Language): void {
    locale = next;
    render();
  }

  render();

  return { element, isOpen: () => open, setOpen, setState, reset, updateLocale };
}
