import { existsSync, readFileSync } from "node:fs";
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
} from "../shared/types.ts";

const VERSION = "0.1.0";
const SERVER_NAME = "context-lens";

/** Env prefixes whose *names* (never values) are logged for diagnostics. */
const ENV_PREFIXES = ["ANTIGRAVITY_", "PLUGIN_", "CONTEXT_LENS_"] as const;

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
function logStartup(dataDir: string | null): void {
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

function scaffoldPayload(): ContextLensPayload {
  return {
    schemaVersion: SCHEMA_VERSION,
    status: "scaffold",
    generatedAt: new Date().toISOString(),
    conversation: null,
    totalPromptTokens: null,
    contextWindowTokens: null,
    usedFraction: null,
    generation: "unknown",
    categories: [],
    cache: {
      lastTurnHitRate: null,
      activeWindowHitRate: null,
      cacheReadTokens: null,
      inputTokens: null,
    },
    warnings: ["Scaffold build: context analysis lands in a later block."],
  };
}

const dataDir = parseDataDir(process.argv.slice(2));
logStartup(dataDir);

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
        entrypoints: [
          { type: "aux_pane", title: "Context Lens" },
          { type: "global", title: "Context Lens" },
        ],
      },
    },
  },
  async () => {
    const payload = scaffoldPayload();
    return {
      content: [{ type: "text", text: "Context Lens ready (scaffold)" }],
      structuredContent: payload,
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
