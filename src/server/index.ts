import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerAppResource, registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import {
  APP_RESOURCE_MIME_TYPE,
  APP_RESOURCE_URI,
  CATEGORY_IDS,
  SCHEMA_VERSION,
  type ContextDiagnosticsPayload,
  type ContextLensPayload,
  type LensSettingsPatch,
} from "../shared/types.ts";
import { APP_VERSION } from "../shared/version.ts";
import {
  annotationRevisionKey,
  buildContextLensPayload,
  computeRevision,
  type TranscriptStat,
} from "./breakdown.ts";
import { scanConfig, type ConfigScanResult } from "./config_reader.ts";
import {
  inspectConversationDb,
  readConversationDbDetailed,
  statConversationDb,
  type DbConversationSnapshot,
  type DbStat,
} from "./db_reader.ts";
import {
  buildCacheDiagnostics,
  buildCategoryDrilldown,
  buildDiagnosticInfo,
  buildWhatIfCatalog,
} from "./diagnostics.ts";
import {
  discoverConversations,
  resolveActiveConversation,
  type ConversationEntry,
} from "./discovery.ts";
import { buildHandoffSummary } from "./handoff.ts";
import {
  conversationDbPath,
  resolveGeminiPaths,
  type GeminiPaths,
} from "./paths.ts";
import { loadSettings, saveSettings } from "./storage.ts";
import {
  emptyTranscriptAnalysis,
  TranscriptCache,
  type TranscriptAnalysis,
} from "./transcript.ts";

const SERVER_NAME = "context-lens";

/** Env prefixes whose *names* (never values) are logged for diagnostics. */
const ENV_PREFIXES = ["ANTIGRAVITY_", "PLUGIN_", "CONTEXT_LENS_"] as const;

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

/**
 * Diagnostics go to stderr exclusively: stdout is the JSON-RPC channel and any
 * stray write there corrupts the stream. Only variable *names* are reported.
 */
function logStartup(dataDir: string | null, settings: ReturnType<typeof loadSettings>): void {
  const envNames = Object.keys(process.env)
    .filter(
      (name) =>
        ENV_PREFIXES.some((prefix) => name.startsWith(prefix)) &&
        (process.env[name] ?? "").length > 0,
    )
    .sort();

  const lines = [
    `[context-lens] v${APP_VERSION} started on Node ${process.version}`,
    `[context-lens] data dir: ${dataDir ?? "(not provided)"}`,
    `[context-lens] surfaces: auxPane=${settings.surfaces.auxPane} global=${settings.surfaces.global} inline=${settings.surfaces.inline}`,
    `[context-lens] env vars present: ${envNames.length > 0 ? envNames.join(", ") : "(none)"}`,
  ];
  process.stderr.write(`${lines.join("\n")}\n`);
}

type CachedAppHtml = { path: string; mtimeMs: number; size: number; html: string };

/** Last successfully served bundle, keyed by path + stat fingerprint. */
let cachedAppHtml: CachedAppHtml | null = null;

/** Rebuilt `dist/app.html`, or an override for faster UI iteration. */
function loadAppHtml(): string {
  const override = process.env.CONTEXT_LENS_APP_HTML;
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
  process.stderr.write(
    `[context-lens] app.html not found (looked at: ${candidates.join(", ")}); serving built-in placeholder\n`,
  );
  return `<!doctype html><meta charset="utf-8"><title>Context Lens</title><p>Context Lens UI bundle is missing. Run \`npm run build\`.</p>`;
}

const dataDir = parseDataDir(process.argv.slice(2));
const paths: GeminiPaths = resolveGeminiPaths();
const startupSettings = loadSettings(dataDir);
const transcripts = new TranscriptCache();

logStartup(dataDir, startupSettings);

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
}> {
  const settings = loadSettings(dataDir);
  const conversation = resolveConversation(conversationId, settings);
  const { analysis, stat, readFailed } = analyzeConversation(conversation);

  const dbResult =
    conversation === null
      ? null
      : await readConversationDbDetailed(conversationDbPath(paths, conversation.id));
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
}): ContextLensPayload {
  return buildContextLensPayload({
    conversation: inputs.conversation,
    conversations: [],
    analysis: inputs.analysis,
    db: inputs.db,
    config: inputs.config,
    settings: inputs.settings,
    transcriptStat: inputs.stat,
    dbStat: inputs.dbStat,
    dbReadFailed: inputs.dbReadFailed,
    transcriptReadFailed: inputs.transcriptReadFailed,
  });
}

async function buildSnapshot(conversationId?: string | null): Promise<ContextLensPayload> {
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
  } = await loadSnapshotInputs(conversationId);
  const conversations = discoverConversations(paths, {
    limit: CONVERSATION_LIST_LIMIT,
  });

  return buildContextLensPayload({
    conversation,
    conversations,
    analysis,
    db,
    config,
    settings,
    transcriptStat: stat,
    dbStat,
    dbReadFailed,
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
function summarize(payload: ContextLensPayload): string {
  if (payload.status === "empty") return "Context Lens: no context yet";
  if (payload.status === "post_compaction") {
    return "Context Lens: post-compaction, updates on the next turn";
  }
  if (payload.totalPromptTokens === null) return `Context Lens: ${payload.status}`;

  const parts = [`${payload.totalPromptTokens} prompt tokens`];
  if (payload.usedFraction !== null) {
    const percent = Math.round(payload.usedFraction * 1000) / 10;
    parts.push(`${percent}% of ${payload.effectiveLimitTokens ?? "?"}`);
  }
  if (payload.cache.activeWindowHitRate !== null) {
    parts.push(`cache ${Math.round(payload.cache.activeWindowHitRate * 100)}%`);
  }
  return `Context Lens: ${parts.join(", ")}`;
}

function toolResult(payload: ContextLensPayload): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: ContextLensPayload;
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

registerAppResource(
  server,
  "Context Lens View",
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
    entrypoints.push({ type: "aux_pane", title: "Context Lens" });
  }
  if (startupSettings.surfaces.global) {
    entrypoints.push({ type: "global", title: "Context Lens" });
  }
  return entrypoints;
}

registerAppTool(
  server,
  "show_context_lens",
  {
    title: "Context Lens",
    description:
      "Open the Context Lens panel showing context window usage, category breakdown, and cache hit rates.",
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

registerAppTool(
  server,
  "refresh_context_lens",
  {
    title: "Refresh Context Lens",
    description:
      "Return a fresh Context Lens snapshot, or a lightweight unchanged marker when the revision matches.",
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
            { type: "text" as const, text: "Context Lens: unchanged" },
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

registerAppTool(
  server,
  "build_handoff_summary",
  {
    title: "Build Context Handoff Summary",
    description:
      "Build a redacted, ready-to-paste Markdown handoff of the current conversation on explicit user request.",
    inputSchema: {
      conversationId: z.string().optional(),
      mode: z.enum(["standard", "structural"]).optional(),
      locale: z.enum(["en", "ru"]).optional(),
    },
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ conversationId, mode, locale }) => {
    const inputs = await loadSnapshotInputs(conversationId);
    const payload = snapshotFromInputs(inputs);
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
          text: `Context Lens handoff (${handoff.mode}): ~${handoff.estimatedTokens} tokens`,
        },
      ],
      structuredContent: handoff,
    };
  },
);

registerAppTool(
  server,
  "get_context_diagnostics",
  {
    title: "Context Lens Diagnostics",
    description:
      "Return lazy data for the selected conversation: category drill-down, prompt-cache drops, the What-If savings catalog, or an anonymized environment dump.",
    inputSchema: {
      conversationId: z.string().optional(),
      kind: z.enum(["category", "cache", "what_if", "env"]),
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
        `Context Lens diagnostics: cache (${diagnostics.drops.length} drops)`,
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
        `Context Lens diagnostics: what_if (${catalog.plugins.length} plugins, ${catalog.mcpServers.length} MCP servers)`,
        catalog,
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
        `Context Lens diagnostics: env (${info.status}, sqlite ${info.sqliteAvailable ? "available" : "unavailable"})`,
        info,
      );
    }

    if (categoryId === undefined) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: 'Context Lens diagnostics: categoryId is required when kind is "category"',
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
      `Context Lens diagnostics: ${categoryId} (${diagnostics.items.length} items)`,
      diagnostics,
    );
  },
);

registerAppTool(
  server,
  "save_lens_settings",
  {
    title: "Save Context Lens Settings",
    description:
      "Persist Context Lens settings (language, surfaces, overrides, eager MCP servers, pinned chat) and return a fresh snapshot.",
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
    const patch: LensSettingsPatch = {
      language: args.language,
      surfaces: args.surfaces,
      windowLimitOverrides: args.windowLimitOverrides,
      modelWindowOverrides: args.modelWindowOverrides,
      eagerMcpServers: args.eagerMcpServers,
      pinnedConversationId: args.pinnedConversationId,
      alerts: args.alerts,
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
    "show_context_lens_inline",
    {
      title: "Context Lens (inline)",
      description:
        "Show a compact inline Context Lens card in the chat with context window usage, category breakdown, and cache hit rates.",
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

const transport = new StdioServerTransport();
await server.connect(transport);
