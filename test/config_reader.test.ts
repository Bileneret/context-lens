import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
