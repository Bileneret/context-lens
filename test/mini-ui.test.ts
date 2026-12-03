import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { t, type MessageKey } from "../src/ui/i18n.ts";
import {
  DEFAULT_MINI_PREFS,
  formatMiniWindowTitle,
  loadMiniPrefs,
  MINI_WINDOW_TITLE_SUFFIX,
  saveMiniPrefs,
} from "../src/ui/components/MiniView.ts";
import {
  computeNextMiniBounds,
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

  it("computes drift-free next mini bounds from viewport resize deltas", () => {
    assert.equal(
      computeNextMiniBounds({
        configured: { width: 360, height: 420 },
        baselineViewport: { width: 346, height: 382 },
        currentViewport: { width: 346, height: 383 },
      }),
      null,
    );
    assert.equal(
      computeNextMiniBounds({
        configured: { width: 360, height: 420 },
        baselineViewport: { width: 346, height: 382 },
        currentViewport: { width: 0, height: 0 },
      }),
      null,
    );
    assert.deepEqual(
      computeNextMiniBounds({
        configured: { width: 360, height: 420 },
        baselineViewport: { width: 346, height: 382 },
        currentViewport: { width: 446, height: 462 },
      }),
      { width: 460, height: 500 },
    );
    assert.deepEqual(
      computeNextMiniBounds({
        configured: { width: 360, height: 420 },
        baselineViewport: { width: 346, height: 382 },
        currentViewport: { width: 1200, height: 200 },
      }),
      { width: 900, height: 238 },
    );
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
          JSON.stringify({ ok: true, onTopMode: "always", alwaysOnTop: true, alwaysOnTopSupported: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (String(input) === "/api/mini/window") {
        return new Response(
          JSON.stringify({ ok: true, hideBorder: false }),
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

    const winRes = await bridge.windowAction("border", false);
    assert.deepEqual(winRes, { ok: true, hideBorder: false });

    assert.equal(seen[0]?.url, "/api/tool");
    assert.equal(seen[0]?.method, "POST");
    assert.equal(seen[0]?.token, "tok-99");
    assert.equal(seen[1]?.url, "/api/mini/pin");
    assert.equal(seen[1]?.token, "tok-99");
    assert.equal(seen[2]?.url, "/api/mini/window");
    assert.equal(seen[2]?.token, "tok-99");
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
  it("provides EN and RU localized strings for mini window controls and settings", () => {
    const keys = [
      "controls.miniWindow",
      "controls.miniOpening",
      "controls.miniFailed",
      "mini.pinFailed",
      "mini.settings",
      "mini.back",
      "mini.usedPercent",
      "mini.sectionsTitle",
      "mini.section.bar",
      "mini.section.categories",
      "mini.section.badges",
      "mini.section.scale",
      "mini.section.cache",
      "mini.section.alerts",
      "mini.section.controls",
      "mini.section.growth",
      "mini.section.cacheDetails",
      "mini.section.heavySteps",
      "mini.section.toolsPanel",
      "mini.section.fullSettings",
      "mini.barStyle",
      "mini.windowTitle",
      "mini.onTopLabel",
      "mini.onTop.always",
      "mini.onTop.off",
      "mini.hideBorder",
      "mini.cacheCompact",
    ] as unknown as MessageKey[];
    for (const key of keys) {
      assert.ok(t("en", key).length > 0, `missing EN string for ${key}`);
      assert.ok(t("ru", key).length > 0, `missing RU string for ${key}`);
      assert.notEqual(t("en", key), t("ru", key), `expected distinct RU translation for ${key}`);
    }
    assert.equal(t("en", "mini.onTop.smart" as MessageKey), "Antigravity");
    assert.equal(t("ru", "mini.onTop.smart" as MessageKey), "Antigravity");
  });

  it("persists and salvages MiniView visibility preferences", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    assert.deepEqual(loadMiniPrefs(storage), DEFAULT_MINI_PREFS);
    assert.equal(DEFAULT_MINI_PREFS.showGrowth, false);
    assert.equal(DEFAULT_MINI_PREFS.showCacheDetails, false);
    assert.equal(DEFAULT_MINI_PREFS.showHeavySteps, false);
    assert.equal(DEFAULT_MINI_PREFS.showToolsPanel, false);
    assert.equal(DEFAULT_MINI_PREFS.showFullSettings, false);
    assert.equal(DEFAULT_MINI_PREFS.barStyle, "bar");
    saveMiniPrefs(
      {
        ...DEFAULT_MINI_PREFS,
        showBadges: false,
        showCache: false,
        showGrowth: true,
        barStyle: "grid",
      },
      storage,
    );
    const loaded = loadMiniPrefs(storage);
    assert.equal(loaded.showBadges, false);
    assert.equal(loaded.showCache, false);
    assert.equal(loaded.showCategories, true);
    assert.equal(loaded.showGrowth, true);
    assert.equal(loaded.barStyle, "grid");

    store.set(
      "context-tally:mini-prefs-v1",
      JSON.stringify({ barStyle: "invalid", showGrowth: true }),
    );
    const salvaged = loadMiniPrefs(storage);
    assert.equal(salvaged.barStyle, "bar");
    assert.equal(salvaged.showGrowth, true);

    store.set("context-tally:mini-prefs-v1", "{bad json");
    assert.deepEqual(loadMiniPrefs(storage), DEFAULT_MINI_PREFS);
  });

  it("formats native OS titlebar text with chat title prefix and matching suffix", () => {
    assert.equal(formatMiniWindowTitle(null), MINI_WINDOW_TITLE_SUFFIX);
    assert.equal(formatMiniWindowTitle("   "), MINI_WINDOW_TITLE_SUFFIX);
    assert.equal(
      formatMiniWindowTitle("Refactor auth\nflow"),
      `Refactor auth flow — ${MINI_WINDOW_TITLE_SUFFIX}`,
    );
    assert.equal(formatMiniWindowTitle(MINI_WINDOW_TITLE_SUFFIX), MINI_WINDOW_TITLE_SUFFIX);
    const longTitle = "A".repeat(120);
    const formatted = formatMiniWindowTitle(longTitle);
    assert.ok(formatted.endsWith(`… — ${MINI_WINDOW_TITLE_SUFFIX}`));
    assert.ok(formatted.length < longTitle.length);
  });

  it("keeps index.html upstream-clean and provides responsive mini surface styles", () => {
    const html = readFileSync(path.join(projectRoot, "src", "ui", "index.html"), "utf8");
    assert.equal(html.includes("mini-pin-btn"), false, "index.html should stay upstream-clean");

    const css = readFileSync(path.join(projectRoot, "src", "ui", "styles.css"), "utf8");
    assert.ok(css.includes(':root[data-surface="mini"]'), "styles.css must style data-surface=mini");
    assert.ok(css.includes(".tally-mini__cats"), "styles.css must style category breakdown");
    assert.ok(css.includes(".tally-masthead__mini"), "styles.css must style masthead mini icon button");
    assert.ok(css.includes(".tally-mini__grid"), "styles.css must style compact mini grid view");
    assert.ok(css.includes(".tally-mini .tally-sparkline"), "styles.css must style compact mini sparkline");
    assert.ok(css.includes(".tally-mini .tally-cache"), "styles.css must style compact mini cache details");
    assert.ok(css.includes(".tally-mini__heavy"), "styles.css must style compact mini heavy steps");
    assert.ok(css.includes(".tally-mini__tools"), "styles.css must style optional mini tools & settings slot");
    assert.ok(
      css.includes(':root:not([data-surface="mini"])'),
      "short-height media query must not override mini surface",
    );

    const mainTs = readFileSync(path.join(projectRoot, "src", "ui", "main.ts"), "utf8");
    assert.ok(
      mainTs.includes("if (miniSurface) return;"),
      "main.ts must guard interactive panel drawers in mini mode",
    );
    const miniViewTs = readFileSync(
      path.join(projectRoot, "src", "ui", "components", "MiniView.ts"),
      "utf8",
    );
    for (const needle of [
      'barTrack.setAttribute("aria-label"',
      'gridTrack.setAttribute("aria-label"',
      'convSelect.setAttribute("aria-label"',
      'scaleGroup.setAttribute("aria-label"',
      'barStyleGroup.setAttribute("aria-label"',
      'onTopGroup.setAttribute("aria-label"',
    ]) {
      assert.ok(miniViewTs.includes(needle), `MiniView is missing ${needle}`);
    }
    assert.ok(
      mainTs.includes('setText(connectionStatus, t(state.locale, "status.disconnected"))'),
      "main.ts must reflect disconnected status on mini poll failures",
    );
    assert.ok(
      mainTs.includes('meta[name="theme-color"]'),
      "main.ts must sync Chromium app titlebar theme-color in mini mode",
    );
  });
});
