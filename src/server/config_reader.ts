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
import type { LensSettings } from "../shared/types.ts";
import type { GeminiPaths } from "./paths.ts";
import { estimateTokensFromChars } from "./tokens.ts";

/** Measured cost of one lazily listed MCP tool name (range 6–12). */
export const LAZY_TOKENS_PER_TOOL = 9;

/** Separator/formatting overhead per skill index entry. */
const SKILL_ENTRY_OVERHEAD_CHARS = 4;

/** One MCP server contribution to the prompt. */
export type McpServerSummary = {
  name: string;
  eager: boolean;
  toolCount: number;
  tokens: number;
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
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * Reads YAML frontmatter `name` and `description` without a YAML dependency.
 * Supports plain, quoted and simple block (`|` / `>`) scalars.
 */
export function parseSkillHeader(
  text: string,
): { name: string | null; description: string | null } {
  const result: { name: string | null; description: string | null } = {
    name: null,
    description: null,
  };

  if (!text.startsWith("---")) return result;
  const end = text.indexOf("\n---", 3);
  if (end < 0) return result;

  const lines = text.slice(3, end).split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[index] ?? "");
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
): number {
  let chars = 0;

  const geminiMd = cache.read(paths.globalGeminiMdPath);
  if (geminiMd) {
    chars += geminiMd.text.length;
    note("gemini", paths.globalGeminiMdPath, geminiMd.mtimeMs, geminiMd.size);
  }

  const agentsMdPath = path.join(paths.configDir, "AGENTS.md");
  const agentsMd = cache.read(agentsMdPath);
  if (agentsMd) {
    chars += agentsMd.text.length;
    note("agents", agentsMdPath, agentsMd.mtimeMs, agentsMd.size);
  }

  const rulesDir = cache.list(paths.globalRulesDir);
  if (rulesDir) {
    note("rules-dir", paths.globalRulesDir, rulesDir.mtimeMs, rulesDir.entries.length);
    for (const entry of rulesDir.entries) {
      if (!entry.isFile || !entry.name.toLowerCase().endsWith(".md")) continue;
      const file = path.join(paths.globalRulesDir, entry.name);
      const rule = cache.read(file);
      if (!rule) continue;
      chars += rule.text.length;
      note("rule", file, rule.mtimeMs, rule.size);
    }
  }

  return chars;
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
): { count: number; indexChars: number } {
  const seen = new Set<string>();
  let count = 0;
  let indexChars = 0;

  const addSeed = (directory: string, label: string, rootFallbackName = ""): void => {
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
      if (seen.has(resolved)) continue;

      const skill = cache.read(resolved);
      if (!skill) continue;
      seen.add(resolved);

      note("skill", resolved, skill.mtimeMs, skill.size);
      const header = parseSkillHeader(skill.text);

      const parentName = path.basename(path.dirname(resolved));
      const fallbackName = parentName === "skills" ? rootFallbackName : parentName;
      const name = header.name ?? fallbackName;
      const description = header.description ?? "";

      count += 1;
      indexChars += name.length + description.length + SKILL_ENTRY_OVERHEAD_CHARS;
    }
  };

  addSeed(paths.builtinSkillsDir, "builtin-skills-dir");
  addSeed(paths.globalSkillsDir, "global-skills-dir");

  for (const plugin of plugins) {
    addSeed(path.join(plugin.dir, "skills"), `plugin-skills:${plugin.name}`, plugin.name);
  }

  return { count, indexChars };
}

type RawMcpServer = { name: string; config: Record<string, unknown> };

function readMcpConfig(
  file: string,
  cache: ScanCache,
  note: (label: string, file: string, mtimeMs: number, size: number) => void,
): RawMcpServer[] {
  const config = cache.read(file);
  if (!config) return [];
  note("mcp-config", file, config.mtimeMs, config.size);

  const parsed = parseJson(config.text);
  if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) return [];

  const servers: RawMcpServer[] = [];
  for (const [name, value] of Object.entries(parsed.mcpServers)) {
    if (!isRecord(value)) continue;
    servers.push({ name, config: value });
  }
  return servers;
}

function collectMcpServers(
  paths: GeminiPaths,
  settings: LensSettings,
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
    for (const server of readMcpConfig(file, cache, note)) {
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

  const servers: McpServerSummary[] = [];
  let tokens = 0;

  for (const server of byName.values()) {
    if (server.config.disabled === true) continue;
    const name = server.name;

    const matchingDirs = cacheDirs.filter(
      (dir) => dir === name || dir.startsWith(`${name}_`) || dir.startsWith(`${name}-`),
    );
    const selectedDirs = matchingDirs.length > 0 ? matchingDirs : cacheDirs.filter((dir) => dir.includes(name));

    let toolCount = 0;
    let eagerChars = 0;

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
          eagerChars += tool.text.length;
          note("mcp-tool", file, tool.mtimeMs, tool.size);
        } else if (entry.isFile && entry.name.toLowerCase() === "instructions.md") {
          const instructions = cache.read(file);
          if (!instructions) continue;
          eagerChars += instructions.text.length;
          note("mcp-instructions", file, instructions.mtimeMs, instructions.size);
        }
      }
    }

    const eager = eagerNames.has(name);
    const serverTokens = eager
      ? estimateTokensFromChars(eagerChars)
      : toolCount * LAZY_TOKENS_PER_TOOL;

    servers.push({ name, eager, toolCount, tokens: serverTokens });
    tokens += serverTokens;
  }

  return { servers, tokens };
}

/**
 * Scans global instructions, skills and MCP surfaces for one Gemini root.
 *
 * The result is safe to cache only by its own fingerprint; callers compare
 * {@link ConfigScanResult.configFingerprint} to decide whether `systemBase`
 * can be reused after a `CHECKPOINT`.
 */
export function scanConfig(
  paths: GeminiPaths,
  settings: LensSettings,
): ConfigScanResult {
  const cache = cacheFor(paths);

  const fingerprint: string[] = [];
  let maxConfigMtimeMs = 0;
  const note = (label: string, file: string, mtimeMs: number, size: number): void => {
    fingerprint.push(`${label}:${path.resolve(file)}:${Math.trunc(mtimeMs)}:${size}`);
    if (mtimeMs > maxConfigMtimeMs) maxConfigMtimeMs = mtimeMs;
  };

  const metaContextChars = readMetaContext(paths, cache, note);
  const plugins = enabledPluginNames(paths, cache, note);
  const skills = collectSkills(paths, plugins, cache, note);
  const mcp = collectMcpServers(paths, settings, plugins, cache, note);

  fingerprint.sort();

  return {
    metaContextChars,
    skillCount: skills.count,
    skillIndexChars: skills.indexChars,
    skillIndexTokens: estimateTokensFromChars(skills.indexChars),
    mcpServers: mcp.servers,
    mcpTokens: mcp.tokens,
    configFingerprint: fingerprint.join(";"),
    maxConfigMtimeMs,
  };
}
