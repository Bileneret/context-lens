import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { formatLogEntry } from "../src/server/log.ts";
import {
  buildMiniLaunchSpec,
  clampMiniDimensions,
  createMacMiniController,
  createWin32MiniController,
  isMiniLaunchSuppressed,
  isSafeLoopbackUrl,
  MAC_MINI_WINDOW_JXA,
  MINI_ANTI_THROTTLE_ARGS,
  MINI_WINDOW_TITLE,
  openMiniWindow,
  setMiniWindowAlwaysOnTop,
  WIN32_MINI_CONTROLLER_PS,
} from "../src/server/mini-window.ts";
import {
  loadMiniWindowBounds,
  loadMiniWindowState,
  prepareMiniProfileDir,
  saveMiniWindowBounds,
  saveMiniWindowState,
} from "../src/server/storage.ts";
import { DEFAULT_MINI_PREFS } from "../src/shared/mini.ts";

const temporaryDirectories: string[] = [];

function makeTempDir(prefix = "context-tally-mini-"): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

describe("prepareMiniProfileDir", () => {
  it("creates First Run and anti-throttle Preferences inside plugin data", () => {
    const dataDir = makeTempDir();
    const first = prepareMiniProfileDir(dataDir, "Edge");
    assert.equal(first.ok, true);
    if (!first.ok) return;

    assert.equal(first.wrotePrefs, true);
    assert.equal(first.profileDir, path.join(dataDir, "mini-profile", "edge"));
    assert.equal(existsSync(path.join(first.profileDir, "First Run")), true);

    const prefsPath = path.join(first.profileDir, "Default", "Preferences");
    const prefs = JSON.parse(readFileSync(prefsPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(prefs.background_mode, { enabled: false });
    assert.deepEqual(prefs.sleeping_tabs, { enabled: false });
    assert.deepEqual(prefs.efficiency_mode, { enabled: 0 });
    assert.deepEqual(prefs.browser, { has_seen_welcome_page: true });
    assert.deepEqual(prefs.profile, { exit_type: "Normal", exited_cleanly: true });

    const second = prepareMiniProfileDir(dataDir, "edge");
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.wrotePrefs, false);
  });

  it("preserves unrelated keys and skips overwriting malformed Preferences", () => {
    const dataDir = makeTempDir();
    const defaultDir = path.join(dataDir, "mini-profile", "chrome", "Default");
    mkdirSync(defaultDir, { recursive: true });
    const prefsPath = path.join(defaultDir, "Preferences");
    writeFileSync(
      prefsPath,
      JSON.stringify({
        custom: { keep: 42 },
        window_placement: { bottom: 900, right: 900 },
        browser: {
          has_seen_welcome_page: true,
          app_window_placement: { "127": { "0": { "0": { "1_/": { right: 900 } } } } },
          window_placement: { right: 900 },
          window_placement_popup: { right: 900 },
        },
      }),
      "utf8",
    );

    const merged = prepareMiniProfileDir(dataDir, "chrome");
    assert.equal(merged.ok, true);
    if (!merged.ok) return;
    assert.equal(merged.wrotePrefs, true);
    const after = JSON.parse(readFileSync(prefsPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(after.custom, { keep: 42 });
    assert.equal("window_placement" in after, false);
    assert.deepEqual(after.browser, { has_seen_welcome_page: true });

    writeFileSync(prefsPath, "{not valid json", "utf8");
    const intact = prepareMiniProfileDir(dataDir, "chrome");
    assert.equal(intact.ok, true);
    if (!intact.ok) return;
    assert.equal(intact.wrotePrefs, false);
    assert.equal(readFileSync(prefsPath, "utf8"), "{not valid json");
  });

  it("rejects missing dataDir and unsafe browser names", () => {
    assert.deepEqual(prepareMiniProfileDir(null, "edge"), {
      ok: false,
      code: "no_data_dir",
    });
    const dataDir = makeTempDir();
    for (const bad of ["", "../evil", "edge/bad", "edge\\bad", "a b", ".."]) {
      const res = prepareMiniProfileDir(dataDir, bad);
      assert.equal(res.ok, false, `expected ${JSON.stringify(bad)} to be rejected`);
    }
  });

  it("refuses a junction pointing outside dataDir", () => {
    const root = makeTempDir();
    const dataDir = path.join(root, "data");
    const outside = path.join(root, "outside");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(outside, { recursive: true });
    try {
      symlinkSync(outside, path.join(dataDir, "mini-profile"), "junction");
    } catch {
      return;
    }

    const res = prepareMiniProfileDir(dataDir, "edge");
    assert.equal(res.ok, false);
    assert.equal(existsSync(path.join(outside, "edge")), false);
  });

  it("persists and clamps mini-window bounds inside dataDir across reopens", () => {
    const dataDir = makeTempDir();
    assert.equal(loadMiniWindowBounds(dataDir), null);
    assert.equal(loadMiniWindowBounds(null), null);

    assert.equal(saveMiniWindowBounds(dataDir, { width: 480, height: 520 }), true);
    assert.deepEqual(loadMiniWindowBounds(dataDir), { width: 480, height: 520 });

    assert.equal(saveMiniWindowBounds(dataDir, { width: 100, height: 2500 }), true);
    assert.deepEqual(loadMiniWindowBounds(dataDir), { width: 260, height: 900 });

    writeFileSync(path.join(dataDir, "mini-window.json"), "{broken", "utf8");
    assert.equal(loadMiniWindowBounds(dataDir), null);
  });

  it("persists section prefs, on-top mode and border in the v2 state file", () => {
    const dataDir = makeTempDir();
    const prefs = { ...DEFAULT_MINI_PREFS, showGrowth: true, barStyle: "grid" as const };
    const saved = saveMiniWindowState(dataDir, {
      bounds: { width: 300, height: 400 },
      prefs,
      onTopMode: "always",
      hideBorder: false,
    });
    assert.ok(saved !== null);
    assert.deepEqual(loadMiniWindowState(dataDir), {
      bounds: { width: 300, height: 400 },
      prefs,
      onTopMode: "always",
      hideBorder: false,
    });

    // A partial update keeps the other fields.
    saveMiniWindowState(dataDir, { onTopMode: "off" });
    const reloaded = loadMiniWindowState(dataDir);
    assert.deepEqual(reloaded?.prefs, prefs);
    assert.deepEqual(reloaded?.bounds, { width: 300, height: 400 });
    assert.equal(reloaded?.onTopMode, "off");
    assert.equal(reloaded?.hideBorder, false);

    // Legacy `v: 1` files from earlier builds remain readable.
    writeFileSync(
      path.join(dataDir, "mini-window.json"),
      JSON.stringify({ v: 1, width: 420, height: 380 }),
      "utf8",
    );
    const legacy = loadMiniWindowState(dataDir);
    assert.deepEqual(legacy?.bounds, { width: 420, height: 380 });
    assert.equal(legacy?.prefs, null);
    assert.equal(legacy?.onTopMode, null);
  });

  it("refuses a mini-window.json symlink pointing outside dataDir", () => {
    const root = makeTempDir();
    const dataDir = path.join(root, "data");
    const outside = path.join(root, "outside");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const outsideFile = path.join(outside, "mini-window.json");
    writeFileSync(outsideFile, JSON.stringify({ v: 2, width: 300, height: 400 }), "utf8");
    try {
      symlinkSync(outsideFile, path.join(dataDir, "mini-window.json"), "file");
    } catch {
      return;
    }
    assert.equal(loadMiniWindowState(dataDir), null);
    assert.equal(saveMiniWindowState(dataDir, { onTopMode: "always" }), null);
    assert.equal(readFileSync(outsideFile, "utf8").includes("always"), false);
  });
});

describe("mini_window log event", () => {
  it("formats a structured v1 stderr line for mini_window", () => {
    const line = formatLogEntry("mini_window", { mode: "app", code: "opened" });
    assert.deepEqual(JSON.parse(line), {
      v: 1,
      event: "mini_window",
      code: "opened",
      mode: "app",
    });
  });
});

describe("mini-window launcher and Win32 controller", () => {
  it("accepts only safe loopback HTTP URLs with explicit ports", () => {
    assert.equal(isSafeLoopbackUrl("http://127.0.0.1:41234/?surface=mini&token=abc"), true);
    assert.equal(isSafeLoopbackUrl("http://localhost:8080/"), true);
    assert.equal(isSafeLoopbackUrl("http://[::1]:9000/?surface=mini"), true);

    for (const bad of [
      "",
      "https://127.0.0.1:41234/",
      "http://example.com:8080/",
      "file:///C:/Windows/System32/cmd.exe",
      "http://user:pass@127.0.0.1:8080/",
      "http://127.0.0.1/",
      "http://127.0.0.1:8080/\n--evil",
      'http://127.0.0.1:8080/"',
    ]) {
      assert.equal(isSafeLoopbackUrl(bad), false, `expected reject for ${bad}`);
    }
  });

  it("suppresses OS spawns under test environment or explicit disable flag", () => {
    assert.equal(isMiniLaunchSuppressed({ CONTEXT_TALLY_DISABLE_OS_POPOUT: "1" }), true);
    assert.equal(isMiniLaunchSuppressed({ NODE_TEST_CONTEXT: "child-v8" }), true);
    assert.equal(isMiniLaunchSuppressed({}), true); // running under node --test
  });

  it("clamps window bounds and builds Chromium --app launch spec", () => {
    assert.deepEqual(clampMiniDimensions(100, 50), { width: 260, height: 160 });
    assert.deepEqual(clampMiniDimensions(360, 420), { width: 360, height: 420 });
    assert.deepEqual(clampMiniDimensions(2000, 2000), { width: 900, height: 900 });

    const bravePath = "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";
    const braveSpec = buildMiniLaunchSpec("http://127.0.0.1:41234/?surface=mini", {
      platform: "win32",
      env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
      existsSync: (p) => p === bravePath,
    });
    assert.equal(braveSpec?.browser, "brave");
    assert.equal(braveSpec?.cmd, bravePath);

    const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const spec = buildMiniLaunchSpec("http://127.0.0.1:41234/?surface=mini&token=abc", {
      platform: "win32",
      env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
      existsSync: (p) => p === edgePath,
      profileDir: "C:\\tmp\\mini-profile\\edge",
    });
    assert.ok(spec);
    assert.equal(spec.mode, "app");
    assert.equal(spec.browser, "edge");
    assert.equal(spec.cmd, edgePath);
    assert.ok(spec.args.includes("--app=http://127.0.0.1:41234/?surface=mini&token=abc"));
    assert.ok(spec.args.includes("--window-size=360,420"));
    assert.ok(spec.args.includes("--user-data-dir=C:\\tmp\\mini-profile\\edge"));
    for (const flag of MINI_ANTI_THROTTLE_ARGS) {
      assert.ok(spec.args.includes(flag), `missing anti-throttle flag ${flag}`);
    }

    const fallback = buildMiniLaunchSpec("http://127.0.0.1:41234/?surface=mini", {
      platform: "linux",
      existsSync: () => false,
    });
    assert.deepEqual(fallback, {
      cmd: "xdg-open",
      args: ["http://127.0.0.1:41234/?surface=mini"],
      mode: "browser",
      browser: "default",
    });

    const macApp = buildMiniLaunchSpec("http://127.0.0.1:41234/?surface=mini", {
      platform: "darwin",
      existsSync: (p) => p === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      profileDir: "/tmp/context-tally/mini-profile/chrome",
    });
    assert.ok(macApp);
    assert.equal(macApp.mode, "app");
    assert.equal(macApp.browser, "chrome");
    assert.ok(macApp.args.includes("--user-data-dir=/tmp/context-tally/mini-profile/chrome"));

    const macFallback = buildMiniLaunchSpec("http://127.0.0.1:41234/?surface=mini", {
      platform: "darwin",
      existsSync: () => false,
    });
    assert.deepEqual(macFallback, {
      cmd: "open",
      args: ["http://127.0.0.1:41234/?surface=mini"],
      mode: "browser",
      browser: "default",
    });

    const linuxApp = buildMiniLaunchSpec("http://127.0.0.1:41234/?surface=mini", {
      platform: "linux",
      existsSync: (p) => p === "/usr/bin/chromium",
      profileDir: "/home/user/.local/share/context-tally/mini-profile/chromium",
    });
    assert.ok(linuxApp);
    assert.equal(linuxApp.mode, "app");
    assert.equal(linuxApp.browser, "chromium");
    assert.ok(
      linuxApp.args.includes("--user-data-dir=/home/user/.local/share/context-tally/mini-profile/chromium"),
    );

    assert.equal(buildMiniLaunchSpec("https://evil.example/"), null);
  });

  it("rejects unsafe URLs and respects default test suppression without spawning", async () => {
    let spawned = false;
    const bad = await openMiniWindow("https://evil.example/", {
      spawnFn: () => {
        spawned = true;
        return { on() {}, unref() {} } as never;
      },
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, "invalid_mini_url");
    assert.equal(spawned, false);

    const suppressed = await openMiniWindow("http://127.0.0.1:41234/?surface=mini&token=abc", {
      platform: "win32",
      existsSync: () => true,
    });
    assert.equal(suppressed.ok, false);
    assert.equal(suppressed.error, "suppressed_in_test");
  });

  it("launches Chromium with shell:false, isolated profile, and Win32 configure", async () => {
    const dataDir = makeTempDir();
    const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const spawnedCalls: Array<{ cmd: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
    const execCalls: Array<{ action: string; title: string }> = [];

    const result = await openMiniWindow("http://127.0.0.1:41234/?surface=mini&token=abc", {
      dataDir,
      platform: "win32",
      env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
      existsSync: (p) => p === edgePath,
      focusExisting: true,
      alwaysOnTop: true,
      awaitConfigure: true,
      spawnFn: (cmd, args, opts) => {
        spawnedCalls.push({ cmd, args, opts: opts as Record<string, unknown> });
        return { on() {}, unref() {} } as never;
      },
      execFileFn: (_file, _args, opts, cb) => {
        const env = (opts as { env?: Record<string, string> }).env ?? {};
        const action = env.CONTEXT_TALLY_MINI_WIN_ACTION ?? "";
        execCalls.push({ action, title: env.CONTEXT_TALLY_MINI_TITLE ?? "" });
        if (action === "focus") {
          cb(null, "NOT_FOUND\n", "");
        } else {
          cb(null, "CONFIGURED:1\n", "");
        }
        return {} as never;
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.launched, true);
    assert.equal(result.focusedExisting, false);
    assert.equal(result.alwaysOnTopSupported, true);
    assert.equal(result.alwaysOnTop, true);
    assert.equal(spawnedCalls.length, 1);
    assert.equal(spawnedCalls[0]?.opts.shell, false);
    assert.equal(spawnedCalls[0]?.opts.detached, true);
    assert.ok(
      spawnedCalls[0]?.args.includes(`--user-data-dir=${path.join(dataDir, "mini-profile", "edge")}`),
    );
    assert.equal(execCalls.some((c) => c.action === "configure" && c.title === MINI_WINDOW_TITLE), true);
  });

  it("scopes focus and configure to an explicit browser PID", async () => {
    const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const seen: Array<{ action: string; pid: string }> = [];
    const result = await openMiniWindow("http://127.0.0.1:41234/?surface=mini&token=abc", {
      platform: "win32",
      env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
      existsSync: (p) => p === edgePath,
      focusExisting: true,
      existingPid: 7_777,
      awaitConfigure: true,
      spawnFn: () =>
        ({
          pid: 4_242,
          on() {},
          unref() {},
        }) as never,
      execFileFn: (_file, _args, opts, cb) => {
        const env = (opts as { env?: Record<string, string> }).env ?? {};
        const action = env.CONTEXT_TALLY_MINI_WIN_ACTION ?? "";
        seen.push({ action, pid: env.CONTEXT_TALLY_MINI_PID ?? "" });
        cb(null, action === "focus" ? "NOT_FOUND\n" : "CONFIGURED:1\n", "");
        return {} as never;
      },
    });
    assert.equal(result.ok, true);
    assert.equal(seen.find((entry) => entry.action === "focus")?.pid, "7777");
    assert.equal(seen.find((entry) => entry.action === "configure")?.pid, "4242");
  });

  it("passes the persisted border preference to the Win32 helper", async () => {
    const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const borders: string[] = [];
    const result = await openMiniWindow("http://127.0.0.1:41234/?surface=mini&token=abc", {
      platform: "win32",
      env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
      existsSync: (p) => p === edgePath,
      focusExisting: true,
      hideBorder: false,
      awaitConfigure: true,
      spawnFn: () => ({ on() {}, unref() {} }) as never,
      execFileFn: (_file, _args, opts, cb) => {
        const env = (opts as { env?: Record<string, string> }).env ?? {};
        const action = env.CONTEXT_TALLY_MINI_WIN_ACTION ?? "";
        if (action === "focus") {
          borders.push(env.CONTEXT_TALLY_MINI_HIDE_BORDER ?? "");
          cb(null, "NOT_FOUND\n", "");
        } else {
          borders.push(env.CONTEXT_TALLY_MINI_HIDE_BORDER ?? "");
          cb(null, "CONFIGURED:1\n", "");
        }
        return {} as never;
      },
    });
    assert.equal(result.ok, true);
    assert.ok(borders.length >= 2);
    assert.ok(borders.every((value) => value === "0"));
  });

  it("returns before the blocking Win32 configure wait by default", async () => {
    const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const started = Date.now();
    const result = await openMiniWindow("http://127.0.0.1:41234/?surface=mini&token=abc", {
      platform: "win32",
      env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
      existsSync: (p) => p === edgePath,
      focusExisting: false,
      spawnFn: () => ({ on() {}, unref() {} }) as never,
      execFileFn: () => ({}) as never,
    });
    const elapsed = Date.now() - started;
    assert.equal(result.ok, true);
    assert.equal(result.launched, true);
    assert.equal(result.configured, false);
    assert.ok(elapsed < 500, `openMiniWindow blocked for ${elapsed} ms`);
  });

  it("focuses an existing mini window without spawning a duplicate", async () => {
    let spawned = false;
    const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const result = await openMiniWindow("http://127.0.0.1:41234/?surface=mini&token=abc", {
      platform: "win32",
      env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
      existsSync: (p) => p === edgePath,
      focusExisting: true,
      alwaysOnTop: true,
      spawnFn: () => {
        spawned = true;
        return { on() {}, unref() {} } as never;
      },
      execFileFn: (_file, _args, _opts, cb) => {
        cb(null, "FOCUSED:1\n", "");
        return {} as never;
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.launched, false);
    assert.equal(result.focusedExisting, true);
    assert.equal(result.alwaysOnTop, true);
    assert.equal(spawned, false);
  });

  it("toggles always-on-top on Windows and reports unsupported on non-Windows", async () => {
    const linux = await setMiniWindowAlwaysOnTop(true, { platform: "linux" });
    assert.deepEqual(linux, { ok: false, supported: false, alwaysOnTop: false, error: "unsupported_platform" });

    const pinned = await setMiniWindowAlwaysOnTop(true, {
      platform: "win32",
      execFileFn: (_f, _a, _o, cb) => {
        cb(null, "PINNED:1\n", "");
        return {} as never;
      },
    });
    assert.deepEqual(pinned, { ok: true, supported: true, alwaysOnTop: true });

    const unpinned = await setMiniWindowAlwaysOnTop(false, {
      platform: "win32",
      execFileFn: (_f, _a, _o, cb) => {
        cb(null, "PINNED:0\n", "");
        return {} as never;
      },
    });
    assert.deepEqual(unpinned, { ok: true, supported: true, alwaysOnTop: false });
  });

  it("closes stale windows instead of focusing when closeStale is true", async () => {
    const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const actions: string[] = [];
    let spawned = 0;

    const res = await openMiniWindow("http://127.0.0.1:41234/?surface=mini&token=abc", {
      platform: "win32",
      env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
      existsSync: (p) => p === edgePath,
      focusExisting: true,
      closeStale: true,
      spawnFn: () => {
        spawned += 1;
        return { on() {}, unref() {} } as never;
      },
      execFileFn: (_f, _a, opts, cb) => {
        const action = ((opts as { env?: Record<string, string> }).env ?? {})
          .CONTEXT_TALLY_MINI_WIN_ACTION ?? "";
        actions.push(action);
        if (action === "close") cb(null, "CLOSED:1\n", "");
        else if (action === "configure") cb(null, "CONFIGURED:1\n", "");
        else cb(null, "FOCUSED:1\n", "");
        return {} as never;
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.launched, true);
    assert.equal(res.focusedExisting, false);
    assert.equal(spawned, 1);
    assert.equal(actions.includes("focus"), false);
    assert.equal(actions[0], "close");
  });

  it("never leaks raw OS paths or PowerShell scripts in error codes", async () => {
    const edgePath = "C:\\Users\\secretuser\\AppData\\Local\\Microsoft\\Edge\\msedge.exe";
    const spawnFail = await openMiniWindow("http://127.0.0.1:41234/?surface=mini&token=abc", {
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\secretuser\\AppData\\Local" },
      existsSync: (p) => p === edgePath,
      focusExisting: false,
      spawnFn: () => {
        const err = new Error(`spawn ${edgePath} ENOENT`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
    });
    assert.equal(spawnFail.ok, false);
    assert.equal(spawnFail.error?.includes("secretuser"), false);
    assert.match(spawnFail.error ?? "", /^[a-z0-9_]+$/);

    const pinFail = await setMiniWindowAlwaysOnTop(true, {
      platform: "win32",
      execFileFn: (_f, _a, _o, cb) => {
        const err = new Error(
          "Command failed: powershell.exe -Command Add-Type secret-script",
        ) as NodeJS.ErrnoException;
        cb(err, "", "");
        return {} as never;
      },
    });
    assert.equal(pinFail.ok, false);
    assert.equal(pinFail.error?.includes("powershell"), false);
    assert.match(pinFail.error ?? "", /^[a-z0-9_]+$/);
  });

  it("drives smart on-top, drag, and close via persistent Win32 controller", () => {
    assert.ok(WIN32_MINI_CONTROLLER_PS.includes("GetForegroundWindow"));
    assert.ok(WIN32_MINI_CONTROLLER_PS.includes("antigravity"));
    assert.ok(WIN32_MINI_CONTROLLER_PS.includes("GetAsyncKeyState"));
    assert.ok(WIN32_MINI_CONTROLLER_PS.includes("\\u2014 "));
    assert.ok(WIN32_MINI_CONTROLLER_PS.includes("DwmSetWindowAttribute"));
    assert.ok(WIN32_MINI_CONTROLLER_PS.includes("0xFFFFFFFE"));
    assert.equal(WIN32_MINI_CONTROLLER_PS.includes("SetWindowRgn"), false);

    const written: string[] = [];
    let killed = false;
    const ctrl = createWin32MiniController({
      platform: "win32",
      initialMode: "smart",
      targetPid: 4_242,
      spawnFn: (_cmd, _args, opts) => {
        assert.equal(opts.shell, false);
        assert.equal(opts.windowsHide, true);
        assert.equal((opts.env as Record<string, string>).CONTEXT_TALLY_MINI_PID, "4242");
        return {
          stdin: {
            writable: true,
            write: (chunk: string) => {
              written.push(chunk);
              return true;
            },
            end: () => {},
          },
          on: () => {},
          kill: () => {
            killed = true;
          },
          unref: () => {},
        } as never;
      },
    });

    assert.equal(ctrl.supported, true);
    assert.equal(ctrl.start(), true);
    assert.equal(ctrl.setOnTopMode("always"), true);
    assert.equal(ctrl.setOnTopMode("smart"), true);
    assert.equal(ctrl.setHideBorder(false), true);
    assert.equal(ctrl.setHideBorder(true), true);
    assert.equal(ctrl.startDrag(), true);
    assert.equal(ctrl.closeWindow(), true);
    ctrl.stop();

    assert.deepEqual(written, [
      "mode:always\n",
      "mode:smart\n",
      "border:show\n",
      "border:hide\n",
      "drag\n",
      "close\n",
    ]);
    assert.equal(killed, true);

    const macWinCtrl = createWin32MiniController({ platform: "darwin" });
    assert.equal(macWinCtrl.supported, false);
    assert.equal(macWinCtrl.start(), false);
  });

  it("survives an asynchronous EPIPE/EOF on the Win32 controller stdin", async () => {
    let spawns = 0;
    const makeChild = (): EventEmitter => {
      const child = new EventEmitter() as EventEmitter & {
        stdin: EventEmitter & {
          writable: boolean;
          destroyed: boolean;
          write: (chunk: string, cb?: (error?: Error) => void) => boolean;
          end: () => void;
        };
        unref: () => void;
        kill: () => void;
      };
      const stdin = new EventEmitter() as typeof child.stdin;
      stdin.writable = true;
      stdin.destroyed = false;
      stdin.write = (_chunk, cb) => {
        setImmediate(() => {
          const error = new Error("EPIPE");
          stdin.emit("error", error);
          cb?.(error);
        });
        return false;
      };
      stdin.end = () => {};
      child.stdin = stdin;
      child.unref = () => {};
      child.kill = () => {};
      return child;
    };

    const ctrl = createWin32MiniController({
      platform: "win32",
      spawnFn: () => {
        spawns += 1;
        return makeChild() as never;
      },
    });
    assert.equal(ctrl.start(), true);
    assert.equal(ctrl.setOnTopMode("always"), true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The failed stdin is discarded; a later command respawns instead of crashing.
    let attempts = 0;
    while (spawns < 2 && attempts < 50) {
      assert.equal(ctrl.setOnTopMode("off"), true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      attempts += 1;
    }
    assert.equal(spawns, 2);
  });

  it("survives an asynchronous EPIPE/EOF on the macOS controller stdin", async () => {
    let child: (EventEmitter & {
      stdin: EventEmitter & {
        writable: boolean;
        destroyed: boolean;
        write: (chunk: string, cb?: (error?: Error) => void) => boolean;
        end: () => void;
      };
      stdout: EventEmitter;
      unref: () => void;
      kill: () => void;
    }) | null = null;

    const macCtrl = createMacMiniController({
      platform: "darwin",
      existsSync: (p) => p === "/usr/bin/osascript",
      spawnFn: () => {
        const instance = new EventEmitter() as NonNullable<typeof child>;
        const stdin = new EventEmitter() as typeof instance.stdin;
        stdin.writable = true;
        stdin.destroyed = false;
        stdin.write = (_chunk, cb) => {
          setImmediate(() => {
            const error = new Error("EOF");
            stdin.emit("error", error);
            cb?.(error);
          });
          return false;
        };
        stdin.end = () => {};
        const stdout = new EventEmitter();
        stdout.on = ((event: string, cb: (chunk: string) => void) => {
          if (event === "data") setImmediate(() => cb("READY\n"));
          return stdout;
        }) as typeof stdout.on;
        instance.stdin = stdin;
        instance.stdout = stdout;
        instance.unref = () => {};
        instance.kill = () => {};
        child = instance;
        return instance as never;
      },
    });

    const result = await macCtrl.openOrFocus("http://127.0.0.1:41234/?surface=mini&token=abc");
    assert.equal(result.ok, true);
    assert.equal(macCtrl.isRunning(), true);
    assert.ok(child !== null);
    (child as unknown as { stdin: EventEmitter }).stdin.emit("error", new Error("EOF"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(macCtrl.isRunning(), false);
  });

  it("drives native macOS floating NSPanel + WKWebView via built-in JXA controller", async () => {
    assert.ok(MAC_MINI_WINDOW_JXA.includes("WKWebView"));
    assert.ok(MAC_MINI_WINDOW_JXA.includes("nonPersistentDataStore"));
    assert.ok(MAC_MINI_WINDOW_JXA.includes("NSFloatingWindowLevel"));
    assert.ok(MAC_MINI_WINDOW_JXA.includes("antigravity"));
    assert.ok(MAC_MINI_WINDOW_JXA.includes("NSFileHandleDataAvailableNotification"));
    assert.ok(MAC_MINI_WINDOW_JXA.includes("waitForDataInBackgroundAndNotifyForModes"));
    assert.ok(MAC_MINI_WINDOW_JXA.includes("pressedMouseButtons"));
    assert.ok(MAC_MINI_WINDOW_JXA.includes("setFrameOrigin"));
    assert.ok(MAC_MINI_WINDOW_JXA.includes("READY"));
    assert.equal(MAC_MINI_WINDOW_JXA.includes("readInBackgroundAndNotify()"), false);
    assert.equal(MAC_MINI_WINDOW_JXA.includes("app.run()"), false);
    assert.equal(MAC_MINI_WINDOW_JXA.includes("win.close()"), false);
    assert.equal(MAC_MINI_WINDOW_JXA.includes("win.orderFrontRegardless()"), false);
    assert.equal(MAC_MINI_WINDOW_JXA.includes("dragTimer.invalidate()"), false);

    const written: string[] = [];
    const spawns: Array<{ cmd: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
    let killed = false;

    const macCtrl = createMacMiniController({
      platform: "darwin",
      initialMode: "smart",
      existsSync: (p) => p === "/usr/bin/osascript",
      spawnFn: (cmd, args, opts) => {
        spawns.push({ cmd, args, opts: opts as Record<string, unknown> });
        return {
          stdin: {
            writable: true,
            write: (chunk: string) => {
              written.push(chunk);
              return true;
            },
            end: () => {},
          },
          stdout: {
            on: (event: string, cb: (chunk: string) => void) => {
              if (event === "data") setTimeout(() => cb("READY\n"), 0);
            },
            off: () => {},
          },
          on: () => {},
          once: () => {},
          kill: () => {
            killed = true;
          },
          unref: () => {},
        } as never;
      },
    });

    assert.equal(macCtrl.supported, true);
    const bad = await macCtrl.openOrFocus("https://evil.example/");
    assert.equal(bad.ok, false);
    assert.equal(bad.error, "invalid_mini_url");

    const opened = await macCtrl.openOrFocus("http://127.0.0.1:41234/?surface=mini&token=abc", {
      theme: "dark",
    });
    assert.equal(opened.ok, true);
    assert.equal(opened.launched, true);
    assert.equal(opened.browser, "webkit");
    assert.equal(opened.alwaysOnTopSupported, true);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0]?.cmd, "/usr/bin/osascript");
    assert.equal(spawns[0]?.opts.shell, false);

    // Second open focuses existing panel instead of spawning a duplicate.
    const focused = await macCtrl.openOrFocus("http://127.0.0.1:41234/?surface=mini&token=abc");
    assert.equal(focused.ok, true);
    assert.equal(focused.focusedExisting, true);
    assert.equal(spawns.length, 1);

    assert.equal(macCtrl.setOnTopMode("always"), true);
    assert.equal(macCtrl.setOnTopMode("off"), true);
    assert.equal(macCtrl.startDrag(), true);
    assert.equal(macCtrl.closeWindow(), true);
    macCtrl.stop();

    assert.deepEqual(written, ["focus\n", "mode:always\n", "mode:off\n", "drag\n", "close\n"]);
    assert.equal(killed, true);

    const winMacCtrl = createMacMiniController({ platform: "win32" });
    assert.equal(winMacCtrl.supported, false);
  });

  it("notifies onExit on a real window close and stays quiet during stop()", async () => {
    type FakeChild = EventEmitter & {
      stdin: EventEmitter & {
        writable: boolean;
        destroyed: boolean;
        write: (chunk: string, cb?: () => void) => boolean;
        end: () => void;
      };
      unref: () => void;
      kill: () => void;
    };
    const makeChild = (): FakeChild => {
      const child = new EventEmitter() as FakeChild;
      const stdin = new EventEmitter() as FakeChild["stdin"];
      stdin.writable = true;
      stdin.destroyed = false;
      stdin.write = () => true;
      stdin.end = () => {};
      child.stdin = stdin;
      child.unref = () => {};
      child.kill = () => {};
      return child;
    };

    let exits = 0;
    const child = makeChild();
    const ctrl = createWin32MiniController({
      platform: "win32",
      spawnFn: () => child as never,
      onExit: () => {
        exits += 1;
      },
    });
    ctrl.start();
    child.emit("exit", 0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(exits, 1);

    exits = 0;
    const second = makeChild();
    let killed = false;
    second.kill = () => {
      killed = true;
    };
    const stoppingCtrl = createWin32MiniController({
      platform: "win32",
      spawnFn: () => second as never,
      onExit: () => {
        exits += 1;
      },
    });
    stoppingCtrl.start();
    await stoppingCtrl.closeAndStop(50);
    assert.equal(killed, true);
    assert.equal(exits, 0);
  });

  it("reports macos_jxa_not_ready when the panel never signals READY", async () => {
    let killed = false;
    const macCtrl = createMacMiniController({
      platform: "darwin",
      existsSync: (p) => p === "/usr/bin/osascript",
      spawnFn: () => {
        const child = new EventEmitter() as EventEmitter & {
          stdin: EventEmitter & { writable: boolean; destroyed: boolean };
          stdout: EventEmitter;
          unref: () => void;
          kill: () => void;
        };
        const stdin = new EventEmitter() as typeof child.stdin;
        stdin.writable = true;
        stdin.destroyed = false;
        child.stdin = stdin;
        child.stdout = new EventEmitter();
        child.unref = () => {};
        child.kill = () => {
          killed = true;
        };
        setImmediate(() => child.emit("exit", 1));
        return child as never;
      },
    });
    const result = await macCtrl.openOrFocus("http://127.0.0.1:41234/?surface=mini&token=abc");
    assert.equal(result.ok, false);
    assert.equal(result.error, "macos_jxa_not_ready");
    assert.equal(killed, true);
    assert.equal(macCtrl.isRunning(), false);
  });
});
