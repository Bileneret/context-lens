import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, describe, it } from "node:test";
import { createMiniServer, MINI_ALLOWED_TOOLS, type MiniServer } from "../src/server/mini-server.ts";

const activeServers: MiniServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.close();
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
      alwaysOnTop: true,
      alwaysOnTopSupported: true,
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
      alwaysOnTop: false,
      alwaysOnTopSupported: true,
    });
    assert.deepEqual(pinCalls, [false]);
  });
});
