import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  DEFAULT_LENS_SETTINGS,
  type LensSettings,
} from "../src/shared/types.ts";
import { REDACTED, redactText, sanitizeTitle } from "../src/shared/redact.ts";
import {
  annotationPath,
  conversationDbPath,
  isSafeConversationId,
  resolveGeminiPaths,
  transcriptFullPath,
  transcriptPath,
} from "../src/server/paths.ts";
import {
  DEFAULT_MODEL_LIMITS,
  DEFAULT_MODEL_WINDOWS,
  normalizeModelKey,
  resolveDualCapLimits,
  resolveModelWindow,
} from "../src/server/models.ts";
import {
  loadSettings,
  saveSettings,
  SETTINGS_FILE_NAME,
  settingsPath,
} from "../src/server/storage.ts";

const temporaryDirectories: string[] = [];

function makeTempDir(prefix = "context-lens-core-"): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

describe("redact", () => {
  const JWT =
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";

  it("masks every supported secret pattern", () => {
    const samples: Array<[string, string]> = [
      [`token=${JWT}`, `token=${REDACTED}`],
      ["key sk-ant-api03-ABCDEFGH1234567890", `key ${REDACTED}`],
      ["google AIzaSyD-1234567890abcdef", `google ${REDACTED}`],
      ["github ghp_abcdefghij1234567890", `github ${REDACTED}`],
      [
        "fine github_pat_11ABCDEFG0123456789_abcdefghijklmnop",
        `fine ${REDACTED}`,
      ],
      ["topic agw-ABC123def", `topic ${REDACTED}`],
      ["Authorization: Bearer abcdef123456", `Authorization: ${REDACTED}`],
    ];

    for (const [input, expected] of samples) {
      assert.equal(redactText(input), expected, `failed for ${input}`);
    }
  });

  it("leaves ordinary text untouched", () => {
    const plain = "Fix the flaky test in models.ts (no secrets here)";
    assert.equal(redactText(plain), plain);
    assert.equal(redactText("sk-short"), "sk-short");
  });

  it("collapses whitespace and redacts inside titles", () => {
    assert.equal(
      sanitizeTitle("  hello\r\nworld\t\tagain  "),
      "hello world again",
    );
    assert.equal(
      sanitizeTitle("leaked sk-ABCDEFGH12345678 here"),
      `leaked ${REDACTED} here`,
    );
  });

  it("truncates by code points without splitting surrogate pairs", () => {
    const emoji = "😀".repeat(100);
    const truncated = sanitizeTitle(emoji, 80);

    assert.equal([...truncated].length, 80);
    assert.equal(truncated, "😀".repeat(80));
    // No dangling high surrogate at the end.
    assert.notEqual(truncated.charCodeAt(truncated.length - 1) & 0xfc00, 0xd800);
  });

  it("never leaves a partial redaction marker at the truncation boundary", () => {
    const truncated = sanitizeTitle(`${"x".repeat(75)} sk-ABCDEFGH12345678`, 80);
    assert.ok([...truncated].length <= 80);
    assert.equal(truncated.includes("[red"), false, truncated);
    assert.equal(truncated, "x".repeat(75));
  });

  it("handles a zero code-point limit", () => {
    assert.equal(sanitizeTitle("anything", 0), "");
  });
});

describe("paths", () => {
  it("honours CONTEXT_LENS_GEMINI_DIR", () => {
    const directory = makeTempDir();
    const previous = process.env.CONTEXT_LENS_GEMINI_DIR;

    try {
      process.env.CONTEXT_LENS_GEMINI_DIR = directory;
      const paths = resolveGeminiPaths();
      const root = path.resolve(directory);

      assert.equal(paths.geminiDir, root);
      assert.equal(paths.antigravityDir, path.join(root, "antigravity"));
      assert.equal(paths.brainDir, path.join(root, "antigravity", "brain"));
      assert.equal(paths.annotationsDir, path.join(root, "antigravity", "annotations"));
      assert.equal(paths.conversationsDir, path.join(root, "antigravity", "conversations"));
      assert.equal(paths.mcpCacheDir, path.join(root, "antigravity", "mcp"));
      assert.equal(paths.configDir, path.join(root, "config"));
      assert.equal(
        paths.globalMcpConfigPath,
        path.join(root, "config", "mcp_config.json"),
      );
      assert.equal(paths.globalConfigPath, path.join(root, "config", "config.json"));
      assert.equal(paths.globalGeminiMdPath, path.join(root, "GEMINI.md"));
      assert.equal(paths.globalRulesDir, path.join(root, "config", "rules"));
      assert.equal(paths.globalSkillsDir, path.join(root, "config", "skills"));
      assert.equal(paths.pluginsDir, path.join(root, "config", "plugins"));
      assert.equal(
        paths.builtinPluginsDir,
        path.join(root, "antigravity", "builtin", "plugins"),
      );
      assert.equal(
        paths.builtinSkillsDir,
        path.join(root, "antigravity", "builtin", "skills"),
      );
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_LENS_GEMINI_DIR;
      else process.env.CONTEXT_LENS_GEMINI_DIR = previous;
    }
  });

  it("prefers the explicit directory over the environment", () => {
    const environmentDirectory = makeTempDir();
    const explicitDirectory = makeTempDir();
    const previous = process.env.CONTEXT_LENS_GEMINI_DIR;

    try {
      process.env.CONTEXT_LENS_GEMINI_DIR = environmentDirectory;
      const paths = resolveGeminiPaths(explicitDirectory);
      assert.equal(paths.geminiDir, path.resolve(explicitDirectory));
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_LENS_GEMINI_DIR;
      else process.env.CONTEXT_LENS_GEMINI_DIR = previous;
    }
  });

  it("rejects path traversal in conversation ids", () => {
    for (const invalid of ["..", "../evil", "a/b", "a\\b", "a.b", "", " ", "a b"]) {
      assert.equal(isSafeConversationId(invalid), false, `accepted ${JSON.stringify(invalid)}`);
    }
    for (const valid of ["abc", "01997398-d1a5-4d72-b3cc-ba966eda9479", "abc_123-XYZ"]) {
      assert.equal(isSafeConversationId(valid), true, `rejected ${valid}`);
    }
  });

  it("builds paths and refuses unsafe ids", () => {
    const paths = resolveGeminiPaths(makeTempDir());

    assert.equal(
      transcriptPath(paths, "chat-1"),
      path.join(paths.brainDir, "chat-1", ".system_generated", "logs", "transcript.jsonl"),
    );
    assert.equal(
      transcriptFullPath(paths, "chat-1"),
      path.join(
        paths.brainDir,
        "chat-1",
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
    );
    assert.equal(
      annotationPath(paths, "chat-1"),
      path.join(paths.annotationsDir, "chat-1.pbtxt"),
    );
    assert.equal(
      conversationDbPath(paths, "chat-1"),
      path.join(paths.conversationsDir, "chat-1.db"),
    );

    assert.throws(() => transcriptPath(paths, "../evil"));
    assert.throws(() => transcriptFullPath(paths, "a/b"));
    assert.throws(() => annotationPath(paths, ".."));
    assert.throws(() => conversationDbPath(paths, "a/b"));
  });
});

describe("models", () => {
  it("ships the documented Dual Cap table", () => {
    const expected: Record<string, { nativeWindowTokens: number; defaultCompactionBudget: number }> = {
      "gemini-4-neon": { nativeWindowTokens: 1_048_576, defaultCompactionBudget: 512_000 },
      "gemini-pro-orchestrator-neon": {
        nativeWindowTokens: 1_048_576,
        defaultCompactionBudget: 512_000,
      },
      "gemini-4-argon": { nativeWindowTokens: 1_048_576, defaultCompactionBudget: 512_000 },
      "gemini-4-carbon": { nativeWindowTokens: 1_048_576, defaultCompactionBudget: 512_000 },
      "gemini-4-hydrogen": { nativeWindowTokens: 1_048_576, defaultCompactionBudget: 512_000 },
      "gemini-pro-orchestrator-argon": {
        nativeWindowTokens: 1_048_576,
        defaultCompactionBudget: 512_000,
      },
      "gemini-pro-orchestrator": {
        nativeWindowTokens: 1_048_576,
        defaultCompactionBudget: 512_000,
      },
      "gemini-3.8-flash": { nativeWindowTokens: 1_048_576, defaultCompactionBudget: 256_000 },
      "gemini-3.7-flash": { nativeWindowTokens: 1_048_576, defaultCompactionBudget: 256_000 },
      "gemini-3.6-flash": { nativeWindowTokens: 1_048_576, defaultCompactionBudget: 256_000 },
      "gemini-3.1-pro": { nativeWindowTokens: 1_048_576, defaultCompactionBudget: 128_000 },
      "claude-opus-5-5": { nativeWindowTokens: 1_000_000, defaultCompactionBudget: 256_000 },
      "claude-sonnet-5-5": { nativeWindowTokens: 1_000_000, defaultCompactionBudget: 256_000 },
      "claude-opus-4-6": { nativeWindowTokens: 200_000, defaultCompactionBudget: 160_000 },
      "claude-sonnet-4-6": { nativeWindowTokens: 200_000, defaultCompactionBudget: 160_000 },
      "gpt-oss-120b": { nativeWindowTokens: 131_072, defaultCompactionBudget: 80_000 },
    };

    assert.deepEqual(
      Object.fromEntries(
        Object.entries(DEFAULT_MODEL_LIMITS).map(([key, spec]) => [key, { ...spec }]),
      ),
      expected,
    );
    assert.equal(DEFAULT_MODEL_WINDOWS["gemini-4-neon"], 1_048_576);
    assert.equal(DEFAULT_MODEL_WINDOWS["claude-opus-4-6"], 200_000);
  });

  it("normalizes raw model names to kebab-case keys", () => {
    assert.equal(normalizeModelKey("Gemini 3.8 Flash (High)"), "gemini-3.8-flash");
    assert.equal(normalizeModelKey("gemini-4-neon-xhigh"), "gemini-4-neon");
    assert.equal(normalizeModelKey("  Claude Opus 5.5 LOW  "), "claude-opus-5.5");
    assert.equal(normalizeModelKey("gemini-4-argon--high"), "gemini-4-argon");
    assert.equal(normalizeModelKey("gpt-oss-120b"), "gpt-oss-120b");
    assert.equal(normalizeModelKey(""), "");
  });

  it("resolves native windows and never guesses for unknown models", () => {
    const cases: Array<[string, number | null]> = [
      ["Gemini 3.8 Flash (High)", 1_048_576],
      ["gemini-4-neon-xhigh", 1_048_576],
      ["gemini-pro-orchestrator-neon", 1_048_576],
      ["gemini-pro-orchestrator-argon", 1_048_576],
      ["gemini-pro-orchestrator", 1_048_576],
      ["claude-opus-5-5-20260101", 1_000_000],
      ["Claude Opus 5.5", 1_000_000],
      ["claude-sonnet-5-5-high", 1_000_000],
      ["claude-opus-4-6", 200_000],
      ["gemini-3.1-pro", 1_048_576],
      ["gpt-oss-120b-high", 131_072],
      ["totally-unknown-model", null],
    ];

    for (const [model, window] of cases) {
      const resolution = resolveModelWindow(model);
      assert.equal(resolution.windowTokens, window, `wrong window for ${model}`);
      if (window === null) assert.equal(resolution.source, "unknown");
      else assert.equal(resolution.source, "builtin");
    }

    assert.deepEqual(resolveModelWindow(null), {
      windowTokens: null,
      source: "unknown",
      matchedKey: null,
    });
  });

  it("applies window overrides with the documented priority", () => {
    const conversationFirst = resolveModelWindow("gemini-4-neon", {
      conversationWindowOverride: 123_456,
      modelWindowOverrides: { "gemini-4-neon": 222_222 },
    });
    assert.equal(conversationFirst.windowTokens, 123_456);
    assert.equal(conversationFirst.source, "conversation_override");

    const modelFirst = resolveModelWindow("gemini-4-neon-xhigh", {
      conversationWindowOverride: 0,
      modelWindowOverrides: { "gemini-4-neon": 300_000 },
    });
    assert.equal(modelFirst.windowTokens, 300_000);
    assert.equal(modelFirst.source, "model_override");
    assert.equal(modelFirst.matchedKey, "gemini-4-neon");

    const longestPrefix = resolveModelWindow("claude-opus-5-5-20260101", {
      modelWindowOverrides: { claude: 100_000, "claude-opus-5-5": 200_000 },
    });
    assert.equal(longestPrefix.windowTokens, 200_000);

    const invalidOnly = resolveModelWindow("gemini-4-neon", {
      modelWindowOverrides: { "gemini-4-neon": 0 },
    });
    assert.equal(invalidOnly.windowTokens, 1_048_576);
    assert.equal(invalidOnly.source, "builtin");

    const fractional = resolveModelWindow("gemini-4-neon", {
      conversationWindowOverride: 0.5,
      modelWindowOverrides: { "gemini-4-neon": 0.9 },
    });
    assert.equal(fractional.windowTokens, 1_048_576);
    assert.equal(fractional.source, "builtin");
  });

  it("resolves the effective compaction limit in documented priority order", () => {
    const builtin = resolveDualCapLimits("gemini-4-neon-xhigh");
    assert.equal(builtin.effectiveLimitTokens, 512_000);
    assert.equal(builtin.effectiveLimitSource, "builtin");
    assert.equal(builtin.nativeWindowTokens, 1_048_576);

    const requestBudget = resolveDualCapLimits("gemini-4-neon", {
      dbRequestBudgetTokens: 400_000,
      dbCheckpointerLimitTokens: 450_000,
    });
    assert.equal(requestBudget.effectiveLimitTokens, 400_000);
    assert.equal(requestBudget.effectiveLimitSource, "db_request_budget");

    const checkpointer = resolveDualCapLimits("gemini-4-neon", {
      dbRequestBudgetTokens: 0,
      dbCheckpointerLimitTokens: 450_000,
    });
    assert.equal(checkpointer.effectiveLimitTokens, 450_000);
    assert.equal(checkpointer.effectiveLimitSource, "db_checkpointer");

    const conversation = resolveDualCapLimits("gemini-4-neon", {
      conversationWindowOverride: 123_456,
      dbRequestBudgetTokens: 400_000,
    });
    assert.equal(conversation.effectiveLimitTokens, 123_456);
    assert.equal(conversation.effectiveLimitSource, "conversation_override");

    const modelOverride = resolveDualCapLimits("gemini-4-neon", {
      modelWindowOverrides: { "gemini-4-neon": 300_000 },
    });
    assert.equal(modelOverride.effectiveLimitTokens, 300_000);
    assert.equal(modelOverride.effectiveLimitSource, "model_override");
    // The native window still describes the model itself.
    assert.equal(modelOverride.nativeWindowTokens, 1_048_576);

    const unknown = resolveDualCapLimits("totally-unknown-model");
    assert.equal(unknown.effectiveLimitTokens, null);
    assert.equal(unknown.effectiveLimitSource, "unknown");
    assert.equal(unknown.nativeWindowTokens, null);

    const claude = resolveDualCapLimits("claude-sonnet-4-6");
    assert.equal(claude.effectiveLimitTokens, 160_000);
    assert.equal(claude.nativeWindowTokens, 200_000);
    assert.equal(claude.effectiveLimitSource, "builtin");
  });
});

describe("storage", () => {
  it("returns an independent copy of the defaults", () => {
    const defaults = loadSettings(null);
    assert.deepEqual(defaults, DEFAULT_LENS_SETTINGS);

    defaults.surfaces.inline = true;
    defaults.eagerMcpServers.push("mutated");
    defaults.windowLimitOverrides["chat"] = 1;

    const reloaded = loadSettings(null);
    assert.equal(reloaded.surfaces.inline, false);
    assert.deepEqual(reloaded.eagerMcpServers, []);
    assert.deepEqual(reloaded.windowLimitOverrides, {});
  });

  it("falls back to defaults for a missing or malformed file", () => {
    const directory = makeTempDir();
    assert.deepEqual(loadSettings(directory), DEFAULT_LENS_SETTINGS);

    mkdirSync(directory, { recursive: true });
    writeFileSync(settingsPath(directory), "{ not valid json", "utf8");
    assert.deepEqual(loadSettings(directory), DEFAULT_LENS_SETTINGS);

    writeFileSync(settingsPath(directory), JSON.stringify({ language: "de" }), "utf8");
    assert.deepEqual(loadSettings(directory), DEFAULT_LENS_SETTINGS);
  });

  it("keeps only valid positive integer limits", () => {
    const directory = makeTempDir();
    writeFileSync(
      settingsPath(directory),
      JSON.stringify({
        language: "ru",
        windowLimitOverrides: {
          "chat-a": 123_456,
          zero: 0,
          tiny: 0.5,
          negative: -5,
          text: "7",
          fraction: 1024.9,
        },
        modelWindowOverrides: { "gemini-4-neon": 600_000, broken: null },
        eagerMcpServers: [" context7 ", "context7", "", 42, "dbhub"],
      }),
      "utf8",
    );

    const settings = loadSettings(directory);
    assert.equal(settings.language, "ru");
    assert.deepEqual(settings.surfaces, { auxPane: true, global: true, inline: false });
    assert.deepEqual(settings.windowLimitOverrides, {
      "chat-a": 123_456,
      fraction: 1024,
    });
    assert.deepEqual(settings.modelWindowOverrides, { "gemini-4-neon": 600_000 });
    assert.deepEqual(settings.eagerMcpServers, ["context7", "dbhub"]);
  });

  it("merges patches, writes atomically, and reloads them", () => {
    const directory = makeTempDir();
    const patch: Partial<LensSettings> = {
      language: "ru",
      surfaces: { auxPane: true, global: false, inline: true },
      windowLimitOverrides: { "chat-a": 2048 },
      modelWindowOverrides: { "gemini-4-neon": 600_000 },
      eagerMcpServers: [" context7 ", "context7", "dbhub", ""],
    };

    const saved = saveSettings(directory, patch);
    assert.deepEqual(saved.surfaces, { auxPane: true, global: false, inline: true });
    assert.deepEqual(saved.eagerMcpServers, ["context7", "dbhub"]);

    assert.deepEqual(loadSettings(directory), saved);
    assert.deepEqual(
      readdirSync(directory).filter((name) => name.endsWith(".tmp")),
      [],
      "temporary settings file was left behind",
    );

    const onDisk = JSON.parse(
      readFileSync(path.join(directory, SETTINGS_FILE_NAME), "utf8"),
    ) as LensSettings;
    assert.deepEqual(onDisk, saved);

    const merged = saveSettings(directory, {
      windowLimitOverrides: { "chat-b": 4096, invalid: 0 },
    });
    assert.deepEqual(merged.windowLimitOverrides, { "chat-a": 2048, "chat-b": 4096 });
    assert.equal(merged.language, "ru");
    assert.deepEqual(merged.modelWindowOverrides, { "gemini-4-neon": 600_000 });
  });

  it("deletes limit overrides when a patch passes null or zero", () => {
    const directory = makeTempDir();

    saveSettings(directory, {
      windowLimitOverrides: { "chat-a": 2048, "chat-b": 4096 },
      modelWindowOverrides: { "gemini-4-neon": 600_000 },
    });

    const removed = saveSettings(directory, {
      windowLimitOverrides: { "chat-a": null, "chat-b": 0 },
      modelWindowOverrides: { "gemini-4-neon": 0 },
    });

    assert.deepEqual(removed.windowLimitOverrides, {});
    assert.deepEqual(removed.modelWindowOverrides, {});
    assert.deepEqual(loadSettings(directory), removed);
  });

  it("stores and clears a pinned conversation", () => {
    const directory = makeTempDir();
    assert.equal(loadSettings(directory).pinnedConversationId, null);

    const pinned = saveSettings(directory, { pinnedConversationId: "chat-42" });
    assert.equal(pinned.pinnedConversationId, "chat-42");
    assert.equal(loadSettings(directory).pinnedConversationId, "chat-42");

    const cleared = saveSettings(directory, { pinnedConversationId: null });
    assert.equal(cleared.pinnedConversationId, null);
  });

  it("validates without touching the disk when dataDir is null", () => {
    const result = saveSettings(null, {
      language: "en",
      windowLimitOverrides: { bad: Number.NaN, good: 1024 },
      eagerMcpServers: ["x", "x"],
    });

    assert.deepEqual(result.windowLimitOverrides, { good: 1024 });
    assert.deepEqual(result.eagerMcpServers, ["x"]);
  });
});
