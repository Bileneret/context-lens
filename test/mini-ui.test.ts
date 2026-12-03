import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createMiniBridge,
  isLoopbackHostname,
  MINI_FETCH_TIMEOUT_MS,
  parseMiniLaunchParams,
  scrubTokenFromUrl,
} from "../src/ui/mini-bridge.ts";

describe("mini-bridge URL parsing and token scrubbing", () => {
  it("detects loopback hostnames and valid mini launch parameters", () => {
    assert.equal(isLoopbackHostname("127.0.0.1"), true);
    assert.equal(isLoopbackHostname("localhost"), true);
    assert.equal(isLoopbackHostname("::1"), true);
    assert.equal(isLoopbackHostname("[::1]"), true);
    assert.equal(isLoopbackHostname("example.com"), false);

    assert.deepEqual(
      parseMiniLaunchParams(
        "?surface=mini&token=abc123&theme=dark&conversationId=chat-1",
        "127.0.0.1",
      ),
      {
        isMini: true,
        token: "abc123",
        theme: "dark",
        conversationId: "chat-1",
      },
    );

    // Non-loopback, wrong surface, or missing token -> not mini.
    assert.equal(
      parseMiniLaunchParams("?surface=mini&token=abc123", "example.com").isMini,
      false,
    );
    assert.equal(parseMiniLaunchParams("?surface=inline&token=abc123", "127.0.0.1").isMini, false);
    assert.equal(parseMiniLaunchParams("?surface=mini", "127.0.0.1").isMini, false);
  });

  it("scrubs token from URL while preserving surface and theme", () => {
    const scrubbed = scrubTokenFromUrl(
      "http://127.0.0.1:41234/?surface=mini&token=supersecret&theme=dark&conversationId=c1",
    );
    assert.equal(scrubbed.includes("supersecret"), false);
    assert.equal(scrubbed.includes("token="), false);
    assert.ok(scrubbed.includes("surface=mini"));
    assert.ok(scrubbed.includes("theme=dark"));
    assert.ok(scrubbed.includes("conversationId=c1"));
  });
});

describe("mini-bridge transport and timeout handling", () => {
  it("calls /api/tool with X-Context-Tally-Token and /api/mini/pin", async () => {
    assert.equal(MINI_FETCH_TIMEOUT_MS, 6_500);
    const seen: Array<{ url: string; method: string; token: string | null; body: string | null }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      seen.push({
        url: String(input),
        method: init?.method ?? "GET",
        token: headers.get("x-context-tally-token"),
        body: typeof init?.body === "string" ? init.body : null,
      });
      if (String(input) === "/api/mini/pin") {
        return new Response(
          JSON.stringify({ ok: true, alwaysOnTop: true, alwaysOnTopSupported: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ isError: false, structuredContent: { revision: "r2" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const bridge = createMiniBridge(
      { isMini: true, token: "tok-99", theme: "dark", conversationId: null },
      { fetchFn: fakeFetch },
    );

    const toolRes = await bridge.callServerTool({
      name: "refresh_context_usage",
      arguments: { lastRevision: "r1" },
    });
    assert.equal(toolRes.isError, false);
    assert.deepEqual(toolRes.structuredContent, { revision: "r2" });

    const pinRes = await bridge.setAlwaysOnTop(true);
    assert.deepEqual(pinRes, { ok: true, alwaysOnTop: true, supported: true });

    assert.equal(seen[0]?.url, "/api/tool");
    assert.equal(seen[0]?.method, "POST");
    assert.equal(seen[0]?.token, "tok-99");
    assert.equal(seen[1]?.url, "/api/mini/pin");
    assert.equal(seen[1]?.token, "tok-99");
  });

  it("aborts hung fetches after timeoutMs so polling cannot deadlock", async () => {
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });

    const bridge = createMiniBridge(
      { isMini: true, token: "tok-99", theme: null, conversationId: null },
      { fetchFn: hangingFetch, timeoutMs: 40 },
    );

    await assert.rejects(
      () => bridge.callServerTool({ name: "refresh_context_usage", arguments: {} }),
      /aborted/,
    );
  });
});
