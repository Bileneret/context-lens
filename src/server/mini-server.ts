/**
 * Opt-in loopback-only HTTP server for the Context Tally floating mini window.
 *
 * Security invariants:
 * - Binds exclusively to `127.0.0.1` on an ephemeral port (`0`).
 * - Protects every route with strict `Host` and `Origin` loopback checks and a
 *   per-process 256-bit random session token compared in constant time.
 * - Never makes outbound network calls.
 * - Dispatches only the allowlisted local Context Tally tool handlers.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  DEFAULT_MINI_PREFS,
  sanitizeMiniPrefs,
  type MiniOnTopMode,
  type MiniPrefs,
} from "../shared/mini.ts";

export type { MiniOnTopMode };

export const MINI_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "show_context_usage",
  "refresh_context_usage",
  "save_view_settings",
  "get_context_diagnostics",
  "build_handoff_summary",
  "get_corpus_overview",
]);

const MAX_BODY_BYTES = 64 * 1024;
const TOKEN_HEADER = "x-context-tally-token";
const TOKEN_COOKIE = "ct_mini_token";

const MINI_WORKER_JS = `/* Same-origin heartbeat worker for Context Tally Mini. */
'use strict';
let tickTimer = null;
function startTicker(intervalMs) {
  const safeMs =
    Number.isFinite(Number(intervalMs)) && Number(intervalMs) >= 250
      ? Math.min(10000, Math.floor(Number(intervalMs)))
      : 1000;
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  tickTimer = setInterval(() => {
    try {
      self.postMessage({ type: 'tick', now: Date.now() });
    } catch {}
  }, safeMs);
}
self.onmessage = (ev) => {
  const msg = ev && ev.data && typeof ev.data === 'object' ? ev.data : null;
  if (!msg) return;
  if (msg.type === 'stop') {
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  } else if (msg.type === 'start') {
    startTicker(msg.intervalMs);
  }
};
startTicker(1000);
`;

export type MiniToolResponse = {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type: "text"; text: string }>;
};

export type MiniToolDispatcher = (
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<MiniToolResponse>;

export type MiniPinHandler = (pinned: boolean) => Promise<{
  ok: boolean;
  supported: boolean;
  alwaysOnTop: boolean;
  error?: string;
}>;

export type MiniOnTopModeHandler = (mode: MiniOnTopMode) => Promise<{
  ok: boolean;
  supported: boolean;
  mode: MiniOnTopMode;
  error?: string;
}>;

export type MiniPrefsHandler = (
  prefs: MiniPrefs,
) => Promise<{ ok: boolean; prefs?: MiniPrefs; error?: string }>;

export type MiniWindowActionRequest = {
  action: "drag" | "close" | "border" | "bounds";
  hideBorder?: boolean;
  width?: number;
  height?: number;
};

export type MiniWindowActionHandler = (
  req: MiniWindowActionRequest,
) => Promise<{ ok: boolean; hideBorder?: boolean; width?: number; height?: number; error?: string }>;

export type MiniServer = {
  readonly port: number;
  readonly token: string;
  readonly baseUrl: string;
  buildMiniUrl(opts?: { conversationId?: string | null; theme?: "light" | "dark" }): string;
  setAlwaysOnTopState(pinned: boolean): void;
  setOnTopModeState(mode: MiniOnTopMode): void;
  setOnTopSupportedState(supported: boolean): void;
  setHideBorderState(hideBorder: boolean): void;
  setBoundsState(bounds: { width: number; height: number }): void;
  setPrefsState(prefs: MiniPrefs): void;
  setRequestedConversation(conversationId: string | null): void;
  close(): Promise<void>;
};

function constantTimeTokenMatch(expected: string, actual: string | null | undefined): boolean {
  if (typeof actual !== "string" || actual.length !== expected.length) return false;
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(actual, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function readCookieToken(cookieHeader: string | undefined): string | null {
  if (typeof cookieHeader !== "string" || cookieHeader.length === 0) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (name === TOKEN_COOKIE) return part.slice(eq + 1).trim();
  }
  return null;
}

function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (typeof hostHeader !== "string" || hostHeader.trim().length === 0) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

function isAllowedOrigin(originHeader: string | undefined, port: number): boolean {
  if (originHeader === undefined) return true;
  const normalized = originHeader.trim().toLowerCase();
  return normalized === `http://127.0.0.1:${port}` || normalized === `http://localhost:${port}`;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  res.end(body);
}

function sendText(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(
  req: IncomingMessage,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (
      result: { ok: true; value: unknown } | { ok: false; status: number; error: string },
    ): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        req.pause();
        finish({ ok: false, status: 413, error: "payload_too_large" });
        return;
      }
      chunks.push(chunk);
    });

    req.on("error", () => finish({ ok: false, status: 400, error: "read_error" }));
    req.on("end", () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw.length === 0) {
        finish({ ok: true, value: {} });
        return;
      }
      try {
        finish({ ok: true, value: JSON.parse(raw) });
      } catch {
        finish({ ok: false, status: 400, error: "invalid_json" });
      }
    });
  });
}

function sendBodyError(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  error: string,
): void {
  if (status === 413) {
    res.setHeader("Connection", "close");
    sendJson(res, status, { error });
    res.once("finish", () => {
      try {
        req.destroy();
      } catch {
        // Connection already gone.
      }
    });
    return;
  }
  sendJson(res, status, { error });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function createMiniServer(opts: {
  loadHtml: () => string;
  dispatchTool: MiniToolDispatcher;
  setAlwaysOnTop?: MiniPinHandler;
  setOnTopMode?: MiniOnTopModeHandler;
  setOnPrefs?: MiniPrefsHandler;
  onWindowAction?: MiniWindowActionHandler;
  alwaysOnTopSupported?: boolean;
  initialAlwaysOnTop?: boolean;
  initialOnTopMode?: MiniOnTopMode;
  hideBorderSupported?: boolean;
  initialHideBorder?: boolean;
  initialBounds?: { width: number; height: number };
  initialPrefs?: MiniPrefs;
}): Promise<MiniServer> {
  const token = randomBytes(32).toString("hex");
  let alwaysOnTopSupported =
    opts.alwaysOnTopSupported ?? (process.platform === "win32" || process.platform === "darwin");
  let onTopMode: MiniOnTopMode = !alwaysOnTopSupported
    ? "off"
    : opts.initialOnTopMode ?? (opts.initialAlwaysOnTop ? "always" : "off");
  const hideBorderSupported = opts.hideBorderSupported ?? false;
  let hideBorder = Boolean(hideBorderSupported && (opts.initialHideBorder ?? false));
  let bounds: { width: number; height: number } | null =
    opts.initialBounds &&
    Number.isFinite(opts.initialBounds.width) &&
    Number.isFinite(opts.initialBounds.height)
      ? { width: Math.round(opts.initialBounds.width), height: Math.round(opts.initialBounds.height) }
      : null;
  let requestedConversationId: string | null = null;
  let requestSeq = 0;
  let prefs: MiniPrefs = sanitizeMiniPrefs(opts.initialPrefs) ?? { ...DEFAULT_MINI_PREFS };

  let boundPort = 0;

  const server = createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host, boundPort)) {
        sendJson(res, 403, { error: "forbidden_host" });
        return;
      }
      const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
      if (!isAllowedOrigin(origin, boundPort)) {
        sendJson(res, 403, { error: "forbidden_origin" });
        return;
      }

      const method = (req.method ?? "GET").toUpperCase();
      let parsed: URL;
      try {
        parsed = new URL(req.url ?? "/", `http://127.0.0.1:${boundPort}`);
      } catch {
        sendJson(res, 400, { error: "invalid_url" });
        return;
      }

      if (method === "GET" && parsed.pathname === "/mini-worker.js") {
        sendText(res, 200, "application/javascript; charset=utf-8", MINI_WORKER_JS);
        return;
      }

      if (method === "GET" && parsed.pathname === "/favicon.ico") {
        res.statusCode = 204;
        res.setHeader("Cache-Control", "no-store");
        res.end();
        return;
      }

      if (method === "GET" && (parsed.pathname === "/" || parsed.pathname === "/index.html")) {
        const queryToken = parsed.searchParams.get("token");
        const cookieToken = readCookieToken(req.headers.cookie);
        const queryValid = constantTimeTokenMatch(token, queryToken);
        const cookieValid = !queryValid && constantTimeTokenMatch(token, cookieToken);
        if (!queryValid && !cookieValid) {
          sendJson(res, 403, { error: "forbidden_token" });
          return;
        }
        sendText(res, 200, "text/html; charset=utf-8", opts.loadHtml(), {
          "Content-Security-Policy":
            "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          ...(queryValid
            ? { "Set-Cookie": `${TOKEN_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/` }
            : {}),
        });
        return;
      }

      const headerToken =
        typeof req.headers[TOKEN_HEADER] === "string" ? req.headers[TOKEN_HEADER] : undefined;
      if (!constantTimeTokenMatch(token, headerToken)) {
        sendJson(res, 403, { error: "forbidden_token" });
        return;
      }

      if (method === "GET" && parsed.pathname === "/api/mini/state") {
        sendJson(res, 200, {
          onTopMode,
          alwaysOnTop: onTopMode !== "off",
          alwaysOnTopSupported,
          hideBorder,
          hideBorderSupported,
          ...(bounds ? { bounds } : {}),
          prefs,
          requestedConversationId,
          requestSeq,
        });
        return;
      }

      if (method === "POST" && parsed.pathname === "/api/mini/pin") {
        const body = await readJsonBody(req);
        if (!body.ok) {
          sendBodyError(req, res, body.status, body.error);
          return;
        }
        if (!isPlainRecord(body.value)) {
          sendJson(res, 400, { error: "invalid_pin_payload" });
          return;
        }
        const requestedMode =
          body.value.mode === "smart" || body.value.mode === "always" || body.value.mode === "off"
            ? body.value.mode
            : typeof body.value.alwaysOnTop === "boolean"
              ? body.value.alwaysOnTop
                ? "always"
                : "off"
              : null;
        if (requestedMode === null) {
          sendJson(res, 400, { error: "invalid_pin_payload" });
          return;
        }
        if (!alwaysOnTopSupported || (!opts.setOnTopMode && !opts.setAlwaysOnTop)) {
          sendJson(res, 200, {
            ok: false,
            onTopMode: "off",
            alwaysOnTop: false,
            alwaysOnTopSupported: false,
            error: "unsupported_platform",
          });
          return;
        }
        if (opts.setOnTopMode) {
          const modeResult = await opts.setOnTopMode(requestedMode);
          if (modeResult.ok) onTopMode = modeResult.mode;
          sendJson(res, 200, {
            ok: modeResult.ok,
            onTopMode,
            alwaysOnTop: onTopMode !== "off",
            alwaysOnTopSupported: modeResult.supported,
            ...(modeResult.error ? { error: modeResult.error } : {}),
          });
          return;
        }
        const pinResult = await opts.setAlwaysOnTop!(requestedMode !== "off");
        if (pinResult.ok) onTopMode = pinResult.alwaysOnTop ? "always" : "off";
        sendJson(res, 200, {
          ok: pinResult.ok,
          onTopMode,
          alwaysOnTop: onTopMode !== "off",
          alwaysOnTopSupported: pinResult.supported,
          ...(pinResult.error ? { error: pinResult.error } : {}),
        });
        return;
      }

      if (method === "POST" && parsed.pathname === "/api/mini/window") {
        const body = await readJsonBody(req);
        if (!body.ok) {
          sendBodyError(req, res, body.status, body.error);
          return;
        }
        if (!isPlainRecord(body.value)) {
          sendJson(res, 400, { error: "invalid_window_action" });
          return;
        }
        const action = body.value.action;
        if (action !== "drag" && action !== "close" && action !== "border" && action !== "bounds") {
          sendJson(res, 400, { error: "invalid_window_action" });
          return;
        }
        if (action === "border" && typeof body.value.hideBorder !== "boolean") {
          sendJson(res, 400, { error: "invalid_border_flag" });
          return;
        }
        if (
          action === "bounds" &&
          (typeof body.value.width !== "number" ||
            !Number.isFinite(body.value.width) ||
            typeof body.value.height !== "number" ||
            !Number.isFinite(body.value.height))
        ) {
          sendJson(res, 400, { error: "invalid_bounds" });
          return;
        }
        if (!opts.onWindowAction) {
          sendJson(res, 200, { ok: false, hideBorder, error: "unsupported_platform" });
          return;
        }
        const actionReq: MiniWindowActionRequest =
          action === "border"
            ? { action, hideBorder: body.value.hideBorder as boolean }
            : action === "bounds"
              ? {
                  action,
                  width: body.value.width as number,
                  height: body.value.height as number,
                }
              : { action };
        const actionRes = await opts.onWindowAction(actionReq);
        if (actionRes.ok && typeof actionRes.hideBorder === "boolean") {
          hideBorder = hideBorderSupported && actionRes.hideBorder;
        }
        if (
          actionRes.ok &&
          typeof actionRes.width === "number" &&
          Number.isFinite(actionRes.width) &&
          typeof actionRes.height === "number" &&
          Number.isFinite(actionRes.height)
        ) {
          bounds = { width: Math.round(actionRes.width), height: Math.round(actionRes.height) };
        }
        sendJson(res, 200, {
          ok: actionRes.ok,
          hideBorder,
          ...(bounds ? { width: bounds.width, height: bounds.height } : {}),
          ...(actionRes.error ? { error: actionRes.error } : {}),
        });
        return;
      }

      if (method === "POST" && parsed.pathname === "/api/mini/prefs") {
        const body = await readJsonBody(req);
        if (!body.ok) {
          sendBodyError(req, res, body.status, body.error);
          return;
        }
        if (!isPlainRecord(body.value)) {
          sendJson(res, 400, { error: "invalid_prefs_payload" });
          return;
        }
        const nextPrefs = sanitizeMiniPrefs(body.value.prefs);
        if (nextPrefs === null) {
          sendJson(res, 400, { error: "invalid_prefs" });
          return;
        }
        if (!opts.setOnPrefs) {
          prefs = nextPrefs;
          sendJson(res, 200, { ok: true, prefs });
          return;
        }
        const prefsResult = await opts.setOnPrefs(nextPrefs);
        if (prefsResult.ok) {
          prefs = sanitizeMiniPrefs(prefsResult.prefs) ?? nextPrefs;
        }
        sendJson(res, 200, {
          ok: prefsResult.ok,
          prefs,
          ...(prefsResult.error ? { error: prefsResult.error } : {}),
        });
        return;
      }

      if (method === "POST" && parsed.pathname === "/api/tool") {
        const body = await readJsonBody(req);
        if (!body.ok) {
          sendBodyError(req, res, body.status, body.error);
          return;
        }
        if (!isPlainRecord(body.value) || typeof body.value.name !== "string") {
          sendJson(res, 400, { error: "invalid_tool_request" });
          return;
        }
        const toolName = body.value.name;
        if (!MINI_ALLOWED_TOOLS.has(toolName)) {
          sendJson(res, 400, { error: "tool_not_allowed" });
          return;
        }
        const toolArgs =
          body.value.arguments === undefined
            ? {}
            : isPlainRecord(body.value.arguments)
              ? body.value.arguments
              : null;
        if (toolArgs === null) {
          sendJson(res, 400, { error: "invalid_tool_arguments" });
          return;
        }

        const abortController = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) abortController.abort();
        });

        const result = await opts.dispatchTool(toolName, toolArgs, abortController.signal);
        if (res.writableEnded) return;
        sendJson(res, 200, {
          isError: result.isError === true,
          structuredContent: result.structuredContent ?? null,
        });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_error" });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      boundPort = typeof addr === "object" && addr !== null ? addr.port : 0;
      resolve();
    });
  });

  const baseUrl = `http://127.0.0.1:${boundPort}`;

  return {
    get port(): number {
      return boundPort;
    },
    token,
    baseUrl,
    buildMiniUrl(urlOpts = {}): string {
      const url = new URL("/", baseUrl);
      url.searchParams.set("surface", "mini");
      url.searchParams.set("token", token);
      if (urlOpts.theme === "dark" || urlOpts.theme === "light") {
        url.searchParams.set("theme", urlOpts.theme);
      }
      if (typeof urlOpts.conversationId === "string" && urlOpts.conversationId.trim().length > 0) {
        url.searchParams.set("conversationId", urlOpts.conversationId.trim());
      }
      return url.toString();
    },
    setAlwaysOnTopState(pinned: boolean): void {
      onTopMode = alwaysOnTopSupported && pinned ? "always" : "off";
    },
    setOnTopModeState(mode: MiniOnTopMode): void {
      onTopMode = alwaysOnTopSupported ? mode : "off";
    },
    setOnTopSupportedState(supported: boolean): void {
      alwaysOnTopSupported = supported;
      if (!supported) onTopMode = "off";
    },
    setHideBorderState(nextHideBorder: boolean): void {
      hideBorder = Boolean(hideBorderSupported && nextHideBorder);
    },
    setBoundsState(nextBounds: { width: number; height: number }): void {
      if (Number.isFinite(nextBounds.width) && Number.isFinite(nextBounds.height)) {
        bounds = { width: Math.round(nextBounds.width), height: Math.round(nextBounds.height) };
      }
    },
    setPrefsState(nextPrefs: MiniPrefs): void {
      const sanitized = sanitizeMiniPrefs(nextPrefs);
      if (sanitized !== null) prefs = sanitized;
    },
    setRequestedConversation(conversationId: string | null): void {
      requestedConversationId =
        typeof conversationId === "string" && conversationId.trim().length > 0
          ? conversationId.trim()
          : null;
      requestSeq += 1;
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
