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
  SCHEMA_VERSION,
  type ContextLensPayload,
  type LensSettingsPatch,
} from "../shared/types.ts";
import {
  buildContextLensPayload,
  computeRevision,
  type TranscriptStat,
} from "./breakdown.ts";
import { scanConfig } from "./config_reader.ts";
import { readConversationDb, statConversationDb, type DbStat } from "./db_reader.ts";
import {
  discoverConversations,
  resolveActiveConversation,
  type ConversationEntry,
} from "./discovery.ts";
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

const VERSION = "0.1.1";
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
    `[context-lens] v${VERSION} started on Node ${process.version}`,
    `[context-lens] data dir: ${dataDir ?? "(not provided)"}`,
    `[context-lens] surfaces: auxPane=${settings.surfaces.auxPane} global=${settings.surfaces.global} inline=${settings.surfaces.inline}`,
    `[context-lens] env vars present: ${envNames.length > 0 ? envNames.join(", ") : "(none)"}`,
  ];
  process.stderr.write(`${lines.join("\n")}\n`);
}

/** Rebuilt `dist/app.html`, or an override for faster UI iteration. */
function loadAppHtml(): string {
  const override = process.env.CONTEXT_LENS_APP_HTML;
  const candidates = [
    ...(override ? [path.resolve(override)] : []),
    path.resolve(serverDir, "app.html"),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate, "utf8");
  }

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
): { analysis: TranscriptAnalysis; stat: TranscriptStat | null } {
  if (conversation === null) {
    return { analysis: emptyTranscriptAnalysis(), stat: null };
  }

  const stat = statTranscript(conversation.transcriptPath);
  if (stat === null) {
    return { analysis: emptyTranscriptAnalysis(), stat: null };
  }

  try {
    return { analysis: transcripts.analyze(conversation.transcriptPath), stat };
  } catch {
    // The file vanished between `stat` and `read`: degrade to an empty window.
    return { analysis: emptyTranscriptAnalysis(), stat };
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

async function buildSnapshot(conversationId?: string | null): Promise<ContextLensPayload> {
  const settings = loadSettings(dataDir);
  const conversation = resolveConversation(conversationId, settings);
  const conversations = discoverConversations(paths, {
    limit: CONVERSATION_LIST_LIMIT,
  });

  const { analysis, stat } = analyzeConversation(conversation);

  const db =
    conversation === null
      ? null
      : await readConversationDb(conversationDbPath(paths, conversation.id));
  const config = scanConfig(paths, settings);

  return buildContextLensPayload({
    conversation,
    conversations,
    analysis,
    db,
    config,
    settings,
    transcriptStat: stat,
  });
}

async function currentRevision(
  conversationId?: string | null,
): Promise<{ revision: string; conversation: ConversationEntry | null }> {
  const settings = loadSettings(dataDir);
  const conversation = resolveConversation(conversationId, settings);
  const config = scanConfig(paths, settings);

  const transcriptStat =
    conversation === null ? null : statTranscript(conversation.transcriptPath);
  const dbStat: DbStat | null =
    conversation === null
      ? null
      : statConversationDb(conversationDbPath(paths, conversation.id));

  const revision = computeRevision({
    conversationId: conversation?.id ?? null,
    transcriptStat,
    dbStat,
    configFingerprint: config.configFingerprint,
    settings,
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

/* -------------------------------------------------------------------------- */
/* Server                                                                     */
/* -------------------------------------------------------------------------- */

const server = new McpServer({ name: SERVER_NAME, version: VERSION });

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
        .record(z.string(), z.number().nullable())
        .optional(),
      modelWindowOverrides: z
        .record(z.string(), z.number().nullable())
        .optional(),
      eagerMcpServers: z.array(z.string()).optional(),
      pinnedConversationId: z.string().nullable().optional(),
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
