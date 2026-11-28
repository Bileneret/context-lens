import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  clearConfigCache,
  parseSkillHeader,
  scanConfig,
} from "../src/server/config_reader.ts";
import { resolveGeminiPaths, type GeminiPaths } from "../src/server/paths.ts";
import { DEFAULT_LENS_SETTINGS, type LensSettings } from "../src/shared/types.ts";

const temporaryDirectories: string[] = [];

function makePaths(): GeminiPaths {
  const root = mkdtempSync(path.join(tmpdir(), "context-lens-config-"));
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

function makeSettings(overrides: Partial<LensSettings> = {}): LensSettings {
  return {
    language: DEFAULT_LENS_SETTINGS.language,
    surfaces: { ...DEFAULT_LENS_SETTINGS.surfaces },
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

describe("scanConfig workspace meta files", () => {
  function makeWorkspace(): string {
    const workspace = mkdtempSync(path.join(tmpdir(), "context-lens-workspace-"));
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

    const workspace = mkdtempSync(path.join(tmpdir(), "context-lens-workspace-empty-"));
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
