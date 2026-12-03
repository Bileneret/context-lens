import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { t, type MessageKey } from "../src/ui/i18n.ts";
import {
  createMiniBridge,
  isLoopbackHostname,
  MINI_FETCH_TIMEOUT_MS,
  parseMiniLaunchParams,
  scrubTokenFromUrl,
} from "../src/ui/mini-bridge.ts";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));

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

    // After token scrub + F5 reload, fallback storedToken keeps mini mode active.
    assert.deepEqual(
      parseMiniLaunchParams("?surface=mini&theme=dark", "127.0.0.1", "stored-tok"),
      {
        isMini: true,
        token: "stored-tok",
        theme: "dark",
        conversationId: null,
      },
    );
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

describe("mini surface UI adaptation", () => {
  it("provides EN and RU localized strings for mini window controls", () => {
    const keys = [
      "controls.miniWindow",
      "controls.miniOpening",
      "controls.miniFailed",
      "mini.pinOnTop",
      "mini.unpinOnTop",
      "mini.pinFailed",
    ] as unknown as MessageKey[];
    for (const key of keys) {
      assert.ok(t("en", key).length > 0, `missing EN string for ${key}`);
      assert.ok(t("ru", key).length > 0, `missing RU string for ${key}`);
      assert.notEqual(t("en", key), t("ru", key), `expected distinct RU translation for ${key}`);
    }
  });

  it("includes mini pin button in index.html and mini surface rules in styles.css", () => {
    const html = readFileSync(path.join(projectRoot, "src", "ui", "index.html"), "utf8");
    assert.ok(html.includes('id="mini-pin-btn"'), "index.html must include #mini-pin-btn");

    const css = readFileSync(path.join(projectRoot, "src", "ui", "styles.css"), "utf8");
    assert.ok(css.includes(':root[data-surface="mini"]'), "styles.css must style data-surface=mini");
    assert.ok(
      css.includes(':root:not([data-surface="mini"])'),
      "short-height media query must not hide controls in mini surface",
    );
    assert.ok(
      css.includes(':root[data-surface="mini"] .tally-alert__action'),
      "styles.css must hide alert action buttons in mini surface",
    );
    assert.ok(
      css.includes(':root[data-surface="mini"] .tally-handoff'),
      "styles.css must hide handoff panel in mini surface",
    );

    const mainTs = readFileSync(path.join(projectRoot, "src", "ui", "main.ts"), "utf8");
    assert.ok(
      mainTs.includes("if (miniSurface) return;"),
      "main.ts must guard interactive drawers/actions in mini mode",
    );
    assert.ok(
      mainTs.includes('setText(connectionStatus, t(state.locale, "status.disconnected"))'),
      "main.ts must reflect disconnected status on mini poll failures",
    );
  });
});
