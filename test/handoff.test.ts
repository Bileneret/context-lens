/**
 * Unit tests for the v0.3.0 handoff builder (`src/server/handoff.ts`).
 *
 * Every filesystem fixture lives in its own `mkdtempSync` directory that is
 * removed in `afterEach`, so the real `~/.gemini` tree is never touched.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  HANDOFF_ENVELOPE_BYTES,
  INLINE_HANDOFF_BYTES,
  MAX_HANDOFF_BYTES,
  MAX_HANDOFF_CHARS,
  buildHandoffSummary,
  fitMarkdownToBytes,
  redactAndCount,
  type HandoffInput,
} from "../src/server/handoff.ts";
import { REDACTED } from "../src/shared/redact.ts";

/* -------------------------------------------------------------------------- */
/* Fixture helpers                                                            */
/* -------------------------------------------------------------------------- */

const TEMP_DIRS: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "context-tally-handoff-"));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

type TranscriptRecord = Record<string, unknown>;
type ToolCall = { name: string; args: Record<string, unknown> };

/** Writes newline-delimited JSON records and returns the transcript path. */
function writeTranscript(
  dir: string,
  records: readonly TranscriptRecord[],
  fileName = "transcript.jsonl",
): string {
  const filePath = path.join(dir, fileName);
  const body = records.map((record) => JSON.stringify(record)).join("\n");
  writeFileSync(filePath, `${body}\n`, "utf8");
  return filePath;
}

function userInput(stepIndex: number, content: string, truncated = false): TranscriptRecord {
  const record: TranscriptRecord = { step_index: stepIndex, type: "USER_INPUT", content };
  if (truncated) record.truncated_fields = ["content"];
  return record;
}

function checkpoint(stepIndex: number, content: string, truncated = false): TranscriptRecord {
  const record: TranscriptRecord = { step_index: stepIndex, type: "CHECKPOINT", content };
  if (truncated) record.truncated_fields = ["content"];
  return record;
}

function planner(
  stepIndex: number,
  content: string | null,
  toolCalls: readonly ToolCall[] = [],
): TranscriptRecord {
  const record: TranscriptRecord = { step_index: stepIndex, type: "PLANNER_RESPONSE" };
  if (content !== null) record.content = content;
  if (toolCalls.length > 0) record.tool_calls = toolCalls;
  return record;
}

function toolCall(name: string, args: Record<string, unknown>): ToolCall {
  return { name, args };
}

function fileToolCall(name: string, filePath: string): ToolCall {
  return toolCall(name, { file_path: filePath });
}

function commandToolCall(commandLine: string): ToolCall {
  return toolCall("run_command", { CommandLine: commandLine });
}

function makeInput(overrides: Partial<HandoffInput> = {}): HandoffInput {
  return {
    conversationId: "chat-1",
    title: "Test conversation",
    model: "gemini-4-neon",
    transcriptPath: null,
    generatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

/** Non-empty lines of the Markdown section that starts at `heading`. */
function sectionLines(markdown: string, heading: string): string[] {
  const lines = markdown.split("\n");
  const start = lines.indexOf(heading);
  if (start < 0) return [];

  const body: string[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.startsWith("## ")) break;
    if (line.length > 0) body.push(line);
  }
  return body;
}

function sectionBody(markdown: string, heading: string): string {
  return sectionLines(markdown, heading).join("\n");
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let total = 0;
  let index = haystack.indexOf(needle);
  while (index >= 0) {
    total += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return total;
}

/** Every `[redact` fragment must be a complete `[redacted]` marker. */
function assertNoPartialRedaction(text: string): void {
  let index = text.indexOf("[redact");
  while (index >= 0) {
    assert.equal(
      text.slice(index, index + REDACTED.length),
      REDACTED,
      `partial redaction marker at index ${index}`,
    );
    index = text.indexOf("[redact", index + 1);
  }
}

/* -------------------------------------------------------------------------- */
/* A. Standard vs structural mode                                             */
/* -------------------------------------------------------------------------- */

describe("standard mode", () => {
  it("renders the standard layout with every section", () => {
    const dir = makeTempDir();
    const artifactsDir = path.join(dir, "artifacts");
    mkdirSync(artifactsDir);
    writeFileSync(
      path.join(artifactsDir, "task.md"),
      "# Plan heading\n\n- [x] done item\n- [ ] open item\n",
      "utf8",
    );
    const transcriptPath = writeTranscript(dir, [
      userInput(0, "FIRST REQUEST marker"),
      planner(1, "ASSISTANT marker", [
        fileToolCall("write_file", path.join(dir, "app.ts")),
        commandToolCall("npm   test\n\t--watch"),
      ]),
      checkpoint(2, "CHECKPOINT GOAL marker"),
    ]);

    const payload = buildHandoffSummary(
      makeInput({
        title: "Layout test",
        transcriptPath,
        artifactsDir,
        totalPromptTokens: 50_000,
        effectiveLimitTokens: 200_000,
        compactionCount: 2,
      }),
    );

    assert.equal(payload.mode, "standard");
    assert.equal(payload.title, "Layout test");
    assert.equal(payload.model, "gemini-4-neon");
    assert.equal(payload.conversationId, "chat-1");
    assert.equal(payload.generatedAt, "2026-01-01T00:00:00.000Z");

    assert.ok(payload.markdown.includes("# Context handoff — Layout test"));
    assert.ok(payload.markdown.includes("- Mode: standard"));
    assert.ok(payload.markdown.includes("- Model: gemini-4-neon"));
    assert.ok(
      payload.markdown.includes("- Context: 50,000 / 200,000 (25%) · compactions: 2"),
    );

    assert.equal(sectionBody(payload.markdown, "## Goal"), "CHECKPOINT GOAL marker");
    assert.deepEqual(sectionLines(payload.markdown, "## Recent requests"), [
      "- FIRST REQUEST marker",
    ]);
    assert.equal(sectionBody(payload.markdown, "## Latest assistant reply"), "ASSISTANT marker");
    assert.deepEqual(sectionLines(payload.markdown, "## Files"), ["- `app.ts` — edited"]);
    assert.deepEqual(sectionLines(payload.markdown, "## Commands"), ["- `npm test --watch`"]);
    assert.deepEqual(sectionLines(payload.markdown, "## Artifacts"), [
      "- **task.md** — 1/2 done",
      "  - # Plan heading",
    ]);
    assert.ok(payload.markdown.includes("## Next step"));

    assert.equal(payload.filesCount, 1);
    assert.equal(payload.commandsCount, 1);
    assert.deepEqual(payload.artifactsIncluded, ["task.md"]);
  });

  it("takes the goal from the first user input when there is no checkpoint", () => {
    const dir = makeTempDir();
    const transcriptPath = writeTranscript(dir, [
      userInput(0, "GOAL_FROM_FIRST_REQUEST"),
      planner(1, "reply"),
      userInput(2, "SECOND_THING"),
    ]);

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));

    assert.equal(sectionBody(payload.markdown, "## Goal"), "GOAL_FROM_FIRST_REQUEST");
    // The goal record is also the first of the recent requests.
    assert.deepEqual(sectionLines(payload.markdown, "## Recent requests"), [
      "- GOAL_FROM_FIRST_REQUEST",
      "- SECOND_THING",
    ]);
  });

  it("takes the goal from the latest checkpoint when one exists", () => {
    const dir = makeTempDir();
    const transcriptPath = writeTranscript(dir, [
      userInput(0, "first ask"),
      checkpoint(1, "OLD_CHECKPOINT"),
      checkpoint(2, "NEW_CHECKPOINT"),
    ]);

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));

    assert.equal(sectionBody(payload.markdown, "## Goal"), "NEW_CHECKPOINT");
    assert.equal(payload.markdown.includes("OLD_CHECKPOINT"), false);
  });

  it("keeps only the last three user requests", () => {
    const dir = makeTempDir();
    const transcriptPath = writeTranscript(dir, [
      userInput(0, "REQ_ONE"),
      planner(1, "reply"),
      checkpoint(2, "GOAL_MARKER"),
      userInput(3, "REQ_TWO"),
      userInput(4, "REQ_THREE"),
      userInput(5, "REQ_FOUR"),
      userInput(6, "REQ_FIVE"),
    ]);

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));

    assert.equal(sectionBody(payload.markdown, "## Goal"), "GOAL_MARKER");
    assert.deepEqual(sectionLines(payload.markdown, "## Recent requests"), [
      "- REQ_THREE",
      "- REQ_FOUR",
      "- REQ_FIVE",
    ]);
    assert.equal(payload.markdown.includes("REQ_ONE"), false);
    assert.equal(payload.markdown.includes("REQ_TWO"), false);
  });

  it("uses the last non-blank planner response as the assistant reply", () => {
    const dir = makeTempDir();
    const transcriptPath = writeTranscript(dir, [
      userInput(0, "ask"),
      planner(1, "ASSISTANT_OLD"),
      planner(2, "ASSISTANT_NEW"),
      planner(3, "   "),
      planner(4, null, [fileToolCall("read_file", path.join(dir, "x.ts"))]),
    ]);

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));

    assert.equal(sectionBody(payload.markdown, "## Latest assistant reply"), "ASSISTANT_NEW");
    assert.equal(payload.markdown.includes("ASSISTANT_OLD"), false);
  });

  it("deduplicates file paths and lets an edit win over a read", () => {
    const dir = makeTempDir();
    const transcriptPath = writeTranscript(dir, [
      planner(1, "reply", [
        fileToolCall("read_file", path.join(dir, "a.ts")),
        fileToolCall("write_file", path.join(dir, "a.ts")),
        fileToolCall("view_file", path.join(dir, "b.ts")),
        fileToolCall("edit_file", path.join(dir, "c.ts")),
        fileToolCall("replace_file_content", path.join(dir, "d.ts")),
        fileToolCall("multi_replace_file_content", path.join(dir, "e.ts")),
      ]),
    ]);

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));

    assert.deepEqual(sectionLines(payload.markdown, "## Files"), [
      "- `a.ts` — edited",
      "- `b.ts` — read",
      "- `c.ts` — edited",
      "- `d.ts` — edited",
      "- `e.ts` — edited",
    ]);
    assert.equal(countOccurrences(payload.markdown, "`a.ts`"), 1);
    assert.equal(payload.filesCount, 5);
  });

  it("caps the files section at 25 distinct paths", () => {
    const dir = makeTempDir();
    const calls = Array.from({ length: 30 }, (_, index) =>
      fileToolCall("write_file", path.join(dir, `file-${index}.ts`)),
    );
    const transcriptPath = writeTranscript(dir, [planner(1, "reply", calls)]);

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));
    const files = sectionLines(payload.markdown, "## Files");

    assert.equal(payload.filesCount, 25);
    assert.equal(files.length, 25);
    assert.ok(payload.markdown.includes("`file-24.ts`"));
    assert.equal(payload.markdown.includes("`file-25.ts`"), false);
  });

  it("keeps the ten newest commands and collapses their whitespace", () => {
    const dir = makeTempDir();
    const calls = Array.from({ length: 12 }, (_, index) =>
      commandToolCall(`run-${index}`),
    );
    calls.push(commandToolCall("git   status\n\t--short"));
    const transcriptPath = writeTranscript(dir, [planner(1, "reply", calls)]);

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));
    const commands = sectionLines(payload.markdown, "## Commands");

    assert.equal(payload.commandsCount, 10);
    assert.equal(commands.length, 10);
    // The newest command replaces an older one, and adjacent spaces/newlines collapse.
    assert.deepEqual(commands, [
      "- `run-3`",
      "- `run-4`",
      "- `run-5`",
      "- `run-6`",
      "- `run-7`",
      "- `run-8`",
      "- `run-9`",
      "- `run-10`",
      "- `run-11`",
      "- `git status --short`",
    ]);
    assert.equal(payload.markdown.includes("`run-0`"), false);
    assert.equal(payload.markdown.includes("`run-1`"), false);
    assert.equal(payload.markdown.includes("`run-2`"), false);
  });

  it("structural mode omits all free-form conversation prose", () => {
    const dir = makeTempDir();
    const artifactsDir = path.join(dir, "artifacts");
    mkdirSync(artifactsDir);
    writeFileSync(
      path.join(artifactsDir, "task.md"),
      "# Structural heading\n- [x] done one\n- [ ] open one\n",
      "utf8",
    );
    writeFileSync(
      path.join(artifactsDir, "notes.md"),
      "ARTIFACT_BODY_MARKER_5a6f notes text\n",
      "utf8",
    );
    const transcriptPath = writeTranscript(dir, [
      userInput(0, "USER_PROSE_MARKER_9f3a please do the thing"),
      planner(1, "ASSISTANT_PROSE_MARKER_7c1b done", [
        fileToolCall("write_file", path.join(dir, "app.ts")),
        commandToolCall("npm test"),
      ]),
      checkpoint(2, "CHECKPOINT_PROSE_MARKER_2d4e summary"),
    ]);
    const markers = [
      "USER_PROSE_MARKER_9f3a",
      "ASSISTANT_PROSE_MARKER_7c1b",
      "CHECKPOINT_PROSE_MARKER_2d4e",
      "ARTIFACT_BODY_MARKER_5a6f",
    ];

    const structural = buildHandoffSummary(
      makeInput({ mode: "structural", transcriptPath, artifactsDir }),
    );

    assert.equal(structural.mode, "structural");
    assert.ok(structural.markdown.includes("- Mode: structural"));
    for (const marker of markers) {
      assert.equal(structural.markdown.includes(marker), false, `leaked marker: ${marker}`);
    }
    assert.equal(structural.markdown.includes("## Goal"), false);
    assert.equal(structural.markdown.includes("## Recent requests"), false);
    assert.equal(structural.markdown.includes("## Latest assistant reply"), false);

    // Tool and artifact facts survive structural mode.
    assert.deepEqual(sectionLines(structural.markdown, "## Files"), [
      "- `app.ts` — edited",
    ]);
    assert.deepEqual(sectionLines(structural.markdown, "## Commands"), ["- `npm test`"]);
    assert.deepEqual(sectionLines(structural.markdown, "## Artifacts"), [
      "- **task.md** — 1/2 done",
      "  - # Structural heading",
      "- **notes.md**",
    ]);
    assert.deepEqual(structural.artifactsIncluded, ["task.md", "notes.md"]);

    // The same fixture in standard mode does show the prose, so the
    // structural assertions above are meaningful.
    const standard = buildHandoffSummary(makeInput({ transcriptPath, artifactsDir }));
    for (const marker of markers) {
      assert.ok(standard.markdown.includes(marker), `missing marker: ${marker}`);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* B. Secret redaction                                                        */
/* -------------------------------------------------------------------------- */

describe("redactAndCount", () => {
  it("masks every supported secret pattern and counts each match", () => {
    const text = [
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc12345",
      "openai sk-ABCDEFGH12345678",
      "google AIzaSyA1234567890abcdef",
      "fine-grained github_pat_11ABCDEFG0123456789",
      "classic ghp_ABCDEFGHIJ1234567890",
      "topic agw-abc123def456",
      "header Bearer abc.def-123",
    ].join(" ");

    const result = redactAndCount(text);

    assert.equal(result.count, 7);
    assert.equal(countOccurrences(result.text, REDACTED), 7);
    for (const secret of [
      "eyJhbGciOiJIUzI1NiJ9",
      "sk-ABCDEFGH",
      "AIzaSyA",
      "github_pat_",
      "ghp_",
      "agw-",
      "abc.def-123",
    ]) {
      assert.equal(result.text.includes(secret), false, `leaked: ${secret}`);
    }
  });

  it("leaves ordinary text untouched", () => {
    const text = "Just a normal sentence with token 123 and file main.ts.";
    assert.deepEqual(redactAndCount(text), { text, count: 0 });
  });

  it("counts a Bearer-plus-key overlap once", () => {
    // `sk-` is rewritten before `Bearer` can match, and `[` is not in the
    // Bearer character class, so the header is left with one masked token.
    const result = redactAndCount("Authorization: Bearer sk-1234567890");

    assert.equal(result.count, 1);
    assert.equal(result.text, "Authorization: Bearer [redacted]");
    assert.ok(result.text.includes("Bearer [redacted]"));
  });

  it("redacts secrets split by a line break inside a user quote", () => {
    const dir = makeTempDir();
    // Each key is cut by `\n` or `\r\n` plus indentation; the fragments only
    // become one token while the line breaks are still in place, so redaction
    // has to run before the whitespace collapse.
    const content = [
      "leaked sk-\nABCDEFGH12345678",
      "then sk-\r\n  ABCDEFGH12345678",
      "then ghp_\n\tabcdefghij1234567890",
      "then eyJhbGci\nOiJIUzI1NiJ9.abc12345 done",
    ].join(" ");
    const transcriptPath = writeTranscript(dir, [
      checkpoint(0, "plain goal"),
      userInput(1, content),
    ]);

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));
    const requests = sectionBody(payload.markdown, "## Recent requests");

    assert.equal(payload.redactionCount, 4);
    assert.equal(countOccurrences(payload.markdown, REDACTED), 4);
    assert.ok(requests.includes(REDACTED));
    for (const fragment of ["sk-", "ghp_", "ABCDEFGH", "abcdefghij", "eyJ"]) {
      assert.equal(payload.markdown.includes(fragment), false, `leaked: ${fragment}`);
    }
    assertNoPartialRedaction(payload.markdown);
  });

  it("redacts secrets split by a line break inside a command", () => {
    const dir = makeTempDir();
    const transcriptPath = writeTranscript(dir, [
      checkpoint(0, "plain goal"),
      planner(1, "reply", [
        commandToolCall("echo one sk-\nABCDEFGH12345678"),
        commandToolCall("echo two ghp_\r\n\tabcdefghij1234567890"),
        // An ordinary command still loses its line break without being masked.
        commandToolCall("git   status\n\t--short"),
      ]),
    ]);

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));

    assert.equal(payload.redactionCount, 2);
    assert.deepEqual(sectionLines(payload.markdown, "## Commands"), [
      "- `echo one [redacted]`",
      "- `echo two [redacted]`",
      "- `git status --short`",
    ]);
    for (const fragment of ["sk-", "ghp_", "ABCDEFGH", "abcdefghij"]) {
      assert.equal(payload.markdown.includes(fragment), false, `leaked: ${fragment}`);
    }
    assertNoPartialRedaction(payload.markdown);
  });

  it("leaves ordinary phrases in a user quote untouched", () => {
    const dir = makeTempDir();
    const transcriptPath = writeTranscript(dir, [
      checkpoint(0, "hey JSON parser"),
      userInput(1, "Fix sk- redaction in redact.ts"),
    ]);

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));

    assert.equal(payload.redactionCount, 0);
    assert.equal(sectionBody(payload.markdown, "## Goal"), "hey JSON parser");
    assert.deepEqual(sectionLines(payload.markdown, "## Recent requests"), [
      "- Fix sk- redaction in redact.ts",
    ]);
  });

  it("never splits a redacted marker when truncating a quoted request", () => {
    const dir = makeTempDir();
    // The secret sits across the 480-char quote cut, separated from the
    // padding by a space so the `\b`-anchored key pattern can match it.
    const content = `${"A".repeat(469)} sk-QUOTECUTSECRET99 then a normal tail`;
    const transcriptPath = writeTranscript(dir, [userInput(0, content)]);

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));
    const goal = sectionBody(payload.markdown, "## Goal");

    assert.ok(goal.endsWith("…"));
    assert.equal(goal.includes("sk-"), false);
    assert.equal(goal.includes("QUOTECUTSECRET"), false);
    assertNoPartialRedaction(payload.markdown);
  });

  it("never splits a redacted marker when truncating a command", () => {
    const dir = makeTempDir();
    // `echo ` + 170 chars puts the secret across the 180-char command cut;
    // the space keeps the key pattern's leading `\b` satisfied.
    const commandLine = `echo ${"x".repeat(170)} sk-COMMANDCUTSECRET99`;
    const transcriptPath = writeTranscript(dir, [
      planner(1, "reply", [commandToolCall(commandLine)]),
    ]);

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));

    assert.equal(payload.commandsCount, 1);
    assert.equal(payload.markdown.includes("sk-"), false);
    assert.equal(payload.markdown.includes("COMMANDCUT"), false);
    assertNoPartialRedaction(payload.markdown);
  });

  it("accumulates redactionCount across every emitted field", () => {
    const dir = makeTempDir();
    const artifactsDir = path.join(dir, "artifacts");
    mkdirSync(artifactsDir);
    // One distinct secret per place: artifact heading and artifact excerpt.
    writeFileSync(
      path.join(artifactsDir, "headings.md"),
      "# Bearer headingtoken123\n",
      "utf8",
    );
    writeFileSync(
      path.join(artifactsDir, "notes.md"),
      "note AIzaEXCERPTKEY12345\n",
      "utf8",
    );
    // The file name itself carries a secret.
    writeFileSync(path.join(artifactsDir, "sk-ARTIFACTNAME12345.md"), "", "utf8");

    const transcriptPath = writeTranscript(dir, [
      checkpoint(0, "goal ghp_GOALSECRET1234"),
      userInput(1, "first sk-REQONEKEY12345"),
      userInput(2, "second eyJhbGciOiJIUzI1NiJ9.payloadpart"),
      planner(3, "reply sk-ASSISTANTKEY12345", [commandToolCall("run agw-commandsecret42")]),
    ]);

    const payload = buildHandoffSummary(
      makeInput({
        title: "Plan sk-TITLEKEY000111",
        model: "AIzaMODELKEY123456",
        transcriptPath,
        artifactsDir,
      }),
    );

    // Exactly one secret in each of: title, model, goal (checkpoint), two
    // recent requests, assistant reply, command, artifact name, artifact
    // heading and artifact excerpt -> 10 masked patterns.
    assert.equal(payload.redactionCount, 10);
    assert.ok(payload.markdown.includes("[redacted].md"));
    for (const secret of [
      "sk-TITLEKEY",
      "AIzaMODELKEY",
      "ghp_GOALSECRET",
      "sk-REQONEKEY",
      "eyJhbGciOiJIUzI1NiJ9",
      "sk-ASSISTANTKEY",
      "agw-commandsecret",
      "sk-ARTIFACTNAME",
      "headingtoken123",
      "AIzaEXCERPTKEY",
    ]) {
      assert.equal(payload.markdown.includes(secret), false, `leaked: ${secret}`);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* C. Artifact discovery and boundaries                                       */
/* -------------------------------------------------------------------------- */

describe("artifact discovery", () => {
  it("orders artifacts by priority and then by name", () => {
    const dir = makeTempDir();
    for (const name of [
      "zzz.md",
      "alpha.md",
      "walkthrough.md",
      "task.md",
      "implementation_plan.md",
    ]) {
      writeFileSync(path.join(dir, name), "# Heading\n", "utf8");
    }

    const payload = buildHandoffSummary(makeInput({ artifactsDir: dir }));

    assert.deepEqual(payload.artifactsIncluded, [
      "implementation_plan.md",
      "task.md",
      "walkthrough.md",
      "alpha.md",
      "zzz.md",
    ]);
  });

  it("skips .system_generated and scratch directories", () => {
    const dir = makeTempDir();
    mkdirSync(path.join(dir, ".system_generated"));
    mkdirSync(path.join(dir, "scratch"));
    writeFileSync(path.join(dir, ".system_generated", "hidden.md"), "# hidden\n", "utf8");
    writeFileSync(path.join(dir, "scratch", "notes.md"), "# scratch\n", "utf8");
    writeFileSync(path.join(dir, "visible.md"), "# visible\n", "utf8");

    const payload = buildHandoffSummary(makeInput({ artifactsDir: dir }));

    assert.deepEqual(payload.artifactsIncluded, ["visible.md"]);
    assert.equal(payload.markdown.includes("hidden.md"), false);
    assert.equal(payload.markdown.includes("notes.md"), false);
  });

  it("ignores non-markdown files", () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "a.md"), "# A\n", "utf8");
    writeFileSync(path.join(dir, "b.txt"), "# B\n", "utf8");
    writeFileSync(path.join(dir, "c.json"), "{}\n", "utf8");
    writeFileSync(path.join(dir, "d.MD"), "# D\n", "utf8");

    const payload = buildHandoffSummary(makeInput({ artifactsDir: dir }));

    assert.deepEqual(payload.artifactsIncluded, ["a.md", "d.MD"]);
  });

  it("extracts only # and ## headings, capped at six", () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, "headed.md"),
      [
        "# One",
        "## Two",
        "### Three",
        "#### Four",
        "# Five",
        "## Six",
        "# Seven",
        "## Eight",
        "# Nine",
        "## Ten",
        "#NoSpaceHeading",
        "  ## IndentedHeading",
      ].join("\n") + "\n",
      "utf8",
    );

    const payload = buildHandoffSummary(makeInput({ artifactsDir: dir }));

    assert.deepEqual(sectionLines(payload.markdown, "## Artifacts"), [
      "- **headed.md**",
      "  - # One",
      "  - ## Two",
      "  - # Five",
      "  - ## Six",
      "  - # Seven",
      "  - ## Eight",
    ]);
    assert.equal(payload.markdown.includes("Three"), false);
    assert.equal(payload.markdown.includes("Four"), false);
    assert.equal(payload.markdown.includes("Nine"), false);
    assert.equal(payload.markdown.includes("NoSpaceHeading"), false);
    assert.equal(payload.markdown.includes("IndentedHeading"), false);
  });

  it("counts only line-anchored checkboxes", () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, "checks.md"),
      [
        "# Checks",
        "- [x] done one",
        "- [X] done two",
        "- [ ] open one",
        "  - [x] indented done",
        "plain text - [x] not counted",
        "* [x] star not counted",
      ].join("\n") + "\n",
      "utf8",
    );

    const payload = buildHandoffSummary(makeInput({ artifactsDir: dir }));

    // Three done (two bullets plus the indented one), one open.
    assert.ok(payload.markdown.includes("- **checks.md** — 3/4 done"));
  });

  it("falls back to an excerpt when an artifact has no headings", () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, "notes.md"),
      [
        "- [ ] open box",
        "first excerpt line",
        "second excerpt line",
        "third excerpt line",
      ].join("\n") + "\n",
      "utf8",
    );

    const standard = buildHandoffSummary(makeInput({ artifactsDir: dir }));
    assert.deepEqual(sectionLines(standard.markdown, "## Artifacts"), [
      "- **notes.md** — 0/1 done",
      "  - first excerpt line",
      "  - second excerpt line",
    ]);
    assert.equal(standard.markdown.includes("third excerpt line"), false);

    const structural = buildHandoffSummary(
      makeInput({ mode: "structural", artifactsDir: dir }),
    );
    assert.equal(structural.markdown.includes("first excerpt line"), false);
    assert.equal(structural.markdown.includes("second excerpt line"), false);
    // The artifact row itself and its checkbox count still appear.
    assert.ok(structural.markdown.includes("- **notes.md** — 0/1 done"));
  });

  it("derives the artifacts dir from a .system_generated transcript path", () => {
    const dir = makeTempDir();
    const conversationDir = path.join(dir, "conv");
    const logsDir = path.join(conversationDir, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(path.join(conversationDir, "task.md"), "# Derived task\n", "utf8");
    const transcriptPath = path.join(logsDir, "transcript.jsonl");
    writeFileSync(transcriptPath, `${JSON.stringify(userInput(0, "hi"))}\n`, "utf8");

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));

    assert.deepEqual(payload.artifactsIncluded, ["task.md"]);
  });

  it("does not scan two levels up for a flat transcript path", () => {
    const dir = makeTempDir();
    const flatDir = path.join(dir, "flat");
    mkdirSync(flatDir);
    // This file sits two levels above the transcript and must stay invisible.
    writeFileSync(path.join(dir, "task.md"), "# Two levels up\n", "utf8");
    const transcriptPath = path.join(flatDir, "transcript.jsonl");
    writeFileSync(transcriptPath, `${JSON.stringify(userInput(0, "hi"))}\n`, "utf8");

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));

    assert.deepEqual(payload.artifactsIncluded, []);
    assert.equal(payload.markdown.includes("Two levels up"), false);
  });
});

/* -------------------------------------------------------------------------- */
/* D. transcript_full.jsonl resolution                                        */
/* -------------------------------------------------------------------------- */

describe("transcript_full.jsonl resolution", () => {
  function writeTruncatedSession(dir: string): string {
    const transcriptPath = writeTranscript(dir, [
      userInput(0, "STUB_OLD_USER", true),
      userInput(1, "STUB_A", true),
      userInput(2, "STUB_B", true),
      userInput(3, "STUB_C", true),
      checkpoint(4, "STUB_GOAL", true),
    ]);
    writeTranscript(
      dir,
      [
        userInput(1, "FULLAMARK complete text"),
        userInput(2, "FULLBMARK complete text"),
        userInput(3, "FULLCMARK complete text"),
        userInput(0, "FULLOLDMARK complete text"),
        checkpoint(4, "FULLGOALMARK complete text"),
      ],
      "transcript_full.jsonl",
    );
    return transcriptPath;
  }

  it("resolves the truncated goal and last three requests in standard mode", () => {
    const dir = makeTempDir();
    const transcriptPath = writeTruncatedSession(dir);

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));

    assert.equal(sectionBody(payload.markdown, "## Goal"), "FULLGOALMARK complete text");
    assert.deepEqual(sectionLines(payload.markdown, "## Recent requests"), [
      "- FULLAMARK complete text",
      "- FULLBMARK complete text",
      "- FULLCMARK complete text",
    ]);
    // The stub text is fully replaced.
    assert.equal(payload.markdown.includes("STUB_"), false);
    // Step 0 is older than the last three requests, so it stays unresolved.
    assert.equal(payload.markdown.includes("FULLOLDMARK"), false);
  });

  it("never exposes the full text in structural mode", () => {
    const dir = makeTempDir();
    const transcriptPath = writeTruncatedSession(dir);

    const payload = buildHandoffSummary(
      makeInput({ mode: "structural", transcriptPath }),
    );

    for (const marker of ["FULLGOALMARK", "FULLAMARK", "FULLBMARK", "FULLCMARK", "FULLOLDMARK"]) {
      assert.equal(payload.markdown.includes(marker), false, `leaked: ${marker}`);
    }
    assert.equal(payload.markdown.includes("STUB_"), false);
  });

  it("does not resolve truncated records older than the last three requests", () => {
    const dir = makeTempDir();
    const transcriptPath = writeTranscript(dir, [
      userInput(0, "STUB_ZERO", true),
      userInput(1, "STUB_ONE", true),
      userInput(2, "STUB_TWO", true),
      userInput(3, "STUB_THREE", true),
      userInput(4, "STUB_FOUR", true),
    ]);
    writeTranscript(
      dir,
      [
        userInput(0, "FULLZERO text"),
        userInput(1, "FULLONE text"),
        userInput(2, "FULLTWO text"),
        userInput(3, "FULLTHREE text"),
        userInput(4, "FULLFOUR text"),
      ],
      "transcript_full.jsonl",
    );

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));

    // The oldest request is the goal, but it is outside the last-three window
    // and therefore keeps its truncated main-log text.
    assert.equal(sectionBody(payload.markdown, "## Goal"), "STUB_ZERO");
    assert.deepEqual(sectionLines(payload.markdown, "## Recent requests"), [
      "- FULLTWO text",
      "- FULLTHREE text",
      "- FULLFOUR text",
    ]);
    assert.equal(payload.markdown.includes("FULLZERO"), false);
    assert.equal(payload.markdown.includes("FULLONE"), false);
  });

  it("degrades gracefully when transcript_full.jsonl is missing", () => {
    const dir = makeTempDir();
    const transcriptPath = writeTranscript(dir, [
      userInput(0, "STUB_MISSING", true),
      checkpoint(1, "STUB_GOAL_MISSING", true),
    ]);

    const payload = buildHandoffSummary(makeInput({ transcriptPath }));

    assert.equal(sectionBody(payload.markdown, "## Goal"), "STUB_GOAL_MISSING");
    assert.deepEqual(sectionLines(payload.markdown, "## Recent requests"), [
      "- STUB_MISSING",
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/* E. Workspace path relativization                                           */
/* -------------------------------------------------------------------------- */

describe("workspace path relativization", () => {
  it("relativizes paths inside the detected workspace", () => {
    const dir = makeTempDir();
    const workspaceDir = path.join(dir, "my-workspace");
    mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
    const transcriptPath = writeTranscript(dir, [
      planner(1, "reply", [
        fileToolCall("write_file", path.join(workspaceDir, "src", "app.ts")),
      ]),
    ]);

    const payload = buildHandoffSummary(
      makeInput({ transcriptPath, detectedWorkspaceDir: workspaceDir }),
    );

    assert.deepEqual(sectionLines(payload.markdown, "## Files"), [
      "- `src/app.ts` — edited",
    ]);
    assert.equal(payload.markdown.includes(workspaceDir), false);
    assert.ok(payload.markdown.includes("- Workspace: my-workspace"));
  });

  it("collapses paths outside the workspace to their basename", () => {
    const dir = makeTempDir();
    const workspaceDir = path.join(dir, "my-workspace");
    const outsideDir = path.join(dir, "elsewhere", "deep");
    mkdirSync(workspaceDir, { recursive: true });
    const transcriptPath = writeTranscript(dir, [
      planner(1, "reply", [
        fileToolCall("read_file", path.join(outsideDir, "secret.txt")),
      ]),
    ]);

    const payload = buildHandoffSummary(
      makeInput({ transcriptPath, detectedWorkspaceDir: workspaceDir }),
    );

    assert.deepEqual(sectionLines(payload.markdown, "## Files"), [
      "- `secret.txt` — read",
    ]);
    assert.equal(payload.markdown.includes(outsideDir), false);
    assert.equal(payload.markdown.includes(path.join(dir, "elsewhere")), false);
  });

  it("drops .gemini and SKILL.md paths from the files section", () => {
    const dir = makeTempDir();
    const workspaceDir = path.join(dir, "my-workspace");
    mkdirSync(workspaceDir, { recursive: true });
    const transcriptPath = writeTranscript(dir, [
      planner(1, "reply", [
        fileToolCall("write_file", path.join(workspaceDir, ".gemini", "settings.json")),
        fileToolCall("read_file", path.join(workspaceDir, "skills", "SKILL.md")),
        fileToolCall("write_file", path.join(workspaceDir, "src", "kept.ts")),
      ]),
    ]);

    const payload = buildHandoffSummary(
      makeInput({ transcriptPath, detectedWorkspaceDir: workspaceDir }),
    );

    assert.deepEqual(sectionLines(payload.markdown, "## Files"), [
      "- `src/kept.ts` — edited",
    ]);
    assert.equal(payload.markdown.includes("settings.json"), false);
    assert.equal(payload.markdown.includes("SKILL.md"), false);
  });
});

/* -------------------------------------------------------------------------- */
/* F. Bounds, locales, resilience                                             */
/* -------------------------------------------------------------------------- */

describe("bounds and resilience", () => {
  it("keeps a huge fixture inside the cap and reports only emitted rows", () => {
    const dir = makeTempDir();
    const artifactsDir = path.join(dir, "artifacts");
    mkdirSync(artifactsDir);
    for (let index = 0; index < 40; index += 1) {
      const name = `artifact-${String(index).padStart(2, "0")}-${"a".repeat(150)}.md`;
      const headings = Array.from(
        { length: 10 },
        (_, heading) => `# Heading ${index}-${heading} ${"h".repeat(100)}`,
      );
      const body = ["- [x] done", "- [ ] open", `body ${"b".repeat(200)}`];
      writeFileSync(path.join(artifactsDir, name), [...headings, ...body].join("\n") + "\n", "utf8");
    }

    const toolCalls: ToolCall[] = [];
    for (let index = 0; index < 50; index += 1) {
      toolCalls.push(
        fileToolCall("write_file", path.join(dir, "files", `${"f".repeat(190)}-${index}.ts`)),
      );
    }
    for (let index = 0; index < 15; index += 1) {
      toolCalls.push(commandToolCall(`run ${"z".repeat(170)}-${index}`));
    }

    const transcriptPath = writeTranscript(dir, [
      userInput(0, `goal ${"g".repeat(470)} sk-BOUNDSSECRET12345 ${"g".repeat(200)}`),
      planner(1, `assistant ${"p".repeat(700)}`, toolCalls),
      userInput(2, `request ${"r".repeat(700)}`),
    ]);

    const payload = buildHandoffSummary(makeInput({ transcriptPath, artifactsDir }));

    assert.ok(payload.markdown.length <= MAX_HANDOFF_CHARS);
    assertNoPartialRedaction(payload.markdown);

    const files = sectionLines(payload.markdown, "## Files").filter((line) =>
      line.startsWith("- `"),
    );
    const commands = sectionLines(payload.markdown, "## Commands").filter((line) =>
      line.startsWith("- `"),
    );
    const artifacts = sectionLines(payload.markdown, "## Artifacts")
      .filter((line) => line.startsWith("- **"))
      .map((line) => {
        const match = /^- \*\*(.+?)\*\*/.exec(line);
        return match === null ? "" : match[1];
      });

    // The counters must describe exactly what survived the cap.
    assert.equal(payload.filesCount, files.length);
    assert.equal(payload.commandsCount, commands.length);
    assert.deepEqual(payload.artifactsIncluded, artifacts);
    assert.equal(payload.filesCount, 25);
    assert.equal(payload.commandsCount, 10);
    assert.ok(payload.artifactsIncluded.length > 0);
    assert.ok(payload.artifactsIncluded.length <= 8);
    assert.ok(payload.redactionCount >= 1);

    // v0.6.0: the limit is byte-based and measured on the serialized payload.
    assert.equal(payload.truncated, false);
    const serialized = Buffer.byteLength(JSON.stringify(payload), "utf8");
    assert.equal(payload.totalBytes, serialized);
    assert.ok(payload.totalBytes <= INLINE_HANDOFF_BYTES);
    assert.ok(payload.totalBytes + HANDOFF_ENVELOPE_BYTES <= MAX_HANDOFF_BYTES);
  });

  it("trims a multi-byte oversized payload to the inline byte limit", () => {
    // Cyrillic and quotes both cost more than one byte per character once
    // serialized, so the limit must be measured on JSON, not on `.length`.
    const budget = 20_000;
    const measure = (candidate: string): number =>
      Buffer.byteLength(JSON.stringify({ markdown: candidate }), "utf8");
    const lines = Array.from(
      { length: 200 },
      (_unused, index) => `${index}: ${"«я» \\ \"".repeat(200)}`,
    );

    const fitted = fitMarkdownToBytes(lines, (candidate) => measure(candidate) <= budget);

    assert.equal(fitted.truncated, true);
    assert.ok(measure(fitted.markdown) <= budget);
    assert.ok(fitted.markdown.length > 0);
    // A cut payload must still end on a character boundary (no lone surrogate).
    assert.doesNotThrow(() => encodeURIComponent(fitted.markdown));

    // Exactly-at-the-limit input is kept whole and not flagged as truncated.
    const oneLine = ["short line"];
    const whole = fitMarkdownToBytes(oneLine, (candidate) => measure(candidate) <= budget);
    assert.equal(whole.truncated, false);
    assert.equal(whole.markdown, "short line");
  });

  it("renders Russian headings for locale ru", () => {
    const dir = makeTempDir();
    const artifactsDir = path.join(dir, "artifacts");
    mkdirSync(artifactsDir);
    writeFileSync(
      path.join(artifactsDir, "task.md"),
      "# План\n- [x] готово\n- [ ] открыто\n",
      "utf8",
    );
    const transcriptPath = writeTranscript(dir, [
      userInput(0, "Привет"),
      planner(1, "Ответ", [
        fileToolCall("write_file", path.join(dir, "app.ts")),
        commandToolCall("npm test"),
      ]),
    ]);

    const payload = buildHandoffSummary(
      makeInput({ locale: "ru", transcriptPath, artifactsDir }),
    );

    assert.ok(payload.markdown.includes("# Handoff по контексту"));
    assert.ok(payload.markdown.includes("- Режим: standard"));
    assert.ok(payload.markdown.includes("## Файлы"));
    assert.ok(payload.markdown.includes("## Команды"));
    assert.ok(payload.markdown.includes("## Артефакты"));
    assert.ok(payload.markdown.includes("## Цель"));
    assert.ok(payload.markdown.includes("## Последние запросы"));
    assert.ok(payload.markdown.includes("## Следующий шаг"));
    assert.ok(payload.markdown.includes("задач: 1/2"));
  });

  it("returns a valid payload without a transcript or artifacts directory", () => {
    const payload = buildHandoffSummary(
      makeInput({ transcriptPath: null, artifactsDir: null }),
    );

    assert.equal(payload.mode, "standard");
    assert.equal(sectionLines(payload.markdown, "## Files").length, 0);
    assert.equal(sectionLines(payload.markdown, "## Commands").length, 0);
    assert.equal(payload.markdown.includes("## Files"), false);
    assert.equal(payload.markdown.includes("## Commands"), false);
    assert.equal(payload.filesCount, 0);
    assert.equal(payload.commandsCount, 0);
    assert.deepEqual(payload.artifactsIncluded, []);
    assert.ok(payload.markdown.includes("## Next step"));
  });

  it("ignores a nonexistent artifacts directory", () => {
    const dir = makeTempDir();

    const payload = buildHandoffSummary(
      makeInput({
        transcriptPath: path.join(dir, "missing.jsonl"),
        artifactsDir: path.join(dir, "does-not-exist"),
      }),
    );

    assert.deepEqual(payload.artifactsIncluded, []);
    assert.equal(payload.filesCount, 0);
    assert.equal(payload.commandsCount, 0);
    assert.ok(payload.markdown.length > 0);
  });

  it("ignores malformed JSON lines", () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, "transcript.jsonl");
    writeFileSync(
      filePath,
      [
        JSON.stringify(userInput(0, "FIRST_VALID")),
        "{not json",
        JSON.stringify([1, 2, 3]),
        "null",
        "42",
        JSON.stringify(planner(1, "ASSISTANT_VALID")),
        "   ",
        '{"type":"USER_INPUT","step_index":2,"content":',
      ].join("\n") + "\n",
      "utf8",
    );

    const payload = buildHandoffSummary(makeInput({ transcriptPath: filePath }));

    assert.equal(sectionBody(payload.markdown, "## Goal"), "FIRST_VALID");
    assert.equal(sectionBody(payload.markdown, "## Latest assistant reply"), "ASSISTANT_VALID");
    assert.deepEqual(sectionLines(payload.markdown, "## Recent requests"), [
      "- FIRST_VALID",
    ]);
  });

  it("reports schemaVersion 1 and a character-based token estimate", () => {
    const payload = buildHandoffSummary(makeInput());

    assert.equal(payload.schemaVersion, 1);
    assert.equal(payload.estimatedTokens, Math.ceil(payload.markdown.length / 4));
    assert.equal(payload.markdown.length <= MAX_HANDOFF_CHARS, true);
  });

  it("unwraps JSON-quoted Antigravity tool args, user request wrappers, and compaction boilerplate", () => {
    const dir = makeTempDir();
    const workspaceDir = path.join(dir, "repo");
    mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
    const fileInWorkspace = path.join(workspaceDir, "src", "handoff.ts");
    const fileOutside = path.join(dir, "vault", "handoff.md");

    const transcriptPath = writeTranscript(dir, [
      userInput(
        0,
        "<USER_REQUEST>\nInitial task description\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-28T15:00:00+02:00.\n</ADDITIONAL_METADATA>",
      ),
      planner(1, "Done.", [
        toolCall("edit_file", { Path: JSON.stringify(fileInWorkspace) }),
        toolCall("read_file", { Path: JSON.stringify(fileOutside) }),
        toolCall("run_command", { CommandLine: JSON.stringify('git status --porcelain && npm test') }),
        toolCall("run_command", { CommandLine: '"git add a.ts; if ($LASTEXIT…' }),
      ]),
      checkpoint(
        2,
        [
          "# Resuming from a compaction",
          "",
          "You are continuing work on the task described above, but you have lost access to the full conversation history, and need to resume work efficiently using the progress summary below:",
          "",
          "This summary was generated at 2026-11-28T12:36:19+02:00.",
          "",
          "# User Requests",
          "The following were user requests from the truncated conversation in chronological order:",
          "1. Release Context Tally v0.3.0 with handoff and What-If.",
        ].join("\n"),
      ),
      userInput(
        3,
        "<USER_REQUEST>\nShip it after polishing\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-28T15:20:00+02:00.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nModel changed.\n</USER_SETTINGS_CHANGE>",
      ),
    ]);

    const payload = buildHandoffSummary(
      makeInput({ transcriptPath, detectedWorkspaceDir: workspaceDir }),
    );

    assert.deepEqual(sectionLines(payload.markdown, "## Files"), [
      "- `src/handoff.ts` — edited",
      "- `handoff.md` — read",
    ]);
    assert.deepEqual(sectionLines(payload.markdown, "## Commands"), [
      "- `git status --porcelain && npm test`",
      "- `git add a.ts; if ($LASTEXIT…`",
    ]);
    assert.equal(
      sectionBody(payload.markdown, "## Goal"),
      "1. Release Context Tally v0.3.0 with handoff and What-If.",
    );
    assert.deepEqual(sectionLines(payload.markdown, "## Recent requests"), [
      "- Initial task description",
      "- Ship it after polishing",
    ]);
    assert.equal(payload.markdown.includes("<USER_REQUEST>"), false);
    assert.equal(payload.markdown.includes("<ADDITIONAL_METADATA>"), false);
    assert.equal(payload.markdown.includes("<USER_SETTINGS_CHANGE>"), false);
    assert.equal(payload.markdown.includes("Resuming from a compaction"), false);
  });
});
