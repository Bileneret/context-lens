/**
 * Cross-platform resolution of the local Antigravity data directories.
 *
 * Nothing here is hard-coded to a machine: every path derives from
 * `os.homedir()` (or an explicit override used by the tests).
 */

import { homedir } from "node:os";
import path from "node:path";

/** Absolute locations of every file and directory Context Tally reads. */
export type GeminiPaths = {
  /** Root of the Gemini/Antigravity state: `<home>/.gemini`. */
  geminiDir: string;
  /** `<geminiDir>/antigravity`. */
  antigravityDir: string;
  /** Per-conversation state, `<antigravityDir>/brain`. */
  brainDir: string;
  /** `<antigravityDir>/annotations` (`<id>.pbtxt`). */
  annotationsDir: string;
  /** `<antigravityDir>/conversations` (`<id>.db` SQLite files). */
  conversationsDir: string;
  /** `<antigravityDir>/mcp` (cached MCP server metadata). */
  mcpCacheDir: string;
  /** `<geminiDir>/config`. */
  configDir: string;
  /** `<configDir>/mcp_config.json`. */
  globalMcpConfigPath: string;
  /** `<configDir>/config.json`. */
  globalConfigPath: string;
  /** `<geminiDir>/GEMINI.md`. */
  globalGeminiMdPath: string;
  /** `<configDir>/rules` (global rule markdown files). */
  globalRulesDir: string;
  /** `<configDir>/skills` (user-installed skills). */
  globalSkillsDir: string;
  /** `<configDir>/plugins` (installed plugin roots). */
  pluginsDir: string;
  /** `<antigravityDir>/builtin/plugins`. */
  builtinPluginsDir: string;
  /** `<antigravityDir>/builtin/skills`. */
  builtinSkillsDir: string;
};

/** Conversation ids are used as path segments, so they must stay boring. */
const SAFE_CONVERSATION_ID = /^[a-zA-Z0-9_-]+$/;
const MAX_CONVERSATION_ID_LENGTH = 200;

/** `true` for ids that are safe to join into a filesystem path. */
export function isSafeConversationId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= MAX_CONVERSATION_ID_LENGTH &&
    SAFE_CONVERSATION_ID.test(id)
  );
}

function assertSafeConversationId(id: string): void {
  if (!isSafeConversationId(id)) {
    throw new Error(`Unsafe conversation id: ${JSON.stringify(id)}`);
  }
}

/**
 * Resolves every path once per server start.
 *
 * @param geminiDir Optional override (wins over the environment variable).
 *   Tests pass a temp directory; `CONTEXT_TALLY_GEMINI_DIR` is the supported
 *   escape hatch for local runs.
 */
export function resolveGeminiPaths(geminiDir?: string | null): GeminiPaths {
  const envOverride = process.env.CONTEXT_TALLY_GEMINI_DIR?.trim();
  const requested =
    (typeof geminiDir === "string" && geminiDir.trim().length > 0 ? geminiDir.trim() : null) ??
    (envOverride && envOverride.length > 0 ? envOverride : null) ??
    path.join(homedir(), ".gemini");

  const root = path.resolve(requested);
  const antigravityDir = path.join(root, "antigravity");
  const configDir = path.join(root, "config");

  return {
    geminiDir: root,
    antigravityDir,
    brainDir: path.join(antigravityDir, "brain"),
    annotationsDir: path.join(antigravityDir, "annotations"),
    conversationsDir: path.join(antigravityDir, "conversations"),
    mcpCacheDir: path.join(antigravityDir, "mcp"),
    configDir,
    globalMcpConfigPath: path.join(configDir, "mcp_config.json"),
    globalConfigPath: path.join(configDir, "config.json"),
    globalGeminiMdPath: path.join(root, "GEMINI.md"),
    globalRulesDir: path.join(configDir, "rules"),
    globalSkillsDir: path.join(configDir, "skills"),
    pluginsDir: path.join(configDir, "plugins"),
    builtinPluginsDir: path.join(antigravityDir, "builtin", "plugins"),
    builtinSkillsDir: path.join(antigravityDir, "builtin", "skills"),
  };
}

/** `<brainDir>/<id>/.system_generated/logs/transcript.jsonl`. */
export function transcriptPath(paths: GeminiPaths, conversationId: string): string {
  assertSafeConversationId(conversationId);
  return path.join(
    paths.brainDir,
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

/** `<brainDir>/<id>/.system_generated/logs/transcript_full.jsonl`. */
export function transcriptFullPath(paths: GeminiPaths, conversationId: string): string {
  assertSafeConversationId(conversationId);
  return path.join(
    paths.brainDir,
    conversationId,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
}

/** `<annotationsDir>/<id>.pbtxt`. */
export function annotationPath(paths: GeminiPaths, conversationId: string): string {
  assertSafeConversationId(conversationId);
  return path.join(paths.annotationsDir, `${conversationId}.pbtxt`);
}

/** `<conversationsDir>/<id>.db` (read-only SQLite enrichment). */
export function conversationDbPath(paths: GeminiPaths, conversationId: string): string {
  assertSafeConversationId(conversationId);
  return path.join(paths.conversationsDir, `${conversationId}.db`);
}
