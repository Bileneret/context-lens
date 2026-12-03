import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { formatLogEntry } from "../src/server/log.ts";
import { prepareMiniProfileDir } from "../src/server/storage.ts";

const temporaryDirectories: string[] = [];

function makeTempDir(prefix = "context-tally-mini-"): string {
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

describe("prepareMiniProfileDir", () => {
  it("creates First Run and anti-throttle Preferences inside plugin data", () => {
    const dataDir = makeTempDir();
    const first = prepareMiniProfileDir(dataDir, "Edge");
    assert.equal(first.ok, true);
    if (!first.ok) return;

    assert.equal(first.wrotePrefs, true);
    assert.equal(first.profileDir, path.join(dataDir, "mini-profile", "edge"));
    assert.equal(existsSync(path.join(first.profileDir, "First Run")), true);

    const prefsPath = path.join(first.profileDir, "Default", "Preferences");
    const prefs = JSON.parse(readFileSync(prefsPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(prefs.background_mode, { enabled: false });
    assert.deepEqual(prefs.sleeping_tabs, { enabled: false });
    assert.deepEqual(prefs.efficiency_mode, { enabled: 0 });
    assert.deepEqual(prefs.browser, { has_seen_welcome_page: true });
    assert.deepEqual(prefs.profile, { exit_type: "Normal", exited_cleanly: true });

    const second = prepareMiniProfileDir(dataDir, "edge");
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.wrotePrefs, false);
  });

  it("preserves unrelated keys and skips overwriting malformed Preferences", () => {
    const dataDir = makeTempDir();
    const defaultDir = path.join(dataDir, "mini-profile", "chrome", "Default");
    mkdirSync(defaultDir, { recursive: true });
    const prefsPath = path.join(defaultDir, "Preferences");
    writeFileSync(prefsPath, JSON.stringify({ custom: { keep: 42 } }), "utf8");

    const merged = prepareMiniProfileDir(dataDir, "chrome");
    assert.equal(merged.ok, true);
    if (!merged.ok) return;
    assert.equal(merged.wrotePrefs, true);
    const after = JSON.parse(readFileSync(prefsPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(after.custom, { keep: 42 });

    writeFileSync(prefsPath, "{not valid json", "utf8");
    const intact = prepareMiniProfileDir(dataDir, "chrome");
    assert.equal(intact.ok, true);
    if (!intact.ok) return;
    assert.equal(intact.wrotePrefs, false);
    assert.equal(readFileSync(prefsPath, "utf8"), "{not valid json");
  });

  it("rejects missing dataDir and unsafe browser names", () => {
    assert.deepEqual(prepareMiniProfileDir(null, "edge"), {
      ok: false,
      code: "no_data_dir",
    });
    const dataDir = makeTempDir();
    for (const bad of ["", "../evil", "edge/bad", "edge\\bad", "a b", ".."]) {
      const res = prepareMiniProfileDir(dataDir, bad);
      assert.equal(res.ok, false, `expected ${JSON.stringify(bad)} to be rejected`);
    }
  });

  it("refuses a junction pointing outside dataDir", () => {
    const root = makeTempDir();
    const dataDir = path.join(root, "data");
    const outside = path.join(root, "outside");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(outside, { recursive: true });
    try {
      symlinkSync(outside, path.join(dataDir, "mini-profile"), "junction");
    } catch {
      return;
    }

    const res = prepareMiniProfileDir(dataDir, "edge");
    assert.equal(res.ok, false);
    assert.equal(existsSync(path.join(outside, "edge")), false);
  });
});

describe("mini_window log event", () => {
  it("formats a structured v1 stderr line for mini_window", () => {
    const line = formatLogEntry("mini_window", { mode: "app", code: "opened" });
    assert.deepEqual(JSON.parse(line), {
      v: 1,
      event: "mini_window",
      code: "opened",
      mode: "app",
    });
  });
});
