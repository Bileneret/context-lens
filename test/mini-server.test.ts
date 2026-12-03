import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createMiniServer, MINI_ALLOWED_TOOLS, type MiniServer } from "../src/server/mini-server.ts";
import { DEFAULT_MINI_PREFS } from "../src/shared/mini.ts";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const serverBundlePath = path.join(projectRoot, "dist", "server.mjs");
const PROTOCOL_VERSION = "2025-06-18";

const activeServers: MiniServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function rawRequest(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

describe("mini loopback HTTP server", () => {
  it("binds to 127.0.0.1, serves HTML with security headers, and enforces token + Host/Origin", async () => {
    const server = await createMiniServer({
      loadHtml: () => "<!doctype html><title>Context Tally</title><p>ok</p>",
      dispatchTool: async () => ({ isError: false, structuredContent: { ok: true } }),
      alwaysOnTopSupported: true,
      initialAlwaysOnTop: true,
    });
    activeServers.push(server);

    assert.ok(server.port > 0);
    assert.match(server.token, /^[0-9a-f]{64}$/);
    assert.equal(server.baseUrl, `http://127.0.0.1:${server.port}`);

    // Valid token -> 200 HTML + strict headers.
    const url = new URL(server.buildMiniUrl({ conversationId: "chat-1", theme: "dark" }));
    assert.equal(url.searchParams.get("surface"), "mini");
    assert.equal(url.searchParams.get("conversationId"), "chat-1");
    assert.equal(url.searchParams.get("theme"), "dark");

    const ok = await rawRequest({
      port: server.port,
      path: `${url.pathname}${url.search}`,
    });
    assert.equal(ok.status, 200);
    assert.match(String(ok.headers["content-type"]), /^text\/html/);
    assert.equal(ok.headers["x-content-type-options"], "nosniff");
    assert.equal(ok.headers["referrer-policy"], "no-referrer");
    assert.equal(ok.headers["cache-control"], "no-store");
    assert.match(String(ok.headers["content-security-policy"]), /connect-src 'self'/);
    assert.equal(ok.body, "<!doctype html><title>Context Tally</title><p>ok</p>");

    // Missing / wrong token -> 403.
    const noToken = await rawRequest({ port: server.port, path: "/?surface=mini" });
    assert.equal(noToken.status, 403);
    const badToken = await rawRequest({
      port: server.port,
      path: "/?surface=mini&token=deadbeef",
    });
    assert.equal(badToken.status, 403);

    // Non-loopback Host -> 403.
    const badHost = await rawRequest({
      port: server.port,
      path: `${url.pathname}${url.search}`,
      headers: { Host: "evil.example:1234" },
    });
    assert.equal(badHost.status, 403);

    // Non-loopback Origin -> 403.
    const badOrigin = await rawRequest({
      port: server.port,
      path: "/api/mini/state",
      headers: {
        Origin: "https://evil.example",
        "X-Context-Tally-Token": server.token,
      },
    });
    assert.equal(badOrigin.status, 403);
  });

  it("serves same-origin heartbeat worker script", async () => {
    const server = await createMiniServer({
      loadHtml: () => "<html></html>",
      dispatchTool: async () => ({ structuredContent: {} }),
    });
    activeServers.push(server);

    const res = await rawRequest({ port: server.port, path: "/mini-worker.js" });
    assert.equal(res.status, 200);
    assert.match(String(res.headers["content-type"]), /javascript/);
    assert.ok(res.body.includes("setInterval"));
    assert.ok(res.body.includes("postMessage"));
  });

  it("dispatches allowlisted tools with token guard and rejects invalid/oversized requests", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const server = await createMiniServer({
      loadHtml: () => "<html></html>",
      dispatchTool: async (name, args) => {
        calls.push({ name, args });
        return { isError: false, structuredContent: { echoed: name, args } };
      },
    });
    activeServers.push(server);

    assert.equal(MINI_ALLOWED_TOOLS.has("refresh_context_usage"), true);
    assert.equal(MINI_ALLOWED_TOOLS.has("open_mini_window"), false);

    // Unauthenticated POST -> 403.
    const unauth = await rawRequest({
      port: server.port,
      method: "POST",
      path: "/api/tool",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "refresh_context_usage", arguments: {} }),
    });
    assert.equal(unauth.status, 403);

    // Valid POST -> 200.
    const valid = await rawRequest({
      port: server.port,
      method: "POST",
      path: "/api/tool",
      headers: {
        "Content-Type": "application/json",
        "X-Context-Tally-Token": server.token,
      },
      body: JSON.stringify({
        name: "refresh_context_usage",
        arguments: { lastRevision: "rev-1" },
      }),
    });
    assert.equal(valid.status, 200);
    const parsed = JSON.parse(valid.body) as { isError: boolean; structuredContent: unknown };
    assert.equal(parsed.isError, false);
    assert.deepEqual(parsed.structuredContent, {
      echoed: "refresh_context_usage",
      args: { lastRevision: "rev-1" },
    });
    assert.equal(calls.length, 1);

    // Disallowed tool -> 400.
    const disallowed = await rawRequest({
      port: server.port,
      method: "POST",
      path: "/api/tool",
      headers: {
        "Content-Type": "application/json",
        "X-Context-Tally-Token": server.token,
      },
      body: JSON.stringify({ name: "open_mini_window", arguments: {} }),
    });
    assert.equal(disallowed.status, 400);

    // Oversized body (> 64 KiB) -> 413.
    const huge = await rawRequest({
      port: server.port,
      method: "POST",
      path: "/api/tool",
      headers: {
        "Content-Type": "application/json",
        "X-Context-Tally-Token": server.token,
      },
      body: "a".repeat(70 * 1024),
    });
    assert.equal(huge.status, 413);
    assert.equal(huge.headers["connection"], "close");

    // Malformed JSON -> 400.
    const badJson = await rawRequest({
      port: server.port,
      method: "POST",
      path: "/api/tool",
      headers: {
        "Content-Type": "application/json",
        "X-Context-Tally-Token": server.token,
      },
      body: "{bad",
    });
    assert.equal(badJson.status, 400);
  });

  it("tracks mini state, requested conversation sequence, and always-on-top toggles", async () => {
    const pinCalls: boolean[] = [];
    const server = await createMiniServer({
      loadHtml: () => "<html></html>",
      dispatchTool: async () => ({ structuredContent: {} }),
      alwaysOnTopSupported: true,
      initialAlwaysOnTop: true,
      setAlwaysOnTop: async (pinned) => {
        pinCalls.push(pinned);
        return { ok: true, supported: true, alwaysOnTop: pinned };
      },
    });
    activeServers.push(server);

    server.setRequestedConversation("chat-next");
    const stateRes = await rawRequest({
      port: server.port,
      path: "/api/mini/state",
      headers: { "X-Context-Tally-Token": server.token },
    });
    assert.equal(stateRes.status, 200);
    assert.deepEqual(JSON.parse(stateRes.body), {
      onTopMode: "always",
      alwaysOnTop: true,
      alwaysOnTopSupported: true,
      hideBorder: false,
      hideBorderSupported: false,
      prefs: { ...DEFAULT_MINI_PREFS },
      requestedConversationId: "chat-next",
      requestSeq: 1,
    });

    const pinRes = await rawRequest({
      port: server.port,
      method: "POST",
      path: "/api/mini/pin",
      headers: {
        "Content-Type": "application/json",
        "X-Context-Tally-Token": server.token,
      },
      body: JSON.stringify({ alwaysOnTop: false }),
    });
    assert.equal(pinRes.status, 200);
    assert.deepEqual(JSON.parse(pinRes.body), {
      ok: true,
      onTopMode: "off",
      alwaysOnTop: false,
      alwaysOnTopSupported: true,
    });
    assert.deepEqual(pinCalls, [false]);
  });

  it("persists mini section preferences through /api/mini/prefs", async () => {
    const seen: unknown[] = [];
    const server = await createMiniServer({
      loadHtml: () => "<html></html>",
      dispatchTool: async () => ({ structuredContent: {} }),
      initialPrefs: { ...DEFAULT_MINI_PREFS, showCache: false },
      setOnPrefs: async (prefs) => {
        seen.push(prefs);
        return { ok: true, prefs };
      },
    });
    activeServers.push(server);

    const state = await rawRequest({
      port: server.port,
      path: "/api/mini/state",
      headers: { "X-Context-Tally-Token": server.token },
    });
    assert.equal((JSON.parse(state.body) as { prefs: { showCache: boolean } }).prefs.showCache, false);

    const validPrefs = { ...DEFAULT_MINI_PREFS, showGrowth: true, barStyle: "grid" };
    const valid = await rawRequest({
      port: server.port,
      method: "POST",
      path: "/api/mini/prefs",
      headers: {
        "Content-Type": "application/json",
        "X-Context-Tally-Token": server.token,
      },
      body: JSON.stringify({ prefs: validPrefs }),
    });
    assert.equal(valid.status, 200);
    assert.equal(seen.length, 1);
    const after = await rawRequest({
      port: server.port,
      path: "/api/mini/state",
      headers: { "X-Context-Tally-Token": server.token },
    });
    assert.deepEqual(
      (JSON.parse(after.body) as { prefs: unknown }).prefs,
      validPrefs,
    );

    for (const badPayload of [
      { prefs: { showBar: "yes" } },
      { prefs: { ...DEFAULT_MINI_PREFS, unknownKey: true } },
      { prefs: { ...DEFAULT_MINI_PREFS, barStyle: "dots" } },
    ]) {
      const bad = await rawRequest({
        port: server.port,
        method: "POST",
        path: "/api/mini/prefs",
        headers: {
          "Content-Type": "application/json",
          "X-Context-Tally-Token": server.token,
        },
        body: JSON.stringify(badPayload),
      });
      assert.equal(bad.status, 400, `expected 400 for ${JSON.stringify(badPayload)}`);
    }

    const unauth = await rawRequest({
      port: server.port,
      method: "POST",
      path: "/api/mini/prefs",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prefs: validPrefs }),
    });
    assert.equal(unauth.status, 403);
  });

  it("handles /api/mini/pin modes (smart/always/off) and /api/mini/window actions", async () => {
    const modeCalls: string[] = [];
    const windowActions: Array<{
      action: string;
      hideBorder?: boolean;
      width?: number;
      height?: number;
    }> = [];
    const server = await createMiniServer({
      loadHtml: () => "<html></html>",
      dispatchTool: async () => ({ structuredContent: {} }),
      alwaysOnTopSupported: true,
      initialOnTopMode: "smart",
      hideBorderSupported: true,
      initialHideBorder: true,
      initialBounds: { width: 360, height: 420 },
      setOnTopMode: async (mode) => {
        modeCalls.push(mode);
        return { ok: true, supported: true, mode };
      },
      onWindowAction: async (req) => {
        windowActions.push(req);
        if (req.action === "bounds") {
          return { ok: true, width: req.width, height: req.height };
        }
        return { ok: true, hideBorder: req.hideBorder ?? true };
      },
    });
    activeServers.push(server);

    const modeRes = await rawRequest({
      port: server.port,
      method: "POST",
      path: "/api/mini/pin",
      headers: { "Content-Type": "application/json", "X-Context-Tally-Token": server.token },
      body: JSON.stringify({ mode: "smart" }),
    });
    assert.equal(modeRes.status, 200);
    assert.deepEqual(JSON.parse(modeRes.body), {
      ok: true,
      onTopMode: "smart",
      alwaysOnTop: true,
      alwaysOnTopSupported: true,
    });

    const dragRes = await rawRequest({
      port: server.port,
      method: "POST",
      path: "/api/mini/window",
      headers: { "Content-Type": "application/json", "X-Context-Tally-Token": server.token },
      body: JSON.stringify({ action: "drag" }),
    });
    assert.equal(dragRes.status, 200);

    const borderRes = await rawRequest({
      port: server.port,
      method: "POST",
      path: "/api/mini/window",
      headers: { "Content-Type": "application/json", "X-Context-Tally-Token": server.token },
      body: JSON.stringify({ action: "border", hideBorder: false }),
    });
    assert.equal(borderRes.status, 200);
    assert.equal((JSON.parse(borderRes.body) as { hideBorder: boolean }).hideBorder, false);

    const boundsRes = await rawRequest({
      port: server.port,
      method: "POST",
      path: "/api/mini/window",
      headers: { "Content-Type": "application/json", "X-Context-Tally-Token": server.token },
      body: JSON.stringify({ action: "bounds", width: 440, height: 510 }),
    });
    assert.equal(boundsRes.status, 200);
    assert.deepEqual(
      {
        width: (JSON.parse(boundsRes.body) as { width: number }).width,
        height: (JSON.parse(boundsRes.body) as { height: number }).height,
      },
      { width: 440, height: 510 },
    );

    const badAction = await rawRequest({
      port: server.port,
      method: "POST",
      path: "/api/mini/window",
      headers: { "Content-Type": "application/json", "X-Context-Tally-Token": server.token },
      body: JSON.stringify({ action: "exec_shell" }),
    });
    assert.equal(badAction.status, 400);

    assert.deepEqual(modeCalls, ["smart"]);
    assert.deepEqual(windowActions, [
      { action: "drag" },
      { action: "border", hideBorder: false },
      { action: "bounds", width: 440, height: 510 },
    ]);
  });

  it("supports browser F5 reload via HttpOnly SameSite=Strict cookie and closes keep-alive sockets promptly", async () => {
    const server = await createMiniServer({
      loadHtml: () => "<!doctype html><title>Context Tally</title>",
      dispatchTool: async () => ({ structuredContent: {} }),
    });
    activeServers.push(server);

    const first = await rawRequest({
      port: server.port,
      path: `/?surface=mini&token=${server.token}`,
      headers: { Connection: "keep-alive" },
    });
    assert.equal(first.status, 200);
    const setCookie = first.headers["set-cookie"]?.[0] ?? "";
    assert.ok(setCookie.includes("HttpOnly"), "expected HttpOnly cookie");
    assert.ok(setCookie.includes("SameSite=Strict"), "expected SameSite=Strict cookie");

    const cookiePair = setCookie.split(";")[0] ?? "";
    const reloaded = await rawRequest({
      port: server.port,
      path: "/?surface=mini",
      headers: { Cookie: cookiePair, Connection: "keep-alive" },
    });
    assert.equal(reloaded.status, 200);

    // Keep an idle keep-alive agent open and ensure server.close() still finishes fast.
    const agent = new http.Agent({ keepAlive: true });
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: server.port,
          path: "/mini-worker.js",
          agent,
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve());
        },
      );
      req.on("error", reject);
      req.end();
    });

    const started = Date.now();
    await server.close();
    const elapsed = Date.now() - started;
    agent.destroy();
    activeServers.pop();
    assert.ok(elapsed < 1_000, `server.close() stalled for ${elapsed}ms with keep-alive socket`);
  });
});

class MiniMcpTestClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private stderrText = "";
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor(env: NodeJS.ProcessEnv, args: string[]) {
    this.child = spawn(process.execPath, [serverBundlePath, ...args], {
      cwd: projectRoot,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrText += chunk;
    });
  }

  get stderr(): string {
    return this.stderrText;
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const idx = this.buffer.indexOf("\n");
      if (idx < 0) return;
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        continue;
      }
      if (typeof msg.id !== "number") continue;
      const entry = this.pending.get(msg.id);
      if (!entry) continue;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message ?? "mcp error"));
      else entry.resolve(msg.result);
    }
  }

  request<T>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }, 10_000);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method: string, params?: unknown): void {
    const payload = { jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async close(): Promise<void> {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("closed"));
    }
    this.pending.clear();
    this.child.stdin.end();
    this.child.kill();
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("MCP open_mini_window tool and --mini CLI mode", () => {
  it("registers open_mini_window as app-only and logs path-free structured stderr", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "context-tally-mini-mcp-"));
    tempDirs.push(root);
    const dataDir = path.join(root, "data");
    const geminiDir = path.join(root, "gemini");

    const client = new MiniMcpTestClient(
      {
        ...process.env,
        CONTEXT_TALLY_GEMINI_DIR: geminiDir,
        CONTEXT_TALLY_DISABLE_OS_POPOUT: "1",
      },
      [`--data-dir=${dataDir}`],
    );
    try {
      await client.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "mini-test", version: "0.0.0" },
      });
      client.notify("notifications/initialized");

      const list = await client.request<{
        tools: Array<{ name: string; _meta?: { ui?: { visibility?: string[] } } }>;
      }>("tools/list");
      const miniTool = list.tools.find((t) => t.name === "open_mini_window");
      assert.ok(miniTool, "open_mini_window tool should be registered");
      assert.deepEqual(miniTool._meta?.ui?.visibility, ["app"]);

      const call = await client.request<{
        structuredContent?: { kind?: string; ok?: boolean; error?: string };
      }>("tools/call", {
        name: "open_mini_window",
        arguments: { conversationId: "chat-42", theme: "dark" },
      });
      assert.equal(call.structuredContent?.kind, "mini_window");
      assert.equal(call.structuredContent?.ok, false);
      assert.equal(call.structuredContent?.error, "suppressed_in_test");
    } finally {
      await client.close();
    }

    const lines = client.stderr
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.includes("ExperimentalWarning") && !l.startsWith("(Use `node"));
    assert.ok(
      lines.some((line) => (JSON.parse(line) as { event?: string }).event === "mini_window"),
      "expected structured mini_window log line on stderr",
    );
    for (const line of lines) {
      assert.equal(line.includes("chat-42"), false);
      assert.equal(line.includes(root), false);
    }
  });

  it("starts standalone loopback server with --mini --no-open and exits cleanly on SIGTERM", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "context-tally-mini-cli-"));
    tempDirs.push(root);
    const dataDir = path.join(root, "data");
    const geminiDir = path.join(root, "gemini");

    const child = spawn(
      process.execPath,
      [serverBundlePath, "--mini", "--no-open", `--data-dir=${dataDir}`],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          CONTEXT_TALLY_GEMINI_DIR: geminiDir,
          CONTEXT_TALLY_DISABLE_OS_POPOUT: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stderr = "";
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      stdout += c;
    });
    child.stderr.setEncoding("utf8");
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`--mini timed out; stderr=${stderr}`)), 6_000);
      child.stderr.on("data", (c: string) => {
        stderr += c;
        if (stderr.includes('"event":"mini_window"')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`--mini exited early with code ${code}; stderr=${stderr}`));
      });
    });

    try {
      await ready;
      assert.equal(stdout, "");
    } finally {
      child.kill();
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        setTimeout(() => resolve(), 500);
      });
    }
  });

  it(
    "exits cleanly on SIGTERM in stdio MCP mode",
    { skip: process.platform === "win32" },
    async () => {
      const root = mkdtempSync(path.join(tmpdir(), "context-tally-mini-sigterm-"));
      tempDirs.push(root);
      const child = spawn(process.execPath, [serverBundlePath, `--data-dir=${path.join(root, "data")}`], {
        cwd: projectRoot,
        env: {
          ...process.env,
          CONTEXT_TALLY_GEMINI_DIR: path.join(root, "gemini"),
          CONTEXT_TALLY_DISABLE_OS_POPOUT: "1",
        },
        stdio: ["pipe", "ignore", "pipe"],
      });
      const exited = new Promise<number | null>((resolve) => {
        child.once("exit", (code) => resolve(code));
      });
      await new Promise((resolve) => setTimeout(resolve, 700));
      child.kill("SIGTERM");
      const code = await Promise.race([
        exited,
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 3_000)),
      ]);
      if (code === "timeout") {
        try {
          child.kill();
        } catch {
          // Already gone.
        }
      }
      assert.equal(code, 0);
    },
  );
});
