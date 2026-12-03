/**
 * Same-origin loopback transport and anti-throttle heartbeat for the
 * Context Tally floating mini window.
 *
 * Security invariants:
 * - Activates only on loopback hostnames with `?surface=mini&token=...`.
 * - Every network request targets a literal relative `/api/...` path on the
 *   same origin with `X-Context-Tally-Token` and `credentials: "same-origin"`.
 * - Bounds every request with an AbortController timeout so polling cannot wedge.
 */

import {
  DEFAULT_MINI_PREFS,
  MINI_MAX_HEIGHT,
  MINI_MAX_WIDTH,
  MINI_MIN_HEIGHT,
  MINI_MIN_WIDTH,
  sanitizeMiniPrefs,
  type MiniOnTopMode,
  type MiniPrefs,
} from "../shared/mini.ts";

export const MINI_FETCH_TIMEOUT_MS = 6_500;

export type { MiniOnTopMode, MiniPrefs };

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export type MiniLaunchParams = {
  isMini: boolean;
  token: string | null;
  theme: "light" | "dark" | null;
  conversationId: string | null;
};

export type MiniWindowAction = "drag" | "close" | "border" | "bounds";

export type MiniBounds = {
  width: number;
  height: number;
};

export type MiniState = {
  onTopMode: MiniOnTopMode;
  alwaysOnTop: boolean;
  alwaysOnTopSupported: boolean;
  hideBorder: boolean;
  hideBorderSupported: boolean;
  bounds: MiniBounds | null;
  prefs: MiniPrefs;
  requestedConversationId: string | null;
  requestSeq: number;
};

export type MiniBridge = {
  readonly params: MiniLaunchParams;
  callServerTool(req: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<{ isError?: boolean; structuredContent?: unknown }>;
  getMiniState(): Promise<MiniState | null>;
  setAlwaysOnTop(pinned: boolean): Promise<{ ok: boolean; alwaysOnTop: boolean; supported: boolean }>;
  setOnTopMode(
    mode: MiniOnTopMode,
  ): Promise<{ ok: boolean; mode: MiniOnTopMode; supported: boolean }>;
  windowAction(
    action: MiniWindowAction,
    hideBorder?: boolean,
  ): Promise<{ ok: boolean; hideBorder?: boolean }>;
  saveWindowBounds(bounds: MiniBounds): Promise<{ ok: boolean; bounds?: MiniBounds }>;
  saveMiniPrefs(prefs: MiniPrefs): Promise<{ ok: boolean; prefs?: MiniPrefs }>;
  startHeartbeat(onTick: (now: number) => void, intervalMs?: number): () => void;
};

/**
 * Computes updated window bounds from viewport resize deltas relative to a
 * post-startup baseline, avoiding OS frame-chrome/DPI drift across reopens.
 * Returns `null` for minimized/collapsed viewports or sub-2px noise.
 */
export function computeNextMiniBounds(opts: {
  configured: MiniBounds;
  baselineViewport: MiniBounds;
  currentViewport: MiniBounds;
}): MiniBounds | null {
  const { configured, baselineViewport, currentViewport } = opts;
  if (
    !Number.isFinite(currentViewport.width) ||
    !Number.isFinite(currentViewport.height) ||
    currentViewport.width < 180 ||
    currentViewport.height < 100
  ) {
    return null;
  }
  const dw = Math.round(currentViewport.width - baselineViewport.width);
  const dh = Math.round(currentViewport.height - baselineViewport.height);
  if (Math.abs(dw) < 2 && Math.abs(dh) < 2) return null;
  return {
    width: Math.min(MINI_MAX_WIDTH, Math.max(MINI_MIN_WIDTH, Math.round(configured.width + dw))),
    height: Math.min(MINI_MAX_HEIGHT, Math.max(MINI_MIN_HEIGHT, Math.round(configured.height + dh))),
  };
}

export function isLoopbackHostname(hostname: string): boolean {
  if (typeof hostname !== "string") return false;
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

export function parseMiniLaunchParams(
  search: string,
  hostname: string,
  storedToken?: string | null,
): MiniLaunchParams {
  const empty: MiniLaunchParams = {
    isMini: false,
    token: null,
    theme: null,
    conversationId: null,
  };
  if (!isLoopbackHostname(hostname)) return empty;

  const query = new URLSearchParams(search);
  if (query.get("surface") !== "mini") return empty;

  const queryToken = query.get("token")?.trim() ?? "";
  const fallbackToken = typeof storedToken === "string" ? storedToken.trim() : "";
  const rawToken = queryToken.length > 0 ? queryToken : fallbackToken;
  if (rawToken.length === 0) return empty;

  const rawTheme = query.get("theme");
  const theme = rawTheme === "dark" || rawTheme === "light" ? rawTheme : null;
  const rawConv = query.get("conversationId")?.trim() ?? "";
  const conversationId = rawConv.length > 0 ? rawConv : null;

  return {
    isMini: true,
    token: rawToken,
    theme,
    conversationId,
  };
}

export function scrubTokenFromUrl(href: string): string {
  try {
    const parsed = new URL(href);
    parsed.searchParams.delete("token");
    return parsed.pathname + (parsed.search ? parsed.search : "") + parsed.hash;
  } catch {
    return "/";
  }
}

export function createMiniBridge(
  params: MiniLaunchParams,
  opts: { fetchFn?: typeof fetch; timeoutMs?: number } = {},
): MiniBridge {
  const token = params.token ?? "";
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : MINI_FETCH_TIMEOUT_MS;

  async function requestEndpoint(
    endpoint: "/api/tool" | "/api/mini/state" | "/api/mini/pin" | "/api/mini/window" | "/api/mini/prefs",
    init: RequestInit,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
    const reqInit: RequestInit = {
      ...init,
      credentials: "same-origin",
      signal: controller.signal,
      headers: {
        ...(init.headers ?? {}),
        "X-Context-Tally-Token": token,
      },
    };
    try {
      if (opts.fetchFn) {
        return await opts.fetchFn(endpoint, reqInit);
      }
      if (endpoint === "/api/tool") return await fetch("/api/tool", reqInit);
      if (endpoint === "/api/mini/pin") return await fetch("/api/mini/pin", reqInit);
      if (endpoint === "/api/mini/window") return await fetch("/api/mini/window", reqInit);
      if (endpoint === "/api/mini/prefs") return await fetch("/api/mini/prefs", reqInit);
      return await fetch("/api/mini/state", reqInit);
    } finally {
      globalThis.clearTimeout(timer);
    }
  }

  return {
    params,

    async callServerTool(req): Promise<{ isError?: boolean; structuredContent?: unknown }> {
      const response = await requestEndpoint("/api/tool", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: req.name,
          arguments: req.arguments ?? {},
        }),
      });
      if (!response.ok) {
        return { isError: true, structuredContent: undefined };
      }
      const data = (await response.json()) as {
        isError?: boolean;
        structuredContent?: unknown;
      };
      return {
        isError: data.isError === true,
        structuredContent: data.structuredContent,
      };
    },

    async getMiniState(): Promise<MiniState | null> {
      try {
        const response = await requestEndpoint("/api/mini/state", { method: "GET" });
        if (!response.ok) return null;
        const data = (await response.json()) as Partial<MiniState>;
        const mode: MiniOnTopMode =
          data.onTopMode === "smart" || data.onTopMode === "always" || data.onTopMode === "off"
            ? data.onTopMode
            : data.alwaysOnTop === true
              ? "always"
              : "off";
        const rawBounds = data.bounds as Partial<MiniBounds> | undefined;
        const parsedBounds =
          rawBounds &&
          typeof rawBounds.width === "number" &&
          Number.isFinite(rawBounds.width) &&
          typeof rawBounds.height === "number" &&
          Number.isFinite(rawBounds.height)
            ? { width: Math.round(rawBounds.width), height: Math.round(rawBounds.height) }
            : null;
        return {
          onTopMode: mode,
          alwaysOnTop: mode !== "off",
          alwaysOnTopSupported: data.alwaysOnTopSupported === true,
          hideBorder: data.hideBorder === true,
          hideBorderSupported: data.hideBorderSupported === true,
          bounds: parsedBounds,
          prefs: sanitizeMiniPrefs(data.prefs) ?? { ...DEFAULT_MINI_PREFS },
          requestedConversationId:
            typeof data.requestedConversationId === "string" ? data.requestedConversationId : null,
          requestSeq: typeof data.requestSeq === "number" ? data.requestSeq : 0,
        };
      } catch {
        return null;
      }
    },

    async setAlwaysOnTop(
      pinned: boolean,
    ): Promise<{ ok: boolean; alwaysOnTop: boolean; supported: boolean }> {
      const res = await this.setOnTopMode(pinned ? "always" : "off");
      return {
        ok: res.ok,
        alwaysOnTop: res.mode !== "off",
        supported: res.supported,
      };
    },

    async setOnTopMode(
      mode: MiniOnTopMode,
    ): Promise<{ ok: boolean; mode: MiniOnTopMode; supported: boolean }> {
      try {
        const response = await requestEndpoint("/api/mini/pin", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode }),
        });
        if (!response.ok) {
          return { ok: false, mode: "off", supported: false };
        }
        const data = (await response.json()) as {
          ok?: boolean;
          onTopMode?: MiniOnTopMode;
          alwaysOnTop?: boolean;
          alwaysOnTopSupported?: boolean;
        };
        const resolvedMode: MiniOnTopMode =
          data.onTopMode === "smart" || data.onTopMode === "always" || data.onTopMode === "off"
            ? data.onTopMode
            : data.alwaysOnTop === true
              ? "always"
              : "off";
        return {
          ok: data.ok === true,
          mode: resolvedMode,
          supported: data.alwaysOnTopSupported === true,
        };
      } catch {
        return { ok: false, mode: "off", supported: false };
      }
    },

    async windowAction(
      action: MiniWindowAction,
      hideBorder?: boolean,
    ): Promise<{ ok: boolean; hideBorder?: boolean }> {
      try {
        const payload = action === "border" ? { action, hideBorder: Boolean(hideBorder) } : { action };
        const response = await requestEndpoint("/api/mini/window", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!response.ok) return { ok: false };
        const data = (await response.json()) as { ok?: boolean; hideBorder?: boolean };
        return {
          ok: data.ok === true,
          ...(typeof data.hideBorder === "boolean" ? { hideBorder: data.hideBorder } : {}),
        };
      } catch {
        return { ok: false };
      }
    },

    async saveWindowBounds(bounds: MiniBounds): Promise<{ ok: boolean; bounds?: MiniBounds }> {
      try {
        const response = await requestEndpoint("/api/mini/window", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "bounds",
            width: Math.round(bounds.width),
            height: Math.round(bounds.height),
          }),
        });
        if (!response.ok) return { ok: false };
        const data = (await response.json()) as { ok?: boolean; width?: number; height?: number };
        const saved =
          typeof data.width === "number" && typeof data.height === "number"
            ? { width: data.width, height: data.height }
            : undefined;
        return {
          ok: data.ok === true,
          ...(saved ? { bounds: saved } : {}),
        };
      } catch {
        return { ok: false };
      }
    },

    async saveMiniPrefs(prefs: MiniPrefs): Promise<{ ok: boolean; prefs?: MiniPrefs }> {
      try {
        const response = await requestEndpoint("/api/mini/prefs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prefs }),
        });
        if (!response.ok) return { ok: false };
        const data = (await response.json()) as { ok?: boolean; prefs?: unknown };
        const saved = sanitizeMiniPrefs(data.prefs);
        return {
          ok: data.ok === true,
          ...(saved ? { prefs: saved } : {}),
        };
      } catch {
        return { ok: false };
      }
    },

    startHeartbeat(onTick: (now: number) => void, intervalMs = 1_000): () => void {
      if (typeof Worker === "function") {
        try {
          const worker = new Worker("/mini-worker.js");
          worker.onmessage = (event: MessageEvent) => {
            const msg = event.data as { type?: string; now?: number } | null;
            if (msg?.type === "tick") {
              onTick(typeof msg.now === "number" ? msg.now : Date.now());
            }
          };
          worker.postMessage({ type: "start", intervalMs });
          return () => {
            try {
              worker.postMessage({ type: "stop" });
              worker.terminate();
            } catch {
              // Ignore teardown errors.
            }
          };
        } catch {
          // Fall back to timer below if worker creation is blocked.
        }
      }

      const id = globalThis.setInterval(() => onTick(Date.now()), Math.max(250, intervalMs));
      return () => globalThis.clearInterval(id);
    },
  };
}
