import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  clearConfigCache,
  LAZY_TOKENS_PER_TOOL,
  parseSkillHeader,
  scanConfig,
} from "../src/server/config_reader.ts";
import { resolveGeminiPaths, type GeminiPaths } from "../src/server/paths.ts";
import { DEFAULT_TALLY_SETTINGS, type TallySettings } from "../src/shared/types.ts";

const temporaryDirectories: string[] = [];

function makePaths(): GeminiPaths {
  const root = mkdtempSync(path.join(tmpdir(), "context-tally-config-"));
  temporaryDirectories.push(root);
  return resolveGeminiPaths(root);
}

afterEach(() => {
  clearConfigCache();
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function makeSettings(overrides: Partial<TallySettings> = {}): TallySettings {
  return {
    language: DEFAULT_TALLY_SETTINGS.language,
    surfaces: { ...DEFAULT_TALLY_SETTINGS.surfaces },
    windowLimitOverrides: {},
    modelWindowOverrides: {},
    eagerMcpServers: [],
    pinnedConversationId: null,
    ...overrides,
  };
}

function write(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
}

function seedFixture(paths: GeminiPaths): void {
  write(paths.globalGeminiMdPath, "# Global\nAlways be brief.\n");
  write(path.join(paths.configDir, "AGENTS.md"), "# Agents\nPrefer tests.\n");

  write(path.join(paths.globalRulesDir, "style.md"), "## Style\nUse two spaces.\n");
  write(path.join(paths.globalRulesDir, "ignored.txt"), "not markdown");

  write(
    path.join(paths.builtinSkillsDir, "alpha", "SKILL.md"),
    [
      "---",
      "name: alpha-skill",
      "description: >",
      "  Alpha description",
      "  on two lines",
      "---",
      "# Alpha",
      "",
    ].join("\n"),
  );
  write(
    path.join(paths.builtinSkillsDir, "beta", "SKILL.md"),
    "# Beta without frontmatter\n",
  );
  write(
    path.join(paths.globalSkillsDir, "gamma", "SKILL.md"),
    "---\nname: 'gamma-skill'\ndescription: \"Gamma description\"\n---\n",
  );

  // Enabled plugin: one skill and one MCP server.
  const enabledPlugin = path.join(paths.pluginsDir, "plugin-on");
  write(
    path.join(enabledPlugin, "skills", "delta", "SKILL.md"),
    "---\nname: delta-skill\ndescription: Delta\n---\n",
  );
  write(
    path.join(enabledPlugin, "mcp_config.json"),
    JSON.stringify({ mcpServers: { "plugin-server": { command: "node" } } }),
  );

  // Disabled plugin: neither its skill nor its MCP server may be counted.
  const disabledPlugin = path.join(paths.pluginsDir, "plugin-off");
  write(
    path.join(disabledPlugin, "skills", "epsilon", "SKILL.md"),
    "---\nname: epsilon-skill\ndescription: Epsilon\n---\n",
  );
  write(
    path.join(disabledPlugin, "mcp_config.json"),
    JSON.stringify({ mcpServers: { "disabled-plugin-server": { command: "node" } } }),
  );

  write(
    path.join(paths.configDir, "config.json"),
    JSON.stringify({
      plugins: {
        "plugin-on": { enabled: true },
        "plugin-off": { enabled: false },
      },
    }),
  );

  write(
    paths.globalMcpConfigPath,
    JSON.stringify({
      mcpServers: {
        lazy: { command: "node" },
        "turned-off": { command: "node", disabled: true },
      },
    }),
  );

  write(path.join(paths.mcpCacheDir, "lazy", "tool-one.json"), '{"name":"tool-one"}');
  write(
    path.join(paths.mcpCacheDir, "lazy", "tool-two.json"),
    '{"name":"tool-two","description":"a longer schema"}',
  );
  write(
    path.join(paths.mcpCacheDir, "lazy", "instructions.md"),
    "Use this server for lookups.",
  );
}

describe("parseSkillHeader", () => {
  it("reads plain, quoted and block scalars", () => {
    assert.deepEqual(
      parseSkillHeader("---\nname: alpha\ndescription: >\n  line one\n  line two\n---\n"),
      { name: "alpha", description: "line one line two" },
    );
    assert.deepEqual(
      parseSkillHeader("---\nname: 'quoted'\ndescription: \"double\"\n---\n"),
      { name: "quoted", description: "double" },
    );
    assert.deepEqual(parseSkillHeader("# no frontmatter"), {
      name: null,
      description: null,
    });
    assert.deepEqual(parseSkillHeader("---\nname: unterminated"), {
      name: null,
      description: null,
    });
  });

  it("parses CRLF files and files starting with a UTF-8 BOM", () => {
    // The key on the last frontmatter line must survive its trailing CR.
    assert.deepEqual(
      parseSkillHeader("---\r\nname: alpha\r\ndescription: Alpha\r\n---\r\n"),
      { name: "alpha", description: "Alpha" },
    );
    assert.deepEqual(
      parseSkillHeader("---\r\ndescription: Beta\r\nname: beta\r\n---\r\n"),
      { name: "beta", description: "Beta" },
    );

    // A BOM must not hide the opening `---`.
    assert.deepEqual(parseSkillHeader("\uFEFF---\nname: gamma\ndescription: Gamma\n---\n"), {
      name: "gamma",
      description: "Gamma",
    });
    assert.deepEqual(parseSkillHeader("\uFEFF---\r\nname: delta\r\ndescription: Delta\r\n---\r\n"), {
      name: "delta",
      description: "Delta",
    });

    // Clean LF files keep parsing exactly as before.
    assert.deepEqual(parseSkillHeader("---\nname: eta\ndescription: Eta\n---\n"), {
      name: "eta",
      description: "Eta",
    });
  });
});

describe("scanConfig", () => {
  it("measures instructions, active skills and MCP surfaces", () => {
    const paths = makePaths();
    seedFixture(paths);

    const result = scanConfig(paths, makeSettings({ eagerMcpServers: ["lazy"] }));

    const expectedMeta =
      "# Global\nAlways be brief.\n".length +
      "# Agents\nPrefer tests.\n".length +
      "## Style\nUse two spaces.\n".length;
    assert.equal(result.metaContextChars, expectedMeta);

    // alpha, beta, gamma, delta; epsilon belongs to a disabled plugin.
    assert.equal(result.skillCount, 4);
    assert.ok(result.skillIndexChars > 0);
    assert.equal(result.skillIndexTokens, Math.ceil(result.skillIndexChars / 4));

    const byName = new Map(result.mcpServers.map((server) => [server.name, server]));
    assert.equal(byName.has("turned-off"), false);
    assert.equal(byName.has("disabled-plugin-server"), false);

    const lazy = byName.get("lazy");
    assert.ok(lazy);
    assert.equal(lazy.eager, true);
    assert.equal(lazy.toolCount, 2);
    assert.equal(
      lazy.tokens,
      Math.ceil(
        (
          '{"name":"tool-one"}'.length +
          '{"name":"tool-two","description":"a longer schema"}'.length +
          "Use this server for lookups.".length
        ) / 4,
      ),
    );

    const pluginServer = byName.get("plugin-server");
    assert.ok(pluginServer);
    assert.equal(pluginServer.eager, false);
    assert.equal(pluginServer.toolCount, 0);
    assert.equal(pluginServer.tokens, 0);

    assert.equal(result.mcpTokens, lazy.tokens + pluginServer.tokens);
    assert.ok(result.configFingerprint.length > 0);
    assert.ok(result.maxConfigMtimeMs > 0);
  });

  it("uses the lazy per-tool estimate by default", () => {
    const paths = makePaths();
    seedFixture(paths);

    const result = scanConfig(paths, makeSettings());
    const lazy = result.mcpServers.find((server) => server.name === "lazy");
    assert.ok(lazy);
    assert.equal(lazy.eager, false);
    assert.equal(lazy.toolCount, 2);
    assert.equal(lazy.tokens, 18); // 2 tools × 9 tokens
  });

  it("invalidates the fingerprint when a config file changes", () => {
    const paths = makePaths();
    seedFixture(paths);

    const first = scanConfig(paths, makeSettings());
    const second = scanConfig(paths, makeSettings());
    assert.equal(first.configFingerprint, second.configFingerprint);

    write(paths.globalGeminiMdPath, "# Global\nAlways be brief.\nAnd kind.\n");
    const updated = scanConfig(paths, makeSettings());

    assert.notEqual(updated.configFingerprint, first.configFingerprint);
    assert.ok(updated.metaContextChars > first.metaContextChars);
  });

  it("survives a missing configuration tree", () => {
    const paths = makePaths();
    const result = scanConfig(paths, makeSettings());

    assert.equal(result.metaContextChars, 0);
    assert.equal(result.skillCount, 0);
    assert.deepEqual(result.mcpServers, []);
    assert.equal(result.mcpTokens, 0);
    assert.equal(result.configFingerprint, "");
    assert.equal(result.maxConfigMtimeMs, 0);
  });
});

describe("scanConfig metaFiles (global drill-down)", () => {
  it("itemizes global instruction files with absolute paths and exact sizes", () => {
    const paths = makePaths();
    seedFixture(paths);

    const result = scanConfig(paths, makeSettings());

    // `rules/ignored.txt` is not Markdown and must never appear.
    assert.deepEqual(
      result.metaFiles.map((file) => file.label),
      ["GEMINI.md", "AGENTS.md", "rules/style.md"],
    );

    const expectedFiles = [
      { label: "GEMINI.md", file: paths.globalGeminiMdPath },
      { label: "AGENTS.md", file: path.join(paths.configDir, "AGENTS.md") },
      { label: "rules/style.md", file: path.join(paths.globalRulesDir, "style.md") },
    ];

    expectedFiles.forEach((expectedFile, index) => {
      const row = result.metaFiles[index];
      assert.ok(row);
      assert.equal(row.label, expectedFile.label);
      assert.equal(row.scope, "global");
      assert.equal(path.isAbsolute(row.path), true);
      assert.equal(row.path, path.resolve(expectedFile.file));

      const text = readFileSync(expectedFile.file, "utf8");
      assert.equal(row.chars, text.length);
      assert.equal(row.tokens, Math.ceil(text.length / 4));
    });

    const globalChars = result.metaFiles
      .filter((file) => file.scope === "global")
      .reduce((sum, file) => sum + file.chars, 0);
    assert.equal(result.metaContextChars, globalChars);
  });
});

describe("scanConfig skills (drill-down)", () => {
  it("itemizes the skill index, not the full skill bodies", () => {
    const paths = makePaths();
    seedFixture(paths);

    const result = scanConfig(paths, makeSettings());

    // Entry chars = name + description + the 4-char index overhead.
    const expectedChars = new Map<string, number>([
      ["alpha-skill", "alpha-skill".length + "Alpha description on two lines".length + 4],
      ["beta", "beta".length + 4],
      ["gamma-skill", "gamma-skill".length + "Gamma description".length + 4],
      ["delta-skill", "delta-skill".length + "Delta".length + 4],
    ]);
    const expectedSources = new Map<string, string>([
      ["alpha-skill", "builtin"],
      ["beta", "builtin"],
      ["gamma-skill", "global"],
      ["delta-skill", "plugin-on"],
    ]);

    assert.equal(result.skillCount, 4);
    assert.equal(result.skills.length, 4);
    assert.deepEqual(
      result.skills.map((skill) => skill.name).sort(),
      [...expectedChars.keys()].sort(),
    );

    // epsilon-skill belongs to the disabled plugin-off and must be absent.
    assert.equal(result.skills.some((skill) => skill.name === "epsilon-skill"), false);
    assert.equal(result.skills.some((skill) => skill.path.includes("plugin-off")), false);

    for (const skill of result.skills) {
      assert.equal(skill.chars, expectedChars.get(skill.name));
      assert.equal(skill.source, expectedSources.get(skill.name));
      assert.equal(path.isAbsolute(skill.path), true);
      assert.equal(skill.tokens, Math.ceil(skill.chars / 4));
    }

    const alpha = result.skills.find((skill) => skill.name === "alpha-skill");
    assert.ok(alpha);
    const alphaBody = readFileSync(alpha.path, "utf8");
    assert.ok(alpha.chars < alphaBody.length);

    assert.equal(
      result.skills.reduce((sum, skill) => sum + skill.chars, 0),
      result.skillIndexChars,
    );
    assert.equal(result.skillIndexTokens, Math.ceil(result.skillIndexChars / 4));
  });
});

describe("scanConfig MCP server configPath", () => {
  it("reports the declaring config file for global and plugin servers", () => {
    const paths = makePaths();
    seedFixture(paths);

    const result = scanConfig(paths, makeSettings());
    const byName = new Map(result.mcpServers.map((server) => [server.name, server]));

    const lazy = byName.get("lazy");
    assert.ok(lazy);
    assert.equal(typeof lazy.configPath, "string");
    assert.equal(path.isAbsolute(lazy.configPath ?? ""), true);
    assert.equal(lazy.configPath, path.resolve(paths.globalMcpConfigPath));

    const pluginServer = byName.get("plugin-server");
    assert.ok(pluginServer);
    assert.equal(typeof pluginServer.configPath, "string");
    assert.equal(path.isAbsolute(pluginServer.configPath ?? ""), true);
    assert.equal(
      pluginServer.configPath,
      path.resolve(path.join(paths.pluginsDir, "plugin-on", "mcp_config.json")),
    );
  });
});

describe("scanConfig with UTF-8 BOM config files", () => {
  it("parses a config.json plugin map and mcp_config.json written with a BOM", () => {
    const paths = makePaths();
    seedFixture(paths);

    // Without a BOM the disabled plugin is already excluded.
    const plain = scanConfig(paths, makeSettings());
    assert.equal(plain.skills.some((skill) => skill.name === "epsilon-skill"), false);
    assert.equal(
      plain.mcpServers.some((server) => server.name === "disabled-plugin-server"),
      false,
    );

    // The same files prefixed with a BOM must behave identically.
    const config = readFileSync(path.join(paths.configDir, "config.json"), "utf8");
    write(path.join(paths.configDir, "config.json"), `\uFEFF${config}`);
    const mcpConfig = readFileSync(paths.globalMcpConfigPath, "utf8");
    write(paths.globalMcpConfigPath, `\uFEFF${mcpConfig}`);

    const withBom = scanConfig(paths, makeSettings());
    assert.equal(withBom.skills.some((skill) => skill.name === "epsilon-skill"), false);
    assert.equal(
      withBom.mcpServers.some((server) => server.name === "disabled-plugin-server"),
      false,
    );
    const lazy = withBom.mcpServers.find((server) => server.name === "lazy");
    assert.ok(lazy);
    assert.equal(lazy.toolCount, 2);

    // The BOM changes nothing else in the computed index.
    assert.deepEqual(withBom.skills, plain.skills);
  });
});

describe("scanConfig workspace meta files", () => {
  function makeWorkspace(): string {
    const workspace = mkdtempSync(path.join(tmpdir(), "context-tally-workspace-"));
    temporaryDirectories.push(workspace);

    write(path.join(workspace, "GEMINI.md"), "# Workspace\nStay scoped.\n");
    write(path.join(workspace, "AGENTS.md"), "# Workspace agents\nRun lint.\n");
    write(path.join(workspace, ".agent", "rules", "ws-rule.md"), "## Rule\nNo tabs.\n");
    write(path.join(workspace, ".agent", "rules", "ignored.txt"), "not markdown");

    return workspace;
  }

  it("itemizes workspace instruction files without touching global metrics", () => {
    const paths = makePaths();
    seedFixture(paths);
    const workspace = makeWorkspace();

    const globalOnly = scanConfig(paths, makeSettings());
    const withWorkspace = scanConfig(paths, makeSettings(), workspace);

    const workspaceRows = withWorkspace.metaFiles.filter((file) => file.scope === "workspace");
    assert.deepEqual(
      workspaceRows.map((file) => file.label),
      ["GEMINI.md", "AGENTS.md", ".agent/rules/ws-rule.md"],
    );

    const expectedFiles = [
      path.join(workspace, "GEMINI.md"),
      path.join(workspace, "AGENTS.md"),
      path.join(workspace, ".agent", "rules", "ws-rule.md"),
    ];
    workspaceRows.forEach((row, index) => {
      const expectedFile = expectedFiles[index];
      assert.ok(expectedFile);
      assert.equal(path.isAbsolute(row.path), true);
      assert.equal(row.path, path.resolve(expectedFile));

      const text = readFileSync(row.path, "utf8");
      assert.equal(row.chars, text.length);
      assert.equal(row.tokens, Math.ceil(text.length / 4));
    });

    assert.equal(withWorkspace.metaFiles.length, globalOnly.metaFiles.length + 3);
    assert.equal(withWorkspace.metaContextChars, globalOnly.metaContextChars);
    assert.equal(withWorkspace.configFingerprint, globalOnly.configFingerprint);
    assert.equal(withWorkspace.maxConfigMtimeMs, globalOnly.maxConfigMtimeMs);

    // Global rows are untouched and still come first.
    assert.deepEqual(
      withWorkspace.metaFiles.slice(0, globalOnly.metaFiles.length),
      globalOnly.metaFiles,
    );
  });

  it("skips workspace rows that duplicate the global scope", () => {
    const paths = makePaths();
    seedFixture(paths);

    const globalOnly = scanConfig(paths, makeSettings());
    const sameRoot = scanConfig(paths, makeSettings(), paths.geminiDir);

    // `<geminiDir>/GEMINI.md` is the global file, so it is de-duplicated.
    // `<geminiDir>/AGENTS.md` and `<geminiDir>/.agent/rules` do not exist in
    // the fixture: the global AGENTS.md lives at `config/AGENTS.md`, which is
    // a different path, so no workspace row may be added either.
    assert.deepEqual(sameRoot.metaFiles, globalOnly.metaFiles);
    assert.equal(sameRoot.metaFiles.length, globalOnly.metaFiles.length);
    assert.equal(
      sameRoot.metaFiles.filter((file) => file.scope === "workspace").length,
      0,
    );

    const keys = sameRoot.metaFiles.map((file) => `${file.scope}:${file.label}`);
    assert.equal(new Set(keys).size, keys.length);
  });

  it("ignores missing, empty, relative and null-ish workspace arguments", () => {
    const paths = makePaths();
    seedFixture(paths);

    const globalOnly = scanConfig(paths, makeSettings());
    const candidates: Array<string | null | undefined> = [
      path.join(paths.geminiDir, "no-such-workspace"),
      "",
      null,
      undefined,
      "relative/ws",
    ];

    for (const candidate of candidates) {
      const result = scanConfig(paths, makeSettings(), candidate);
      assert.equal(result.metaContextChars, globalOnly.metaContextChars);
      assert.equal(result.configFingerprint, globalOnly.configFingerprint);
      assert.equal(result.maxConfigMtimeMs, globalOnly.maxConfigMtimeMs);
      assert.deepEqual(result.metaFiles, globalOnly.metaFiles);
    }
  });

  it("includes empty workspace files with zero chars and tokens", () => {
    const paths = makePaths();
    seedFixture(paths);

    const workspace = mkdtempSync(path.join(tmpdir(), "context-tally-workspace-empty-"));
    temporaryDirectories.push(workspace);
    write(path.join(workspace, "GEMINI.md"), "");
    write(path.join(workspace, "AGENTS.md"), "");
    write(path.join(workspace, ".agent", "rules", "empty.md"), "");
    write(path.join(workspace, ".agent", "rules", "skip.txt"), "ignored");

    const globalOnly = scanConfig(paths, makeSettings());
    const withWorkspace = scanConfig(paths, makeSettings(), workspace);

    // An empty file is still a successful read in the implementation, so it is
    // itemized with 0 chars / 0 tokens (not skipped).
    const workspaceRows = withWorkspace.metaFiles.filter((file) => file.scope === "workspace");
    assert.equal(workspaceRows.length, 3);
    for (const row of workspaceRows) {
      assert.equal(path.isAbsolute(row.path), true);
      assert.equal(row.chars, 0);
      assert.equal(row.tokens, 0);
    }

    assert.equal(withWorkspace.metaFiles.length, globalOnly.metaFiles.length + 3);
    assert.equal(withWorkspace.metaContextChars, globalOnly.metaContextChars);
  });
});

/* -------------------------------------------------------------------------- */
/* v0.3.0: MCP lazy/eager token breakdown, plugin attribution and plugins     */
/* -------------------------------------------------------------------------- */

/** Writes a global `config/mcp_config.json` with the given server blocks. */
function writeGlobalMcp(paths: GeminiPaths, servers: Record<string, unknown>): void {
  write(paths.globalMcpConfigPath, JSON.stringify({ mcpServers: servers }));
}

/** Writes a plugin-level `mcp_config.json`. */
function writePluginMcp(pluginDir: string, servers: Record<string, unknown>): void {
  write(path.join(pluginDir, "mcp_config.json"), JSON.stringify({ mcpServers: servers }));
}

/** Writes `config/config.json` with the given `plugins` map. */
function writePluginToggles(paths: GeminiPaths, plugins: Record<string, unknown>): void {
  write(paths.globalConfigPath, JSON.stringify({ plugins }));
}

/** Seeds `<antigravity>/mcp/<dirName>` with cached tool schemas and instructions. */
function seedMcpCache(
  paths: GeminiPaths,
  dirName: string,
  tools: string[],
  instructions?: string,
): void {
  tools.forEach((tool, index) => {
    write(path.join(paths.mcpCacheDir, dirName, `tool-${index + 1}.json`), tool);
  });
  if (instructions !== undefined) {
    write(path.join(paths.mcpCacheDir, dirName, "instructions.md"), instructions);
  }
}

/** Seeds one plugin skill at `<pluginDir>/skills/<dirName>/SKILL.md`. */
function seedPluginSkill(
  pluginDir: string,
  dirName: string,
  name: string,
  description: string,
): void {
  write(
    path.join(pluginDir, "skills", dirName, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n`,
  );
}

/** Sum of the matching `skills` entries' token estimates. */
function sumSkillTokens(
  result: ReturnType<typeof scanConfig>,
  pluginName: string,
): number {
  return result.skills
    .filter((skill) => skill.source === pluginName)
    .reduce((sum, skill) => sum + skill.tokens, 0);
}

/** Sum of the matching `mcpServers` entries' token estimates. */
function sumMcpTokens(
  result: ReturnType<typeof scanConfig>,
  pluginName: string,
): number {
  return result.mcpServers
    .filter((server) => server.pluginName === pluginName)
    .reduce((sum, server) => sum + server.tokens, 0);
}

describe("scanConfig MCP token breakdown (v0.3.0)", () => {
  it("reports lazy and eager tokens with a null plugin for a global server", () => {
    const paths = makePaths();
    const tools = [
      '{"name":"one"}',
      '{"name":"two","description":"second"}',
      '{"name":"three","description":"third tool schema"}',
    ];
    const instructions = "Call this server for weather.\n";
    const totalChars =
      tools.reduce((sum, tool) => sum + tool.length, 0) + instructions.length;

    seedMcpCache(paths, "weather", tools, instructions);
    writeGlobalMcp(paths, { weather: { command: "node" } });

    const lazyResult = scanConfig(paths, makeSettings());
    const lazy = lazyResult.mcpServers.find((server) => server.name === "weather");
    assert.ok(lazy);
    assert.equal(lazy.toolCount, 3);
    assert.equal(lazy.lazyTokens, 3 * LAZY_TOKENS_PER_TOOL);
    assert.equal(lazy.eagerTokens, Math.ceil(totalChars / 4));
    assert.equal(lazy.pluginName, null);
    assert.equal(lazy.eager, false);
    assert.equal(lazy.tokens, lazy.lazyTokens);
    assert.notEqual(lazy.eagerTokens, lazy.lazyTokens);

    const eagerResult = scanConfig(paths, makeSettings({ eagerMcpServers: ["weather"] }));
    const eager = eagerResult.mcpServers.find((server) => server.name === "weather");
    assert.ok(eager);
    assert.equal(eager.eager, true);
    assert.equal(eager.tokens, eager.eagerTokens);
    assert.equal(eager.lazyTokens, lazy.lazyTokens);
  });

  it("attributes a plugin MCP server to its owning plugin directory", () => {
    const paths = makePaths();
    const pluginDir = path.join(paths.pluginsDir, "own-plugin");
    writePluginMcp(pluginDir, { "owned-server": { command: "node" } });

    const result = scanConfig(paths, makeSettings());
    const server = result.mcpServers.find((item) => item.name === "owned-server");
    assert.ok(server);
    assert.equal(server.pluginName, "own-plugin");
    assert.equal(path.isAbsolute(server.configPath ?? ""), true);
    assert.equal(server.configPath, path.resolve(path.join(pluginDir, "mcp_config.json")));
  });

  it("lets the global definition win over a plugin definition of the same name", () => {
    const paths = makePaths();
    const pluginDir = path.join(paths.pluginsDir, "collide-plugin");
    writeGlobalMcp(paths, { shared: { command: "global" } });
    writePluginMcp(pluginDir, {
      shared: { command: "plugin" },
      "plugin-only": { command: "node" },
    });

    const result = scanConfig(paths, makeSettings());
    const shared = result.mcpServers.filter((server) => server.name === "shared");
    assert.equal(shared.length, 1);
    assert.equal(shared[0]?.pluginName, null);
    assert.equal(shared[0]?.configPath, path.resolve(paths.globalMcpConfigPath));

    const pluginOnly = result.mcpServers.find((server) => server.name === "plugin-only");
    assert.ok(pluginOnly);
    assert.equal(pluginOnly.pluginName, "collide-plugin");
  });

  it("keeps the eager instruction cost for a server with no cached tools", () => {
    const paths = makePaths();
    const instructions = "No tools, only guidance.\n";
    seedMcpCache(paths, "guidance", [], instructions);
    writeGlobalMcp(paths, { guidance: { command: "node" } });

    const result = scanConfig(paths, makeSettings());
    const server = result.mcpServers.find((item) => item.name === "guidance");
    assert.ok(server);
    assert.equal(server.toolCount, 0);
    assert.equal(server.lazyTokens, 0);
    assert.equal(server.eagerTokens, Math.ceil(instructions.length / 4));
    assert.ok((server.eagerTokens ?? 0) > 0);
    assert.equal(server.eager, false);
    assert.equal(server.tokens, 0);
  });

  it("omits a disabled server from mcpServers and the token total", () => {
    const paths = makePaths();
    writeGlobalMcp(paths, {
      active: { command: "node" },
      "switched-off": { command: "node", disabled: true },
    });
    seedMcpCache(paths, "switched-off", ['{"name":"hidden"}']);

    const result = scanConfig(paths, makeSettings());
    assert.deepEqual(result.mcpServers.map((server) => server.name), ["active"]);
    assert.equal(result.mcpServers.some((server) => server.name === "switched-off"), false);
    assert.equal(result.mcpTokens, 0);
  });
});

describe("scanConfig plugins summary (v0.3.0)", () => {
  it("groups enabled plugin skills and MCP servers, sorted by name", () => {
    const paths = makePaths();
    const alphaDir = path.join(paths.pluginsDir, "alpha-plugin");
    const betaDir = path.join(paths.pluginsDir, "beta-plugin");

    seedPluginSkill(alphaDir, "alpha-one", "alpha-one", "First alpha skill");
    seedPluginSkill(alphaDir, "alpha-two", "alpha-two", "Second alpha skill");
    writePluginMcp(alphaDir, { "alpha-server": { command: "node" } });
    seedMcpCache(paths, "alpha-server", ['{"name":"alpha-tool"}', '{"name":"alpha-tool-2"}']);

    seedPluginSkill(betaDir, "beta-one", "beta-one", "Only beta skill");
    writePluginToggles(paths, {
      "alpha-plugin": { enabled: true },
      "beta-plugin": { enabled: true },
    });

    const result = scanConfig(paths, makeSettings());
    const plugins = result.plugins ?? [];
    assert.equal(plugins.length, 2);
    assert.deepEqual(
      plugins.map((plugin) => plugin.name),
      ["alpha-plugin", "beta-plugin"],
    );

    const alpha = plugins[0];
    const beta = plugins[1];
    assert.ok(alpha);
    assert.ok(beta);

    assert.deepEqual([...alpha.skillNames].sort(), ["alpha-one", "alpha-two"]);
    assert.deepEqual(alpha.mcpServerNames, ["alpha-server"]);
    assert.deepEqual(beta.skillNames, ["beta-one"]);
    assert.deepEqual(beta.mcpServerNames, []);

    // Tokens are compared against the scan result, never hard-coded.
    assert.equal(alpha.skillTokens, sumSkillTokens(result, "alpha-plugin"));
    assert.equal(beta.skillTokens, sumSkillTokens(result, "beta-plugin"));
    assert.equal(alpha.mcpTokens, sumMcpTokens(result, "alpha-plugin"));
    assert.equal(alpha.mcpTokens, 2 * LAZY_TOKENS_PER_TOOL);
    assert.equal(beta.mcpTokens, sumMcpTokens(result, "beta-plugin"));
    assert.equal(beta.mcpTokens, 0);
  });

  it("skips a disabled plugin and everything it would contribute", () => {
    const paths = makePaths();
    const gammaDir = path.join(paths.pluginsDir, "gamma-plugin");
    seedPluginSkill(gammaDir, "gamma-one", "gamma-one", "Hidden skill");
    writePluginMcp(gammaDir, { "gamma-server": { command: "node" } });
    writePluginToggles(paths, { "gamma-plugin": { enabled: false } });

    const result = scanConfig(paths, makeSettings());
    assert.deepEqual(result.plugins, []);
    assert.equal(result.skills.some((skill) => skill.source === "gamma-plugin"), false);
    assert.equal(result.mcpServers.some((server) => server.name === "gamma-server"), false);
  });

  it("omits an enabled plugin that contributes nothing", () => {
    const paths = makePaths();
    mkdirSync(path.join(paths.pluginsDir, "empty-plugin"), { recursive: true });
    writePluginToggles(paths, { "empty-plugin": { enabled: true } });

    const result = scanConfig(paths, makeSettings());
    assert.deepEqual(result.plugins, []);
  });

  it("keeps plugins that contribute only MCP servers or only skills", () => {
    const paths = makePaths();
    const mcpOnly = path.join(paths.pluginsDir, "mcp-only-plugin");
    const skillsOnly = path.join(paths.pluginsDir, "skills-only-plugin");

    writePluginMcp(mcpOnly, { "mcp-only-server": { command: "node" } });
    seedPluginSkill(skillsOnly, "skills-only-one", "skills-only-one", "Only a skill");

    const result = scanConfig(paths, makeSettings());
    const plugins = result.plugins ?? [];
    assert.deepEqual(
      plugins.map((plugin) => plugin.name),
      ["mcp-only-plugin", "skills-only-plugin"],
    );

    const mcpEntry = plugins[0];
    const skillEntry = plugins[1];
    assert.ok(mcpEntry);
    assert.ok(skillEntry);
    assert.deepEqual(mcpEntry.skillNames, []);
    assert.equal(mcpEntry.skillTokens, 0);
    assert.deepEqual(mcpEntry.mcpServerNames, ["mcp-only-server"]);

    assert.deepEqual(skillEntry.skillNames, ["skills-only-one"]);
    assert.deepEqual(skillEntry.mcpServerNames, []);
    assert.equal(skillEntry.mcpTokens, 0);
  });

  it("resolves configPath to plugin.json when readable and to the global config otherwise", () => {
    const paths = makePaths();
    const withManifest = path.join(paths.pluginsDir, "with-manifest");
    const withoutManifest = path.join(paths.pluginsDir, "without-manifest");

    seedPluginSkill(withManifest, "manifest-skill", "manifest-skill", "Has plugin.json");
    write(path.join(withManifest, "plugin.json"), JSON.stringify({ name: "with-manifest" }));

    seedPluginSkill(withoutManifest, "plain-skill", "plain-skill", "No plugin.json");

    const result = scanConfig(paths, makeSettings());
    const byName = new Map((result.plugins ?? []).map((plugin) => [plugin.name, plugin]));

    const manifestPlugin = byName.get("with-manifest");
    assert.ok(manifestPlugin);
    assert.equal(path.isAbsolute(manifestPlugin.configPath ?? ""), true);
    assert.equal(manifestPlugin.configPath, path.resolve(path.join(withManifest, "plugin.json")));

    const plainPlugin = byName.get("without-manifest");
    assert.ok(plainPlugin);
    assert.equal(plainPlugin.configPath, paths.globalConfigPath);
  });

  it("returns a deterministic plugin order and fingerprint on consecutive scans", () => {
    const paths = makePaths();
    seedPluginSkill(path.join(paths.pluginsDir, "zulu-plugin"), "zulu-skill", "zulu-skill", "Z");
    seedPluginSkill(path.join(paths.pluginsDir, "alpha-plugin"), "alpha-skill", "alpha-skill", "A");
    writePluginMcp(path.join(paths.pluginsDir, "alpha-plugin"), {
      "alpha-server": { command: "node" },
    });

    const first = scanConfig(paths, makeSettings());
    const second = scanConfig(paths, makeSettings());

    const names = (first.plugins ?? []).map((plugin) => plugin.name);
    assert.deepEqual(names, ["alpha-plugin", "zulu-plugin"]);
    assert.deepEqual(first.plugins, second.plugins);
    assert.deepEqual(
      (second.plugins ?? []).map((plugin) => plugin.name),
      names,
    );
    assert.equal(first.configFingerprint, second.configFingerprint);
    assert.equal(first.maxConfigMtimeMs, second.maxConfigMtimeMs);
  });

  it("does not let plugin.json change the fingerprint or the newest mtime", () => {
    const paths = makePaths();
    const pluginDir = path.join(paths.pluginsDir, "manifest-plugin");
    seedPluginSkill(pluginDir, "manifest-skill", "manifest-skill", "Manifest test");

    const before = scanConfig(paths, makeSettings());
    const beforePlugin = (before.plugins ?? [])[0];
    assert.ok(beforePlugin);
    assert.equal(beforePlugin.configPath, paths.globalConfigPath);

    write(path.join(pluginDir, "plugin.json"), JSON.stringify({ name: "manifest-plugin" }));

    const after = scanConfig(paths, makeSettings());
    const afterPlugin = (after.plugins ?? [])[0];
    assert.ok(afterPlugin);
    assert.equal(afterPlugin.configPath, path.resolve(path.join(pluginDir, "plugin.json")));

    // `plugin.json` is read for `configPath` only: it is never fingerprinted.
    assert.equal(after.configFingerprint, before.configFingerprint);
    assert.equal(after.maxConfigMtimeMs, before.maxConfigMtimeMs);
  });

  it("always exposes an array of plugins for a missing or malformed config.json", () => {
    const missing = makePaths();
    const missingResult = scanConfig(missing, makeSettings());
    assert.ok(Array.isArray(missingResult.plugins));
    assert.deepEqual(missingResult.plugins, []);

    const malformed = makePaths();
    write(malformed.globalConfigPath, "{ this is not json");
    const malformedResult = scanConfig(malformed, makeSettings());
    assert.ok(Array.isArray(malformedResult.plugins));
    assert.deepEqual(malformedResult.plugins, []);
  });

  it("treats every plugin as enabled when config.json cannot be parsed", () => {
    const paths = makePaths();
    const pluginDir = path.join(paths.pluginsDir, "unparsed-plugin");
    seedPluginSkill(pluginDir, "unparsed-skill", "unparsed-skill", "Fallback default");
    write(paths.globalConfigPath, "{ this is not json");

    const result = scanConfig(paths, makeSettings());
    // Malformed JSON yields an empty plugins map, so `enabled: false` cannot be
    // observed and the plugin is counted as enabled.
    assert.deepEqual(
      (result.plugins ?? []).map((plugin) => plugin.name),
      ["unparsed-plugin"],
    );
  });
});

/* -------------------------------------------------------------------------- */
/* v0.3.1: exclusive MCP cache dirs, code-point counters, stable plugin order  */
/* -------------------------------------------------------------------------- */

describe("scanConfig MCP cache dir exclusivity (v0.3.1)", () => {
  it("keeps exact and prefixed cache dirs with their own server (F-23)", () => {
    const paths = makePaths();
    writeGlobalMcp(paths, { foo: { command: "node" }, "foo-bar": { command: "node" } });
    seedMcpCache(paths, "foo_1", ['{"name":"foo-one"}']);
    seedMcpCache(paths, "foo-bar_1", ['{"name":"foo-bar-one"}', '{"name":"foo-bar-two"}']);

    const result = scanConfig(paths, makeSettings());
    const byName = new Map(result.mcpServers.map((server) => [server.name, server]));
    const foo = byName.get("foo");
    const fooBar = byName.get("foo-bar");
    assert.ok(foo);
    assert.ok(fooBar);
    assert.equal(foo.toolCount, 1);
    assert.equal(fooBar.toolCount, 2);
    assert.equal(foo.lazyTokens, LAZY_TOKENS_PER_TOOL);
    assert.equal(fooBar.lazyTokens, 2 * LAZY_TOKENS_PER_TOOL);
  });

  it("assigns a shared fallback dir only to the longest matching server (F-23)", () => {
    const paths = makePaths();
    writeGlobalMcp(paths, { db: { command: "node" }, "postgres-db": { command: "node" } });
    const tools = ['{"name":"one"}', '{"name":"two"}', '{"name":"three"}'];
    seedMcpCache(paths, "my_postgres-db_cache", tools);

    const result = scanConfig(paths, makeSettings());
    const byName = new Map(result.mcpServers.map((server) => [server.name, server]));
    const db = byName.get("db");
    const postgres = byName.get("postgres-db");
    assert.ok(db);
    assert.ok(postgres);

    // Before F-23 both servers matched `includes("db")` and the dir was billed
    // twice. Now only the longer name owns it.
    assert.equal(postgres.toolCount, tools.length);
    assert.equal(db.toolCount, 0);
    assert.equal(db.tokens, 0);
    assert.equal(db.eagerTokens, 0);
    assert.equal(result.mcpServers.reduce((sum, server) => sum + server.toolCount, 0), tools.length);
  });

  it("prefers the longest prefix match and never counts a dir twice (F-23)", () => {
    const paths = makePaths();
    writeGlobalMcp(paths, { a: { command: "node" }, "a-b": { command: "node" } });
    const tools = ['{"name":"one"}', '{"name":"two"}'];
    seedMcpCache(paths, "a-b_1", tools);

    const result = scanConfig(paths, makeSettings());
    const byName = new Map(result.mcpServers.map((server) => [server.name, server]));
    const short = byName.get("a");
    const long = byName.get("a-b");
    assert.ok(short);
    assert.ok(long);
    assert.equal(long.toolCount, tools.length);
    assert.equal(short.toolCount, 0);
    assert.equal(short.tokens, 0);
    assert.equal(result.mcpServers.reduce((sum, server) => sum + server.toolCount, 0), tools.length);
  });

  it("does not attach unrelated substring dirs to a server that already has a direct match (F-23)", () => {
    const paths = makePaths();
    writeGlobalMcp(paths, { api: { command: "node" } });
    seedMcpCache(paths, "api", ['{"name":"own"}']);
    seedMcpCache(paths, "rapid_tools", ['{"name":"foreign-1"}', '{"name":"foreign-2"}']);

    const result = scanConfig(paths, makeSettings());
    const api = result.mcpServers.find((server) => server.name === "api");
    assert.ok(api);
    assert.equal(api.toolCount, 1);
  });
});

describe("scanConfig code-point counters (v0.3.1)", () => {
  it("counts astral characters in meta files by code point (F-26)", () => {
    const paths = makePaths();
    write(paths.globalGeminiMdPath, "😀".repeat(40));

    const result = scanConfig(paths, makeSettings());
    assert.equal(result.metaFiles.length, 1);
    const row = result.metaFiles[0];
    assert.ok(row);
    // 40 code points, not 80 UTF-16 code units.
    assert.equal(row.chars, 40);
    assert.equal(row.tokens, 10);
    assert.equal(result.metaContextChars, 40);
  });

  it("counts astral characters in skill names and descriptions by code point (F-26)", () => {
    const paths = makePaths();
    write(
      path.join(paths.globalSkillsDir, "emoji", "SKILL.md"),
      `---\nname: emoji-skill\ndescription: ${"😀".repeat(40)}\n---\n`,
    );

    const result = scanConfig(paths, makeSettings());
    assert.equal(result.skills.length, 1);
    const skill = result.skills[0];
    assert.ok(skill);
    const expectedChars = "emoji-skill".length + 40 + 4;
    assert.equal(skill.chars, expectedChars);
    assert.equal(skill.tokens, Math.ceil(expectedChars / 4));
    assert.equal(result.skillIndexChars, expectedChars);
    assert.equal(result.skillIndexTokens, Math.ceil(expectedChars / 4));
  });
});

describe("scanConfig plugin summary ordering (v0.3.1)", () => {
  it("sorts plugin skill and server names deterministically (F-23)", () => {
    const paths = makePaths();
    const pluginDir = path.join(paths.pluginsDir, "order-plugin");
    // Created in reverse alphabetical order: unsorted output would preserve the
    // directory listing order instead of a stable ascending order.
    seedPluginSkill(pluginDir, "z-skill", "z-skill", "Last");
    seedPluginSkill(pluginDir, "a-skill", "a-skill", "First");
    writePluginMcp(pluginDir, {
      "z-server": { command: "node" },
      "a-server": { command: "node" },
    });

    const result = scanConfig(paths, makeSettings());
    const plugin = (result.plugins ?? []).find((item) => item.name === "order-plugin");
    assert.ok(plugin);
    assert.deepEqual(plugin.skillNames, ["a-skill", "z-skill"]);
    assert.deepEqual(plugin.mcpServerNames, ["a-server", "z-server"]);
  });
});
