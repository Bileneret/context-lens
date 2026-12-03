/**
 * Standalone floating mini-window launcher and Windows topmost + DPI-aware
 * compact bounds controller for Context Tally.
 *
 * Security & portability invariants:
 * - Accepts ONLY loopback HTTP URLs (`http://127.0.0.1:<port>/...`, `localhost`, `[::1]`).
 * - Never invokes a shell (`shell: false`, `windowsHide: true`).
 * - Win32 focus / resize / topmost helpers target ONLY Chromium-family windows
 *   whose title matches `Context Tally Mini`.
 * - Suppresses real OS spawns under `node --test` or `CONTEXT_TALLY_DISABLE_OS_POPOUT=1`
 *   unless custom `spawnFn` / `execFileFn` are injected for testing.
 * - Delegates isolated profile writes to `prepareMiniProfileDir` in `storage.ts`.
 */

import {
  execFile,
  spawn,
  type ChildProcess,
  type ExecFileException,
  type ExecFileOptionsWithStringEncoding,
  type SpawnOptions,
} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  clampMiniDimensions,
  DEFAULT_MINI_HEIGHT,
  DEFAULT_MINI_WIDTH,
  type MiniOnTopMode,
} from "../shared/mini.ts";
import { prepareMiniProfileDir } from "./storage.ts";

export { clampMiniDimensions, DEFAULT_MINI_HEIGHT, DEFAULT_MINI_WIDTH };
export type { MiniOnTopMode };

export const MINI_WINDOW_TITLE = "Context Tally Mini";

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export const MINI_ANTI_THROTTLE_ARGS: readonly string[] = Object.freeze([
  "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
  "--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling",
  "--disable-background-mode",
  "--disable-session-crashed-bubble",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
]);

export type MiniSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export type MiniExecFileFn = (
  file: string,
  args: readonly string[],
  options: ExecFileOptionsWithStringEncoding,
  callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
) => ChildProcess;

export type MiniLaunchSpec = {
  cmd: string;
  args: string[];
  mode: "app" | "browser";
  browser: string;
  profileDir?: string;
};

export type MiniWindowResult = {
  ok: boolean;
  launched: boolean;
  focusedExisting: boolean;
  mode: "app" | "browser" | "none";
  browser: string;
  alwaysOnTopSupported: boolean;
  alwaysOnTop: boolean;
  configured?: boolean;
  error?: string;
};

export function isSafeLoopbackUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512 || /[\r\n\t\0"'<>\\`]/.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password) return false;
    if (!LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) return false;
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
    return true;
  } catch {
    return false;
  }
}

export function isMiniLaunchSuppressed(env: NodeJS.ProcessEnv = process.env): boolean {
  const hasTestContext = (target: NodeJS.ProcessEnv | undefined): boolean =>
    typeof target?.NODE_TEST_CONTEXT === "string" && target.NODE_TEST_CONTEXT.trim() !== "";
  return Boolean(
    env.CONTEXT_TALLY_DISABLE_OS_POPOUT === "1" ||
      process.env.CONTEXT_TALLY_DISABLE_OS_POPOUT === "1" ||
      hasTestContext(env) ||
      hasTestContext(process.env) ||
      (Array.isArray(process.execArgv) && process.execArgv.includes("--test")),
  );
}

export function findChromiumAppBrowser(opts: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSync?: (p: string) => boolean;
} = {}): { executable: string; kind: string } | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const existsSyncFn = opts.existsSync ?? fs.existsSync;

  const candidates: Array<{ kind: string; file: string }> = [];
  if (platform === "win32") {
    const pf = env.ProgramFiles || "C:\\Program Files";
    const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const localApp = env.LOCALAPPDATA || "";
    candidates.push(
      { kind: "edge", file: path.win32.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe") },
      { kind: "edge", file: path.win32.join(pf, "Microsoft", "Edge", "Application", "msedge.exe") },
      ...(localApp
        ? [{ kind: "edge", file: path.win32.join(localApp, "Microsoft", "Edge", "Application", "msedge.exe") }]
        : []),
      { kind: "chrome", file: path.win32.join(pf, "Google", "Chrome", "Application", "chrome.exe") },
      { kind: "chrome", file: path.win32.join(pf86, "Google", "Chrome", "Application", "chrome.exe") },
      ...(localApp
        ? [{ kind: "chrome", file: path.win32.join(localApp, "Google", "Chrome", "Application", "chrome.exe") }]
        : []),
      { kind: "brave", file: path.win32.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe") },
      { kind: "brave", file: path.win32.join(pf86, "BraveSoftware", "Brave-Browser", "Application", "brave.exe") },
      ...(localApp
        ? [
            {
              kind: "brave",
              file: path.win32.join(localApp, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
            },
          ]
        : []),
      { kind: "chromium", file: path.win32.join(pf, "Chromium", "Application", "chrome.exe") },
      ...(localApp
        ? [
            {
              kind: "chromium",
              file: path.win32.join(localApp, "Chromium", "Application", "chrome.exe"),
            },
          ]
        : []),
      { kind: "vivaldi", file: path.win32.join(pf, "Vivaldi", "Application", "vivaldi.exe") },
      ...(localApp
        ? [
            {
              kind: "vivaldi",
              file: path.win32.join(localApp, "Vivaldi", "Application", "vivaldi.exe"),
            },
            { kind: "opera", file: path.win32.join(localApp, "Programs", "Opera", "opera.exe") },
          ]
        : []),
    );
  } else if (platform === "darwin") {
    candidates.push(
      { kind: "chrome", file: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
      { kind: "edge", file: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
      { kind: "brave", file: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" },
      { kind: "chromium", file: "/Applications/Chromium.app/Contents/MacOS/Chromium" },
    );
  } else {
    candidates.push(
      { kind: "chrome", file: "/usr/bin/google-chrome" },
      { kind: "chrome", file: "/usr/bin/google-chrome-stable" },
      { kind: "chromium", file: "/usr/bin/chromium" },
      { kind: "chromium", file: "/usr/bin/chromium-browser" },
      { kind: "edge", file: "/usr/bin/microsoft-edge" },
      { kind: "brave", file: "/usr/bin/brave-browser" },
    );
  }

  for (const item of candidates) {
    try {
      if (item.file && existsSyncFn(item.file)) {
        return { executable: item.file, kind: item.kind };
      }
    } catch {
      // Unreadable path: try next browser candidate.
    }
  }
  return null;
}

function isSafeProfilePath(rawPath: string | null | undefined, platform: NodeJS.Platform): boolean {
  if (typeof rawPath !== "string") return false;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 360 || trimmed.startsWith("-") || /[\0\r\n"'<>`]/.test(trimmed)) {
    return false;
  }
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  return pathMod.isAbsolute(trimmed);
}

export function buildMiniLaunchSpec(
  url: string,
  opts: {
    width?: number;
    height?: number;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    existsSync?: (p: string) => boolean;
    profileDir?: string | null;
  } = {},
): MiniLaunchSpec | null {
  if (!isSafeLoopbackUrl(url)) return null;

  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const existsSyncFn = opts.existsSync ?? fs.existsSync;
  const { width: safeW, height: safeH } = clampMiniDimensions(opts.width, opts.height);

  const browser = findChromiumAppBrowser({ platform, env, existsSync: existsSyncFn });
  if (browser) {
    const cleanProfile = isSafeProfilePath(opts.profileDir, platform)
      ? opts.profileDir!.trim()
      : "";
    const args = [
      `--app=${url}`,
      `--window-size=${safeW},${safeH}`,
      ...(cleanProfile ? [`--user-data-dir=${cleanProfile}`] : []),
      ...MINI_ANTI_THROTTLE_ARGS,
    ];
    return {
      cmd: browser.executable,
      args,
      mode: "app",
      browser: browser.kind,
      ...(cleanProfile ? { profileDir: cleanProfile } : {}),
    };
  }

  if (platform === "win32") {
    return { cmd: "explorer.exe", args: [url], mode: "browser", browser: "default" };
  }
  if (platform === "darwin") {
    return { cmd: "open", args: [url], mode: "browser", browser: "default" };
  }
  return { cmd: "xdg-open", args: [url], mode: "browser", browser: "default" };
}

export const WIN32_MINI_WINDOW_HELPER_PS = [
  "$ErrorActionPreference = 'Stop'",
  "$targetTitle = $env:CONTEXT_TALLY_MINI_TITLE",
  "$targetPid = 0; [void][int]::TryParse($env:CONTEXT_TALLY_MINI_PID, [ref]$targetPid)",
  "$action = $env:CONTEXT_TALLY_MINI_WIN_ACTION",
  "$wantPin = $env:CONTEXT_TALLY_MINI_PIN -eq '1'",
  "$hideBorder = $env:CONTEXT_TALLY_MINI_HIDE_BORDER -ne '0'",
  "$wantDedupe = $env:CONTEXT_TALLY_MINI_DEDUPE -eq '1'",
  "$exactOnly = $env:CONTEXT_TALLY_MINI_EXACT_ONLY -eq '1'",
  "$excludeRaw = $env:CONTEXT_TALLY_MINI_EXCLUDE_HWNDS",
  "$reqW = 360; [void][int]::TryParse($env:CONTEXT_TALLY_MINI_WIDTH, [ref]$reqW)",
  "$reqH = 420; [void][int]::TryParse($env:CONTEXT_TALLY_MINI_HEIGHT, [ref]$reqH)",
  "$waitMs = 0; [void][int]::TryParse($env:CONTEXT_TALLY_MINI_WAIT_MS, [ref]$waitMs)",
  "if ($reqW -lt 260) { $reqW = 260 }",
  "if ($reqH -lt 160) { $reqH = 160 }",
  "if ($waitMs -lt 0) { $waitMs = 0 }",
  "if ($waitMs -gt 10000) { $waitMs = 10000 }",
  "if ([string]::IsNullOrWhiteSpace($targetTitle)) { Write-Output 'NOT_FOUND'; exit 0 }",
  "Add-Type -TypeDefinition @'",
  "using System;",
  "using System.Collections.Generic;",
  "using System.Diagnostics;",
  "using System.Runtime.InteropServices;",
  "using System.Text;",
  "[StructLayout(LayoutKind.Sequential)]",
  "public struct CtMiniRect { public int Left, Top, Right, Bottom; }",
  "[StructLayout(LayoutKind.Sequential)]",
  "public struct CtMiniMonitorInfo {",
  "  public int cbSize;",
  "  public CtMiniRect rcMonitor;",
  "  public CtMiniRect rcWork;",
  "  public uint dwFlags;",
  "}",
  "public static class CtMiniWin32 {",
  "  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
  "  [DllImport(\"user32.dll\")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);",
  "  [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);",
  "  [DllImport(\"user32.dll\")] public static extern bool IsWindow(IntPtr hWnd);",
  "  [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr hWnd);",
  "  [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);",
  "  [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);",
  "  [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr hWnd);",
  "  [DllImport(\"user32.dll\")] public static extern bool IsZoomed(IntPtr hWnd);",
  "  [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);",
  "  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);",
  "  [DllImport(\"user32.dll\")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);",
  "  [DllImport(\"user32.dll\")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);",
  "  [DllImport(\"user32.dll\")] public static extern bool GetWindowRect(IntPtr hWnd, out CtMiniRect lpRect);",
  "  [DllImport(\"user32.dll\")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);",
  "  [DllImport(\"user32.dll\")] public static extern uint GetDpiForWindow(IntPtr hWnd);",
  "  [DllImport(\"user32.dll\")] public static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint dwFlags);",
  "  [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] public static extern bool GetMonitorInfo(IntPtr hMonitor, ref CtMiniMonitorInfo lpmi);",
  "  [DllImport(\"user32.dll\")] public static extern bool SystemParametersInfo(uint uiAction, uint uiParam, out CtMiniRect pvParam, uint fWinIni);",
  "  [DllImport(\"dwmapi.dll\")] public static extern int DwmSetWindowAttribute(IntPtr hWnd, int dwAttribute, ref uint pvAttribute, int cbAttribute);",
  "  public static void EnableDpiAwareness() {",
  "    try { SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch {}",
  "  }",
  "  public static void SetHideBorder(IntPtr hWnd, bool hide) {",
  "    try {",
  "      uint color = hide ? 0xFFFFFFFE : 0xFFFFFFFF;",
  "      DwmSetWindowAttribute(hWnd, 34, ref color, 4);",
  "    } catch {}",
  "  }",
  "  public static bool IsTopMost(IntPtr hWnd) {",
  "    return (GetWindowLong(hWnd, -20) & 0x0008) != 0;",
  "  }",
  "  public static uint GetSafeDpi(IntPtr hWnd) {",
  "    try { uint d = GetDpiForWindow(hWnd); return d >= 96 ? d : 96; } catch { return 96; }",
  "  }",
  "  public static CtMiniRect GetWorkArea(IntPtr hWnd) {",
  "    IntPtr mon = MonitorFromWindow(hWnd, 2);",
  "    if (mon != IntPtr.Zero) {",
  "      var mi = new CtMiniMonitorInfo();",
  "      mi.cbSize = Marshal.SizeOf(typeof(CtMiniMonitorInfo));",
  "      if (GetMonitorInfo(mon, ref mi)) return mi.rcWork;",
  "    }",
  "    CtMiniRect fallback = new CtMiniRect();",
  "    SystemParametersInfo(0x0030, 0, out fallback, 0);",
  "    return fallback;",
  "  }",
  "  public static HashSet<long> ParseHwndSet(string raw) {",
  "    var set = new HashSet<long>();",
  "    if (string.IsNullOrWhiteSpace(raw)) return set;",
  "    foreach (var part in raw.Split(new char[] { ',', ';', ' ' }, StringSplitOptions.RemoveEmptyEntries)) {",
  "      long v = 0;",
  "      if (long.TryParse(part.Trim(), out v) && v > 0) set.Add(v);",
  "    }",
  "    return set;",
  "  }",
  "  public static IntPtr[] FindMiniWindows(string expectedTitle, bool exactOnly, string excludeCsv, int targetPid) {",
  "    var excluded = ParseHwndSet(excludeCsv);",
  "    var exactMatches = new List<IntPtr>();",
  "    var fallbackMatches = new List<IntPtr>();",
  "    string cleanExpected = (expectedTitle ?? \"\").Trim();",
  "    EnumWindows((hWnd, lParam) => {",
  "      if (!IsWindowVisible(hWnd)) return true;",
  "      if (excluded.Contains(hWnd.ToInt64())) return true;",
  "      var sb = new StringBuilder(512);",
  "      int len = GetWindowText(hWnd, sb, sb.Capacity);",
  "      if (len <= 0) return true;",
  "      string title = sb.ToString();",
  "      string trimmed = title.Trim();",
  "      bool isExact = string.Equals(trimmed, cleanExpected, StringComparison.OrdinalIgnoreCase)",
  "        || trimmed.EndsWith(\"\\u2014 \" + cleanExpected, StringComparison.OrdinalIgnoreCase)",
  "        || trimmed.EndsWith(\"- \" + cleanExpected, StringComparison.OrdinalIgnoreCase);",
  "      if (!isExact) {",
  "        if (exactOnly) return true;",
  "        if (title.IndexOf(cleanExpected, StringComparison.OrdinalIgnoreCase) < 0) return true;",
  "      }",
  "      uint pid = 0;",
  "      GetWindowThreadProcessId(hWnd, out pid);",
  "      if (targetPid > 0 && pid != (uint)targetPid) return true;",
  "      try {",
  "        string proc = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant();",
  "        if (proc != \"msedge\" && proc != \"chrome\" && proc != \"chromium\" && proc != \"brave\" && proc != \"vivaldi\" && proc != \"opera\" && proc != \"arc\") return true;",
  "      } catch { return true; }",
  "      if (isExact) exactMatches.Add(hWnd);",
  "      else fallbackMatches.Add(hWnd);",
  "      return true;",
  "    }, IntPtr.Zero);",
  "    if (exactMatches.Count > 0) return exactMatches.ToArray();",
  "    return exactOnly ? new IntPtr[0] : fallbackMatches.ToArray();",
  "  }",
  "  public static void RequestClose(IntPtr hWnd) {",
  "    try { PostMessage(hWnd, 0x0010, IntPtr.Zero, IntPtr.Zero); } catch {}",
  "  }",
  "}",
  "'@",
  "[CtMiniWin32]::EnableDpiAwareness()",
  "if ($action -eq 'close') {",
  "  $targets = @([CtMiniWin32]::FindMiniWindows($targetTitle, $true, $excludeRaw, $targetPid))",
  "  if ($targets.Length -eq 0) { Write-Output 'NONE'; exit 0 }",
  "  foreach ($tw in $targets) { [CtMiniWin32]::RequestClose($tw) }",
  "  $closeDeadline = [DateTime]::UtcNow.AddMilliseconds([Math]::Max(200, $waitMs))",
  "  while ([DateTime]::UtcNow -lt $closeDeadline) {",
  "    $alive = @($targets | Where-Object { [CtMiniWin32]::IsWindow($_) -and [CtMiniWin32]::IsWindowVisible($_) })",
  "    if ($alive.Length -eq 0) { Write-Output ('CLOSED:' + $targets.Length); exit 0 }",
  "    Start-Sleep -Milliseconds 50",
  "  }",
  "  $still = @($targets | Where-Object { [CtMiniWin32]::IsWindow($_) -and [CtMiniWin32]::IsWindowVisible($_) } | ForEach-Object { $_.ToInt64().ToString() })",
  "  if ($still.Length -eq 0) { Write-Output ('CLOSED:' + $targets.Length) } else { Write-Output ('STILL_OPEN:' + ($still -join ',')) }",
  "  exit 0",
  "}",
  "$deadline = [DateTime]::UtcNow.AddMilliseconds($waitMs)",
  "$foundWins = @([CtMiniWin32]::FindMiniWindows($targetTitle, $exactOnly, $excludeRaw, $targetPid))",
  "while ($foundWins.Length -eq 0 -and [DateTime]::UtcNow -lt $deadline) {",
  "  Start-Sleep -Milliseconds 100",
  "  $foundWins = @([CtMiniWin32]::FindMiniWindows($targetTitle, $exactOnly, $excludeRaw, $targetPid))",
  "}",
  "if ($foundWins.Length -eq 0) { Write-Output 'NOT_FOUND'; exit 0 }",
  "$hWnd = $foundWins[0]",
  "if ($wantDedupe -and $foundWins.Length -gt 1) {",
  "  for ($i = 1; $i -lt $foundWins.Length; $i++) { [CtMiniWin32]::RequestClose($foundWins[$i]) }",
  "}",
  "$HWND_TOPMOST = [IntPtr](-1)",
  "$HWND_NOTOPMOST = [IntPtr](-2)",
  "$SWP_NOMOVE = 0x0002",
  "$SWP_NOSIZE = 0x0001",
  "$SWP_NOACTIVATE = 0x0010",
  "$SWP_SHOWWINDOW = 0x0040",
  "if ($action -eq 'focus') {",
  "  if ([CtMiniWin32]::IsIconic($hWnd)) { [void][CtMiniWin32]::ShowWindow($hWnd, 9) }",
  "  [CtMiniWin32]::SetHideBorder($hWnd, $hideBorder)",
  "  if ($wantPin) { [void][CtMiniWin32]::SetWindowPos($hWnd, $HWND_TOPMOST, 0, 0, 0, 0, $SWP_NOMOVE -bor $SWP_NOSIZE -bor $SWP_SHOWWINDOW) }",
  "  [void][CtMiniWin32]::SetForegroundWindow($hWnd)",
  "  $isTop = if ([CtMiniWin32]::IsTopMost($hWnd)) { '1' } else { '0' }",
  "  Write-Output ('FOCUSED:' + $isTop)",
  "  exit 0",
  "}",
  "if ($action -eq 'pin') {",
  "  $insertAfter = if ($wantPin) { $HWND_TOPMOST } else { $HWND_NOTOPMOST }",
  "  [void][CtMiniWin32]::SetWindowPos($hWnd, $insertAfter, 0, 0, 0, 0, $SWP_NOMOVE -bor $SWP_NOSIZE -bor $SWP_NOACTIVATE -bor $SWP_SHOWWINDOW)",
  "  $isTop = if ([CtMiniWin32]::IsTopMost($hWnd)) { '1' } else { '0' }",
  "  Write-Output ('PINNED:' + $isTop)",
  "  exit 0",
  "}",
  "if ([CtMiniWin32]::IsIconic($hWnd) -or [CtMiniWin32]::IsZoomed($hWnd)) { [void][CtMiniWin32]::ShowWindow($hWnd, 9) }",
  "$dpi = [CtMiniWin32]::GetSafeDpi($hWnd)",
  "$scale = $dpi / 96.0",
  "$physW = [int][Math]::Round($reqW * $scale)",
  "$physH = [int][Math]::Round($reqH * $scale)",
  "$work = [CtMiniWin32]::GetWorkArea($hWnd)",
  "$margin = [int][Math]::Round(24 * $scale)",
  "$x = [Math]::Max($work.Left + $margin, $work.Right - $physW - $margin)",
  "$y = [Math]::Max($work.Top + $margin, $work.Bottom - $physH - $margin)",
  "$insertAfter = if ($wantPin) { $HWND_TOPMOST } else { $HWND_NOTOPMOST }",
  "[CtMiniWin32]::SetHideBorder($hWnd, $hideBorder)",
  "[void][CtMiniWin32]::SetWindowPos($hWnd, $insertAfter, $x, $y, $physW, $physH, $SWP_SHOWWINDOW)",
  "$isTop = if ([CtMiniWin32]::IsTopMost($hWnd)) { '1' } else { '0' }",
  "Write-Output ('CONFIGURED:' + $isTop)",
].join("\n");

function classifyProcessError(error: unknown, fallback: string): string {
  const err = error as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | null;
  if (err?.killed || err?.signal === "SIGTERM" || err?.code === "ETIMEDOUT") {
    return `${fallback}_timeout`;
  }
  if (typeof err?.code === "string" && /^[A-Za-z0-9_]{1,24}$/.test(err.code)) {
    return `${fallback}_${err.code.toLowerCase()}`;
  }
  return fallback;
}

function runWin32MiniHelper(opts: {
  action: "focus" | "pin" | "configure" | "close";
  title?: string;
  width?: number;
  height?: number;
  alwaysOnTop?: boolean;
  hideBorder?: boolean;
  targetPid?: number;
  waitMs?: number;
  dedupe?: boolean;
  exactTitleOnly?: boolean;
  excludeHwnds?: readonly string[];
  platform?: NodeJS.Platform;
  execFileFn?: MiniExecFileFn;
  env?: NodeJS.ProcessEnv;
}): Promise<{ ok: boolean; stdout: string; error?: string }> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const execFileFn = opts.execFileFn ?? (execFile as unknown as MiniExecFileFn);
  if (platform !== "win32") {
    return Promise.resolve({ ok: false, stdout: "", error: "unsupported_platform" });
  }
  if (!opts.execFileFn && isMiniLaunchSuppressed(env)) {
    return Promise.resolve({ ok: false, stdout: "", error: "suppressed_in_test" });
  }

  const { width: safeW, height: safeH } = clampMiniDimensions(opts.width, opts.height);
  const safeWait = Math.min(10_000, Math.max(0, Math.floor(opts.waitMs ?? 0)));
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    CONTEXT_TALLY_MINI_TITLE: opts.title ?? MINI_WINDOW_TITLE,
    CONTEXT_TALLY_MINI_PID: String(opts.targetPid ?? 0),
    CONTEXT_TALLY_MINI_WIN_ACTION: opts.action,
    CONTEXT_TALLY_MINI_PIN: opts.alwaysOnTop ? "1" : "0",
    CONTEXT_TALLY_MINI_HIDE_BORDER: opts.hideBorder === false ? "0" : "1",
    CONTEXT_TALLY_MINI_DEDUPE: opts.dedupe ? "1" : "0",
    CONTEXT_TALLY_MINI_EXACT_ONLY: opts.exactTitleOnly ? "1" : "0",
    CONTEXT_TALLY_MINI_EXCLUDE_HWNDS: (opts.excludeHwnds ?? []).join(","),
    CONTEXT_TALLY_MINI_WIDTH: String(safeW),
    CONTEXT_TALLY_MINI_HEIGHT: String(safeH),
    CONTEXT_TALLY_MINI_WAIT_MS: String(safeWait),
  };

  return new Promise((resolve) => {
    try {
      execFileFn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", WIN32_MINI_WINDOW_HELPER_PS],
        {
          encoding: "utf8",
          timeout: Math.max(8_000, safeWait + 5_000),
          windowsHide: true,
          env: childEnv,
        },
        (error, stdout) => {
          if (error) {
            resolve({
              ok: false,
              stdout: String(stdout || ""),
              error: classifyProcessError(error, "win32_helper_failed"),
            });
            return;
          }
          resolve({ ok: true, stdout: String(stdout || "").trim() });
        },
      );
    } catch (error) {
      resolve({
        ok: false,
        stdout: "",
        error: classifyProcessError(error, "win32_helper_failed"),
      });
    }
  });
}

export async function focusExistingMiniWindow(opts: {
  title?: string;
  alwaysOnTop?: boolean;
  hideBorder?: boolean;
  targetPid?: number;
  platform?: NodeJS.Platform;
  execFileFn?: MiniExecFileFn;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<{ ok: boolean; found: boolean; pinned: boolean }> {
  const res = await runWin32MiniHelper({
    ...opts,
    action: "focus",
    exactTitleOnly: true,
    waitMs: 0,
  });
  if (!res.ok) return { ok: false, found: false, pinned: false };
  const match = /^FOCUSED:([01])$/.exec(res.stdout);
  if (!match) return { ok: false, found: false, pinned: false };
  return { ok: true, found: true, pinned: match[1] === "1" };
}

export async function closeExistingMiniWindows(opts: {
  title?: string;
  platform?: NodeJS.Platform;
  execFileFn?: MiniExecFileFn;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<{ ok: boolean; closed: number; stillOpenHwnds: string[] }> {
  const res = await runWin32MiniHelper({
    ...opts,
    action: "close",
    exactTitleOnly: true,
    waitMs: 1_500,
  });
  if (!res.ok) return { ok: false, closed: 0, stillOpenHwnds: [] };
  if (res.stdout === "NONE") return { ok: true, closed: 0, stillOpenHwnds: [] };
  const closedMatch = /^CLOSED:(\d+)$/.exec(res.stdout);
  if (closedMatch) {
    return { ok: true, closed: Number.parseInt(closedMatch[1] ?? "0", 10), stillOpenHwnds: [] };
  }
  const stillMatch = /^STILL_OPEN:(.+)$/.exec(res.stdout);
  if (stillMatch) {
    const hwnds = (stillMatch[1] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => /^\d+$/.test(s));
    return { ok: false, closed: 0, stillOpenHwnds: hwnds };
  }
  return { ok: false, closed: 0, stillOpenHwnds: [] };
}

export async function configureMiniWindow(opts: {
  title?: string;
  width?: number;
  height?: number;
  alwaysOnTop?: boolean;
  hideBorder?: boolean;
  targetPid?: number;
  excludeHwnds?: readonly string[];
  dedupe?: boolean;
  exactTitleOnly?: boolean;
  platform?: NodeJS.Platform;
  execFileFn?: MiniExecFileFn;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<{ ok: boolean; found: boolean; pinned: boolean }> {
  const res = await runWin32MiniHelper({
    ...opts,
    action: "configure",
    waitMs: 6_500,
  });
  if (!res.ok) return { ok: false, found: false, pinned: false };
  const match = /^CONFIGURED:([01])$/.exec(res.stdout);
  if (!match) return { ok: false, found: false, pinned: false };
  return { ok: true, found: true, pinned: match[1] === "1" };
}

export async function setMiniWindowAlwaysOnTop(
  alwaysOnTop: boolean,
  opts: {
    title?: string;
    targetPid?: number;
    platform?: NodeJS.Platform;
    execFileFn?: MiniExecFileFn;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<{ ok: boolean; supported: boolean; alwaysOnTop: boolean; error?: string }> {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") {
    return { ok: false, supported: false, alwaysOnTop: false, error: "unsupported_platform" };
  }
  const res = await runWin32MiniHelper({
    ...opts,
    action: "pin",
    alwaysOnTop: Boolean(alwaysOnTop),
    waitMs: 1_500,
  });
  if (!res.ok) {
    return { ok: false, supported: true, alwaysOnTop: false, error: res.error ?? "pin_failed" };
  }
  const match = /^PINNED:([01])$/.exec(res.stdout);
  if (!match) {
    return { ok: false, supported: true, alwaysOnTop: false, error: "window_not_found" };
  }
  return { ok: true, supported: true, alwaysOnTop: match[1] === "1" };
}

export async function openMiniWindow(
  url: string,
  opts: {
    dataDir?: string | null;
    width?: number;
    height?: number;
    alwaysOnTop?: boolean;
    hideBorder?: boolean;
    existingPid?: number;
    focusExisting?: boolean;
    closeStale?: boolean;
    awaitConfigure?: boolean;
    title?: string;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    existsSync?: (p: string) => boolean;
    spawnFn?: MiniSpawnFn;
    execFileFn?: MiniExecFileFn;
    onSpawn?: (child: ChildProcess) => void;
    onExit?: () => void;
  } = {},
): Promise<MiniWindowResult> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const alwaysOnTopSupported = platform === "win32";
  const wantPin = opts.alwaysOnTop !== false;
  const title = opts.title ?? MINI_WINDOW_TITLE;

  if (!isSafeLoopbackUrl(url)) {
    return {
      ok: false,
      launched: false,
      focusedExisting: false,
      mode: "none",
      browser: "none",
      alwaysOnTopSupported,
      alwaysOnTop: false,
      error: "invalid_mini_url",
    };
  }

  if (!opts.spawnFn && isMiniLaunchSuppressed(env)) {
    return {
      ok: false,
      launched: false,
      focusedExisting: false,
      mode: "none",
      browser: "none",
      alwaysOnTopSupported,
      alwaysOnTop: false,
      error: "suppressed_in_test",
    };
  }

  const { width: safeW, height: safeH } = clampMiniDimensions(opts.width, opts.height);

  if (alwaysOnTopSupported && opts.focusExisting !== false && opts.closeStale !== true) {
    const existing = await focusExistingMiniWindow({
      title,
      alwaysOnTop: wantPin,
      hideBorder: opts.hideBorder,
      targetPid: opts.existingPid,
      platform,
      execFileFn: opts.execFileFn,
      env,
    });
    if (existing.ok && existing.found) {
      return {
        ok: true,
        launched: false,
        focusedExisting: true,
        mode: "app",
        browser: "existing",
        alwaysOnTopSupported,
        alwaysOnTop: existing.pinned,
      };
    }
  }

  let excludeHwnds: string[] = [];
  if (alwaysOnTopSupported && opts.closeStale === true) {
    const closeRes = await closeExistingMiniWindows({
      title,
      platform,
      execFileFn: opts.execFileFn,
      env,
    });
    excludeHwnds = closeRes.stillOpenHwnds;
  }

  const detectedBrowser = findChromiumAppBrowser({
    platform,
    env,
    existsSync: opts.existsSync,
  });

  let profileDir: string | null = null;
  if (detectedBrowser && opts.dataDir && excludeHwnds.length === 0) {
    const prep = prepareMiniProfileDir(opts.dataDir, detectedBrowser.kind);
    if (prep.ok) profileDir = prep.profileDir;
  }

  const spec = buildMiniLaunchSpec(url, {
    width: safeW,
    height: safeH,
    platform,
    env,
    existsSync: opts.existsSync,
    profileDir,
  });

  if (!spec) {
    return {
      ok: false,
      launched: false,
      focusedExisting: false,
      mode: "none",
      browser: "none",
      alwaysOnTopSupported,
      alwaysOnTop: false,
      error: "invalid_mini_url",
    };
  }

  const spawnFn = opts.spawnFn ?? (spawn as unknown as MiniSpawnFn);
  try {
    const childProcess = spawnFn(spec.cmd, spec.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: spec.mode !== "app",
      shell: false,
    });
    childProcess?.on?.("error", () => {});
    if (spec.mode === "app" && profileDir !== null && opts.onExit) {
      childProcess?.once?.("exit", () => opts.onExit?.());
    }
    opts.onSpawn?.(childProcess);
    childProcess?.unref?.();

    let configured = false;
    let appliedPin = false;
    if (alwaysOnTopSupported) {
      const configurePromise = configureMiniWindow({
        title,
        width: safeW,
        height: safeH,
        alwaysOnTop: wantPin,
        hideBorder: opts.hideBorder,
        targetPid: typeof childProcess.pid === "number" ? childProcess.pid : undefined,
        excludeHwnds,
        dedupe: true,
        exactTitleOnly: spec.mode === "app",
        platform,
        execFileFn: opts.execFileFn,
        env,
      });
      if (opts.awaitConfigure === true) {
        const cfg = await configurePromise;
        configured = cfg.ok;
        appliedPin = cfg.ok && cfg.pinned;
      } else {
        void configurePromise.catch(() => {});
      }
    }

    return {
      ok: true,
      launched: true,
      focusedExisting: false,
      mode: spec.mode,
      browser: spec.browser,
      alwaysOnTopSupported,
      alwaysOnTop: appliedPin,
      configured,
    };
  } catch (error) {
    return {
      ok: false,
      launched: false,
      focusedExisting: false,
      mode: spec.mode,
      browser: spec.browser,
      alwaysOnTopSupported,
      alwaysOnTop: false,
      error: classifyProcessError(error, "mini_launch_failed"),
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Persistent Windows companion controller (Smart On-Top, DWM border, drag)   */
/* -------------------------------------------------------------------------- */

export const WIN32_MINI_CONTROLLER_PS = [
  "$ErrorActionPreference = 'Stop'",
  "$targetTitle = $env:CONTEXT_TALLY_MINI_TITLE",
  "$targetPid = 0; [void][int]::TryParse($env:CONTEXT_TALLY_MINI_PID, [ref]$targetPid)",
  "$initMode = $env:CONTEXT_TALLY_MINI_ONTOP_MODE",
  "if ($initMode -ne 'always' -and $initMode -ne 'off') { $initMode = 'smart' }",
  "$initHideBorder = $env:CONTEXT_TALLY_MINI_HIDE_BORDER -ne '0'",
  "$waitMs = 8000; [void][int]::TryParse($env:CONTEXT_TALLY_MINI_WAIT_MS, [ref]$waitMs)",
  "if ([string]::IsNullOrWhiteSpace($targetTitle)) { exit 0 }",
  "Add-Type -TypeDefinition @'",
  "using System;",
  "using System.Collections.Concurrent;",
  "using System.Diagnostics;",
  "using System.Runtime.InteropServices;",
  "using System.Text;",
  "using System.Threading;",
  "using System.Threading.Tasks;",
  "[StructLayout(LayoutKind.Sequential)]",
  "public struct CtCtrlRect { public int Left, Top, Right, Bottom; }",
  "[StructLayout(LayoutKind.Sequential)]",
  "public struct CtCtrlPoint { public int X, Y; }",
  "public static class CtMiniCtrlWin32 {",
  "  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
  "  [DllImport(\"user32.dll\")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);",
  "  [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);",
  "  [DllImport(\"user32.dll\")] public static extern bool IsWindow(IntPtr hWnd);",
  "  [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr hWnd);",
  "  [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);",
  "  [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);",
  "  [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();",
  "  [DllImport(\"user32.dll\")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);",
  "  [DllImport(\"user32.dll\")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);",
  "  [DllImport(\"user32.dll\")] public static extern bool GetWindowRect(IntPtr hWnd, out CtCtrlRect lpRect);",
  "  [DllImport(\"user32.dll\")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);",
  "  [DllImport(\"user32.dll\")] public static extern bool GetCursorPos(out CtCtrlPoint lpPoint);",
  "  [DllImport(\"user32.dll\")] public static extern short GetAsyncKeyState(int vKey);",
  "  [DllImport(\"dwmapi.dll\")] public static extern int DwmSetWindowAttribute(IntPtr hWnd, int dwAttribute, ref uint pvAttribute, int cbAttribute);",
  "  public static void EnableDpiAwareness() { try { SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch {} }",
  "  public static void SetHideBorder(IntPtr hWnd, bool hide) {",
  "    try { uint color = hide ? 0xFFFFFFFE : 0xFFFFFFFF; DwmSetWindowAttribute(hWnd, 34, ref color, 4); } catch {}",
  "  }",
  "  public static bool IsTopMost(IntPtr hWnd) { return (GetWindowLong(hWnd, -20) & 0x0008) != 0; }",
  "  public static string GetProcName(IntPtr hWnd) {",
  "    if (hWnd == IntPtr.Zero) return \"\";",
  "    uint pid = 0; GetWindowThreadProcessId(hWnd, out pid);",
  "    if (pid == 0) return \"\";",
  "    try { return Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); } catch { return \"\"; }",
  "  }",
  "  public static IntPtr FindMiniWindow(string expectedTitle, int targetPid) {",
  "    IntPtr found = IntPtr.Zero;",
  "    string clean = (expectedTitle ?? \"\").Trim();",
  "    EnumWindows((hWnd, lParam) => {",
  "      if (!IsWindowVisible(hWnd)) return true;",
  "      var sb = new StringBuilder(512);",
  "      if (GetWindowText(hWnd, sb, sb.Capacity) <= 0) return true;",
  "      string trimmed = sb.ToString().Trim();",
  "      bool matched = string.Equals(trimmed, clean, StringComparison.OrdinalIgnoreCase)",
  "        || trimmed.EndsWith(\"\\u2014 \" + clean, StringComparison.OrdinalIgnoreCase)",
  "        || trimmed.EndsWith(\"- \" + clean, StringComparison.OrdinalIgnoreCase);",
  "      if (!matched) return true;",
  "      uint pid = 0; GetWindowThreadProcessId(hWnd, out pid);",
  "      if (targetPid > 0 && pid != (uint)targetPid) return true;",
  "      string proc = GetProcName(hWnd);",
  "      if (proc != \"msedge\" && proc != \"chrome\" && proc != \"chromium\" && proc != \"brave\" && proc != \"vivaldi\" && proc != \"opera\" && proc != \"arc\") return true;",
  "      found = hWnd;",
  "      return false;",
  "    }, IntPtr.Zero);",
  "    return found;",
  "  }",
  "  public static void RunDrag(IntPtr hWnd) {",
  "    CtCtrlPoint startPt; CtCtrlRect wr;",
  "    if (!GetCursorPos(out startPt) || !GetWindowRect(hWnd, out wr)) return;",
  "    int startX = wr.Left; int startY = wr.Top;",
  "    const uint flags = 0x0001 | 0x0004 | 0x0010;",
  "    while (IsWindow(hWnd) && (GetAsyncKeyState(0x01) & 0x8000) != 0) {",
  "      CtCtrlPoint pt;",
  "      if (GetCursorPos(out pt)) {",
  "        SetWindowPos(hWnd, IntPtr.Zero, startX + (pt.X - startPt.X), startY + (pt.Y - startPt.Y), 0, 0, flags);",
  "      }",
  "      Thread.Sleep(8);",
  "    }",
  "  }",
  "  public static void Loop(string title, string initialMode, bool initialHideBorder, int waitMs, int targetPid) {",
  "    EnableDpiAwareness();",
  "    DateTime deadline = DateTime.UtcNow.AddMilliseconds(Math.Max(500, waitMs));",
  "    IntPtr hWnd = FindMiniWindow(title, targetPid);",
  "    while (hWnd == IntPtr.Zero && DateTime.UtcNow < deadline) { Thread.Sleep(100); hWnd = FindMiniWindow(title, targetPid); }",
  "    if (hWnd == IntPtr.Zero) return;",
  "    SetHideBorder(hWnd, initialHideBorder);",
  "    string mode = initialMode;",
  "    var queue = new ConcurrentQueue<string>();",
  "    bool stdinClosed = false;",
  "    Task.Run(() => {",
  "      try {",
  "        string line;",
  "        while ((line = Console.ReadLine()) != null) { queue.Enqueue(line.Trim()); }",
  "      } catch {}",
  "      stdinClosed = true;",
  "    });",
  "    IntPtr HWND_TOPMOST = new IntPtr(-1);",
  "    IntPtr HWND_NOTOPMOST = new IntPtr(-2);",
  "    const uint SWP_KEEP = 0x0001 | 0x0002 | 0x0010;",
  "    string lastAppliedZ = \"\";",
  "    while (!stdinClosed && IsWindow(hWnd)) {",
  "      string cmd;",
  "      while (queue.TryDequeue(out cmd)) {",
  "        if (cmd == \"mode:smart\") { mode = \"smart\"; lastAppliedZ = \"\"; }",
  "        else if (cmd == \"mode:always\") { mode = \"always\"; lastAppliedZ = \"\"; }",
  "        else if (cmd == \"mode:off\") { mode = \"off\"; lastAppliedZ = \"\"; }",
  "        else if (cmd == \"border:hide\") { SetHideBorder(hWnd, true); }",
  "        else if (cmd == \"border:show\") { SetHideBorder(hWnd, false); }",
  "        else if (cmd == \"drag\") { RunDrag(hWnd); }",
  "        else if (cmd == \"close\") { PostMessage(hWnd, 0x0010, IntPtr.Zero, IntPtr.Zero); return; }",
  "      }",
  "      if (mode == \"always\") {",
  "        if (lastAppliedZ != \"top\" || !IsTopMost(hWnd)) {",
  "          SetWindowPos(hWnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_KEEP);",
  "          lastAppliedZ = \"top\";",
  "        }",
  "      } else if (mode == \"off\") {",
  "        if (lastAppliedZ != \"off\" || IsTopMost(hWnd)) {",
  "          SetWindowPos(hWnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_KEEP);",
  "          lastAppliedZ = \"off\";",
  "        }",
  "      } else {",
  "        IntPtr fg = GetForegroundWindow();",
  "        bool isTarget = fg == hWnd || GetProcName(fg) == \"antigravity\";",
  "        if (isTarget) {",
  "          if (lastAppliedZ != \"smart_top\" || !IsTopMost(hWnd)) {",
  "            SetWindowPos(hWnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_KEEP);",
  "            lastAppliedZ = \"smart_top\";",
  "          }",
  "        } else if (fg != IntPtr.Zero) {",
  "          if (lastAppliedZ != \"smart_back\" || IsTopMost(hWnd)) {",
  "            SetWindowPos(hWnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_KEEP);",
  "            SetWindowPos(hWnd, fg, 0, 0, 0, 0, SWP_KEEP);",
  "            lastAppliedZ = \"smart_back\";",
  "          }",
  "        }",
  "      }",
  "      Thread.Sleep(110);",
  "    }",
  "    if (stdinClosed && IsWindow(hWnd)) { PostMessage(hWnd, 0x0010, IntPtr.Zero, IntPtr.Zero); }",
  "  }",
  "}",
  "'@",
  "[CtMiniCtrlWin32]::Loop($targetTitle, $initMode, $initHideBorder, $waitMs, $targetPid)",
].join("\n");

export type Win32MiniController = {
  readonly supported: boolean;
  start(): boolean;
  setOnTopMode(mode: MiniOnTopMode): boolean;
  setHideBorder(hide: boolean): boolean;
  startDrag(): boolean;
  closeWindow(): boolean;
  closeAndStop(timeoutMs?: number): Promise<void>;
  stop(): void;
};

export function createWin32MiniController(opts: {
  title?: string;
  initialMode?: MiniOnTopMode;
  initialHideBorder?: boolean;
  targetPid?: number;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawnFn?: MiniSpawnFn;
  onExit?: () => void;
} = {}): Win32MiniController {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const supported = platform === "win32";
  const title = opts.title ?? MINI_WINDOW_TITLE;
  let currentMode: MiniOnTopMode = opts.initialMode ?? "smart";
  let currentHideBorder = opts.initialHideBorder !== false;
  let child: ChildProcess | null = null;
  let exitNotified = false;
  let stopping = false;

  function notifyExit(): void {
    if (exitNotified) return;
    exitNotified = true;
    opts.onExit?.();
  }

  function isAlive(): boolean {
    return child !== null && Boolean(child.stdin?.writable) && child.stdin?.destroyed !== true;
  }

  function ensureStarted(): boolean {
    if (!supported) return false;
    if (!opts.spawnFn && isMiniLaunchSuppressed(env)) return false;
    if (isAlive()) return true;

    const spawnFn = opts.spawnFn ?? (spawn as unknown as MiniSpawnFn);
    try {
      const next = spawnFn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", WIN32_MINI_CONTROLLER_PS],
        {
          stdio: ["pipe", "ignore", "ignore"],
          windowsHide: true,
          shell: false,
          env: {
            ...env,
            CONTEXT_TALLY_MINI_TITLE: title,
            CONTEXT_TALLY_MINI_PID: String(opts.targetPid ?? 0),
            CONTEXT_TALLY_MINI_ONTOP_MODE: currentMode,
            CONTEXT_TALLY_MINI_HIDE_BORDER: currentHideBorder ? "1" : "0",
            CONTEXT_TALLY_MINI_WAIT_MS: "8000",
          },
        },
      );
      exitNotified = false;
      stopping = false;
      const handleExit = (): void => {
        if (child === next) child = null;
        if (!stopping) notifyExit();
      };
      next?.on?.("exit", handleExit);
      next?.on?.("error", handleExit);
      next?.stdin?.on?.("error", handleExit);
      next?.unref?.();
      child = next;
      return true;
    } catch {
      child = null;
      return false;
    }
  }

  function sendCommand(line: string): boolean {
    if (!ensureStarted()) return false;
    const active = child;
    if (!active?.stdin || active.stdin.destroyed || !active.stdin.writable) return false;
    try {
      active.stdin.write(`${line}\n`, (error) => {
        if (!error) return;
        if (child === active) child = null;
        notifyExit();
      });
      return true;
    } catch {
      // Ignore broken pipe; next call will respawn if window is still open.
    }
    return false;
  }

  return {
    supported,
    start(): boolean {
      return ensureStarted();
    },
    setOnTopMode(mode: MiniOnTopMode): boolean {
      currentMode = mode;
      return sendCommand(`mode:${mode}`);
    },
    setHideBorder(hide: boolean): boolean {
      currentHideBorder = hide;
      return sendCommand(hide ? "border:hide" : "border:show");
    },
    startDrag(): boolean {
      return sendCommand("drag");
    },
    closeWindow(): boolean {
      return sendCommand("close");
    },
    async closeAndStop(timeoutMs = 500): Promise<void> {
      stopping = true;
      const active = child;
      if (!active) return;
      try {
        if (active.stdin && active.stdin.destroyed !== true && active.stdin.writable) {
          active.stdin.write("close\n");
        }
      } catch {
        // Best-effort graceful close.
      }
      try {
        active.stdin?.end?.();
      } catch {
        // Best-effort close.
      }
      await new Promise<void>((resolve) => {
        if (typeof active.exitCode === "number" || typeof active.signalCode === "string") {
          resolve();
          return;
        }
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try {
            active.kill?.();
          } catch {
            // Process already gone.
          }
          finish();
        }, timeoutMs);
        active.once("exit", finish);
      });
      if (child === active) child = null;
    },
    stop(): void {
      stopping = true;
      const active = child;
      child = null;
      if (!active) return;
      try {
        active.stdin?.end?.();
      } catch {
        // Best-effort close.
      }
      try {
        active.kill?.();
      } catch {
        // Best-effort kill.
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Native macOS floating NSPanel + WKWebView controller (via built-in JXA)    */
/* -------------------------------------------------------------------------- */

/**
 * Self-contained JavaScript for Automation (JXA) script run by macOS's built-in
 * `/usr/bin/osascript -l JavaScript`. Hosts the local loopback mini UI inside a
 * native Cocoa `NSPanel` + `WKWebView`, providing real `NSFloatingWindowLevel`
 * always-on-top and Smart On-Top (only above Antigravity) without Accessibility
 * permissions, external dependencies, or compiled binaries.
 */
export const MAC_MINI_WINDOW_JXA = [
  "ObjC.import('Cocoa');",
  "ObjC.import('WebKit');",
  "ObjC.import('Foundation');",
  "var procEnv = $.NSProcessInfo.processInfo.environment;",
  "function readEnv(key, fallback) {",
  "  var val = procEnv.objectForKey(key);",
  "  return val && !val.isNil() ? ObjC.unwrap(val) : fallback;",
  "}",
  "var targetUrl = readEnv('CONTEXT_TALLY_MINI_URL', '');",
  "if (!targetUrl) { $.exit(0); }",
  "var initTitle = readEnv('CONTEXT_TALLY_MINI_TITLE', 'Context Tally Mini');",
  "var reqW = Math.max(260, Math.min(900, parseInt(readEnv('CONTEXT_TALLY_MINI_WIDTH', '360'), 10) || 360));",
  "var reqH = Math.max(160, Math.min(900, parseInt(readEnv('CONTEXT_TALLY_MINI_HEIGHT', '420'), 10) || 420));",
  "var mode = readEnv('CONTEXT_TALLY_MINI_ONTOP_MODE', 'smart');",
  "if (mode !== 'always' && mode !== 'off') { mode = 'smart'; }",
  "var theme = readEnv('CONTEXT_TALLY_MINI_THEME', 'dark');",
  "var app = $.NSApplication.sharedApplication;",
  "app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);",
  "var screen = $.NSScreen.mainScreen;",
  "var vf = screen ? screen.visibleFrame : $.NSMakeRect(0, 0, 1280, 800);",
  "var margin = 24;",
  "var posX = Math.max(vf.origin.x + margin, vf.origin.x + vf.size.width - reqW - margin);",
  "var posY = vf.origin.y + margin;",
  "var rect = $.NSMakeRect(posX, posY, reqW, reqH);",
  "var styleMask = $.NSWindowStyleMaskTitled | $.NSWindowStyleMaskClosable | $.NSWindowStyleMaskMiniaturizable | $.NSWindowStyleMaskResizable;",
  "var win = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer(rect, styleMask, $.NSBackingStoreBuffered, false);",
  "win.title = initTitle;",
  "win.hidesOnDeactivate = false;",
  "win.floatingPanel = mode !== 'off';",
  "win.level = mode === 'off' ? $.NSNormalWindowLevel : $.NSFloatingWindowLevel;",
  "win.collectionBehavior = $.NSWindowCollectionBehaviorCanJoinAllSpaces | $.NSWindowCollectionBehaviorFullScreenAuxiliary;",
  "win.titlebarAppearsTransparent = true;",
  "win.movableByWindowBackground = true;",
  "win.minSize = $.NSMakeSize(260, 160);",
  "if (theme === 'dark') {",
  "  win.appearance = $.NSAppearance.appearanceNamed($.NSAppearanceNameDarkAqua);",
  "  win.backgroundColor = $.NSColor.colorWithSRGBRedGreenBlueAlpha(15 / 255, 17 / 255, 21 / 255, 1.0);",
  "} else {",
  "  win.appearance = $.NSAppearance.appearanceNamed($.NSAppearanceNameAqua);",
  "  win.backgroundColor = $.NSColor.colorWithSRGBRedGreenBlueAlpha(1.0, 1.0, 1.0, 1.0);",
  "}",
  "var cfg = $.WKWebViewConfiguration.alloc.init;",
  "cfg.websiteDataStore = $.WKWebsiteDataStore.nonPersistentDataStore;",
  "var webView = $.WKWebView.alloc.initWithFrameConfiguration(win.contentView.bounds, cfg);",
  "webView.autoresizingMask = $.NSViewWidthSizable | $.NSViewHeightSizable;",
  "var nsUrl = $.NSURL.URLWithString(targetUrl);",
  "webView.loadRequest($.NSURLRequest.requestWithURL(nsUrl));",
  "win.contentView.addSubview(webView);",
  "var selfPid = $.NSProcessInfo.processInfo.processIdentifier;",
  "var stdinBuf = '';",
  "var lastLevel = -1;",
  "var dragTimer = null;",
  "var dragStartMouse = null;",
  "var dragStartOrigin = null;",
  "function stopDrag() {",
  "  if (dragTimer) {",
  "    try { dragTimer.invalidate; } catch (e) {}",
  "    dragTimer = null;",
  "  }",
  "  dragStartMouse = null;",
  "  dragStartOrigin = null;",
  "}",
  "function startDrag() {",
  "  stopDrag();",
  "  if (($.NSEvent.pressedMouseButtons & 1) === 0) return;",
  "  dragStartMouse = $.NSEvent.mouseLocation;",
  "  dragStartOrigin = win.frame.origin;",
  "  dragTimer = $.NSTimer.timerWithTimeIntervalTargetSelectorUserInfoRepeats(0.008, delegate, 'onDragTick:', null, true);",
  "  $.NSRunLoop.currentRunLoop.addTimerForMode(dragTimer, $.NSRunLoopCommonModes);",
  "}",
  "function applyLevel() {",
  "  var wantFloat = false;",
  "  if (mode === 'always') {",
  "    wantFloat = true;",
  "  } else if (mode === 'smart') {",
  "    var front = $.NSWorkspace.sharedWorkspace.frontmostApplication;",
  "    var fPid = front ? front.processIdentifier : -1;",
  "    var fName = front && front.localizedName && !front.localizedName.isNil() ? ObjC.unwrap(front.localizedName).toLowerCase() : '';",
  "    var fBid = front && front.bundleIdentifier && !front.bundleIdentifier.isNil() ? ObjC.unwrap(front.bundleIdentifier).toLowerCase() : '';",
  "    wantFloat = fPid === selfPid || fName.indexOf('antigravity') >= 0 || fBid.indexOf('antigravity') >= 0;",
  "  }",
  "  var nextLevel = wantFloat ? $.NSFloatingWindowLevel : $.NSNormalWindowLevel;",
  "  if (nextLevel !== lastLevel) {",
  "    win.floatingPanel = wantFloat;",
  "    win.level = nextLevel;",
  "    lastLevel = nextLevel;",
  "  }",
  "}",
  "function handleCommand(cmd) {",
  "  if (cmd === 'mode:smart') { mode = 'smart'; lastLevel = -1; applyLevel(); }",
  "  else if (cmd === 'mode:always') { mode = 'always'; lastLevel = -1; applyLevel(); }",
  "  else if (cmd === 'mode:off') { mode = 'off'; lastLevel = -1; applyLevel(); }",
  "  else if (cmd === 'focus') { win.deminiaturize(null); win.orderFrontRegardless; app.activateIgnoringOtherApps(true); }",
  "  else if (cmd === 'drag') { startDrag(); }",
  "  else if (cmd === 'close') { stopDrag(); win.close; app.terminate(null); }",
  "}",
  "var stdinHandle = $.NSFileHandle.fileHandleWithStandardInput;",
  "var stdinModes = $.NSArray.arrayWithObject($.NSRunLoopCommonModes);",
  "ObjC.registerSubclass({",
  "  name: 'CtMiniMacDelegate',",
  "  superclass: 'NSObject',",
  "  protocols: ['NSWindowDelegate'],",
  "  methods: {",
  "    'windowWillClose:': {",
  "      types: ['void', ['id']],",
  "      implementation: function () { stopDrag(); app.terminate(null); }",
  "    },",
  "    'onDragTick:': {",
  "      types: ['void', ['id']],",
  "      implementation: function () {",
  "        try {",
  "          if (!dragStartMouse || !dragStartOrigin || ($.NSEvent.pressedMouseButtons & 1) === 0) {",
  "            stopDrag();",
  "            return;",
  "          }",
  "          var cur = $.NSEvent.mouseLocation;",
  "          var nx = dragStartOrigin.x + (cur.x - dragStartMouse.x);",
  "          var ny = dragStartOrigin.y + (cur.y - dragStartMouse.y);",
  "          win.setFrameOrigin($.NSMakePoint(nx, ny));",
  "        } catch (e) { stopDrag(); }",
  "      }",
  "    },",
  "    'onTick:': {",
  "      types: ['void', ['id']],",
  "      implementation: function () {",
  "        try {",
  "          var pageTitle = webView.title;",
  "          if (pageTitle && !pageTitle.isNil()) {",
  "            var str = ObjC.unwrap(pageTitle);",
  "            if (str && str !== ObjC.unwrap(win.title)) { win.title = str; }",
  "          }",
  "        } catch (e) {}",
  "        try { applyLevel(); } catch (e) {}",
  "      }",
  "    },",
  "    'onStdinRead:': {",
  "      types: ['void', ['id']],",
  "      implementation: function () {",
  "        try {",
  "          var data = stdinHandle.availableData;",
  "          if (!data || data.isNil() || data.length === 0) { app.terminate(null); return; }",
  "          var text = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);",
  "          if (text && !text.isNil()) {",
  "            stdinBuf += ObjC.unwrap(text);",
  "            var lines = stdinBuf.split('\\n');",
  "            stdinBuf = lines.pop() || '';",
  "            for (var i = 0; i < lines.length; i += 1) {",
  "              var trimmed = lines[i].trim();",
  "              if (trimmed) handleCommand(trimmed);",
  "            }",
  "          }",
  "          stdinHandle.waitForDataInBackgroundAndNotifyForModes(stdinModes);",
  "        } catch (e) { app.terminate(null); }",
  "      }",
  "    }",
  "  }",
  "});",
  "var delegate = $.CtMiniMacDelegate.alloc.init;",
  "win.delegate = delegate;",
  "$.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(delegate, 'onStdinRead:', $.NSFileHandleDataAvailableNotification, stdinHandle);",
  "stdinHandle.waitForDataInBackgroundAndNotifyForModes(stdinModes);",
  "$.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(0.25, delegate, 'onTick:', null, true);",
  "function emitReady() {",
  "  try {",
  "    var out = $.NSFileHandle.fileHandleWithStandardOutput;",
  "    out.writeData($.NSString.stringWithString('READY\\n').dataUsingEncoding($.NSUTF8StringEncoding));",
  "  } catch (e) {}",
  "}",
  "applyLevel();",
  "win.makeKeyAndOrderFront(null);",
  "emitReady();",
  "app.activateIgnoringOtherApps(true);",
  "app.run;",
].join("\n");

export type MacMiniController = {
  readonly supported: boolean;
  isRunning(): boolean;
  openOrFocus(
    url: string,
    opts?: { width?: number; height?: number; theme?: "light" | "dark" },
  ): Promise<MiniWindowResult>;
  setOnTopMode(mode: MiniOnTopMode): boolean;
  startDrag(): boolean;
  closeWindow(): boolean;
  closeAndStop(timeoutMs?: number): Promise<void>;
  stop(): void;
};

export function createMacMiniController(opts: {
  title?: string;
  initialMode?: MiniOnTopMode;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSync?: (p: string) => boolean;
  spawnFn?: MiniSpawnFn;
  onExit?: () => void;
} = {}): MacMiniController {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const checkExists = opts.existsSync ?? fs.existsSync;
  const osascriptPath = "/usr/bin/osascript";
  const supported = platform === "darwin" && checkExists(osascriptPath);
  const title = opts.title ?? MINI_WINDOW_TITLE;
  let currentMode: MiniOnTopMode = opts.initialMode ?? "smart";
  let child: ChildProcess | null = null;
  let exitNotified = false;
  let readyForExit = false;
  let stopping = false;

  function notifyExit(): void {
    if (exitNotified) return;
    exitNotified = true;
    opts.onExit?.();
  }

  function isAlive(): boolean {
    return child !== null && Boolean(child.stdin?.writable) && child.stdin?.destroyed !== true;
  }

  function sendCommand(line: string): boolean {
    if (!isAlive()) return false;
    const active = child;
    if (!active?.stdin || active.stdin.destroyed || !active.stdin.writable) return false;
    try {
      active.stdin.write(`${line}\n`, (error) => {
        if (!error) return;
        if (child === active) child = null;
        if (readyForExit && !stopping) notifyExit();
      });
      return true;
    } catch {
      return false;
    }
  }

  function waitForReady(active: ChildProcess, timeoutMs: number): Promise<boolean> {
    const stdout = active.stdout;
    if (!stdout) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let buffer = "";
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stdout.off?.("data", onData);
        active.off?.("exit", onExit);
        active.off?.("error", onError);
        resolve(ok);
      };
      const onData = (chunk: Buffer | string): void => {
        buffer += String(chunk);
        if (buffer.includes("READY")) finish(true);
      };
      const onExit = (): void => finish(false);
      const onError = (): void => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);
      stdout.on?.("data", onData);
      active.once?.("exit", onExit);
      active.once?.("error", onError);
    });
  }

  return {
    supported,
    isRunning(): boolean {
      return isAlive();
    },
    async openOrFocus(url, openOpts = {}): Promise<MiniWindowResult> {
      if (!supported) {
        return {
          ok: false,
          launched: false,
          focusedExisting: false,
          mode: "none",
          browser: "none",
          alwaysOnTopSupported: false,
          alwaysOnTop: false,
          error: "unsupported_platform",
        };
      }
      if (!isSafeLoopbackUrl(url)) {
        return {
          ok: false,
          launched: false,
          focusedExisting: false,
          mode: "none",
          browser: "none",
          alwaysOnTopSupported: true,
          alwaysOnTop: false,
          error: "invalid_mini_url",
        };
      }
      if (!opts.spawnFn && isMiniLaunchSuppressed(env)) {
        return {
          ok: false,
          launched: false,
          focusedExisting: false,
          mode: "none",
          browser: "none",
          alwaysOnTopSupported: true,
          alwaysOnTop: false,
          error: "suppressed_in_test",
        };
      }
      if (isAlive() && sendCommand("focus")) {
        return {
          ok: true,
          launched: false,
          focusedExisting: true,
          mode: "app",
          browser: "webkit",
          alwaysOnTopSupported: true,
          alwaysOnTop: currentMode !== "off",
        };
      }

      const { width: safeW, height: safeH } = clampMiniDimensions(openOpts.width, openOpts.height);
      const spawnFn = opts.spawnFn ?? (spawn as unknown as MiniSpawnFn);
      try {
        const next = spawnFn(
          osascriptPath,
          ["-l", "JavaScript", "-e", MAC_MINI_WINDOW_JXA],
          {
            stdio: ["pipe", "pipe", "ignore"],
            shell: false,
            env: {
              ...env,
              CONTEXT_TALLY_MINI_URL: url,
              CONTEXT_TALLY_MINI_TITLE: title,
              CONTEXT_TALLY_MINI_WIDTH: String(safeW),
              CONTEXT_TALLY_MINI_HEIGHT: String(safeH),
              CONTEXT_TALLY_MINI_ONTOP_MODE: currentMode,
              CONTEXT_TALLY_MINI_THEME: openOpts.theme ?? "dark",
            },
          },
        );
        exitNotified = false;
        readyForExit = false;
        stopping = false;
        const handleExit = (): void => {
          if (child === next) child = null;
          if (readyForExit && !stopping) notifyExit();
        };
        next?.on?.("exit", handleExit);
        next?.on?.("error", handleExit);
        next?.stdin?.on?.("error", handleExit);
        next?.unref?.();
        child = next;

        const ready = await waitForReady(next, 2_500);
        if (!ready) {
          if (child === next) child = null;
          try {
            next.kill?.();
          } catch {
            // Process already gone.
          }
          return {
            ok: false,
            launched: false,
            focusedExisting: false,
            mode: "none",
            browser: "none",
            alwaysOnTopSupported: true,
            alwaysOnTop: false,
            error: "macos_jxa_not_ready",
          };
        }
        readyForExit = true;
        return {
          ok: true,
          launched: true,
          focusedExisting: false,
          mode: "app",
          browser: "webkit",
          alwaysOnTopSupported: true,
          alwaysOnTop: currentMode !== "off",
        };
      } catch (error) {
        child = null;
        return {
          ok: false,
          launched: false,
          focusedExisting: false,
          mode: "none",
          browser: "none",
          alwaysOnTopSupported: true,
          alwaysOnTop: false,
          error: classifyProcessError(error, "macos_launch_failed"),
        };
      }
    },
    setOnTopMode(mode: MiniOnTopMode): boolean {
      currentMode = mode;
      return sendCommand(`mode:${mode}`);
    },
    startDrag(): boolean {
      return sendCommand("drag");
    },
    closeWindow(): boolean {
      return sendCommand("close");
    },
    async closeAndStop(timeoutMs = 500): Promise<void> {
      stopping = true;
      const active = child;
      if (!active) return;
      try {
        if (active.stdin && active.stdin.destroyed !== true && active.stdin.writable) {
          active.stdin.write("close\n");
        }
      } catch {
        // Best-effort graceful close.
      }
      try {
        active.stdin?.end?.();
      } catch {
        // Best-effort close.
      }
      await new Promise<void>((resolve) => {
        if (typeof active.exitCode === "number" || typeof active.signalCode === "string") {
          resolve();
          return;
        }
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try {
            active.kill?.();
          } catch {
            // Process already gone.
          }
          finish();
        }, timeoutMs);
        active.once("exit", finish);
      });
      if (child === active) child = null;
    },
    stop(): void {
      stopping = true;
      const active = child;
      child = null;
      if (!active) return;
      try {
        active.stdin?.end?.();
      } catch {
        // Best-effort close.
      }
      try {
        active.kill?.();
      } catch {
        // Best-effort kill.
      }
    },
  };
}
