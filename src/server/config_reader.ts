/**
 * Cached scanner for the configuration that shares the context window with the
 * conversation: global instructions, rules, skill indexes and MCP tool
 * surfaces.
 *
 * Everything is measured in characters and converted with a single calibrated
 * `chars / 4` estimate. MCP servers are `Lazy` by default (only tool names are
 * loaded up front, ~9 tokens each); a server becomes `Eager` only when the user
 * lists it in `settings.eagerMcpServers`.
 *
 * Reads are cached per file `(mtimeMs, size)` and per directory `mtimeMs`, so a
 * refresh from the UI is a handful of `stat` calls when nothing changed.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import path from "node:path";
import { sanitizeTitle } from "../shared/redact.ts";
import type { TallySettings } from "../shared/types.ts";
import type { GeminiPaths } from "./paths.ts";
import { countCodePoints, estimateTokensFromChars } from "./tokens.ts";

/** Measured cost of one lazily listed MCP tool name (range 6–12). */
export const LAZY_TOKENS_PER_TOOL = 9;

/** Separator/formatting overhead per skill index entry. */
const SKILL_ENTRY_OVERHEAD_CHARS = 4;

/** One instruction file contributing to the meta-context bucket. */
export type MetaFileSummary = {
  label: string;
  path: string;
  chars: number;
  /** UTF-8 size of the file in bytes (v0.6.0, skill tax). */
  bytes?: number;
  tokens: number;
  scope: "global" | "workspace";
};

/** One active `SKILL.md` entry as it is billed in the skill index. */
export type SkillItemSummary = {
  name: string;
  path: string;
  chars: number;
  /** On-disk size of `SKILL.md` in bytes (v0.6.0, large-skill rule). */
  bytes?: number;
  tokens: number;
  source: "builtin" | "global" | string;
};

/** One MCP server contribution to the prompt. */
export type McpServerSummary = {
  name: string;
  eager: boolean;
  toolCount: number;
  tokens: number;
  /** Absolute path of the config file that declares the server, if known. */
  configPath?: string | null;
  /** Cost of listing tool names only (`toolCount * LAZY_TOKENS_PER_TOOL`). */
  lazyTokens?: number;
  /** Cost of the full tool schemas (`estimateTokensFromChars(eagerChars)`). */
  eagerTokens?: number;
  /** Owning plugin directory name for plugin servers, `null` for global ones. */
  pluginName?: string | null;
  /**
   * Names of the tools found in the MCP cache (v0.6.0, declared-vs-observed).
   * Informational only: they are not part of `configFingerprint`.
   */
  toolNames?: string[];
};

/** One enabled plugin contributing skills and/or active MCP servers. */
export type PluginItemSummary = {
  name: string;
  configPath: string | null;
  skillNames: string[];
  skillTokens: number;
  mcpServerNames: string[];
  mcpTokens: number;
};

/** Everything the breakdown engine needs from local configuration. */
export type ConfigScanResult = {
  /** `GEMINI.md` + `config/AGENTS.md` + `config/rules/*.md`, in characters. */
  metaContextChars: number;
  /** Number of active `SKILL.md` files. */
  skillCount: number;
  /** Characters of the skill index (name + description per active skill). */
  skillIndexChars: number;
  /** Token estimate of the skill index. */
  skillIndexTokens: number;
  mcpServers: McpServerSummary[];
  /** Token estimate for every MCP server surface (Lazy or Eager). */
  mcpTokens: number;
  /** Combined `(path, mtime, size)` fingerprint of every file consulted. */
  configFingerprint: string;
  /** Newest mtime among the consulted files/directories. */
  maxConfigMtimeMs: number;
  /** Itemized global + workspace instruction files (v0.2.0 drill-down). */
  metaFiles: MetaFileSummary[];
  /** Itemized active `SKILL.md` index entries (v0.2.0 drill-down). */
  skills: SkillItemSummary[];
  /** Enabled plugins contributing at least one skill or active MCP server. */
  plugins?: PluginItemSummary[];
};

type FileRead = { text: string; mtimeMs: number; size: number };
type DirEntry = { name: string; isFile: boolean; isDirectory: boolean };
type DirListing = { mtimeMs: number; entries: DirEntry[] };

/** Tiny stat-validated cache; one instance per Gemini root. */
class ScanCache {
  private readonly files = new Map<string, FileRead>();
  private readonly directories = new Map<string, DirListing>();

  read(file: string): FileRead | null {
    let stats;
    try {
      stats = statSync(file);
    } catch {
      return null;
    }
    if (!stats.isFile()) return null;

    const cached = this.files.get(file);
    if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
      return cached;
    }

    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return null;
    }

    const entry: FileRead = { text, mtimeMs: stats.mtimeMs, size: stats.size };
    this.files.set(file, entry);
    return entry;
  }

  list(directory: string): DirListing | null {
    let stats;
    try {
      stats = statSync(directory);
    } catch {
      return null;
    }
    if (!stats.isDirectory()) return null;

    const cached = this.directories.get(directory);
    if (cached && cached.mtimeMs === stats.mtimeMs) return cached;

    let dirents: Dirent[];
    try {
      dirents = readdirSync(directory, { withFileTypes: true });
    } catch {
      return null;
    }

    const listing: DirListing = {
      mtimeMs: stats.mtimeMs,
      entries: dirents.map((dirent) => ({
        name: dirent.name,
        isFile: dirent.isFile(),
        isDirectory: dirent.isDirectory(),
      })),
    };
    this.directories.set(directory, listing);
    return listing;
  }
}

const scanCaches = new Map<string, ScanCache>();

function cacheFor(paths: GeminiPaths): ScanCache {
  const key = paths.geminiDir;
  let cache = scanCaches.get(key);
  if (!cache) {
    cache = new ScanCache();
    scanCaches.set(key, cache);
  }
  return cache;
}

/** Clears every per-root scan cache (tests or an explicit hard refresh). */
export function clearConfigCache(): void {
  scanCaches.clear();
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    // A leading UTF-8 BOM makes JSON.parse throw; trim() strips it (as in
    // transcript.ts's record parser).
    return JSON.parse(text.trim()) as unknown;
  } catch {
    return null;
  }
}

/** Locale-independent ascending sort for directory entry names. */
function compareByName(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Path identity used to de-duplicate itemized files across scopes. */
function pathKey(resolved: string): string {
  // Case-insensitive on Windows and macOS (default APFS), exact elsewhere.
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

/**
 * Reads YAML frontmatter `name` and `description` without a YAML dependency.
 * Supports plain, quoted and simple block (`|` / `>`) scalars. Tolerates a
 * leading UTF-8 BOM and CRLF line endings.
 */
export function parseSkillHeader(
  text: string,
): { name: string | null; description: string | null } {
  const result: { name: string | null; description: string | null } = {
    name: null,
    description: null,
  };

  // A UTF-8 BOM hides the opening `---` from startsWith().
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text.startsWith("---")) return result;
  const end = text.indexOf("\n---", 3);
  if (end < 0) return result;

  const lines = text.slice(3, end).split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    // `indexOf("\n---")` leaves the CR of a CRLF ending on the last line, and
    // `$` cannot match past it.
    const line = (lines[index] ?? "").replace(/\r$/, "");
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;

    const key = (match[1] ?? "").toLowerCase();
    if (key !== "name" && key !== "description") continue;

    let value = (match[2] ?? "").trim();
    if (value === "|" || value === ">" || value === "|-" || value === ">-") {
      const parts: string[] = [];
      for (let extra = index + 1; extra < lines.length; extra += 1) {
        const line = lines[extra] ?? "";
        if (!/^\s+/.test(line)) break;
        parts.push(line.trim());
      }
      value = parts.join(" ");
    }

    value = value.replace(/^["']|["']$/g, "").trim();
    if (value.length === 0) continue;
    if (key === "name") result.name = value;
    else result.description = value;
  }

  return result;
}

/* -------------------------------------------------------------------------- */
/* Scan                                                                       */
/* -------------------------------------------------------------------------- */

function readMetaContext(
  paths: GeminiPaths,
  cache: ScanCache,
  note: (label: string, file: string, mtimeMs: number, size: number) => void,
): { chars: number; metaFiles: MetaFileSummary[] } {
  let chars = 0;
  const metaFiles: MetaFileSummary[] = [];

  const addFile = (label: string, file: string, text: string): void => {
    const charsCount = countCodePoints(text);
    metaFiles.push({
      label,
      path: path.resolve(file),
      chars: charsCount,
      bytes: Buffer.byteLength(text, "utf8"),
      tokens: estimateTokensFromChars(charsCount),
      scope: "global",
    });
    chars += charsCount;
  };

  const geminiMd = cache.read(paths.globalGeminiMdPath);
  if (geminiMd) {
    addFile("GEMINI.md", paths.globalGeminiMdPath, geminiMd.text);
    note("gemini", paths.globalGeminiMdPath, geminiMd.mtimeMs, geminiMd.size);
  }

  const agentsMdPath = path.join(paths.configDir, "AGENTS.md");
  const agentsMd = cache.read(agentsMdPath);
  if (agentsMd) {
    addFile("AGENTS.md", agentsMdPath, agentsMd.text);
    note("agents", agentsMdPath, agentsMd.mtimeMs, agentsMd.size);
  }

  const rulesDir = cache.list(paths.globalRulesDir);
  if (rulesDir) {
    note("rules-dir", paths.globalRulesDir, rulesDir.mtimeMs, rulesDir.entries.length);
    const entries = [...rulesDir.entries].sort((left, right) => compareByName(left.name, right.name));
    for (const entry of entries) {
      if (!entry.isFile || !entry.name.toLowerCase().endsWith(".md")) continue;
      const file = path.join(paths.globalRulesDir, entry.name);
      const rule = cache.read(file);
      if (!rule) continue;
      addFile(`rules/${entry.name}`, file, rule.text);
      note("rule", file, rule.mtimeMs, rule.size);
    }
  }

  return { chars, metaFiles };
}

/**
 * Best-effort scan of the workspace-level instruction files.
 *
 * Files here are reported for the drill-down only: they are never `note`d and
 * never contribute to `metaContextChars`, so the existing revision fingerprint
 * stays deterministic. Missing or unreadable files are skipped silently by the
 * underlying {@link ScanCache}.
 */
function readWorkspaceMetaContext(
  workspaceDir: string,
  cache: ScanCache,
  known: Set<string>,
): MetaFileSummary[] {
  const metaFiles: MetaFileSummary[] = [];

  const addFile = (label: string, file: string): void => {
    const resolved = path.resolve(file);
    const key = pathKey(resolved);
    if (known.has(key)) return;

    const fileRead = cache.read(resolved);
    if (!fileRead) return;

    known.add(key);
    const charsCount = countCodePoints(fileRead.text);
    metaFiles.push({
      label,
      path: resolved,
      chars: charsCount,
      bytes: Buffer.byteLength(fileRead.text, "utf8"),
      tokens: estimateTokensFromChars(charsCount),
      scope: "workspace",
    });
  };

  addFile("GEMINI.md", path.join(workspaceDir, "GEMINI.md"));
  addFile("AGENTS.md", path.join(workspaceDir, "AGENTS.md"));

  const rulesDir = path.join(workspaceDir, ".agent", "rules");
  const listing = cache.list(rulesDir);
  if (!listing) return metaFiles;

  const entries = [...listing.entries].sort((left, right) => compareByName(left.name, right.name));
  for (const entry of entries) {
    if (!entry.isFile || !entry.name.toLowerCase().endsWith(".md")) continue;
    addFile(`.agent/rules/${entry.name}`, path.join(rulesDir, entry.name));
  }

  return metaFiles;
}

function enabledPluginNames(
  paths: GeminiPaths,
  cache: ScanCache,
  note: (label: string, file: string, mtimeMs: number, size: number) => void,
): Array<{ name: string; dir: string }> {
  const config = cache.read(paths.globalConfigPath);
  let plugins: Record<string, unknown> = {};
  if (config) {
    note("config", paths.globalConfigPath, config.mtimeMs, config.size);
    const parsed = parseJson(config.text);
    if (isRecord(parsed) && isRecord(parsed.plugins)) plugins = parsed.plugins;
  }

  const listing = cache.list(paths.pluginsDir);
  if (!listing) return [];

  const result: Array<{ name: string; dir: string }> = [];
  for (const entry of listing.entries) {
    if (!entry.isDirectory) continue;
    const pluginConfig = plugins[entry.name];
    if (isRecord(pluginConfig) && pluginConfig.enabled === false) continue;
    result.push({ name: entry.name, dir: path.join(paths.pluginsDir, entry.name) });
  }
  return result;
}

function collectSkills(
  paths: GeminiPaths,
  plugins: Array<{ name: string; dir: string }>,
  cache: ScanCache,
  note: (label: string, file: string, mtimeMs: number, size: number) => void,
): { count: number; indexChars: number; items: SkillItemSummary[] } {
  const seen = new Set<string>();
  let count = 0;
  let indexChars = 0;
  const items: SkillItemSummary[] = [];

  const addSeed = (
    directory: string,
    label: string,
    source: string,
    rootFallbackName = "",
  ): void => {
    const listing = cache.list(directory);
    if (!listing) return;
    note(label, directory, listing.mtimeMs, listing.entries.length);

    const candidates: string[] = [];
    for (const entry of listing.entries) {
      if (entry.isFile && entry.name === "SKILL.md") {
        candidates.push(path.join(directory, "SKILL.md"));
      } else if (entry.isDirectory) {
        candidates.push(path.join(directory, entry.name, "SKILL.md"));
      }
    }

    for (const file of candidates) {
      const resolved = path.resolve(file);
      const key = pathKey(resolved);
      if (seen.has(key)) continue;

      const skill = cache.read(resolved);
      if (!skill) continue;
      seen.add(key);

      note("skill", resolved, skill.mtimeMs, skill.size);
      const header = parseSkillHeader(skill.text);

      const parentName = path.basename(path.dirname(resolved));
      const fallbackName = parentName === "skills" ? rootFallbackName : parentName;
      const name = header.name ?? fallbackName;
      const description = header.description ?? "";

      const entryChars =
        countCodePoints(name) + countCodePoints(description) + SKILL_ENTRY_OVERHEAD_CHARS;
      count += 1;
      indexChars += entryChars;
      items.push({
        name,
        path: resolved,
        chars: entryChars,
        bytes: skill.size,
        tokens: estimateTokensFromChars(entryChars),
        source,
      });
    }
  };

  addSeed(paths.builtinSkillsDir, "builtin-skills-dir", "builtin");
  addSeed(paths.globalSkillsDir, "global-skills-dir", "global");

  for (const plugin of plugins) {
    addSeed(path.join(plugin.dir, "skills"), `plugin-skills:${plugin.name}`, plugin.name, plugin.name);
  }

  return { count, indexChars, items };
}

type RawMcpServer = {
  name: string;
  config: Record<string, unknown>;
  configPath: string;
  pluginName: string | null;
};

function readMcpConfig(
  file: string,
  cache: ScanCache,
  note: (label: string, file: string, mtimeMs: number, size: number) => void,
  pluginName: string | null = null,
): RawMcpServer[] {
  const config = cache.read(file);
  if (!config) return [];
  note("mcp-config", file, config.mtimeMs, config.size);

  const parsed = parseJson(config.text);
  if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) return [];

  const configPath = path.resolve(file);
  const servers: RawMcpServer[] = [];
  for (const [name, value] of Object.entries(parsed.mcpServers)) {
    if (!isRecord(value)) continue;
    servers.push({ name, config: value, configPath, pluginName });
  }
  return servers;
}

/**
 * Collects MCP server surfaces and assigns each cached tool directory to at
 * most one active server.
 *
 * Assignment is exclusive so that overlapping names (`foo` / `foo-bar`) never
 * double-count the same cache directory: exact name matches win first, then the
 * longest `name_`/`name-` prefix, then the longest `includes(name)` match.
 */
function collectMcpServers(
  paths: GeminiPaths,
  settings: TallySettings,
  plugins: Array<{ name: string; dir: string }>,
  cache: ScanCache,
  note: (label: string, file: string, mtimeMs: number, size: number) => void,
): { servers: McpServerSummary[]; tokens: number } {
  const byName = new Map<string, RawMcpServer>();

  for (const server of readMcpConfig(paths.globalMcpConfigPath, cache, note)) {
    byName.set(server.name, server);
  }
  for (const plugin of plugins) {
    const file = path.join(plugin.dir, "mcp_config.json");
    for (const server of readMcpConfig(file, cache, note, plugin.name)) {
      if (!byName.has(server.name)) byName.set(server.name, server);
    }
  }

  const eagerNames = new Set(settings.eagerMcpServers);

  const cacheListing = cache.list(paths.mcpCacheDir);
  if (cacheListing) {
    note("mcp-cache-dir", paths.mcpCacheDir, cacheListing.mtimeMs, cacheListing.entries.length);
  }
  const cacheDirs = (cacheListing?.entries ?? [])
    .filter((entry) => entry.isDirectory)
    .map((entry) => entry.name);

  const activeServers = [...byName.values()].filter(
    (server) => server.config.disabled !== true,
  );
  const assignedDirs = new Map<string, string[]>();
  const takenDirs = new Set<string>();
  const assignDir = (server: RawMcpServer, dir: string): void => {
    const list = assignedDirs.get(server.name);
    if (list) list.push(dir);
    else assignedDirs.set(server.name, [dir]);
    takenDirs.add(dir);
  };
  const pickLongestName = (candidates: RawMcpServer[]): RawMcpServer | undefined =>
    candidates.sort((left, right) => {
      const byLength = right.name.length - left.name.length;
      return byLength !== 0 ? byLength : compareByName(left.name, right.name);
    })[0];

  // Pass 1: an exact directory/server name match wins outright.
  for (const dir of cacheDirs) {
    if (takenDirs.has(dir)) continue;
    const exact = activeServers.find((server) => server.name === dir);
    if (exact) assignDir(exact, dir);
  }

  // Pass 2: `name_` / `name-` prefixes go to the longest matching server name.
  for (const dir of cacheDirs) {
    if (takenDirs.has(dir)) continue;
    const candidates = activeServers.filter(
      (server) => dir.startsWith(`${server.name}_`) || dir.startsWith(`${server.name}-`),
    );
    const winner = pickLongestName(candidates);
    if (winner) assignDir(winner, dir);
  }

  // Pass 3: substring fallback — only for servers that did not already claim
  // an exact or prefix directory, again preferring the longest server name.
  const fallbackServers = activeServers.filter(
    (server) => !assignedDirs.has(server.name) && server.name.length > 0,
  );
  for (const dir of cacheDirs) {
    if (takenDirs.has(dir)) continue;
    const candidates = fallbackServers.filter((server) => dir.includes(server.name));
    const winner = pickLongestName(candidates);
    if (winner) assignDir(winner, dir);
  }

  // Deterministic per-server directory order.
  for (const list of assignedDirs.values()) list.sort(compareByName);

  const servers: McpServerSummary[] = [];
  let tokens = 0;

  for (const server of byName.values()) {
    if (server.config.disabled === true) continue;
    const name = server.name;

    const selectedDirs = assignedDirs.get(name) ?? [];

    let toolCount = 0;
    let eagerChars = 0;
    const toolNames: string[] = [];

    for (const dirName of selectedDirs) {
      const directory = path.join(paths.mcpCacheDir, dirName);
      const listing = cache.list(directory);
      if (!listing) continue;
      note("mcp-cache", directory, listing.mtimeMs, listing.entries.length);

      for (const entry of listing.entries) {
        const file = path.join(directory, entry.name);
        if (entry.isFile && entry.name.toLowerCase().endsWith(".json")) {
          const tool = cache.read(file);
          if (!tool) continue;
          toolCount += 1;
          eagerChars += countCodePoints(tool.text);
          // The file name is the tool name; it is informational only and never
          // part of the fingerprint (no extra `note` call).
          const toolName = sanitizeTitle(
            entry.name.slice(0, -".json".length),
            120,
          );
          if (toolName.length > 0) toolNames.push(toolName);
          note("mcp-tool", file, tool.mtimeMs, tool.size);
        } else if (entry.isFile && entry.name.toLowerCase() === "instructions.md") {
          const instructions = cache.read(file);
          if (!instructions) continue;
          eagerChars += countCodePoints(instructions.text);
          note("mcp-instructions", file, instructions.mtimeMs, instructions.size);
        }
      }
    }

    const eager = eagerNames.has(name);
    const lazyTokens = toolCount * LAZY_TOKENS_PER_TOOL;
    const eagerTokens = estimateTokensFromChars(eagerChars);
    const serverTokens = eager ? eagerTokens : lazyTokens;

    servers.push({
      name,
      eager,
      toolCount,
      tokens: serverTokens,
      configPath: server.configPath,
      lazyTokens,
      eagerTokens,
      pluginName: server.pluginName,
      toolNames: [...new Set(toolNames)].sort(compareByName),
    });
    tokens += serverTokens;
  }

  return { servers, tokens };
}

/**
 * Groups active skills and MCP servers by their owning plugin.
 *
 * `plugin.json` is read opportunistically for `configPath` only: it is never
 * `note`d, so the fingerprint and `maxConfigMtimeMs` stay unchanged.
 */
function collectPlugins(
  paths: GeminiPaths,
  plugins: Array<{ name: string; dir: string }>,
  skills: SkillItemSummary[],
  servers: McpServerSummary[],
  cache: ScanCache,
): PluginItemSummary[] {
  const result: PluginItemSummary[] = [];

  for (const plugin of plugins) {
    const pluginSkills = skills.filter((skill) => skill.source === plugin.name);
    const pluginServers = servers.filter((server) => server.pluginName === plugin.name);
    if (pluginSkills.length === 0 && pluginServers.length === 0) continue;

    const pluginJson = path.join(plugin.dir, "plugin.json");
    const configPath = cache.read(pluginJson) ? path.resolve(pluginJson) : paths.globalConfigPath;

    result.push({
      name: plugin.name,
      configPath,
      skillNames: pluginSkills.map((skill) => skill.name).sort(compareByName),
      skillTokens: pluginSkills.reduce((sum, skill) => sum + skill.tokens, 0),
      mcpServerNames: pluginServers.map((server) => server.name).sort(compareByName),
      mcpTokens: pluginServers.reduce((sum, server) => sum + server.tokens, 0),
    });
  }

  return result.sort((left, right) => compareByName(left.name, right.name));
}

/**
 * Scans global instructions, skills and MCP surfaces for one Gemini root.
 *
 * The result is safe to cache only by its own fingerprint; callers compare
 * {@link ConfigScanResult.configFingerprint} to decide whether `systemBase`
 * can be reused after a `CHECKPOINT`.
 *
 * @param workspaceDir Optional absolute workspace root. When present, its
 *   `GEMINI.md`, `AGENTS.md` and `.agent/rules/*.md` are itemized in
 *   {@link ConfigScanResult.metaFiles} with `scope: "workspace"`. They are
 *   informational only: they never change `metaContextChars`, the fingerprint
 *   or `maxConfigMtimeMs`.
 */
export function scanConfig(
  paths: GeminiPaths,
  settings: TallySettings,
  workspaceDir?: string | null,
): ConfigScanResult {
  const cache = cacheFor(paths);

  const fingerprint: string[] = [];
  let maxConfigMtimeMs = 0;
  const note = (label: string, file: string, mtimeMs: number, size: number): void => {
    fingerprint.push(`${label}:${path.resolve(file)}:${Math.trunc(mtimeMs)}:${size}`);
    if (mtimeMs > maxConfigMtimeMs) maxConfigMtimeMs = mtimeMs;
  };

  const meta = readMetaContext(paths, cache, note);
  const plugins = enabledPluginNames(paths, cache, note);
  const skills = collectSkills(paths, plugins, cache, note);
  const mcp = collectMcpServers(paths, settings, plugins, cache, note);
  const pluginItems = collectPlugins(paths, plugins, skills.items, mcp.servers, cache);

  let metaFiles = meta.metaFiles;
  const trimmedWorkspace = typeof workspaceDir === "string" ? workspaceDir.trim() : "";
  if (trimmedWorkspace.length > 0 && path.isAbsolute(trimmedWorkspace)) {
    const known = new Set(metaFiles.map((file) => pathKey(path.resolve(file.path))));
    const workspaceFiles = readWorkspaceMetaContext(
      path.resolve(trimmedWorkspace),
      cache,
      known,
    );
    if (workspaceFiles.length > 0) metaFiles = [...metaFiles, ...workspaceFiles];
  }

  fingerprint.sort();

  return {
    metaContextChars: meta.chars,
    skillCount: skills.count,
    skillIndexChars: skills.indexChars,
    skillIndexTokens: estimateTokensFromChars(skills.indexChars),
    mcpServers: mcp.servers,
    mcpTokens: mcp.tokens,
    configFingerprint: fingerprint.join(";"),
    maxConfigMtimeMs,
    metaFiles,
    skills: skills.items,
    plugins: pluginItems,
  };
}
