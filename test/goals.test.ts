/**
 * Efficiency goals (v0.7.0, F-0.7.0.4): defaults, persistence, merge rules,
 * ranges and the revision/settings-copy foundation they rely on.
 *
 * Goals live only in `settings.json`. `storage.ts` owns validation, so these
 * tests drive it through the public `loadSettings` / `saveSettings` layer with
 * real files in temporary directories.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { computeRevision } from "../src/server/breakdown.ts";
import {
  copySettings,
  loadSettings,
  saveSettings,
  settingsPath,
} from "../src/server/storage.ts";
import {
  DEFAULT_EFFICIENCY_GOALS,
  DEFAULT_TALLY_SETTINGS,
  type EfficiencyGoals,
  type TallySettings,
  type TallySettingsPatch,
} from "../src/shared/types.ts";

const temporaryDirectories: string[] = [];

function makeTempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "context-tally-goals-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

const ALL_NULL: EfficiencyGoals = {
  tokensPerStepMax: null,
  cacheShareMin: null,
  tpsCoverageMin: null,
};

const SAMPLE: EfficiencyGoals = {
  tokensPerStepMax: 50_000,
  cacheShareMin: 0.3,
  tpsCoverageMin: 0.2,
};

/** Bypasses the typed patch the way a hostile client would. */
function rawGoals(value: unknown): TallySettingsPatch {
  return { efficiencyGoals: value } as unknown as TallySettingsPatch;
}

describe("efficiency goal defaults", () => {
  it("ships all-null defaults", () => {
    assert.deepEqual(DEFAULT_EFFICIENCY_GOALS, ALL_NULL);
    assert.deepEqual(DEFAULT_TALLY_SETTINGS.efficiencyGoals, ALL_NULL);
  });

  it("fills all-null goals when settings.json does not exist", () => {
    const directory = makeTempDir();
    assert.deepEqual(loadSettings(directory).efficiencyGoals, ALL_NULL);
    assert.deepEqual(settingsPath(directory).endsWith("settings.json"), true);
  });
});

describe("save/load round-trip", () => {
  it("persists every goal", () => {
    const directory = makeTempDir();

    const saved = saveSettings(directory, { efficiencyGoals: SAMPLE });
    assert.deepEqual(saved.efficiencyGoals, SAMPLE);
    assert.deepEqual(loadSettings(directory).efficiencyGoals, SAMPLE);
  });

  it("keeps goals when a later patch omits the field", () => {
    const directory = makeTempDir();
    saveSettings(directory, { efficiencyGoals: SAMPLE });

    const after = saveSettings(directory, { language: "ru" });

    assert.equal(after.language, "ru");
    assert.deepEqual(after.efficiencyGoals, SAMPLE);
    assert.deepEqual(loadSettings(directory).efficiencyGoals, SAMPLE);
  });

  it("merges a partial patch without touching omitted fields", () => {
    const directory = makeTempDir();
    saveSettings(directory, { efficiencyGoals: SAMPLE });

    const after = saveSettings(directory, {
      efficiencyGoals: { cacheShareMin: 0.5 },
    });

    assert.deepEqual(after.efficiencyGoals, {
      tokensPerStepMax: 50_000,
      cacheShareMin: 0.5,
      tpsCoverageMin: 0.2,
    });
  });

  it("validates without writing when dataDir is null", () => {
    const saved = saveSettings(null, { efficiencyGoals: SAMPLE });
    assert.deepEqual(saved.efficiencyGoals, SAMPLE);
  });
});

describe("null clears a goal", () => {
  it("resets a single field and keeps the rest", () => {
    const directory = makeTempDir();
    saveSettings(directory, { efficiencyGoals: SAMPLE });

    const after = saveSettings(directory, {
      efficiencyGoals: { tokensPerStepMax: null },
    });

    assert.deepEqual(after.efficiencyGoals, {
      tokensPerStepMax: null,
      cacheShareMin: 0.3,
      tpsCoverageMin: 0.2,
    });
  });

  it("resets every field back to the defaults", () => {
    const directory = makeTempDir();
    saveSettings(directory, { efficiencyGoals: SAMPLE });

    const after = saveSettings(directory, { efficiencyGoals: ALL_NULL });

    assert.deepEqual(after.efficiencyGoals, ALL_NULL);
    assert.deepEqual(loadSettings(directory).efficiencyGoals, ALL_NULL);
  });
});

describe("invalid values are ignored, not written", () => {
  it("ignores NaN, Infinity and strings in a patch", () => {
    const directory = makeTempDir();
    saveSettings(directory, { efficiencyGoals: SAMPLE });

    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, "0.5", true]) {
      const after = saveSettings(
        directory,
        rawGoals({ tokensPerStepMax: value, cacheShareMin: value, tpsCoverageMin: value }),
      );
      assert.deepEqual(after.efficiencyGoals, SAMPLE, `value=${String(value)}`);
    }
  });

  it("ignores out-of-range values in a patch", () => {
    const directory = makeTempDir();
    saveSettings(directory, { efficiencyGoals: SAMPLE });

    const after = saveSettings(
      directory,
      rawGoals({ tokensPerStepMax: 0, cacheShareMin: -0.1, tpsCoverageMin: 1.1 }),
    );

    assert.deepEqual(after.efficiencyGoals, SAMPLE);
  });

  it("ignores a fractional tokensPerStepMax but still accepts null", () => {
    const directory = makeTempDir();
    saveSettings(directory, { efficiencyGoals: SAMPLE });

    const after = saveSettings(directory, rawGoals({ tokensPerStepMax: 1500.5 }));
    assert.deepEqual(after.efficiencyGoals, SAMPLE);

    // A whole token count is required; the ratio goals stay fractional.
    const ratios = saveSettings(
      directory,
      rawGoals({ cacheShareMin: 0.45, tpsCoverageMin: 0.65 }),
    );
    assert.deepEqual(ratios.efficiencyGoals, {
      tokensPerStepMax: 50_000,
      cacheShareMin: 0.45,
      tpsCoverageMin: 0.65,
    });

    const cleared = saveSettings(directory, rawGoals({ tokensPerStepMax: null }));
    assert.deepEqual(cleared.efficiencyGoals, {
      tokensPerStepMax: null,
      cacheShareMin: 0.45,
      tpsCoverageMin: 0.65,
    });
  });

  it("ignores a non-object goals field", () => {
    const directory = makeTempDir();
    saveSettings(directory, { efficiencyGoals: SAMPLE });

    assert.deepEqual(saveSettings(directory, rawGoals("nope")).efficiencyGoals, SAMPLE);
    assert.deepEqual(saveSettings(directory, rawGoals(null)).efficiencyGoals, SAMPLE);
  });
});

describe("goal ranges", () => {
  it("accepts the inclusive boundaries", () => {
    const directory = makeTempDir();

    const saved = saveSettings(directory, {
      efficiencyGoals: {
        tokensPerStepMax: 10_000_000,
        cacheShareMin: 0,
        tpsCoverageMin: 1,
      },
    });

    assert.deepEqual(saved.efficiencyGoals, {
      tokensPerStepMax: 10_000_000,
      cacheShareMin: 0,
      tpsCoverageMin: 1,
    });

    const low = saveSettings(directory, {
      efficiencyGoals: { tokensPerStepMax: 1, cacheShareMin: 1, tpsCoverageMin: 0 },
    });
    assert.deepEqual(low.efficiencyGoals, {
      tokensPerStepMax: 1,
      cacheShareMin: 1,
      tpsCoverageMin: 0,
    });
  });

  it("rejects values just outside the boundaries", () => {
    const directory = makeTempDir();
    saveSettings(directory, { efficiencyGoals: SAMPLE });

    const after = saveSettings(directory, {
      efficiencyGoals: {
        tokensPerStepMax: 10_000_001,
        cacheShareMin: 1.0001,
        tpsCoverageMin: -0.0001,
      },
    });

    assert.deepEqual(after.efficiencyGoals, SAMPLE);
  });
});

describe("settings copy and revision foundation", () => {
  it("copySettings keeps cacheIndex and goals", () => {
    const settings: TallySettings = {
      ...loadSettings(null),
      cacheIndex: "off",
      efficiencyGoals: SAMPLE,
    };

    const copy = copySettings(settings);

    assert.deepEqual(copy, settings);
    assert.notEqual(copy.efficiencyGoals, settings.efficiencyGoals);
    assert.notEqual(copy.surfaces, settings.surfaces);
  });

  it("changes the revision when goals change", () => {
    const base: TallySettings = { ...loadSettings(null) };
    const withGoals: TallySettings = { ...base, efficiencyGoals: SAMPLE };

    const revisionOf = (settings: TallySettings): string =>
      computeRevision({
        conversationId: "chat-1",
        transcriptStat: null,
        dbStat: null,
        configFingerprint: "config-v1",
        settings,
      });

    assert.equal(revisionOf({ ...base }), revisionOf({ ...base, efficiencyGoals: ALL_NULL }));
    assert.notEqual(revisionOf(base), revisionOf(withGoals));
  });
});
