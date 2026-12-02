/**
 * Unit tests for the v0.7.0 group handoff bundle (`src/server/handoff-bundle.ts`)
 * and the `${PLUGIN_DATA}/handoff/` writer (`src/server/storage.ts`).
 *
 * Every fixture lives in its own `mkdtempSync` directory that is removed in
 * `afterEach`, so the real `~/.gemini` and `${PLUGIN_DATA}` are never touched.
 */

import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  buildHandoffBundle,
  cutAtLineBoundary,
  cutTextAtBoundary,
  readTranscriptMarkdown,
  type BuildHandoffBundleInput,
  type HandoffBundleOutcome,
} from "../src/server/handoff-bundle.ts";
import {
  HANDOFF_ENVELOPE_BYTES,
  INLINE_HANDOFF_BYTES,
  MAX_HANDOFF_BYTES,
} from "../src/server/handoff.ts";
import { resolveGeminiPaths, transcriptPath, type GeminiPaths } from "../src/server/paths.ts";
import { isInsideRoot, isInsideRootReal } from "../src/shared/pathsafe.ts";
import {
  HANDOFF_KEEP_FILES,
  handoffBundleDir,
  handoffBundlePath,
  isSafeBundleId,
  writeHandoffBundle,
} from "../src/server/storage.ts";
import { subagentManifestPath } from "../src/server/subagents.ts";
import type { SummaryRow } from "../src/server/summaries.ts";
import type { ConversationEntry } from "../src/server/discovery.ts";
import { estimateTokensFromChars } from "../src/server/tokens.ts";

const TEMP_DIRS: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "context-tally-handoff-bundle-"));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

type RecordShape = Record<string, unknown>;

function userInput(content: string): RecordShape {
  return { step_index: 0, type: "USER_INPUT", content };
}

function planner(content: string): RecordShape {
  return { step_index: 1, type: "PLANNER_RESPONSE", content };
}

function writeTranscript(
  root: GeminiPaths,
  id: string,
  records: readonly RecordShape[],
): string {
  const file = transcriptPath(root, id);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
  return file;
}

function conversation(root: GeminiPaths, id: string, title = "Root conversation"): ConversationEntry {
  return {
    id,
    title,
    lastUserViewMs: null,
    transcriptMtimeMs: 0,
    updatedAt: "2026-01-01T00:00:00.000Z",
    transcriptPath: transcriptPath(root, id),
    annotationPath: null,
    hasAnnotation: false,
    isSubagent: false,
  };
}

function summary(
  id: string,
  parentId: string | null,
  title: string,
  killed = false,
): SummaryRow {
  return {
    id,
    title,
    stepCount: 1,
    lastModifiedMs: null,
    parentId,
    nestingDepth: parentId === null ? 0 : 1,
    killed,
  };
}

function writeManifest(root: GeminiPaths, parentId: string, childId: string, body = "{}"): void {
  const file = subagentManifestPath(root, parentId, childId);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body, "utf8");
}

function build(
  root: GeminiPaths,
  overrides: Partial<BuildHandoffBundleInput> = {},
): HandoffBundleOutcome {
  return buildHandoffBundle({
    conversation: conversation(root, "root"),
    analysis: { model: null },
    db: null,
    summaries: [],
    paths: root,
    dataDir: null,
    generatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  });
}

function payloadOf(outcome: HandoffBundleOutcome) {
  assert.equal(outcome.ok, true, "bundle failed unexpectedly");
  if (!outcome.ok) throw new Error("unreachable");
  return outcome.payload;
}

/** Standard fixture: root + two children with summaries and transcripts. */
function makeGroupFixture(): { root: GeminiPaths; dataDir: string; summaries: SummaryRow[] } {
  const dataDir = makeTempDir();
  const root = resolveGeminiPaths(dataDir);
  for (const id of ["root", "child-1", "child-2"]) {
    writeTranscript(root, id, [userInput(`hello from ${id}`), planner(`reply from ${id}`)]);
  }
  return {
    root,
    dataDir,
    summaries: [
      summary("root", null, "Root title"),
      summary("child-1", "root", "Child one"),
      summary("child-2", "root", "Child two", true),
    ],
  };
}

describe("buildHandoffBundle", () => {
  it("includes the root and its two direct children from summaries", () => {
    const { root, dataDir, summaries } = makeGroupFixture();

    const payload = payloadOf(
      build(root, {
        dataDir,
        summaries,
        db: { model: "gemini-from-db" },
        analysis: { model: "gemini-from-transcript" },
      }),
    );

    assert.equal(payload.kind, "handoff_bundle");
    assert.equal(payload.scope, "group");
    assert.equal(payload.groupSource, "summaries");
    assert.equal(payload.childrenTotal, 2);
    assert.equal(payload.members.length, 3);
    assert.deepEqual(
      payload.members.map((member) => [member.conversationId, member.role]),
      [
        ["root", "root"],
        ["child-1", "child"],
        ["child-2", "child"],
      ],
    );
    assert.equal(payload.members[0].model, "gemini-from-db");
    assert.equal(payload.members[1].model, null);
    assert.equal(payload.members[0].title, "Root title");
    assert.equal(payload.members[0].titleSource, "summaries");
    assert.equal(payload.members[2].killed, true);
    assert.equal(payload.members[0].summarySource, "transcript");
    assert.equal(payload.members[0].transcriptIncluded, true);
    assert.ok(payload.markdown?.includes("hello from child-1"));
    // The inline bundle carries member text only through `markdown`; repeating
    // it in `members[i].markdown` would double the serialized payload.
    assert.equal(payload.members.every((member) => member.markdown === null), true);
    assert.equal(payload.inline, true);
    assert.equal(payload.storedPath, null);
  });

  it("falls back to manifests on Node 20 and records titleSource", () => {
    const dataDir = makeTempDir();
    const root = resolveGeminiPaths(dataDir);
    writeTranscript(root, "root", [userInput("root text")]);
    writeTranscript(root, "child-1", [userInput("manifest child text")]);
    writeTranscript(root, "child-2", [userInput("second child text")]);
    writeManifest(root, "root", "child-1", JSON.stringify({ title: "Manifest title" }));
    writeManifest(root, "root", "child-2", "{}");

    const payload = payloadOf(
      build(root, { conversation: conversation(root, "root", "Root from discovery") }),
    );

    assert.equal(payload.groupSource, "manifests");
    assert.equal(payload.childrenTotal, 2);
    assert.deepEqual(
      payload.members.map((member) => member.conversationId),
      ["root", "child-1", "child-2"],
    );
    assert.equal(payload.members[0].title, "Root from discovery");
    assert.equal(payload.members[0].titleSource, "none");
    assert.equal(payload.members[1].title, "Manifest title");
    assert.equal(payload.members[1].titleSource, "manifest");
    assert.equal(payload.members[2].titleSource, "none");
  });

  it("does not fall back to stale manifests when summaries are empty", () => {
    const dataDir = makeTempDir();
    const root = resolveGeminiPaths(dataDir);
    writeTranscript(root, "root", [userInput("root text")]);
    writeTranscript(root, "stale-child", [userInput("stale child text")]);
    writeManifest(root, "root", "stale-child");

    const payload = payloadOf(
      build(root, { dataDir, summaries: [], summariesStatus: "empty" }),
    );

    assert.equal(payload.groupSource, "none");
    assert.equal(payload.childrenTotal, 0);
    assert.deepEqual(
      payload.members.map((member) => member.conversationId),
      ["root"],
    );
  });

  it("returns exactly one member for a valid memberId", () => {
    const { root, dataDir, summaries } = makeGroupFixture();

    const payload = payloadOf(build(root, { dataDir, summaries, memberId: "child-2" }));

    assert.equal(payload.members.length, 1);
    assert.equal(payload.members[0].conversationId, "child-2");
    assert.equal(payload.members[0].role, "child");
    assert.equal(payload.members[0].killed, true);
  });

  it("rejects unsafe and foreign memberIds without returning data", () => {
    const { root, dataDir, summaries } = makeGroupFixture();

    assert.deepEqual(build(root, { dataDir, summaries, memberId: "../escape" }), {
      ok: false,
      reason: "member_not_allowed",
    });
    assert.deepEqual(build(root, { dataDir, summaries, memberId: "some-other-chat" }), {
      ok: false,
      reason: "member_not_allowed",
    });
  });

  it("redacts secrets in member summaries and transcripts", () => {
    const dataDir = makeTempDir();
    const root = resolveGeminiPaths(dataDir);
    writeTranscript(root, "root", [
      userInput("leak sk-ROOTSECRET12345678 please"),
      userInput("line wrap sk-ABCDEFGHIJKLMNOP\nQRSTUVWXYZ123456 end"),
      planner("assistant ghp_ASSISTANT1234567890"),
    ]);
    writeTranscript(root, "child-1", [userInput("child AIzaCHILDSECRET123456")]);

    const payload = payloadOf(
      build(root, {
        dataDir,
        summaries: [
          summary("root", null, "Root sk-TITLESECRET123456"),
          summary("child-1", "root", "Child"),
        ],
      }),
    );

    assert.ok(payload.redactionCount >= 4);
    const serialized = JSON.stringify(payload);
    for (const secret of [
      "sk-ROOTSECRET",
      "QRSTUVWXYZ123456",
      "ghp_ASSISTANT",
      "AIzaCHILDSECRET",
      "sk-TITLESECRET",
    ]) {
      assert.equal(serialized.includes(secret), false, `leaked: ${secret}`);
    }
    assert.ok(serialized.includes("[redacted]"));
  });

  it("counts a redaction that only appears in a title", () => {
    const { root, dataDir } = makeGroupFixture();

    const payload = payloadOf(
      build(root, {
        dataDir,
        summaries: [
          summary("root", null, "Root sk-TITLESECRET123456"),
          summary("child-1", "root", "Child"),
        ],
      }),
    );

    // The title is sanitized before it reaches the payload, so the badge count
    // must come from the original title, not the `[redacted]` one.
    assert.ok(payload.redactionCount >= 1, `redactionCount=${payload.redactionCount}`);
    assert.equal(payload.members[0].title.includes("sk-TITLESECRET"), false);
    assert.ok(payload.members[0].title.includes("[redacted]"));
    assert.equal(JSON.stringify(payload).includes("sk-TITLESECRET"), false);
  });

  it("keeps member text once inline and twice in a stored bundle", () => {
    const marker = `UNIQUEMEMBERMARKER${"z".repeat(600)}`;

    // Inline: a small group. The 600-char marker exceeds the summary quote cap,
    // so only the transcript block carries it.
    const inlineDir = makeTempDir();
    const inlineRoot = resolveGeminiPaths(inlineDir);
    writeTranscript(inlineRoot, "root", [userInput(`root ${marker}`)]);
    const inline = payloadOf(build(inlineRoot, {}));
    assert.equal(inline.inline, true);
    assert.equal(inline.members[0].markdown, null);
    assert.equal(JSON.stringify(inline).split(marker).length - 1, 1);

    // Stored: force the overflow path. The file keeps the full member text in
    // both the bundle `markdown` and `members[i].markdown`.
    const diskDir = makeTempDir();
    const diskRoot = resolveGeminiPaths(diskDir);
    const summaries = [summary("root", null, "Root")];
    writeTranscript(diskRoot, "root", [userInput(`root ${marker}`)]);
    for (let index = 0; index < 25; index += 1) {
      const id = `child-${index}`;
      writeTranscript(diskRoot, id, [userInput(`child ${index} ${"c".repeat(48_000)}`)]);
      summaries.push(summary(id, "root", `Child ${index}`));
    }
    const stored = payloadOf(build(diskRoot, { dataDir: diskDir, summaries }));
    assert.equal(stored.inline, false);
    const raw = readFileSync(stored.storedPath as string, "utf8");
    assert.equal(raw.split(marker).length - 1, 2);
  });

  it("strips host prompt wrappers from transcript markdown", () => {
    const dataDir = makeTempDir();
    const root = resolveGeminiPaths(dataDir);
    writeTranscript(root, "root", [
      userInput(
        "<USER_REQUEST>please help</USER_REQUEST> " +
          "<ADDITIONAL_METADATA>secret meta</ADDITIONAL_METADATA> " +
          "<USER_SETTINGS_CHANGE>settings</USER_SETTINGS_CHANGE>",
      ),
    ]);

    const payload = payloadOf(build(root, {}));
    const markdown = payload.markdown ?? "";
    assert.ok(markdown.includes("please help"));
    for (const tag of ["USER_REQUEST", "ADDITIONAL_METADATA", "USER_SETTINGS_CHANGE"]) {
      assert.equal(markdown.includes(tag), false, `leaked ${tag}`);
    }
  });

  it("flags truncation when the transcript tail was trimmed", () => {
    const dataDir = makeTempDir();
    const root = resolveGeminiPaths(dataDir);
    const file = transcriptPath(root, "root");
    mkdirSync(path.dirname(file), { recursive: true });
    // Five ~1 MiB non-user records push the file past the 4 MiB read cap; the
    // last short USER_INPUT record is all that reaches the formatted Markdown.
    const filler = JSON.stringify({
      step_index: 0,
      type: "TOOL_RESULT",
      content: "x".repeat(1_000_000),
    });
    writeFileSync(
      file,
      `${[...new Array(5).fill(filler), JSON.stringify(userInput("final tail message"))].join("\n")}\n`,
      "utf8",
    );
    assert.ok(statSync(file).size > 4 * 1024 * 1024);

    const result = readTranscriptMarkdown(file, 1_000);
    assert.ok(result.markdown.includes("final tail message"));
    assert.equal(result.truncated, true);
  });

  it("uses a manifest title when the summaries row has an empty title", () => {
    const dataDir = makeTempDir();
    const root = resolveGeminiPaths(dataDir);
    writeTranscript(root, "root", [userInput("root text")]);
    writeTranscript(root, "child-1", [userInput("child text")]);
    writeManifest(root, "root", "child-1", JSON.stringify({ title: "Manifest fills the gap" }));

    const payload = payloadOf(
      build(root, {
        dataDir,
        summaries: [summary("root", null, "Root"), summary("child-1", "root", "")],
      }),
    );

    assert.equal(payload.groupSource, "summaries");
    assert.equal(payload.members[1].title, "Manifest fills the gap");
    assert.equal(payload.members[1].titleSource, "manifest");
  });

  it("estimates tokens from the markdown it actually returns", () => {
    const { root, dataDir, summaries } = makeGroupFixture();
    const inline = payloadOf(build(root, { dataDir, summaries }));
    assert.equal(typeof inline.markdown, "string");
    assert.equal(
      inline.estimatedTokens,
      estimateTokensFromChars((inline.markdown as string).length),
    );
    // The inline branch keeps the whole Markdown, so tokens scale with the
    // bundle text rather than with a fixed member count.
    assert.ok(inline.estimatedTokens > 0);

    // Fallback: `markdown` is the trimmed extract, so `estimatedTokens` must
    // describe that trimmed text, not the full bundle it was cut from.
    const fallbackDir = makeTempDir();
    const fallbackRoot = resolveGeminiPaths(fallbackDir);
    const fallbackSummaries = [summary("root", null, "Root")];
    writeTranscript(fallbackRoot, "root", [userInput(`root ${"r".repeat(48_000)}`)]);
    for (let index = 0; index < 25; index += 1) {
      const id = `child-${index}`;
      writeTranscript(fallbackRoot, id, [userInput(`child ${index} ${"c".repeat(48_000)}`)]);
      fallbackSummaries.push(summary(id, "root", `Child ${index}`));
    }
    const fallback = payloadOf(
      build(fallbackRoot, { dataDir: null, summaries: fallbackSummaries }),
    );
    assert.equal(fallback.inline, true);
    assert.equal(typeof fallback.markdown, "string");
    assert.equal(
      fallback.estimatedTokens,
      estimateTokensFromChars((fallback.markdown as string).length),
    );

    const stored = payloadOf(
      build(fallbackRoot, { dataDir: fallbackDir, summaries: fallbackSummaries }),
    );
    assert.equal(stored.inline, false);
    assert.equal(stored.markdown, null);
    // No Markdown is returned with a stored bundle, so no tokens are claimed.
    assert.equal(stored.estimatedTokens, 0);
    const disk = JSON.parse(readFileSync(stored.storedPath as string, "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(typeof disk.markdown, "string");
    assert.equal(
      disk.estimatedTokens,
      estimateTokensFromChars((disk.markdown as string).length),
    );
  });

  it("stores a bundle for a 200-character conversation id", () => {
    const dataDir = makeTempDir();
    const root = resolveGeminiPaths(dataDir);
    const longId = "a".repeat(200);
    const summaries = [summary(longId, null, "Long root")];
    writeTranscript(root, longId, [userInput(`root ${"r".repeat(48_000)}`)]);
    for (let index = 0; index < 25; index += 1) {
      const id = `child-${index}`;
      writeTranscript(root, id, [userInput(`child ${index} ${"c".repeat(48_000)}`)]);
      summaries.push(summary(id, longId, `Child ${index}`));
    }

    const payload = payloadOf(
      build(root, { conversation: conversation(root, longId), dataDir, summaries }),
    );

    assert.equal(payload.conversationId, longId);
    assert.equal(payload.inline, false);
    assert.ok(payload.storedPath !== null, "a valid 200-char chat must still store");
    assert.equal(isSafeBundleId(payload.bundleId), true);
    // The prefix is shortened so the temp file name stays below MAX_PATH.
    assert.ok(payload.bundleId.length < 150, payload.bundleId);
    assert.equal(existsSync(payload.storedPath as string), true);
  });

  it("caps members at the root plus 25 children but reports childrenTotal 30", () => {
    const dataDir = makeTempDir();
    const root = resolveGeminiPaths(dataDir);
    writeTranscript(root, "root", [userInput("root")]);
    const summaries = [summary("root", null, "Root")];
    for (let index = 0; index < 30; index += 1) {
      const id = `child-${index}`;
      writeTranscript(root, id, [userInput(`child ${index}`)]);
      summaries.push(summary(id, "root", `Child ${index}`));
    }

    const payload = payloadOf(build(root, { dataDir, summaries }));

    assert.equal(payload.members.length, 26);
    assert.equal(payload.childrenTotal, 30);
    assert.equal(payload.groupSource, "summaries");
  });

  it("ignores self-parent and unsafe ids in summaries", () => {
    const { root, dataDir } = makeGroupFixture();

    const payload = payloadOf(
      build(root, {
        dataDir,
        summaries: [
          summary("root", null, "Root"),
          summary("root", "root", "Self parent"),
          summary("bad id", "root", "Unsafe"),
          summary("child-1", "root", "Child one"),
        ],
      }),
    );

    assert.deepEqual(
      payload.members.map((member) => member.conversationId),
      ["root", "child-1"],
    );
    assert.equal(payload.childrenTotal, 1);
  });

  it("structural mode forces includeTranscript off", () => {
    const { root, dataDir, summaries } = makeGroupFixture();

    const payload = payloadOf(
      build(root, { dataDir, summaries, mode: "structural", includeTranscript: true }),
    );

    for (const member of payload.members) {
      assert.equal(member.transcriptIncluded, false);
      assert.equal(member.sections.some((section) => section.id === "transcript"), false);
      // Inline payloads keep member text only in the bundle Markdown.
      assert.equal(member.markdown, null);
      assert.equal(member.sections.some((section) => section.id === "summary"), true);
    }
    assert.equal(payload.mode, "structural");
    assert.equal(payload.markdown?.includes("hello from"), false);
  });

  it("keeps the final serialized payload just under the inline ceiling (1_040_384 B)", () => {
    const dataDir = makeTempDir();
    const root = resolveGeminiPaths(dataDir);
    const childCount = 25;
    const summaries = [summary("root", null, "Root")];
    writeTranscript(root, "root", [userInput("root")]);
    for (let index = 0; index < childCount; index += 1) {
      summaries.push(summary(`child-${index}`, "root", `Child ${index}`));
    }

    const sizes = new Array<number>(childCount).fill(2_000);
    const writeAll = (): void => {
      for (let index = 0; index < childCount; index += 1) {
        writeTranscript(root, `child-${index}`, [userInput("a".repeat(sizes[index]))]);
      }
    };

    writeAll();
    let payload = payloadOf(build(root, { dataDir, summaries }));
    assert.equal(payload.inline, true);

    // Inline responses keep member text only in the bundle Markdown, so each
    // added character grows the serialized payload roughly once.
    const room = Math.max(0, INLINE_HANDOFF_BYTES - payload.totalBytes - 64);
    const perChild = Math.floor(room / childCount);
    for (let index = 0; index < childCount; index += 1) sizes[index] += perChild;
    for (let index = 0; index < room % childCount; index += 1) sizes[index] += 1;
    writeAll();
    payload = payloadOf(build(root, { dataDir, summaries }));

    assert.equal(payload.inline, true);
    assert.equal(payload.storedPath, null);
    assert.equal(payload.members.every((member) => member.markdown === null), true);
    assert.ok(payload.totalBytes > 1_030_000, `too small: ${payload.totalBytes}`);
    assert.ok(
      payload.totalBytes <= INLINE_HANDOFF_BYTES,
      `inline ceiling exceeded: ${payload.totalBytes}`,
    );
    assert.ok(payload.totalBytes + HANDOFF_ENVELOPE_BYTES <= MAX_HANDOFF_BYTES);
    assert.equal(payload.totalBytes, Buffer.byteLength(JSON.stringify(payload), "utf8"));

    // A little more text crosses the ceiling and must be stored.
    sizes[0] += 256;
    writeAll();
    const stored = payloadOf(build(root, { dataDir, summaries }));
    assert.equal(stored.inline, false);
    assert.equal(stored.markdown, null);
    assert.ok(stored.storedPath !== null);
  });

  it("stores an oversized bundle and keeps the response small", () => {
    const dataDir = makeTempDir();
    const root = resolveGeminiPaths(dataDir);
    const summaries = [summary("root", null, "Root")];
    writeTranscript(root, "root", [userInput(`root ${"r".repeat(40_000)}`)]);
    for (let index = 0; index < 25; index += 1) {
      const id = `child-${index}`;
      writeTranscript(root, id, [userInput(`child ${index} ${"c".repeat(48_000)}`)]);
      summaries.push(summary(id, "root", `Child ${index}`));
    }

    const payload = payloadOf(build(root, { dataDir, summaries }));

    assert.equal(payload.inline, false);
    assert.equal(payload.markdown, null);
    assert.ok(payload.storedPath !== null);
    assert.ok(isInsideRoot(payload.storedPath, path.join(dataDir, "handoff")));
    assert.equal(payload.members.every((member) => member.markdown === null), true);
    assert.ok(payload.totalBytes < 64 * 1024, `response too large: ${payload.totalBytes}`);

    const raw = readFileSync(payload.storedPath as string, "utf8");
    const disk = JSON.parse(raw) as Record<string, unknown>;
    assert.equal("storedPath" in disk, false);
    assert.equal(disk.kind, "handoff_bundle");
    assert.ok(Array.isArray(disk.members));
    // `totalBytes` describes the file that was actually written, not the
    // pre-deletion record that still had a `storedPath` key.
    assert.equal(disk.totalBytes, Buffer.byteLength(raw, "utf8"));
  });

  it("writes only redacted JSON to disk", () => {
    const dataDir = makeTempDir();
    const root = resolveGeminiPaths(dataDir);
    const summaries = [summary("root", null, "Root")];
    writeTranscript(root, "root", [
      userInput(`secret sk-DISKSECRET12345678 ${"x".repeat(48_000)}`),
    ]);
    for (let index = 0; index < 25; index += 1) {
      const id = `child-${index}`;
      writeTranscript(root, id, [userInput(`child ${index} ${"c".repeat(48_000)}`)]);
      summaries.push(summary(id, "root", `Child ${index}`));
    }

    const payload = payloadOf(build(root, { dataDir, summaries }));
    assert.equal(payload.inline, false);

    const raw = readFileSync(payload.storedPath as string, "utf8");
    assert.equal(raw.includes("sk-DISKSECRET"), false);
    assert.ok(raw.includes("[redacted]"));
  });

  it("falls back to a trimmed inline bundle when dataDir is null", () => {
    const dataDir = makeTempDir();
    const root = resolveGeminiPaths(dataDir);
    const summaries = [summary("root", null, "Root")];
    writeTranscript(root, "root", [userInput(`root ${"r".repeat(48_000)}`)]);
    for (let index = 0; index < 25; index += 1) {
      const id = `child-${index}`;
      writeTranscript(root, id, [userInput(`child ${index} ${"c".repeat(48_000)}`)]);
      summaries.push(summary(id, "root", `Child ${index}`));
    }

    const payload = payloadOf(build(root, { dataDir: null, summaries }));

    assert.equal(payload.inline, true);
    assert.equal(payload.storedPath, null);
    assert.equal(payload.truncated, true);
    assert.equal(typeof payload.markdown, "string");
    assert.ok(payload.totalBytes <= INLINE_HANDOFF_BYTES);
    assert.ok(payload.totalBytes + HANDOFF_ENVELOPE_BYTES <= MAX_HANDOFF_BYTES);
    assert.equal(payload.totalBytes, Buffer.byteLength(JSON.stringify(payload), "utf8"));
  });

  it("falls back to a trimmed inline bundle when the store fails", () => {
    const dataDir = makeTempDir();
    const root = resolveGeminiPaths(dataDir);
    // A regular file where the `handoff/` directory should be makes mkdir fail.
    writeFileSync(path.join(dataDir, "handoff"), "not a directory", "utf8");
    const summaries = [summary("root", null, "Root")];
    writeTranscript(root, "root", [userInput(`root ${"r".repeat(48_000)}`)]);
    for (let index = 0; index < 25; index += 1) {
      const id = `child-${index}`;
      writeTranscript(root, id, [userInput(`child ${index} ${"c".repeat(48_000)}`)]);
      summaries.push(summary(id, "root", `Child ${index}`));
    }

    const payload = payloadOf(build(root, { dataDir, summaries }));

    assert.equal(payload.inline, true);
    assert.equal(payload.storedPath, null);
    assert.equal(payload.truncated, true);
    assert.ok(payload.totalBytes <= INLINE_HANDOFF_BYTES);
  });

  it("produces an empty but valid bundle without an active conversation", () => {
    const dataDir = makeTempDir();
    const root = resolveGeminiPaths(dataDir);

    const payload = payloadOf(build(root, { conversation: null }));

    assert.equal(payload.conversationId, null);
    assert.equal(payload.members.length, 0);
    assert.equal(payload.childrenTotal, 0);
    assert.equal(payload.groupSource, "none");
    assert.equal(payload.inline, true);
    assert.equal(payload.storedPath, null);
  });
});

describe("bounded cuts", () => {
  /** UTF-8 round-trip fails when a lone surrogate was left at the cut. */
  function assertNoBrokenText(value: string): void {
    assert.equal(Buffer.from(value, "utf8").toString("utf8"), value);
  }

  it("keeps Cyrillic text whole at a character cut", () => {
    const text = "Привет, мир! Проверка границы.";
    const cut = cutTextAtBoundary(text, 12);
    assert.equal(cut, text.slice(0, 12));
    assert.ok(cut.length <= 12);
    assertNoBrokenText(cut);
  });

  it("never splits the [redacted] marker", () => {
    const text = "prefix [redacted] suffix";
    // A cut inside the marker backs up to the character before it.
    const inside = cutTextAtBoundary(text, 12);
    assert.equal(inside, "prefix ");
    assert.equal(inside.includes("["), false);
    // A cut right after the marker keeps the whole marker.
    assert.equal(cutTextAtBoundary(text, 17), "prefix [redacted]");
  });

  it("never splits a surrogate pair", () => {
    assert.equal(cutTextAtBoundary("a😀b", 2), "a");
    const emoji = cutTextAtBoundary("😀😀😀", 3);
    assert.equal(emoji, "😀");
    assertNoBrokenText(emoji);
  });

  it("applies the same rules on a line-boundary cut", () => {
    const line = cutAtLineBoundary("😀".repeat(10), 5);
    assert.equal(line.truncated, true);
    assert.equal(line.text, "😀😀");
    assertNoBrokenText(line.text);
  });
});

describe("writeHandoffBundle", () => {
  it("writes atomically inside handoff/ and rotates to the newest five", () => {
    const dataDir = makeTempDir();
    const base = Date.now() - 100_000;

    for (let index = 0; index < 6; index += 1) {
      const id = `bundle-${index}`;
      const stored = writeHandoffBundle(dataDir, id, JSON.stringify({ id }));
      assert.ok(stored !== null);
      assert.equal(stored, handoffBundlePath(dataDir, id));
      const when = new Date(base + index * 1_000);
      utimesSync(stored as string, when, when);
    }

    const files = readdirSync(handoffBundleDir(dataDir)).filter((name) => name.endsWith(".json"));
    assert.equal(files.length, HANDOFF_KEEP_FILES);
    assert.equal(files.includes("bundle-0.json"), false);
    assert.equal(files.includes("bundle-5.json"), true);
  });

  it("never rotates away the bundle it just returned", () => {
    const dataDir = makeTempDir();
    const directory = handoffBundleDir(dataDir);
    mkdirSync(directory, { recursive: true });
    // Five files with a future mtime sort ahead of the fresh write. Rotation
    // must still keep the target it just renamed into place.
    const future = new Date(Date.now() + 86_400_000);
    for (let index = 0; index < HANDOFF_KEEP_FILES; index += 1) {
      const file = handoffBundlePath(dataDir, `old-${index}`);
      writeFileSync(file, "{}", "utf8");
      utimesSync(file, future, future);
    }

    const stored = writeHandoffBundle(dataDir, "fresh-bundle", JSON.stringify({ fresh: true }));

    assert.ok(stored !== null);
    assert.equal(statSync(stored as string).isFile(), true);
    const files = readdirSync(directory).filter((name) => name.endsWith(".json"));
    assert.equal(files.length, HANDOFF_KEEP_FILES);
    assert.equal(files.includes("fresh-bundle.json"), true);
  });

  it("rejects unsafe bundle ids and null dataDir", () => {
    const dataDir = makeTempDir();
    assert.equal(writeHandoffBundle(null, "bundle", "{}"), null);
    assert.equal(writeHandoffBundle(dataDir, "../escape", "{}"), null);
    assert.equal(writeHandoffBundle(dataDir, "a/b", "{}"), null);
    assert.equal(writeHandoffBundle(dataDir, "", "{}"), null);
    assert.equal(readdirSync(dataDir).length, 0);
  });

  it("keeps every stored path inside the handoff directory", () => {
    const dataDir = makeTempDir();
    const stored = writeHandoffBundle(dataDir, "safe-bundle", "{}");
    assert.ok(stored !== null);
    assert.equal(isInsideRoot(stored as string, dataDir), true);
    assert.equal(isInsideRoot(stored as string, handoffBundleDir(dataDir)), true);
    assert.equal(statSync(stored as string).isFile(), true);
  });

  it("checks the real path and refuses a handoff directory outside dataDir", (t) => {
    const dataDir = makeTempDir();
    const outside = makeTempDir();
    const directory = handoffBundleDir(dataDir);

    // Lexical checks, resolved through realOrSelf, still accept the normal
    // location and reject plain `..` escapes.
    assert.equal(isInsideRootReal(path.join(dataDir, "handoff"), dataDir), true);
    assert.equal(isInsideRootReal(path.join(dataDir, "..", "escape"), dataDir), false);

    mkdirSync(directory, { recursive: true });
    rmSync(directory, { recursive: true, force: true });
    try {
      symlinkSync(outside, directory, process.platform === "win32" ? "junction" : "dir");
    } catch {
      t.skip("symlinks/junctions are not available on this filesystem");
      return;
    }

    assert.equal(isInsideRootReal(directory, dataDir), false);
    assert.equal(writeHandoffBundle(dataDir, "escape", "{}"), null);
    assert.deepEqual(readdirSync(outside), []);
  });
});
