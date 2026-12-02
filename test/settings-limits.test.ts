/**
 * Regression tests for the settings/limit validation layer.
 *
 * Pins three audit findings:
 * - an `applyLimitPatch` value in `0 < raw < 1` must be ignored, not delete
 *   the existing override (the old `Math.floor(raw) <= 0` check ate it);
 * - `loadSettings` must strip a UTF-8 BOM instead of falling back to defaults,
 *   which the next `saveSettings` would persist over the real file;
 * - limit validation caps values at `Number.MAX_SAFE_INTEGER` in storage,
 *   models and the UI input parser.
 *
 * `applyLimitPatch` and `validLimit` are module-private, so they are exercised
 * through the public `saveSettings` / `loadSettings` / `resolveModelWindow`
 * layer with real `settings.json` fixtures in temporary directories.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  DEFAULT_ALERT_SETTINGS,
  DEFAULT_TALLY_SETTINGS,
  type TallySettingsPatch,
} from "../src/shared/types.ts";
import { resolveModelWindow } from "../src/server/models.ts";
import { loadSettings, saveSettings, settingsPath } from "../src/server/storage.ts";
import { readPositiveInteger } from "../src/ui/components/ControlsBar.ts";

const temporaryDirectories: string[] = [];

function makeTempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "context-tally-settings-limits-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * Fresh data directory with one saved override per map, so a patch has
 * something to keep or delete.
 */
function seededDirectory(): string {
  const directory = makeTempDir();
  saveSettings(directory, {
    windowLimitOverrides: { "chat-a": 4096 },
    modelWindowOverrides: { "gemini-4-neon": 600_000 },
  });
  return directory;
}

/**
 * Builds a window-limit patch with a raw value that bypasses the
 * `Record<string, number | null>` patch type, exactly like a hostile client.
 */
function rawPatch(value: unknown): TallySettingsPatch {
  return { windowLimitOverrides: { "chat-a": value } } as unknown as TallySettingsPatch;
}

/** Goal patch with a raw value, bypassing the typed `EfficiencyGoals` shape. */
function rawGoals(value: unknown): TallySettingsPatch {
  return { efficiencyGoals: value } as unknown as TallySettingsPatch;
}

describe("limit override patches (applyLimitPatch via saveSettings)", () => {
  it("keeps the existing override for 0 < raw < 1 instead of deleting it", () => {
    for (const raw of [0.5, 0.9, 0.001]) {
      const directory = seededDirectory();

      const merged = saveSettings(directory, rawPatch(raw));
      assert.deepEqual(merged.windowLimitOverrides, { "chat-a": 4096 }, `raw=${raw}`);
      assert.deepEqual(loadSettings(directory).windowLimitOverrides, { "chat-a": 4096 });
    }
  });

  it("deletes the override for null, 0 and negative numbers", () => {
    for (const raw of [null, 0, -0.5]) {
      const directory = seededDirectory();

      const merged = saveSettings(directory, rawPatch(raw));
      assert.deepEqual(merged.windowLimitOverrides, {}, `raw=${raw}`);
    }
  });

  it("floors fractional values above 1 (1.5 stores 1)", () => {
    const directory = seededDirectory();

    const merged = saveSettings(directory, rawPatch(1.5));
    assert.deepEqual(merged.windowLimitOverrides, { "chat-a": 1 });
  });

  it("ignores non-numeric garbage instead of deleting the override", () => {
    for (const raw of ["x", Number.NaN, Number.POSITIVE_INFINITY]) {
      const directory = seededDirectory();

      const merged = saveSettings(directory, rawPatch(raw));
      assert.deepEqual(merged.windowLimitOverrides, { "chat-a": 4096 }, `raw=${raw}`);
    }
  });

  it("applies the same rules to modelWindowOverrides", () => {
    const directory = seededDirectory();

    assert.deepEqual(
      saveSettings(directory, { modelWindowOverrides: { "gemini-4-neon": 0.5 } })
        .modelWindowOverrides,
      { "gemini-4-neon": 600_000 },
    );
    assert.deepEqual(
      saveSettings(directory, { modelWindowOverrides: { "gemini-4-neon": 0 } })
        .modelWindowOverrides,
      {},
    );
  });
});

describe("loadSettings with a UTF-8 BOM", () => {
  it("parses a BOM-prefixed file without losing fields", () => {
    const directory = makeTempDir();
    writeFileSync(
      settingsPath(directory),
      `\uFEFF${JSON.stringify({ language: "ru", windowLimitOverrides: { "chat-a": 8192 } })}`,
      "utf8",
    );

    const settings = loadSettings(directory);
    assert.equal(settings.language, "ru");
    assert.deepEqual(settings.windowLimitOverrides, { "chat-a": 8192 });

    // The follow-up save must not replace the file with defaults.
    const after = saveSettings(directory, { eagerMcpServers: ["context7"] });
    assert.equal(after.language, "ru");
    assert.deepEqual(after.windowLimitOverrides, { "chat-a": 8192 });
    assert.deepEqual(loadSettings(directory).windowLimitOverrides, { "chat-a": 8192 });
  });

  it("still falls back to defaults for a BOM-prefixed malformed file", () => {
    const directory = makeTempDir();
    writeFileSync(settingsPath(directory), "\uFEFF{ not valid json", "utf8");
    assert.deepEqual(loadSettings(directory), DEFAULT_TALLY_SETTINGS);
  });
});

describe("per-field salvage and settings.json.bak", () => {
  const partiallyBroken = `{ "language": "de", "pinnedConversationId": "chat-1", "windowLimitOverrides": { "chat-a": 8192 }, "surfaces": { "auxPane": false, "inline": "bad" } }`;

  it("salvages valid fields and resets only the corrupt ones", () => {
    const directory = makeTempDir();
    writeFileSync(settingsPath(directory), partiallyBroken, "utf8");

    const settings = loadSettings(directory);
    assert.equal(settings.language, "en");
    assert.equal(settings.pinnedConversationId, "chat-1");
    assert.deepEqual(settings.windowLimitOverrides, { "chat-a": 8192 });
    assert.deepEqual(settings.surfaces, { auxPane: false, global: true, inline: false });
    assert.deepEqual(settings.eagerMcpServers, []);
    assert.deepEqual(settings.modelWindowOverrides, {});
    assert.deepEqual(settings.alerts, DEFAULT_ALERT_SETTINGS);
  });

  it("backs up the exact original text before saving salvaged settings", () => {
    const directory = makeTempDir();
    writeFileSync(settingsPath(directory), partiallyBroken, "utf8");

    saveSettings(directory, { eagerMcpServers: ["context7"] });

    // The backup is byte-for-byte the broken original.
    assert.equal(readFileSync(`${settingsPath(directory)}.bak`, "utf8"), partiallyBroken);

    const saved = loadSettings(directory);
    assert.equal(saved.language, "en");
    assert.equal(saved.pinnedConversationId, "chat-1");
    assert.deepEqual(saved.windowLimitOverrides, { "chat-a": 8192 });
    assert.deepEqual(saved.surfaces, { auxPane: false, global: true, inline: false });
    assert.deepEqual(saved.eagerMcpServers, ["context7"]);
  });

  it("backs up an unparsable file and still writes valid settings", () => {
    const directory = makeTempDir();
    writeFileSync(settingsPath(directory), "{ broken", "utf8");

    saveSettings(directory, {});

    assert.equal(readFileSync(`${settingsPath(directory)}.bak`, "utf8"), "{ broken");
    assert.deepEqual(loadSettings(directory), DEFAULT_TALLY_SETTINGS);
  });

  it("does not create a backup for a valid settings file", () => {
    const directory = makeTempDir();
    writeFileSync(settingsPath(directory), JSON.stringify({ language: "ru" }), "utf8");

    const saved = saveSettings(directory, {});

    assert.equal(saved.language, "ru");
    assert.equal(existsSync(`${settingsPath(directory)}.bak`), false);
  });
});

describe("validLimit ceiling", () => {
  it("storage rejects a 1e25 patch and accepts Number.MAX_SAFE_INTEGER", () => {
    const directory = makeTempDir();

    const merged = saveSettings(directory, {
      windowLimitOverrides: { huge: 1e25, max: Number.MAX_SAFE_INTEGER },
    });
    assert.deepEqual(merged.windowLimitOverrides, { max: Number.MAX_SAFE_INTEGER });
    assert.deepEqual(loadSettings(directory).windowLimitOverrides, {
      max: Number.MAX_SAFE_INTEGER,
    });
  });

  it("storage rejects a 1e25 value arriving from disk", () => {
    const directory = makeTempDir();
    writeFileSync(
      settingsPath(directory),
      JSON.stringify({ windowLimitOverrides: { huge: 1e25, ok: 2048 } }),
      "utf8",
    );

    assert.deepEqual(loadSettings(directory).windowLimitOverrides, { ok: 2048 });
  });

  it("models rejects a 1e25 conversation override and accepts MAX_SAFE_INTEGER", () => {
    const rejected = resolveModelWindow("gemini-4-neon", { conversationWindowOverride: 1e25 });
    assert.equal(rejected.source, "builtin");
    assert.equal(rejected.windowTokens, 1_048_576);

    const accepted = resolveModelWindow("gemini-4-neon", {
      conversationWindowOverride: Number.MAX_SAFE_INTEGER,
    });
    assert.equal(accepted.source, "conversation_override");
    assert.equal(accepted.windowTokens, Number.MAX_SAFE_INTEGER);
  });
});

describe("readPositiveInteger ceiling", () => {
  it("rejects exponent notation and digit runs beyond the safe range", () => {
    assert.equal(readPositiveInteger("1e25"), null);
    assert.equal(readPositiveInteger("9".repeat(300)), null);
  });

  it("accepts values up to Number.MAX_SAFE_INTEGER", () => {
    assert.equal(readPositiveInteger("2048"), 2048);
    assert.equal(readPositiveInteger("9007199254740991"), Number.MAX_SAFE_INTEGER);
  });
});

/* -------------------------------------------------------------------------- */
/* v0.6.0 — corpus index setting                                              */
/* -------------------------------------------------------------------------- */

describe("cacheIndex setting (v0.6.0)", () => {
  it("defaults to auto and persists off", () => {
    const directory = makeTempDir();
    assert.equal(loadSettings(directory).cacheIndex, "auto");
    assert.equal(DEFAULT_TALLY_SETTINGS.cacheIndex, "auto");

    const saved = saveSettings(directory, { cacheIndex: "off" });
    assert.equal(saved.cacheIndex, "off");
    assert.equal(loadSettings(directory).cacheIndex, "off");

    // An unrelated patch keeps the stored value.
    assert.equal(saveSettings(directory, { language: "ru" }).cacheIndex, "off");
  });

  it("salvages an invalid on-disk value back to auto", () => {
    const directory = makeTempDir();
    writeFileSync(
      settingsPath(directory),
      JSON.stringify({ cacheIndex: "sometimes", language: "ru" }),
      "utf8",
    );

    const loaded = loadSettings(directory);
    assert.equal(loaded.cacheIndex, "auto");
    // Only the bad field is reset, so the valid neighbour survives.
    assert.equal(loaded.language, "ru");
  });
});

/* -------------------------------------------------------------------------- */
/* v0.7.0 — efficiency goals                                                  */
/* -------------------------------------------------------------------------- */

describe("efficiencyGoals setting (v0.7.0)", () => {
  it("defaults to all-null goals", () => {
    const directory = makeTempDir();
    assert.deepEqual(loadSettings(directory).efficiencyGoals, {
      tokensPerStepMax: null,
      cacheShareMin: null,
      tpsCoverageMin: null,
    });
    assert.deepEqual(DEFAULT_TALLY_SETTINGS.efficiencyGoals, {
      tokensPerStepMax: null,
      cacheShareMin: null,
      tpsCoverageMin: null,
    });
  });

  it("treats an absent field as defaults without backing up the file", () => {
    const directory = makeTempDir();
    // This is the exact shape of a pre-v0.7.0 settings.json.
    writeFileSync(settingsPath(directory), JSON.stringify({ language: "ru" }), "utf8");

    const saved = saveSettings(directory, { eagerMcpServers: ["context7"] });
    assert.equal(saved.language, "ru");
    assert.deepEqual(saved.efficiencyGoals, {
      tokensPerStepMax: null,
      cacheShareMin: null,
      tpsCoverageMin: null,
    });
    // Absent goals are not corruption, so no `.bak` is written.
    assert.equal(existsSync(`${settingsPath(directory)}.bak`), false);
  });

  it("salvages an invalid on-disk value and keeps valid neighbours", () => {
    const directory = makeTempDir();
    writeFileSync(
      settingsPath(directory),
      JSON.stringify({
        language: "ru",
        efficiencyGoals: {
          tokensPerStepMax: "high",
          cacheShareMin: 5,
          tpsCoverageMin: -1,
        },
      }),
      "utf8",
    );

    const loaded = loadSettings(directory);
    assert.deepEqual(loaded.efficiencyGoals, {
      tokensPerStepMax: null,
      cacheShareMin: null,
      tpsCoverageMin: null,
    });
    assert.equal(loaded.language, "ru");
    // The corruption is real, so the original text is preserved before the save.
    saveSettings(directory, {});
    assert.equal(existsSync(`${settingsPath(directory)}.bak`), true);
  });

  it("salvages only the bad goal field", () => {
    const directory = makeTempDir();
    writeFileSync(
      settingsPath(directory),
      JSON.stringify({
        efficiencyGoals: {
          tokensPerStepMax: 50_000,
          cacheShareMin: 0.3,
          tpsCoverageMin: 2,
        },
      }),
      "utf8",
    );

    assert.deepEqual(loadSettings(directory).efficiencyGoals, {
      tokensPerStepMax: 50_000,
      cacheShareMin: 0.3,
      tpsCoverageMin: null,
    });
  });

  it("resets a non-object goals field to defaults", () => {
    const directory = makeTempDir();
    writeFileSync(
      settingsPath(directory),
      JSON.stringify({ efficiencyGoals: "none" }),
      "utf8",
    );

    assert.deepEqual(loadSettings(directory).efficiencyGoals, {
      tokensPerStepMax: null,
      cacheShareMin: null,
      tpsCoverageMin: null,
    });
  });

  it("rejects a fractional tokensPerStepMax from disk and from a patch", () => {
    const directory = makeTempDir();
    writeFileSync(
      settingsPath(directory),
      JSON.stringify({
        efficiencyGoals: { tokensPerStepMax: 1500.5, cacheShareMin: 0.5 },
      }),
      "utf8",
    );

    // The fraction is corruption, so only that field resets to null.
    assert.deepEqual(loadSettings(directory).efficiencyGoals, {
      tokensPerStepMax: null,
      cacheShareMin: 0.5,
      tpsCoverageMin: null,
    });

    // A valid whole value must survive a fractional patch.
    saveSettings(directory, { efficiencyGoals: { tokensPerStepMax: 5_000 } });
    const merged = saveSettings(directory, rawGoals({ tokensPerStepMax: 1500.5 }));
    assert.deepEqual(merged.efficiencyGoals, {
      tokensPerStepMax: 5_000,
      cacheShareMin: 0.5,
      tpsCoverageMin: null,
    });

    // `null` keeps meaning "goal unset".
    const cleared = saveSettings(directory, rawGoals({ tokensPerStepMax: null }));
    assert.equal(cleared.efficiencyGoals?.tokensPerStepMax, null);
  });
});
