/**
 * Shared shell for the v0.6.0 report panels (Corpus, Timeline, Hygiene).
 *
 * The panels have the same chrome — title, optional Refresh, Close, a status
 * line and a body slot — and different content renderers. Keeping the chrome
 * here means a new panel cannot drift in spacing, focus handling or the
 * `aria-live` announcement of its state.
 *
 * The shell never fetches anything: `main.ts` owns every host round-trip, so a
 * panel is a pure function of the state handed to it.
 */

import type { Language } from "../../shared/types.ts";
import { el, setHidden, setText } from "./dom.ts";

export type ReportPanelLabels = {
  title: string;
  close: string;
  /** Omitted when the panel has no refresh action. */
  refresh?: string;
};

export type ReportPanelOptions = {
  /** Extra class names appended to `tally-report` (e.g. `tally-corpus`). */
  className?: string;
  /** Prefix for the generated ids (`<prefix>-title`). */
  idPrefix: string;
  labels: (locale: Language) => ReportPanelLabels;
  onClose: () => void;
  onRefresh?: () => void;
};

export type ReportPanel = {
  element: HTMLElement;
  /** Content slot; the owning component renders into it. */
  body: HTMLElement;
  setOpen: (open: boolean) => void;
  isOpen: () => boolean;
  /** Shows one status line; `null` hides it. */
  setStatus: (text: string | null) => void;
  setBusy: (busy: boolean) => void;
  updateLocale: (locale: Language) => void;
};

export function createReportPanel(options: ReportPanelOptions): ReportPanel {
  const titleId = `${options.idPrefix}-title`;
  const title = el("h3", { className: "tally-report__title", attrs: { id: titleId } });
  const refreshButton = options.onRefresh
    ? el("button", {
        className: "tally-button tally-button--ghost tally-report__refresh",
        attrs: { type: "button" },
      })
    : null;
  const closeButton = el("button", {
    className: "tally-button tally-button--ghost",
    attrs: { type: "button" },
  });

  const header = el("div", {
    className: "tally-report__header",
    children: [title, refreshButton, closeButton],
  });

  const statusLine = el("p", {
    className: "tally-report__status",
    attrs: { role: "status", "aria-live": "polite" },
  });
  setHidden(statusLine, true);

  const body = el("div", { className: "tally-report__body" });
  const element = el("section", {
    className: `tally-report${options.className ? ` ${options.className}` : ""}`,
    attrs: { "aria-labelledby": titleId },
    children: [header, statusLine, body],
  });
  setHidden(element, true);

  let locale: Language = "en";
  let open = false;

  closeButton.addEventListener("click", () => options.onClose());
  refreshButton?.addEventListener("click", () => {
    if (refreshButton.disabled) return;
    options.onRefresh?.();
  });

  function updateLocale(next: Language): void {
    locale = next;
    const labels = options.labels(locale);
    setText(title, labels.title);
    setText(closeButton, labels.close);
    if (refreshButton !== null) setText(refreshButton, labels.refresh ?? "");
    setHidden(refreshButton, labels.refresh === undefined);
  }

  updateLocale("en");

  return {
    element,
    body,
    setOpen(next: boolean): void {
      open = next;
      setHidden(element, !open);
    },
    isOpen: () => open,
    setStatus(text: string | null): void {
      setText(statusLine, text ?? "");
      setHidden(statusLine, text === null || text.length === 0);
    },
    setBusy(busy: boolean): void {
      if (refreshButton !== null) refreshButton.disabled = busy;
      element.setAttribute("aria-busy", busy ? "true" : "false");
    },
    updateLocale,
  };
}
