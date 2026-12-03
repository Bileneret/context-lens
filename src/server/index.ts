import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerAppResource, registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { DIAGNOSTICS_KINDS } from "../shared/diagnostics.ts";
import {
  APP_RESOURCE_MIME_TYPE,
  APP_RESOURCE_URI,
  CATEGORY_IDS,
  SCHEMA_VERSION,
  type ContextDiagnosticsPayload,
  type ContextTallyPayload,
  type TallySettingsPatch,
} from "../shared/types.ts";
import { APP_VERSION } from "../shared/version.ts";
import {
  annotationRevisionKey,
  buildContextTallyPayload,
  computeRevision,
  type TranscriptStat,
} from "./breakdown.ts";
import { scanConfig, type ConfigScanResult } from "./config_reader.ts";
import { buildCorpusOverview } from "./corpus.ts";
import {
  cacheBudgetSource,
  inspectConversationDb,
  readConversationDbDetailed,
  readConversationRows,
  readCorpusDbEntry,
  statConversationDb,
  type DbConversationSnapshot,
  type DbStat,
} from "./db_reader.ts";
import {
  buildCacheDiagnostics,
  buildCacheDynamics,
  buildCategoryDrilldown,
  buildCompactionAutopsy,
  buildDiagnosticInfo,
  buildModelEfficiency,
  buildSkillTax,
  buildTaxonomy,
  buildTrace,
  buildUnused,
  buildWaste,
  buildWhatIfCatalog,
} from "./diagnostics.ts";
import {
  discoverConversations,
  resolveActiveConversation,
  type ConversationEntry,
} from "./discovery.ts";
import { buildHandoffBundle } from "./handoff-bundle.ts";
import { buildHandoffSummary } from "./handoff.ts";
import { diagnosticEnvNames, logEvent } from "./log.ts";
import {
  conversationDbPath,
  resolveGeminiPaths,
  type GeminiPaths,
} from "./paths.ts";
import {
  loadMiniWindowState,
  loadSettings,
  saveMiniWindowState,
  saveSettings,
} from "./storage.ts";
import { isSchemaChanged } from "./schema.ts";
import { createMiniServer, type MiniServer, type MiniToolResponse } from "./mini-server.ts";
import {
  createMacMiniController,
  createWin32MiniController,
  openMiniWindow,
  setMiniWindowAlwaysOnTop,
  type MacMiniController,
  type MiniWindowResult,
  type Win32MiniController,
} from "./mini-window.ts";
import {
  clampMiniDimensions,
  DEFAULT_MINI_HEIGHT,
  DEFAULT_MINI_PREFS,
  DEFAULT_MINI_WIDTH,
  type MiniOnTopMode,
  type MiniPrefs,
} from "../shared/mini.ts";
import { buildSubagentTree } from "./subagents.ts";
import {
  conversationSummariesPath,
  readConversationSummaries,
  type SummaryRow,
} from "./summaries.ts";
import {
  emptyTranscriptAnalysis,
  TranscriptCache,
  type TranscriptAnalysis,
} from "./transcript.ts";

const SERVER_NAME = "context-tally";

/** Newest conversations exposed to the selector. */
const CONVERSATION_LIST_LIMIT = 15;

const serverDir = path.dirname(fileURLToPath(import.meta.url));

function parseDataDir(argv: readonly string[]): string | null {
  for (const arg of argv) {
    if (arg.startsWith("--data-dir=")) {
      const value = arg.slice("--data-dir=".length).trim();
      if (value.length > 0) return value;
    }
  }
  return null;
}

type MiniCliOptions = {
  enabled: boolean;
  noOpen: boolean;
  theme?: "light" | "dark";
  conversationId?: string;
};

function parseMiniCliOptions(argv: readonly string[]): MiniCliOptions {
  let enabled = false;
  let noOpen = false;
  let theme: "light" | "dark" | undefined;
  let conversationId: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--mini" || (i === 0 && arg === "mini")) {
      enabled = true;
    } else if (arg === "--no-open") {
      noOpen = true;
    } else if (arg.startsWith("--theme=")) {
      const value = arg.slice("--theme=".length).trim();
      if (value === "light" || value === "dark") theme = value;
    } else if (arg.startsWith("--conversation=")) {
      const value = arg.slice("--conversation=".length).trim();
      if (value.length > 0) conversationId = value;
    }
  }

  return { enabled, noOpen, theme, conversationId };
}

/**
 * Diagnostics go to stderr exclusively: stdout is the JSON-RPC channel and any
 * stray write there corrupts the stream. Only enum-shaped fields are reported,
 * so a path or an environment value can never reach the log.
 */
function logStartup(settings: ReturnType<typeof loadSettings>): void {
  logEvent("startup", {
    mode: `v${APP_VERSION}`,
    envNames: diagnosticEnvNames(),
    count:
      (settings.surfaces.auxPane ? 1 : 0) +
      (settings.surfaces.global ? 1 : 0) +
      (settings.surfaces.inline ? 1 : 0),
  });
  // Only the source is logged (`default`/`env`/`invalid`), never the byte value.
  logEvent("cache_budget", { mode: cacheBudgetSource() });
}

type CachedAppHtml = { path: string; mtimeMs: number; size: number; html: string };

/** Last successfully served bundle, keyed by path + stat fingerprint. */
let cachedAppHtml: CachedAppHtml | null = null;

/** Rebuilt `dist/app.html`, or an override for faster UI iteration. */
function loadAppHtml(): string {
  const override = process.env.CONTEXT_TALLY_APP_HTML;
  const candidates = [
    ...(override ? [path.resolve(override)] : []),
    path.resolve(serverDir, "app.html"),
  ];

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const stats = statSync(candidate);
      if (
        cachedAppHtml !== null &&
        cachedAppHtml.path === candidate &&
        cachedAppHtml.mtimeMs === stats.mtimeMs &&
        cachedAppHtml.size === stats.size
      ) {
        return cachedAppHtml.html;
      }
      const html = readFileSync(candidate, "utf8");
      cachedAppHtml = { path: candidate, mtimeMs: stats.mtimeMs, size: stats.size, html };
      return html;
    } catch {
      // Unreadable candidate: keep looking, then fall back to the placeholder.
    }
  }

  cachedAppHtml = null;
  logEvent("app_html_missing", { count: candidates.length });
  return `<!doctype html><meta charset="utf-8"><title>Context Tally</title><p>Context Tally UI bundle is missing. Run \`npm run build\`.</p>`;
}

const dataDir =
  parseDataDir(process.argv.slice(2)) ??
  (parseMiniCliOptions(process.argv.slice(2)).enabled
    ? path.join(resolveGeminiPaths().antigravityDir, "plugin_data", "agy_context")
    : null);
const paths: GeminiPaths = resolveGeminiPaths();
const startupSettings = loadSettings(dataDir);
const transcripts = new TranscriptCache();

/**
 * `CONTEXT_TALLY_DISABLE_SQLITE=1` reproduces the Node 20 path on a modern
 * runtime (tests and manual diagnosis); it never affects the data on disk.
 */
const disableSqlite = process.env.CONTEXT_TALLY_DISABLE_SQLITE === "1";
const dbOptions = disableSqlite ? { disableSqlite: true } : {};

logStartup(startupSettings);

/** Emits the transcript-fallback warning at most once per process. */
let loggedFallback = false;
function noteDataFallback(mode: string): void {
  if (loggedFallback) return;
  loggedFallback = true;
  logEvent("db_read", { mode, code: "fallback" });
}

/* -------------------------------------------------------------------------- */
/* Snapshot assembly                                                          */
/* -------------------------------------------------------------------------- */

type TranscriptFileStat = { mtimeMs: number; size: number };

function statTranscript(file: string): TranscriptFileStat | null {
  try {
    const stats = statSync(file);
    return stats.isFile() ? { mtimeMs: stats.mtimeMs, size: stats.size } : null;
  } catch {
    return null;
  }
}

function analyzeConversation(
  conversation: ConversationEntry | null,
): { analysis: TranscriptAnalysis; stat: TranscriptStat | null; readFailed: boolean } {
  if (conversation === null) {
    return { analysis: emptyTranscriptAnalysis(), stat: null, readFailed: false };
  }

  const stat = statTranscript(conversation.transcriptPath);
  if (stat === null) {
    return { analysis: emptyTranscriptAnalysis(), stat: null, readFailed: false };
  }

  try {
    return {
      analysis: transcripts.analyze(conversation.transcriptPath),
      stat,
      readFailed: false,
    };
  } catch {
    // The file vanished (or became unreadable) between `stat` and `read`.
    return { analysis: emptyTranscriptAnalysis(), stat, readFailed: true };
  }
}

function resolveConversation(
  conversationId: string | null | undefined,
  settings: ReturnType<typeof loadSettings>,
): ConversationEntry | null {
  return resolveActiveConversation(paths, {
    conversationId: conversationId ?? null,
    pinnedConversationId: settings.pinnedConversationId,
  });
}

/** Inputs shared by the snapshot tool and the lazy diagnostics tool. */
async function loadSnapshotInputs(conversationId?: string | null): Promise<{
  settings: ReturnType<typeof loadSettings>;
  conversation: ConversationEntry | null;
  analysis: TranscriptAnalysis;
  stat: TranscriptStat | null;
  db: DbConversationSnapshot | null;
  config: ConfigScanResult;
  transcriptReadFailed: boolean;
  dbStat: DbStat | null;
  dbReadFailed: boolean;
  dbStatus: ContextTallyPayload["dbStatus"] | null;
}> {
  const settings = loadSettings(dataDir);
  const conversation = resolveConversation(conversationId, settings);
  const { analysis, stat, readFailed } = analyzeConversation(conversation);

  const dbResult =
    conversation === null
      ? null
      : await readConversationDbDetailed(
          conversationDbPath(paths, conversation.id),
          dbOptions,
        );
  if (dbResult?.status === "sqlite_unavailable") {
    noteDataFallback("transcript_fallback");
  }
  // Workspace files add breakdown rows but never change `configFingerprint`,
  // so the panel and its drill-downs scan config with the detected workspace.
  const config = scanConfig(paths, settings, analysis.detectedWorkspaceDir);

  return {
    settings,
    conversation,
    analysis,
    stat,
    db: dbResult?.snapshot ?? null,
    config,
    transcriptReadFailed: readFailed,
    dbStat: dbResult?.stat ?? null,
    dbReadFailed: dbResult?.status === "read_failed",
    dbStatus: dbResult?.status ?? (conversation === null ? "absent" : null),
  };
}

/** Snapshot built from an already-loaded set of inputs (no conversation list). */
function snapshotFromInputs(inputs: {
  settings: ReturnType<typeof loadSettings>;
  conversation: ConversationEntry | null;
  analysis: TranscriptAnalysis;
  stat: TranscriptStat | null;
  db: DbConversationSnapshot | null;
  config: ConfigScanResult;
  transcriptReadFailed: boolean;
  dbStat: DbStat | null;
  dbReadFailed: boolean;
  dbStatus: ContextTallyPayload["dbStatus"] | null;
  summaries?: readonly SummaryRow[] | null;
}): ContextTallyPayload {
  return buildContextTallyPayload({
    conversation: inputs.conversation,
    conversations: [],
    analysis: inputs.analysis,
    db: inputs.db,
    config: inputs.config,
    settings: inputs.settings,
    transcriptStat: inputs.stat,
    dbStat: inputs.dbStat,
    dbReadFailed: inputs.dbReadFailed,
    dbStatus: inputs.dbStatus,
    summaries: inputs.summaries ?? null,
    transcriptReadFailed: inputs.transcriptReadFailed,
  });
}

async function buildSnapshot(conversationId?: string | null): Promise<ContextTallyPayload> {
  const {
    settings,
    conversation,
    analysis,
    stat,
    db,
    config,
    transcriptReadFailed,
    dbStat,
    dbReadFailed,
    dbStatus,
  } = await loadSnapshotInputs(conversationId);
  const conversations = discoverConversations(paths, {
    limit: CONVERSATION_LIST_LIMIT,
  });

  // The summaries database is the list source on Node >= 22.13.0; on Node 20
  // (or a missing file) `summaries` stays empty and discovery wins.
  const summaries = await readConversationSummaries(
    conversationSummariesPath(paths.antigravityDir),
    dbOptions,
  );

  // Full rows are only read for the active conversation (never the corpus) and
  // only when the latest-row read already succeeded.
  const rowsResult =
    conversation === null
      ? null
      : await readConversationRows(conversationDbPath(paths, conversation.id), dbOptions);
  const dbRows =
    rowsResult?.status === "ok" && rowsResult.rows !== null
      ? {
          genMetadata: rowsResult.rows.genMetadata,
          stepMetadata: rowsResult.rows.stepMetadata,
          toolMetadata: rowsResult.rows.toolMetadata,
        }
      : null;

  // Depth-1 tree only: the active root plus its direct children (≤ 25).
  const subagents = await buildSubagentTree({
    activeId: conversation?.id ?? null,
    summaries: summaries.status === "ok" ? summaries.rows : [],
    summariesStatus: summaries.status,
    paths,
    readChildTokens: dbStatus === "ok",
    dbOptions,
  });

  return buildContextTallyPayload({
    conversation,
    conversations,
    analysis,
    db,
    config,
    settings,
    transcriptStat: stat,
    dbStat,
    dbReadFailed,
    dbStatus,
    summaries: summaries.status === "ok" ? summaries.rows : null,
    dbRows,
    subagents,
    transcriptReadFailed,
  });
}

async function currentRevision(
  conversationId?: string | null,
): Promise<{ revision: string; conversation: ConversationEntry | null }> {
  const settings = loadSettings(dataDir);
  const conversation = resolveConversation(conversationId, settings);
  // Deliberately no workspace dir: it only adds workspace file rows, which
  // never affect `configFingerprint`, and this fast path must stay transcript-free.
  const config = scanConfig(paths, settings);

  const transcriptStat =
    conversation === null ? null : statTranscript(conversation.transcriptPath);
  const dbStat: DbStat | null =
    conversation === null
      ? null
      : statConversationDb(conversationDbPath(paths, conversation.id));
  // Same list as `buildSnapshot`, so a new chat is not masked as "unchanged".
  const conversations = discoverConversations(paths, {
    limit: CONVERSATION_LIST_LIMIT,
  });

  const revision = computeRevision({
    conversationId: conversation?.id ?? null,
    transcriptStat,
    dbStat,
    configFingerprint: config.configFingerprint,
    settings,
    activeAnnotationKey: annotationRevisionKey(conversation),
    conversationIds: conversations.map((entry) => entry.id),
    transcriptReadFailed: false,
    dbReadFailed: false,
  });

  return { revision, conversation };
}

/** Short, redacted summary for `content[0].text` (the view uses structuredContent). */
function summarize(payload: ContextTallyPayload): string {
  if (payload.status === "empty") return "Context Tally: no context yet";
  if (payload.status === "post_compaction") {
    return "Context Tally: post-compaction, updates on the next turn";
  }
  if (payload.totalPromptTokens === null) return `Context Tally: ${payload.status}`;

  const parts = [`${payload.totalPromptTokens} prompt tokens`];
  if (payload.usedFraction !== null) {
    const percent = Math.round(payload.usedFraction * 1000) / 10;
    parts.push(`${percent}% of ${payload.effectiveLimitTokens ?? "?"}`);
  }
  if (payload.cache.activeWindowHitRate !== null) {
    parts.push(`cache ${Math.round(payload.cache.activeWindowHitRate * 100)}%`);
  }
  return `Context Tally: ${parts.join(", ")}`;
}

function toolResult(payload: ContextTallyPayload): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: ContextTallyPayload;
} {
  return {
    content: [{ type: "text", text: summarize(payload) }],
    structuredContent: payload,
  };
}

/** App-only diagnostics result: a short text summary plus the lazy payload. */
function diagnosticsResult(
  text: string,
  diagnostics: ContextDiagnosticsPayload,
): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: ContextDiagnosticsPayload;
} {
  return {
    content: [{ type: "text", text }],
    structuredContent: diagnostics,
  };
}

/* -------------------------------------------------------------------------- */
/* Server                                                                     */
/* -------------------------------------------------------------------------- */

const server = new McpServer({ name: SERVER_NAME, version: APP_VERSION });

type SharedToolEntry = {
  schema: z.ZodObject<z.ZodRawShape>;
  handler: (args: Record<string, unknown>, extra?: { signal?: AbortSignal }) => Promise<MiniToolResponse>;
};

const sharedToolRegistry = new Map<string, SharedToolEntry>();

function registerSharedAppTool<TShape extends z.ZodRawShape>(
  name: string,
  config: Parameters<typeof registerAppTool>[2] & { inputSchema: TShape },
  handler: (
    args: z.infer<z.ZodObject<TShape>>,
    extra?: { signal?: AbortSignal },
  ) => Promise<MiniToolResponse>,
): void {
  sharedToolRegistry.set(name, {
    schema: z.object(config.inputSchema),
    handler: handler as SharedToolEntry["handler"],
  });
  (
    registerAppTool as (
      s: McpServer,
      n: string,
      c: unknown,
      h: unknown,
    ) => void
  )(server, name, config, handler);
}

async function dispatchSharedTool(
  name: string,
  rawArgs: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<MiniToolResponse> {
  const entry = sharedToolRegistry.get(name);
  if (!entry) {
    return {
      isError: true,
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
    };
  }
  const parsed = entry.schema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      isError: true,
      content: [{ type: "text", text: `Invalid arguments for ${name}` }],
    };
  }
  return entry.handler(parsed.data, signal ? { signal } : undefined);
}

const miniCli = parseMiniCliOptions(process.argv.slice(2));

let miniServerPromise: Promise<MiniServer> | null = null;
let miniWindowOwned = false;
let miniWin32Controller: Win32MiniController | null = null;
let miniMacController: MacMiniController | null = null;
let miniBrowserChild: {
  kill?: () => boolean;
  exitCode?: number | null;
  killed?: boolean;
  pid?: number;
} | null = null;
let miniBrowserPid: number | null = null;
let miniHideBorderPref = true;
let miniOnTopMode: MiniOnTopMode =
  process.platform === "win32" || process.platform === "darwin" ? "smart" : "off";
let miniPrefs: MiniPrefs = { ...DEFAULT_MINI_PREFS };
let miniWindowBounds = { width: DEFAULT_MINI_WIDTH, height: DEFAULT_MINI_HEIGHT };
let miniStateLoaded = false;
let shuttingDown = false;

function loadMiniStateFromDisk(): void {
  if (miniStateLoaded) return;
  miniStateLoaded = true;
  const persisted = loadMiniWindowState(dataDir);
  if (persisted === null) return;
  if (persisted.bounds !== null) miniWindowBounds = persisted.bounds;
  if (persisted.prefs !== null) miniPrefs = persisted.prefs;
  if (persisted.onTopMode !== null) miniOnTopMode = persisted.onTopMode;
  if (persisted.hideBorder !== null) miniHideBorderPref = persisted.hideBorder;
}

function persistMiniState(patch: {
  bounds?: { width: number; height: number };
  prefs?: MiniPrefs;
  onTopMode?: MiniOnTopMode;
  hideBorder?: boolean;
}): void {
  const saved = saveMiniWindowState(dataDir, patch);
  if (saved === null) return;
  if (saved.bounds !== null) miniWindowBounds = saved.bounds;
  if (saved.prefs !== null) miniPrefs = saved.prefs;
  if (saved.onTopMode !== null) miniOnTopMode = saved.onTopMode;
  if (saved.hideBorder !== null) miniHideBorderPref = saved.hideBorder;
}

function currentMiniBounds(): { width: number; height: number } {
  loadMiniStateFromDisk();
  return miniWindowBounds;
}

function handleMiniWindowExit(): void {
  miniWindowOwned = false;
  miniBrowserChild = null;
  miniBrowserPid = null;
  if (miniCli.enabled && !miniCli.noOpen) {
    void shutdownMini("window_closed");
  }
}

/**
 * Linux has no native title/Win32 controller, so a live Chromium child is the
 * only reliable "the window is still open" signal.
 */
function isOwnedBrowserAlive(): boolean {
  return (
    miniWindowOwned &&
    miniBrowserChild !== null &&
    typeof miniBrowserChild.exitCode !== "number" &&
    miniBrowserChild.killed !== true
  );
}

function ensureWin32Controller(): Win32MiniController {
  if (miniWin32Controller === null) {
    miniWin32Controller = createWin32MiniController({
      initialMode: miniOnTopMode,
      initialHideBorder: miniHideBorderPref,
      targetPid: miniBrowserPid ?? undefined,
      onExit: handleMiniWindowExit,
    });
  }
  return miniWin32Controller;
}

function restartWin32Controller(): void {
  if (miniWin32Controller !== null) {
    miniWin32Controller.stop();
    miniWin32Controller = null;
  }
  ensureWin32Controller().start();
}

function ensureMacController(): MacMiniController {
  if (miniMacController === null) {
    miniMacController = createMacMiniController({
      initialMode: miniOnTopMode,
      onExit: handleMiniWindowExit,
    });
  }
  return miniMacController;
}

function ensureMiniServer(): Promise<MiniServer> {
  if (miniServerPromise === null) {
    loadMiniStateFromDisk();
    const winSupported = process.platform === "win32";
    const macController = process.platform === "darwin" ? ensureMacController() : null;
    const macSupported = Boolean(macController?.supported);
    const onTopSupported = winSupported || macSupported;
    const initialBounds = miniWindowBounds;
    miniServerPromise = createMiniServer({
      loadHtml: loadAppHtml,
      dispatchTool: dispatchSharedTool,
      alwaysOnTopSupported: onTopSupported,
      initialOnTopMode: onTopSupported ? miniOnTopMode : "off",
      hideBorderSupported: winSupported,
      initialHideBorder: winSupported ? miniHideBorderPref : false,
      initialBounds,
      initialPrefs: miniPrefs,
      setOnTopMode: async (mode) => {
        if (macSupported && macController) {
          const ok = macController.setOnTopMode(mode);
          if (ok) {
            miniOnTopMode = mode;
            persistMiniState({ onTopMode: mode });
          }
          return { ok, supported: true, mode: ok ? mode : "off" };
        }
        if (!winSupported) {
          return { ok: false, supported: false, mode: "off", error: "unsupported_platform" };
        }
        const ctrl = ensureWin32Controller();
        if (ctrl.setOnTopMode(mode)) {
          miniOnTopMode = mode;
          persistMiniState({ onTopMode: mode });
          return { ok: true, supported: true, mode };
        }
        const fallback = await setMiniWindowAlwaysOnTop(mode !== "off", {
          targetPid: miniBrowserPid ?? undefined,
        });
        const appliedMode: MiniOnTopMode = fallback.alwaysOnTop
          ? mode === "smart"
            ? "always"
            : mode
          : "off";
        if (fallback.ok) {
          miniOnTopMode = appliedMode;
          persistMiniState({ onTopMode: appliedMode });
        }
        return {
          ok: fallback.ok,
          supported: fallback.supported,
          mode: appliedMode,
          ...(fallback.error ? { error: fallback.error } : {}),
        };
      },
      setOnPrefs: async (prefs) => {
        const saved = saveMiniWindowState(dataDir, { prefs });
        if (saved === null) return { ok: false, error: "save_failed" };
        miniPrefs = saved.prefs ?? prefs;
        return { ok: true, prefs: miniPrefs };
      },
      onWindowAction: async (req) => {
        if (req.action === "bounds") {
          const clamped = clampMiniDimensions(req.width, req.height);
          miniWindowBounds = clamped;
          persistMiniState({ bounds: clamped });
          return { ok: true, width: clamped.width, height: clamped.height };
        }
        if (macSupported && macController) {
          if (req.action === "drag") return { ok: macController.startDrag() };
          if (req.action === "close") {
            const ok = macController.closeWindow();
            if (ok) miniWindowOwned = false;
            return { ok };
          }
          return { ok: false, error: "unsupported_action" };
        }
        if (!winSupported) return { ok: false, error: "unsupported_platform" };
        const ctrl = ensureWin32Controller();
        if (req.action === "drag") return { ok: ctrl.startDrag() };
        if (req.action === "border") {
          const nextHide = Boolean(req.hideBorder);
          miniHideBorderPref = nextHide;
          const ok = ctrl.setHideBorder(nextHide);
          if (ok) persistMiniState({ hideBorder: nextHide });
          return { ok, hideBorder: nextHide };
        }
        if (req.action === "close") {
          const ok = ctrl.closeWindow();
          if (ok) miniWindowOwned = false;
          return { ok };
        }
        return { ok: false, error: "unsupported_action" };
      },
    }).catch((error) => {
      miniServerPromise = null;
      throw error;
    });
  }
  return miniServerPromise;
}

async function closeMiniServer(): Promise<void> {
  const current = miniServerPromise;
  miniServerPromise = null;
  miniWindowOwned = false;
  const winController = miniWin32Controller;
  const macController = miniMacController;
  miniWin32Controller = null;
  miniMacController = null;
  if (winController !== null) {
    try {
      await winController.closeAndStop();
    } catch {
      // Best-effort cleanup on exit.
    }
  }
  if (macController !== null) {
    try {
      await macController.closeAndStop();
    } catch {
      // Best-effort cleanup on exit.
    }
  }
  const browser = miniBrowserChild;
  miniBrowserChild = null;
  miniBrowserPid = null;
  if (browser?.kill) {
    try {
      browser.kill();
    } catch {
      // Browser already closed.
    }
  }
  if (!current) return;
  try {
    const srv = await current;
    await srv.close();
  } catch {
    // Best-effort cleanup on exit.
  }
}

async function shutdownMini(reason: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logEvent("mini_window", { mode: miniCli.enabled ? "cli" : "app", code: reason });
  try {
    await closeMiniServer();
  } catch {
    // Best-effort cleanup on exit.
  }
  process.exit(0);
}

async function shutdownStdio(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await closeMiniServer();
  } catch {
    // Best-effort cleanup on exit.
  }
  try {
    await server.close();
  } catch {
    // Transport already closed.
  }
  process.exit(0);
}

async function launchMiniWindow(
  url: string,
  opts: {
    width: number;
    height: number;
    theme?: "light" | "dark";
    alwaysOnTop: boolean;
    focusExisting: boolean;
    closeStale: boolean;
  },
): Promise<MiniWindowResult> {
  const macCtrl = process.platform === "darwin" ? ensureMacController() : null;
  const launchOptions = {
    dataDir,
    width: opts.width,
    height: opts.height,
    alwaysOnTop: opts.alwaysOnTop,
    hideBorder: miniHideBorderPref,
    existingPid: opts.focusExisting ? (miniBrowserPid ?? undefined) : undefined,
    focusExisting: opts.focusExisting,
    closeStale: opts.closeStale,
    awaitConfigure: false,
    onSpawn: (child: { kill?: () => boolean; pid?: number }) => {
      miniBrowserChild = child;
      miniBrowserPid = typeof child.pid === "number" ? child.pid : null;
    },
    onExit: handleMiniWindowExit,
  };

  if (macCtrl?.supported) {
    const macResult = await macCtrl.openOrFocus(url, {
      width: opts.width,
      height: opts.height,
      theme: opts.theme,
    });
    if (macResult.ok) return macResult;
    const fallback = await openMiniWindow(url, launchOptions);
    if (fallback.ok) {
      miniOnTopMode = "off";
      persistMiniState({ onTopMode: "off" });
      return { ...fallback, alwaysOnTopSupported: false, alwaysOnTop: false };
    }
    return fallback;
  }
  return openMiniWindow(url, launchOptions);
}

registerAppResource(
  server,
  "Context Tally View",
  APP_RESOURCE_URI,
  {
    description: "Interactive context window breakdown and cache hit rate view.",
    mimeType: APP_RESOURCE_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } },
  },
  async () => ({
    contents: [
      {
        uri: APP_RESOURCE_URI,
        mimeType: APP_RESOURCE_MIME_TYPE,
        text: loadAppHtml(),
      },
    ],
  }),
);

/** Entry points enabled at server start (the host caches `tools/list`). */
function startupEntrypoints(): Array<{ type: string; title: string }> {
  const entrypoints: Array<{ type: string; title: string }> = [];
  if (startupSettings.surfaces.auxPane) {
    entrypoints.push({ type: "aux_pane", title: "Context Tally" });
  }
  if (startupSettings.surfaces.global) {
    entrypoints.push({ type: "global", title: "Context Tally" });
  }
  return entrypoints;
}

registerSharedAppTool(
  "show_context_usage",
  {
    title: "Context Tally",
    description:
      "Open the Context Tally panel showing context window usage, category breakdown, and cache hit rates.",
    inputSchema: { conversationId: z.string().optional() },
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI,
        visibility: ["app"],
      },
      "com.google.antigravity/ui": {
        entrypoints: startupEntrypoints(),
      },
    },
  },
  async ({ conversationId }) => toolResult(await buildSnapshot(conversationId)),
);

registerSharedAppTool(
  "refresh_context_usage",
  {
    title: "Refresh Context Tally",
    description:
      "Return a fresh Context Tally snapshot, or a lightweight unchanged marker when the revision matches.",
    inputSchema: {
      conversationId: z.string().optional(),
      lastRevision: z.string().optional(),
    },
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ conversationId, lastRevision }) => {
    if (lastRevision !== undefined && lastRevision.length > 0) {
      const current = await currentRevision(conversationId);
      if (current.revision === lastRevision) {
        return {
          content: [
            { type: "text" as const, text: "Context Tally: unchanged" },
          ],
          structuredContent: {
            schemaVersion: SCHEMA_VERSION,
            unchanged: true,
            revision: current.revision,
            generatedAt: new Date().toISOString(),
          },
        };
      }
    }

    return toolResult(await buildSnapshot(conversationId));
  },
);

registerSharedAppTool(
  "build_handoff_summary",
  {
    title: "Build Context Handoff Summary",
    description:
      "Build a redacted, ready-to-paste Markdown handoff of the current conversation on explicit user request.",
    inputSchema: {
      conversationId: z.string().optional(),
      mode: z.enum(["standard", "structural"]).optional(),
      locale: z.enum(["en", "ru"]).optional(),
      scope: z.enum(["conversation", "group"]).optional(),
      includeTranscript: z.boolean().optional(),
      memberId: z.string().optional(),
    },
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ conversationId, mode, locale, scope, includeTranscript, memberId }) => {
    const inputs = await loadSnapshotInputs(conversationId);
    const payload = snapshotFromInputs(inputs);

    // The group bundle is classified before the single-conversation handoff;
    // `scope:"conversation"` (the default) ignores `memberId` entirely.
    if (scope === "group") {
      const summaries = await readConversationSummaries(
        conversationSummariesPath(paths.antigravityDir),
        dbOptions,
      );
      const result = buildHandoffBundle({
        conversation: inputs.conversation,
        analysis: {
          model: inputs.analysis.model,
          compactionCount: inputs.analysis.compactionCount,
          detectedWorkspaceDir: inputs.analysis.detectedWorkspaceDir,
        },
        db: inputs.db,
        summaries: summaries.status === "ok" ? summaries.rows : [],
        summariesStatus: summaries.status,
        paths,
        dataDir,
        mode: mode ?? "standard",
        includeTranscript,
        locale: locale ?? inputs.settings.language,
        memberId,
        generatedAt: payload.generatedAt,
        totalPromptTokens: payload.totalPromptTokens,
        effectiveLimitTokens: payload.effectiveLimitTokens,
      });

      if (!result.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "Context Tally handoff: memberId is not part of this conversation group",
            },
          ],
        };
      }

      const bundle = result.payload;
      const text =
        bundle.inline === false
          ? `Context Tally handoff bundle stored: ${bundle.storedPath ?? "unavailable"}`
          : `Context Tally handoff bundle (${bundle.members.length} members): ~${bundle.estimatedTokens} tokens`;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: bundle,
      };
    }

    const handoff = buildHandoffSummary({
      conversationId: inputs.conversation?.id ?? null,
      title: inputs.conversation?.title ?? "Untitled conversation",
      model: payload.conversation?.model ?? inputs.analysis.model ?? null,
      transcriptPath: inputs.conversation?.transcriptPath ?? null,
      artifactsDir:
        inputs.conversation === null
          ? null
          : path.join(paths.brainDir, inputs.conversation.id),
      mode: mode ?? "standard",
      locale: locale ?? inputs.settings.language,
      totalPromptTokens: payload.totalPromptTokens,
      effectiveLimitTokens: payload.effectiveLimitTokens,
      compactionCount: inputs.analysis.compactionCount,
      detectedWorkspaceDir: inputs.analysis.detectedWorkspaceDir,
      generatedAt: payload.generatedAt,
    });
    return {
      content: [
        {
          type: "text" as const,
          text: `Context Tally handoff (${handoff.mode}): ~${handoff.estimatedTokens} tokens`,
        },
      ],
      structuredContent: handoff,
    };
  },
);

registerSharedAppTool(
  "get_context_diagnostics",
  {
    title: "Context Tally Diagnostics",
    description:
      "Return lazy data for the selected conversation: category drill-down, prompt-cache drops, the What-If savings catalog, an efficiency verdict, or an anonymized environment dump.",
    inputSchema: {
      conversationId: z.string().optional(),
      kind: z.enum(DIAGNOSTICS_KINDS),
      categoryId: z.enum(CATEGORY_IDS).optional(),
    },
    // App-only: no entrypoints key, so the model never sees this tool and it
    // costs zero prompt tokens.
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ conversationId, kind, categoryId }) => {
    const inputs = await loadSnapshotInputs(conversationId);

    if (kind === "cache") {
      const diagnostics = buildCacheDiagnostics({
        analysis: inputs.analysis,
        config: inputs.config,
        // Echoed back so the view can drop a reply that lost the race to a
        // conversation switch.
        conversationId: inputs.conversation?.id ?? null,
      });
      return diagnosticsResult(
        `Context Tally diagnostics: cache (${diagnostics.drops.length} drops)`,
        diagnostics,
      );
    }

    if (kind === "what_if") {
      const payload = snapshotFromInputs(inputs);
      const catalog = buildWhatIfCatalog({
        config: inputs.config,
        baselinePromptTokens: payload.totalPromptTokens,
        effectiveLimitTokens: payload.effectiveLimitTokens,
        breakdownSource: payload.breakdownSource,
        conversationId: inputs.conversation?.id ?? null,
      });
      return diagnosticsResult(
        `Context Tally diagnostics: what_if (${catalog.plugins.length} plugins, ${catalog.mcpServers.length} MCP servers)`,
        catalog,
      );
    }

    if (kind === "trace") {
      // Tool timings live on type-132 rows, which only the full-row read keeps.
      const rows =
        inputs.conversation === null
          ? null
          : await readConversationRows(
              conversationDbPath(paths, inputs.conversation.id),
              dbOptions,
            );
      const trace = buildTrace({
        rows: rows?.status === "ok" ? rows.rows : null,
        schemaChanged: isSchemaChanged(inputs.db?.schema),
        conversationId: inputs.conversation?.id ?? null,
      });
      return diagnosticsResult(
        `Context Tally diagnostics: trace (${trace.steps.length} steps)`,
        trace,
      );
    }

    if (kind === "autopsy") {
      const autopsy = buildCompactionAutopsy({
        transcriptPath: inputs.conversation?.transcriptPath ?? null,
        checkpoints: inputs.analysis.checkpoints,
        conversationId: inputs.conversation?.id ?? null,
      });
      return diagnosticsResult(
        `Context Tally diagnostics: autopsy (${autopsy.checkpoints.length} checkpoints)`,
        autopsy,
      );
    }

    if (kind === "cache_dynamics") {
      const dynamics = buildCacheDynamics({
        analysis: inputs.analysis,
        conversationId: inputs.conversation?.id ?? null,
      });
      return diagnosticsResult(
        `Context Tally diagnostics: cache_dynamics (${dynamics.steps.length} steps)`,
        dynamics,
      );
    }

    if (kind === "waste") {
      const waste = buildWaste({
        analysis: inputs.analysis,
        conversationId: inputs.conversation?.id ?? null,
      });
      return diagnosticsResult(
        `Context Tally diagnostics: waste (${waste.findings.length} findings)`,
        waste,
      );
    }

    if (kind === "unused") {
      const unused = buildUnused({
        analysis: inputs.analysis,
        config: inputs.config,
        conversationId: inputs.conversation?.id ?? null,
      });
      return diagnosticsResult(
        `Context Tally diagnostics: unused (${unused.items.length} rows)`,
        unused,
      );
    }

    if (kind === "skill_tax") {
      const tax = buildSkillTax({
        analysis: inputs.analysis,
        db: inputs.db,
        config: inputs.config,
      });
      return diagnosticsResult(
        `Context Tally diagnostics: skill_tax (${tax.index.skills} skills)`,
        tax,
      );
    }

    if (kind === "taxonomy") {
      const payload = snapshotFromInputs(inputs);
      const taxonomy = buildTaxonomy({
        // A changed schema withholds the groups instead of bucketing them.
        groups:
          isSchemaChanged(inputs.db?.schema) ? null : (inputs.db?.groups ?? null),
        totalPromptTokens: payload.totalPromptTokens,
      });
      return diagnosticsResult(
        `Context Tally diagnostics: taxonomy (${taxonomy.state}, ${taxonomy.rows.length} rows)`,
        taxonomy,
      );
    }

    if (kind === "efficiency") {
      // TPS lives on ordinal generation ↔ step pairs, which only the full-row
      // read keeps; `loadSnapshotInputs` reads just the latest row, so without
      // this call `LatencyStats` would always be null. A changed schema
      // withholds TPS instead of guessing.
      const rows =
        inputs.conversation === null
          ? null
          : await readConversationRows(
              conversationDbPath(paths, inputs.conversation.id),
              dbOptions,
            );
      const snapshot = snapshotFromInputs(inputs);
      const efficiency = buildModelEfficiency({
        rows: rows?.status === "ok" ? rows.rows : null,
        schemaChanged: isSchemaChanged(inputs.db?.schema),
        analysis: inputs.analysis,
        dataMode: snapshot.dataMode ?? "transcript_fallback",
        goals: inputs.settings.efficiencyGoals ?? null,
        conversationId: inputs.conversation?.id ?? null,
      });
      return diagnosticsResult(
        `Context Tally diagnostics: efficiency (${efficiency.advisor.code})`,
        efficiency,
      );
    }

    if (kind === "env") {
      const payload = snapshotFromInputs(inputs);
      const dbInfo = await inspectConversationDb(
        inputs.conversation === null
          ? null
          : conversationDbPath(paths, inputs.conversation.id),
      );
      const conversations = discoverConversations(paths, {
        limit: CONVERSATION_LIST_LIMIT,
      });
      const info = buildDiagnosticInfo({
        pluginVersion: APP_VERSION,
        payload,
        dbInfo,
        config: inputs.config,
        conversationCount: conversations.length,
      });
      return diagnosticsResult(
        `Context Tally diagnostics: env (${info.status}, sqlite ${info.sqliteAvailable ? "available" : "unavailable"})`,
        info,
      );
    }

    if (categoryId === undefined) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: 'Context Tally diagnostics: categoryId is required when kind is "category"',
          },
        ],
      };
    }

    // Same source as the panel, so the total matches the row the user clicked.
    const payload = snapshotFromInputs(inputs);
    const categoryTokens =
      payload.categories.find((category) => category.id === categoryId)?.tokens ?? 0;
    const diagnostics = buildCategoryDrilldown({
      categoryId,
      analysis: inputs.analysis,
      db: inputs.db,
      config: inputs.config,
      breakdownSource: payload.breakdownSource,
      categoryTokens,
      conversationId: inputs.conversation?.id ?? null,
    });
    return diagnosticsResult(
      `Context Tally diagnostics: ${categoryId} (${diagnostics.items.length} items)`,
      diagnostics,
    );
  },
);

registerSharedAppTool(
  "get_corpus_overview",
  {
    title: "Context Tally Corpus",
    description:
      "Return the on-demand overview of every conversation database: totals, models and index state. App-only and never polled.",
    inputSchema: { refresh: z.boolean().optional() },
    // App-only: the model never sees this tool and it costs zero prompt tokens.
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ refresh }, extra?: { signal?: AbortSignal }) => {
    const started = Date.now();
    const settings = loadSettings(dataDir);
    const corpus = await buildCorpusOverview({
      dataDir,
      geminiDir: paths.geminiDir,
      conversationsDir: paths.conversationsDir,
      pluginVersion: APP_VERSION,
      nodeVersion: process.version,
      cacheIndex: settings.cacheIndex ?? "auto",
      refresh: refresh === true,
      signal: extra?.signal,
      // Same SQLite switch as the snapshot path, so CONTEXT_TALLY_DISABLE_SQLITE
      // reproduces the Node 20 read-only corpus in tests and diagnostics.
      readDatabase: (dbPath) => readCorpusDbEntry(dbPath, dbOptions),
      onWrite: (written) => {
        logEvent("index_cache", {
          mode: "write",
          code: written ? "ok" : "skipped",
        });
      },
    });
    logEvent("index_cache", {
      mode: corpus.state,
      count: corpus.index.decoded,
      durationMs: Date.now() - started,
    });
    return diagnosticsResult(
      `Context Tally corpus: ${corpus.totals.dbs} databases, ${corpus.index.decoded} decoded, ${corpus.state}`,
      corpus,
    );
  },
);

registerSharedAppTool(
  "save_view_settings",
  {
    title: "Save Context Tally Settings",
    description:
      "Persist Context Tally settings (language, surfaces, overrides, eager MCP servers, pinned chat) and return a fresh snapshot.",
    inputSchema: {
      language: z.enum(["en", "ru"]).optional(),
      surfaces: z
        .object({
          auxPane: z.boolean().optional(),
          global: z.boolean().optional(),
          inline: z.boolean().optional(),
        })
        .optional(),
      windowLimitOverrides: z
        .record(z.string(), z.number().max(Number.MAX_SAFE_INTEGER).nullable())
        .optional(),
      modelWindowOverrides: z
        .record(z.string(), z.number().max(Number.MAX_SAFE_INTEGER).nullable())
        .optional(),
      eagerMcpServers: z.array(z.string()).optional(),
      pinnedConversationId: z.string().nullable().optional(),
      cacheIndex: z.enum(["auto", "off"]).optional(),
      /**
       * Efficiency thresholds. Zod accepts any finite number or `null`; the
       * ranges (`1..1e7`, `0..1`) are enforced by `storage.ts`, which ignores
       * invalid values instead of failing the whole save.
       */
      efficiencyGoals: z
        .object({
          tokensPerStepMax: z.number().nullable().optional(),
          cacheShareMin: z.number().nullable().optional(),
          tpsCoverageMin: z.number().nullable().optional(),
        })
        .optional(),
      alerts: z
        .object({
          enabled: z.boolean().optional(),
          compactionWarnPercent: z.number().optional(),
          tier200kWarn: z.boolean().optional(),
          heavyStepTokens: z.number().optional(),
          brokenCacheHitPercent: z.number().optional(),
        })
        .optional(),
      /**
       * Conversation the view is currently showing. Settings saves must not
       * jump the UI back to the auto-followed chat.
       */
      conversationId: z.string().optional(),
    },
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const before = loadSettings(dataDir);
    const patch: TallySettingsPatch = {
      language: args.language,
      surfaces: args.surfaces,
      windowLimitOverrides: args.windowLimitOverrides,
      modelWindowOverrides: args.modelWindowOverrides,
      eagerMcpServers: args.eagerMcpServers,
      pinnedConversationId: args.pinnedConversationId,
      alerts: args.alerts,
      cacheIndex: args.cacheIndex,
      efficiencyGoals: args.efficiencyGoals,
    };

    const after = saveSettings(dataDir, patch);
    const restartRequired =
      before.surfaces.auxPane !== after.surfaces.auxPane ||
      before.surfaces.global !== after.surfaces.global ||
      before.surfaces.inline !== after.surfaces.inline;

    // A freshly pinned conversation wins over the id the view sent: passing
    // `null` lets `buildSnapshot` resolve the pin from the settings just saved.
    const justPinned =
      typeof args.pinnedConversationId === "string" &&
      args.pinnedConversationId.trim().length > 0;
    const payload = await buildSnapshot(
      justPinned ? null : (args.conversationId ?? null),
    );
    return {
      content: [{ type: "text" as const, text: summarize(payload) }],
      structuredContent: {
        ...payload,
        restartRequired,
      },
    };
  },
);

/**
 * Opt-in inline card: registered only when the user explicitly enabled it at
 * server start, because the host reads the tool list once per conversation.
 */
if (startupSettings.surfaces.inline) {
  registerAppTool(
    server,
    "show_context_inline",
    {
      title: "Context Tally (inline)",
      description:
        "Show a compact inline Context Tally card in the chat with context window usage, category breakdown, and cache hit rates.",
      inputSchema: { conversationId: z.string().optional() },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
          visibility: ["model"],
        },
      },
    },
    async ({ conversationId }) =>
      toolResult({ ...(await buildSnapshot(conversationId)), surface: "inline" }),
  );
}

registerAppTool(
  server,
  "open_mini_window",
  {
    title: "Open Context Tally Mini Window",
    description:
      "Open a compact floating mini window reusing Context Tally over a local loopback bridge.",
    inputSchema: {
      conversationId: z.string().optional(),
      theme: z.enum(["light", "dark"]).optional(),
      alwaysOnTop: z.boolean().optional(),
    },
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ conversationId, theme, alwaysOnTop }) => {
    const miniServer = await ensureMiniServer();
    miniServer.setRequestedConversation(conversationId ?? null);
    const url = miniServer.buildMiniUrl({
      conversationId: conversationId ?? null,
      theme,
    });
    loadMiniStateFromDisk();
    const bounds = currentMiniBounds();
    let desiredMode = miniOnTopMode;
    if (alwaysOnTop === false) desiredMode = "off";
    else if (alwaysOnTop === true && desiredMode === "off") desiredMode = "always";
    if (desiredMode !== miniOnTopMode) {
      miniOnTopMode = desiredMode;
      persistMiniState({ onTopMode: desiredMode });
    }
    const isLinux = process.platform !== "win32" && process.platform !== "darwin";
    let result: MiniWindowResult;
    if (isLinux && isOwnedBrowserAlive()) {
      result = {
        ok: true,
        launched: false,
        focusedExisting: true,
        mode: "app",
        browser: "existing",
        alwaysOnTopSupported: false,
        alwaysOnTop: false,
      };
    } else {
      result = await launchMiniWindow(url, {
        width: bounds.width,
        height: bounds.height,
        theme,
        alwaysOnTop: desiredMode !== "off",
        focusExisting: miniWindowOwned,
        closeStale: false,
      });
    }
    if (result.ok) {
      if (result.launched) {
        miniWindowOwned = true;
        if (process.platform === "win32") restartWin32Controller();
      }
      miniServer.setOnTopSupportedState(result.alwaysOnTopSupported);
      miniServer.setOnTopModeState(result.alwaysOnTopSupported ? miniOnTopMode : "off");
      miniServer.setHideBorderState(process.platform === "win32" ? miniHideBorderPref : false);
      miniServer.setBoundsState(bounds);
      miniServer.setPrefsState(miniPrefs);
    }
    logEvent("mini_window", {
      mode: result.mode,
      code: result.ok
        ? result.focusedExisting
          ? "focused"
          : "opened"
        : (result.error ?? "failed"),
    });
    const structured = {
      kind: "mini_window" as const,
      ok: result.ok,
      launched: result.launched,
      focusedExisting: result.focusedExisting,
      mode: result.mode,
      browser: result.browser,
      alwaysOnTop: result.alwaysOnTop,
      alwaysOnTopSupported: result.alwaysOnTopSupported,
      ...(result.error ? { error: result.error } : {}),
    };
    return {
      isError: !result.ok,
      content: [
        {
          type: "text" as const,
          text: result.ok
            ? "Context Tally mini window opened"
            : `Context Tally mini window failed (${result.error ?? "unknown"})`,
        },
      ],
      structuredContent: structured,
    };
  },
);

if (miniCli.enabled) {
  const miniServer = await ensureMiniServer();
  miniServer.setRequestedConversation(miniCli.conversationId ?? null);
  const url = miniServer.buildMiniUrl({
    conversationId: miniCli.conversationId ?? null,
    theme: miniCli.theme,
  });
  loadMiniStateFromDisk();
  if (miniCli.noOpen) {
    logEvent("mini_window", { mode: "cli", code: "listening" });
  } else {
    const bounds = currentMiniBounds();
    const result = await launchMiniWindow(url, {
      width: bounds.width,
      height: bounds.height,
      theme: miniCli.theme,
      alwaysOnTop: miniOnTopMode !== "off",
      focusExisting: false,
      closeStale: false,
    });
    if (result.ok) {
      if (result.launched) {
        miniWindowOwned = true;
        if (process.platform === "win32") restartWin32Controller();
      }
      miniServer.setOnTopSupportedState(result.alwaysOnTopSupported);
      miniServer.setOnTopModeState(result.alwaysOnTopSupported ? miniOnTopMode : "off");
      miniServer.setHideBorderState(process.platform === "win32" ? miniHideBorderPref : false);
      miniServer.setBoundsState(bounds);
      miniServer.setPrefsState(miniPrefs);
    }
    logEvent("mini_window", {
      mode: result.mode,
      code: result.ok
        ? result.focusedExisting
          ? "focused"
          : "opened"
        : (result.error ?? "failed"),
    });
  }
  process.once("SIGINT", () => {
    void shutdownMini("sigint");
  });
  process.once("SIGTERM", () => {
    void shutdownMini("sigterm");
  });
} else {
  const transport = new StdioServerTransport();
  transport.onclose = () => {
    void shutdownStdio();
  };
  process.once("SIGINT", () => {
    void shutdownStdio();
  });
  process.once("SIGTERM", () => {
    void shutdownStdio();
  });
  await server.connect(transport);
}
