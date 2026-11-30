import assert from "node:assert/strict";
import { describe, it } from "node:test";
import path from "node:path";
import { tmpdir } from "node:os";
import {
  diagnosticEnvNames,
  formatLogEntry,
  type LogEvent,
} from "../src/server/log.ts";
import { classifyPath, isInsideRoot } from "../src/shared/pathsafe.ts";

describe("formatLogEntry", () => {
  it("emits one versioned JSON line with the accepted fields", () => {
    const line = formatLogEntry("db_read", {
      code: "db_read_failed",
      count: 3,
      durationMs: 12,
      root: "conversations",
      mode: "exact_db",
      envNames: ["CONTEXT_TALLY_X", "ANTIGRAVITY_Y"],
    });

    assert.ok(line.endsWith("\n"));
    assert.equal(line.trim().split("\n").length, 1);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    assert.equal(parsed.v, 1);
    assert.equal(parsed.event, "db_read");
    assert.equal(parsed.code, "db_read_failed");
    assert.equal(parsed.count, 3);
    assert.equal(parsed.durationMs, 12);
    assert.equal(parsed.root, "conversations");
    assert.equal(parsed.mode, "exact_db");
    assert.deepEqual(parsed.envNames, ["ANTIGRAVITY_Y", "CONTEXT_TALLY_X"]);
  });

  it("drops invalid fields instead of throwing", () => {
    const line = formatLogEntry("snapshot_built" as LogEvent, {
      code: "/home/user/secret/path",
      count: -4,
      durationMs: Number.NaN,
      root: "brain",
      mode: "has spaces",
      envNames: ["not a name", "OK_NAME"],
    });
    const parsed = JSON.parse(line) as Record<string, unknown>;

    assert.equal(parsed.code, undefined);
    assert.equal(parsed.count, undefined);
    assert.equal(parsed.durationMs, undefined);
    assert.equal(parsed.mode, undefined);
    assert.deepEqual(parsed.envNames, ["OK_NAME"]);
  });

  it("never accepts a free-form path or value field", () => {
    const line = formatLogEntry("db_read", {
      code: "C:\\Users\\someone\\sk-ABCDEFGH12345678",
    });
    assert.equal(line.includes("sk-ABCDEFGH"), false);
    assert.equal(line.includes("C:\\Users"), false);
  });

  it("keeps environment names deduplicated, sorted and capped", () => {
    const line = formatLogEntry("startup", {
      envNames: ["B_NAME", "A_NAME", "B_NAME", ...Array.from({ length: 60 }, (_, i) => `X_${i}`)],
    });
    const parsed = JSON.parse(line) as { envNames: string[] };
    assert.equal(parsed.envNames.length, 50);
    assert.deepEqual(parsed.envNames, [...parsed.envNames].sort());
  });
});

describe("diagnosticEnvNames", () => {
  it("reports only names of set diagnostic variables", () => {
    const names = diagnosticEnvNames({
      ANTIGRAVITY_CONVERSATION_ID: "abc",
      CONTEXT_TALLY_EMPTY: "",
      PLUGIN_DATA: "D:/x",
      UNRELATED_SECRET: "value",
    });
    assert.deepEqual(names, ["ANTIGRAVITY_CONVERSATION_ID", "PLUGIN_DATA"]);
  });
});

describe("classifyPath", () => {
  const roots = {
    gemini: path.join(tmpdir(), "gemini-root"),
    brain: path.join(tmpdir(), "gemini-root", "antigravity", "brain"),
    conversations: path.join(tmpdir(), "gemini-root", "antigravity", "conversations"),
    config: path.join(tmpdir(), "gemini-root", "config"),
    plugin_data: path.join(tmpdir(), "plugin-data"),
  };

  it("labels known roots and prefers the most specific one", () => {
    assert.equal(
      classifyPath(path.join(roots.brain, "chat-1", "transcript.jsonl"), roots),
      "brain",
    );
    assert.equal(classifyPath(path.join(roots.config, "mcp_config.json"), roots), "config");
    assert.equal(classifyPath(roots.gemini, roots), "gemini");
  });

  it("treats escapes, UNC and relative paths as external", () => {
    assert.equal(
      classifyPath(path.join(roots.brain, "..", "..", "..", "etc", "passwd"), roots),
      "external",
    );
    assert.equal(classifyPath("\\\\server\\share\\file", roots), "external");
    assert.equal(classifyPath("//server/share/file", roots), "external");
    assert.equal(classifyPath("relative/file.json", roots), "external");
    assert.equal(classifyPath("", roots), "external");
    assert.equal(classifyPath(null, roots), "external");
  });

  it("is not fooled by a sibling directory with a shared prefix", () => {
    // `<brain>-evil` lives next to `brain/` but still inside the Gemini root,
    // so it must not be reported as `brain` (the specific root).
    assert.equal(
      classifyPath(`${roots.brain}-evil/transcript.jsonl`, roots),
      "gemini",
    );
    assert.equal(
      classifyPath(`${roots.plugin_data}-evil/file.json`, roots),
      "external",
    );
  });

  it("checks containment without exposing the root", () => {
    assert.equal(isInsideRoot(path.join(roots.brain, "x"), roots.brain), true);
    assert.equal(isInsideRoot(roots.brain, roots.brain), true);
    assert.equal(isInsideRoot(path.dirname(roots.brain), roots.brain), false);
  });
});
