/**
 * Tiny DOM helpers shared by the view components.
 *
 * Everything is built with `createElement` / `textContent`: the view never
 * assembles HTML strings, so host-supplied text can never become markup.
 *
 * Dynamic geometry (bar widths, marker offsets, meter fills) is applied through
 * CSSOM (`element.style.setProperty`), which the strict `default-src 'none'`
 * CSP of MCP Apps allows, unlike `style` attributes in markup.
 */

export type Attrs = Record<string, string | number | boolean | null | undefined>;

export type ElementOptions = {
  className?: string;
  /** Plain text content; never parsed as HTML. */
  text?: string;
  attrs?: Attrs;
  children?: Array<Node | null | undefined>;
};

/** Creates an element with optional class, text, attributes and children. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: ElementOptions = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);

  if (options.className) node.className = options.className;
  if (options.text !== undefined) node.textContent = options.text;

  for (const [name, value] of Object.entries(options.attrs ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    node.setAttribute(name, value === true ? "" : String(value));
  }

  for (const child of options.children ?? []) {
    if (child) node.append(child);
  }

  return node;
}

/** Sets text content, tolerating a missing node. */
export function setText(node: Element | null | undefined, text: string): void {
  if (node) node.textContent = text;
}

/** Shows or hides a node (`[hidden]` wins over `display: flex`). */
export function setHidden(node: HTMLElement | null | undefined, hidden: boolean): void {
  if (node) node.hidden = hidden;
}

/** Removes every child of `node`. */
export function clear(node: Element): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

/** Sets `aria-pressed` on a toggle button. */
export function setPressed(node: HTMLElement | null | undefined, pressed: boolean): void {
  if (node) node.setAttribute("aria-pressed", pressed ? "true" : "false");
}

/** Sets one CSS custom property (CSP-safe, unlike a `style` attribute). */
export function setVar(node: HTMLElement, name: string, value: string): void {
  node.style.setProperty(name, value);
}

/** Clamps `value` into `[min, max]`. */
export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}
