import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_IMAGE_TOKENS,
  MAX_ACTIVE_READ_BYTES,
  MAX_FULL_TEXT_INDEXES,
  MAX_TRANSCRIPT_CACHE_ENTRIES,
  TranscriptCache,
  estimateMediaTokens,
  unwrapToolArgString,
} from "../src/server/transcript.ts";
import type { TranscriptAnalysis } from "../src/server/transcript.ts";
import { estimateTokensFromChars } from "../src/server/tokens.ts";

const temporaryDirectories: string[] = [];
const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);

function makeTranscript(): { directory: string; file: string } {
  const directory = mkdtempSync(path.join(tmpdir(), "context-tally-transcript-"));
  temporaryDirectories.push(directory);
  return { directory, file: path.join(directory, "transcript.jsonl") };
}

/** Mimics `brain/<id>/.system_generated/logs/transcript.jsonl`. */
function makeNestedTranscript(): { directory: string; chatDir: string; file: string } {
  const directory = mkdtempSync(path.join(tmpdir(), "context-tally-transcript-"));
  temporaryDirectories.push(directory);
  const chatDir = path.join(directory, "brain", "chat-1");
  const logsDir = path.join(chatDir, ".system_generated", "logs");
  mkdirSync(logsDir, { recursive: true });
  return { directory, chatDir, file: path.join(logsDir, "transcript.jsonl") };
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function createdAt(step: number): string {
  return new Date(BASE_TIME + step * 1000).toISOString();
}

function userInput(step: number, content: string, media?: unknown[]): Record<string, unknown> {
  return {
    step_index: step,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    status: "DONE",
    created_at: createdAt(step),
    content,
    ...(media === undefined ? {} : { media }),
  };
}

type PlannerOptions = {
  model?: string;
  input?: number;
  cache?: number;
  output?: number;
  content?: string;
  thinking?: string;
  toolCalls?: unknown[];
  truncated?: string[];
};

function planner(step: number, options: PlannerOptions = {}): Record<string, unknown> {
  const record: Record<string, unknown> = {
    step_index: step,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: createdAt(step),
  };
  if (options.model !== undefined) record.model = options.model;
  if (options.input !== undefined) record.input_tokens = options.input;
  if (options.cache !== undefined) record.cache_read_tokens = options.cache;
  if (options.output !== undefined) record.output_tokens = options.output;
  if (options.content !== undefined) record.content = options.content;
  if (options.thinking !== undefined) record.thinking = options.thinking;
  if (options.toolCalls !== undefined) record.tool_calls = options.toolCalls;
  if (options.truncated !== undefined) record.truncated_fields = options.truncated;
  return record;
}

function generic(
  step: number,
  content: string,
  media?: unknown[],
  truncated?: string[],
): Record<string, unknown> {
  return {
    step_index: step,
    source: "MODEL",
    type: "GENERIC",
    status: "DONE",
    created_at: createdAt(step),
    content,
    ...(media === undefined ? {} : { media }),
    ...(truncated === undefined ? {} : { truncated_fields: truncated }),
  };
}

function systemMessage(step: number, content: string): Record<string, unknown> {
  return {
    step_index: step,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    created_at: createdAt(step),
    content,
  };
}

type CheckpointOptions = { input?: number; cache?: number; output?: number; truncated?: string[] };

function checkpoint(
  step: number,
  content: string,
  options: CheckpointOptions = {},
): Record<string, unknown> {
  const record: Record<string, unknown> = {
    step_index: step,
    source: "SYSTEM",
    type: "CHECKPOINT",
    status: "DONE",
    created_at: createdAt(step),
    content,
  };
  if (options.input !== undefined) record.input_tokens = options.input;
  if (options.cache !== undefined) record.cache_read_tokens = options.cache;
  if (options.output !== undefined) record.output_tokens = options.output;
  if (options.truncated !== undefined) record.truncated_fields = options.truncated;
  return record;
}

function writeRecords(file: string, records: readonly unknown[]): void {
  writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
}

function analyze(file: string) {
  return new TranscriptCache().analyze(file);
}

/** Writes a PNG header with the given dimensions (enough for IHDR parsing). */
function writeSyntheticPng(file: string, width: number, height: number): void {
  const buffer = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8); // IHDR chunk length.
  buffer.write("IHDR", 12, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  buffer[24] = 8; // Bit depth.
  buffer[25] = 2; // Colour type.
  buffer.writeUInt32BE(0, 29); // CRC placeholder.
  writeFileSync(file, buffer);
}

/** Writes a JPEG header with APP0 + SOF0 segments. */
function writeSyntheticJpeg(file: string, width: number, height: number): void {
  const app0 = Buffer.alloc(18);
  app0.writeUInt16BE(0xffe0, 0);
  app0.writeUInt16BE(16, 2);
  app0.write("JFIF\0", 4, "ascii");

  const sof0 = Buffer.alloc(19);
  sof0.writeUInt16BE(0xffc0, 0);
  sof0.writeUInt16BE(17, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 3;

  writeFileSync(
    file,
    Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof0, Buffer.from([0xff, 0xd9])]),
  );
}

/** Writes a JPEG whose marker codes are preceded by extra 0xFF fill bytes. */
function writeSyntheticJpegWithFill(file: string, width: number, height: number): void {
  const app0 = Buffer.alloc(19);
  app0[0] = 0xff;
  app0[1] = 0xff;
  app0[2] = 0xe0;
  app0.writeUInt16BE(16, 3);
  app0.write("JFIF\0", 5, "ascii");

  const sof0 = Buffer.alloc(21);
  sof0[0] = 0xff;
  sof0[1] = 0xff;
  sof0[2] = 0xff;
  sof0[3] = 0xc0;
  sof0.writeUInt16BE(17, 4);
  sof0[6] = 8;
  sof0.writeUInt16BE(height, 7);
  sof0.writeUInt16BE(width, 9);
  sof0[11] = 3;

  writeFileSync(
    file,
    Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof0, Buffer.from([0xff, 0xd9])]),
  );
}

describe("transcript generations", () => {
  it("gen1: no tokens, no usage, no fabricated window", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      systemMessage(0, "system rules"),
      userInput(1, "hello"),
      planner(2, { thinking: "deep thought", content: "final answer" }),
      generic(3, "tool output"),
    ]);

    const result = analyze(file);
    assert.equal(result.generation, "gen1");
    assert.equal(result.isPartial, false);
    assert.equal(result.hasCheckpoint, false);
    assert.equal(result.model, null);
    assert.equal(result.lastUsage, null);
    assert.equal(result.lastTurnHitRate, null);
    assert.deepEqual(result.activePlannerSteps, []);
    assert.equal(result.userTextChars, 5);
    assert.equal(result.assistantTextChars, "final answer".length);
    assert.equal(result.thinkingChars, "deep thought".length);
    assert.equal(result.toolResultChars, "tool output".length);
    assert.equal(result.systemMessageChars, "system rules".length);
    assert.equal(result.firstStep, null);
    assert.equal(result.firstActiveStep, null);
  });

  it("gen2: tokens without a model", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "q"),
      planner(1, { input: 1000, cache: 900, output: 50 }),
      planner(2, { input: 2000, cache: 0, output: 10 }),
    ]);

    const result = analyze(file);
    assert.equal(result.generation, "gen2");
    assert.equal(result.model, null);
    assert.equal(result.modelInheritedBeforeCheckpoint, false);
    assert.deepEqual(result.lastUsage, {
      inputTokens: 2000,
      cacheReadTokens: 0,
      outputTokens: 10,
      stepIndex: 2,
      createdAt: createdAt(2),
    });
    assert.equal(result.lastTurnHitRate, 0);
    assert.equal(result.activePlannerSteps.length, 2);
    assert.deepEqual(result.firstStep, {
      stepIndex: 1,
      totalTokens: 1900,
      userTextChars: 1,
      userMediaTokens: 0,
      model: null,
      createdAt: createdAt(1),
    });
    assert.equal(result.firstActiveStep?.stepIndex, 1);
  });

  it("gen3: tokens and model", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "q"),
      planner(1, { model: "gemini-4-neon-xhigh", input: 1000, cache: 500, output: 20 }),
    ]);

    const result = analyze(file);
    assert.equal(result.generation, "gen3");
    assert.equal(result.model, "gemini-4-neon-xhigh");
    assert.equal(result.lastTurnHitRate, 500 / 1500);
    assert.deepEqual(result.activePlannerSteps, [
      {
        stepIndex: 1,
        inputTokens: 1000,
        cacheReadTokens: 500,
        outputTokens: 20,
        model: "gemini-4-neon-xhigh",
        createdAt: createdAt(1),
      },
    ]);
  });

  it("redacts secrets smuggled into the model field", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      planner(1, { model: "sk-ABCDEFGH12345678", input: 1000, cache: 0 }),
    ]);

    assert.equal(analyze(file).model, "[redacted]");
  });

  it("empty file: unknown generation and zeroed metrics", () => {
    const { file } = makeTranscript();
    writeFileSync(file, "", "utf8");

    const result = analyze(file);
    assert.equal(result.generation, "unknown");
    assert.equal(result.isPartial, false);
    assert.equal(result.hasCheckpoint, false);
    assert.equal(result.lastUsage, null);
    assert.equal(result.userTextChars, 0);
    assert.equal(result.mediaCount, 0);
    assert.equal(result.firstStep, null);
  });
});

describe("checkpoints", () => {
  it("starts the active window after the last checkpoint", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "first user"),
      planner(1, { model: "gemini-4-neon", input: 1000, cache: 0, output: 10 }),
      generic(2, "before cp result"),
      checkpoint(3, "SUMMARY OF HISTORY"),
      userInput(4, "post cp question"),
      planner(5, { model: "gemini-4-neon", input: 2000, cache: 1500, output: 20 }),
      generic(6, "post result"),
    ]);

    const result = analyze(file);
    assert.equal(result.hasCheckpoint, true);
    assert.equal(result.checkpointStepIndex, 3);
    assert.equal(result.checkpointContentChars, "SUMMARY OF HISTORY".length);
    assert.equal(result.userTextChars, "post cp question".length);
    assert.equal(result.assistantTextChars, 0);
    assert.equal(result.toolResultChars, "post result".length);
    assert.deepEqual(result.activePlannerSteps, [
      {
        stepIndex: 5,
        inputTokens: 2000,
        cacheReadTokens: 1500,
        outputTokens: 20,
        model: "gemini-4-neon",
        createdAt: createdAt(5),
      },
    ]);
    assert.equal(result.lastUsage?.stepIndex, 5);
    assert.equal(result.model, "gemini-4-neon");
    assert.equal(result.modelInheritedBeforeCheckpoint, false);
    // First step calibration survives the checkpoint reset.
    assert.equal(result.firstStep?.stepIndex, 1);
    assert.equal(result.firstStep?.totalTokens, 1000);
  });

  it("never treats a CHECKPOINT with tokens as a working turn", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "q"),
      planner(1, { input: 1000, cache: 0, output: 10 }),
      checkpoint(2, "CP", { input: 5000, cache: 4000, output: 900 }),
    ]);

    const result = analyze(file);
    assert.equal(result.hasCheckpoint, true);
    assert.equal(result.checkpointStepIndex, 2);
    assert.equal(result.checkpointContentChars, 2);
    assert.deepEqual(result.activePlannerSteps, []);
    assert.equal(result.lastUsage?.stepIndex, 1);
    assert.equal(result.lastUsage?.inputTokens, 1000);
  });

  it("handles two checkpoints in a row", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "q"),
      planner(1, { model: "gemini-4-neon", input: 1000, cache: 0 }),
      checkpoint(2, "first cp"),
      userInput(3, "between cp"),
      checkpoint(4, "SECOND CP CONTENT"),
      userInput(5, "after"),
      planner(6, { model: "gemini-4-neon", input: 2000, cache: 1800 }),
    ]);

    const result = analyze(file);
    assert.equal(result.checkpointStepIndex, 4);
    assert.equal(result.checkpointContentChars, "SECOND CP CONTENT".length);
    assert.equal(result.userTextChars, "after".length);
    assert.deepEqual(result.activePlannerSteps.map((step) => step.stepIndex), [6]);
    assert.equal(result.model, "gemini-4-neon");
  });

  it("inherits a model from before the checkpoint and flags it", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "q"),
      planner(1, { model: "gemini-4-neon", input: 1000, cache: 0 }),
      checkpoint(2, "cp"),
      userInput(3, "next"),
      planner(4, { input: 2000, cache: 100 }),
    ]);

    const result = analyze(file);
    assert.equal(result.generation, "gen3");
    assert.equal(result.model, "gemini-4-neon");
    assert.equal(result.modelInheritedBeforeCheckpoint, true);
    assert.deepEqual(result.activePlannerSteps.map((step) => step.stepIndex), [4]);
  });

  it("prefers a model found after the checkpoint", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      planner(1, { model: "gemini-4-neon", input: 1000, cache: 0 }),
      checkpoint(2, "cp"),
      planner(3, { model: "claude-opus-5-5", input: 2000, cache: 0 }),
    ]);

    const result = analyze(file);
    assert.equal(result.model, "claude-opus-5-5");
    assert.equal(result.modelInheritedBeforeCheckpoint, false);
  });
});

describe("truncated content", () => {
  it("resolves content from transcript_full.jsonl", () => {
    const { directory, file } = makeTranscript();
    writeRecords(file, [
      planner(1, { input: 1000, cache: 0, content: "short...", truncated: ["content"] }),
    ]);
    writeRecords(path.join(directory, "transcript_full.jsonl"), [
      planner(1, { content: "FULL CONTENT LONGER" }),
    ]);

    const result = analyze(file);
    assert.equal(result.assistantTextChars, "FULL CONTENT LONGER".length);
  });

  it("silently falls back when transcript_full.jsonl is absent", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      planner(1, { input: 1000, cache: 0, content: "short...", truncated: ["content"] }),
    ]);

    const result = analyze(file);
    assert.equal(result.assistantTextChars, "short...".length);
  });

  it("resolves a truncated CHECKPOINT summary", () => {
    const { directory, file } = makeTranscript();
    writeRecords(file, [checkpoint(2, "cp short", { truncated: ["content"] })]);
    writeRecords(path.join(directory, "transcript_full.jsonl"), [
      checkpoint(2, "expanded checkpoint content"),
    ]);

    const result = analyze(file);
    assert.equal(result.checkpointContentChars, "expanded checkpoint content".length);
  });

  it("resolves truncated tool_calls from transcript_full.jsonl", () => {
    const { directory, file } = makeTranscript();
    writeRecords(file, [
      planner(1, {
        input: 1000,
        cache: 0,
        toolCalls: [{ name: "read_file", args: { Path: "/x" } }],
        truncated: ["tool_calls"],
      }),
      generic(2, "SKILL BODY"),
    ]);
    writeRecords(path.join(directory, "transcript_full.jsonl"), [
      planner(1, {
        toolCalls: [
          { name: "read_file", args: { Path: "/repo/.agents/SKILL.md", Note: "full" } },
        ],
      }),
    ]);

    const result = analyze(file);
    const fullArgs = JSON.stringify({ Path: "/repo/.agents/SKILL.md", Note: "full" });
    assert.equal(result.toolCallChars, "read_file".length + fullArgs.length);
    // The SKILL.md detection must use the untruncated arguments too.
    assert.equal(result.skillReadChars, "SKILL BODY".length);
  });

  it("resolves duplicate type#step_index entries in occurrence order", () => {
    const { directory, file } = makeTranscript();
    const firstFull = "A".repeat(100);
    const secondFull = "B".repeat(200);

    // Two truncated GENERIC records share step_index 5.
    writeRecords(file, [
      generic(5, "first truncated...", undefined, ["content"]),
      generic(5, "second truncated...", undefined, ["content"]),
    ]);
    writeRecords(path.join(directory, "transcript_full.jsonl"), [
      generic(5, firstFull),
      generic(5, secondFull),
    ]);

    const result = analyze(file);
    assert.equal(result.toolResultChars, firstFull.length + secondFull.length);
    // The old single-range map resolved both records to the second line.
    assert.notEqual(result.toolResultChars, secondFull.length * 2);
  });
});

describe("media", () => {
  it("estimates PNG tokens from IHDR and supports file:/// URIs", () => {
    const { directory, file } = makeTranscript();
    const png = path.join(directory, "screen.png");
    writeSyntheticPng(png, 1500, 1500);

    writeRecords(file, [
      userInput(0, "look", [{ mime_type: "image/png", uri: pathToFileURL(png).href }]),
      planner(1, { input: 1000, cache: 0 }),
    ]);

    const result = analyze(file);
    assert.equal(result.mediaCount, 1);
    assert.equal(result.mediaTokens, 3000);
    assert.equal(result.firstStep?.userMediaTokens, 3000);
  });

  it("detects JPEG by magic bytes despite a wrong mime_type", () => {
    const { directory, file } = makeTranscript();
    const jpeg = path.join(directory, "photo.jpg");
    writeSyntheticJpeg(jpeg, 1200, 800);
    const missing = path.join(directory, "gone.jpg");

    writeRecords(file, [
      userInput(0, "img", [{ mime_type: "image/png", uri: pathToFileURL(jpeg).href }]),
      generic(1, "shot", [{ mime_type: "image/png", uri: jpeg }]),
      generic(2, "gone", [{ mime_type: "image/jpeg", uri: missing }]),
    ]);

    const result = analyze(file);
    assert.equal(result.mediaCount, 3);
    // 1200x800 => 1280 tokens (twice), missing file => 560.
    assert.equal(result.mediaTokens, 1280 + 1280 + 560);
  });

  it("skips arbitrary 0xFF fill bytes before JPEG markers", () => {
    const { directory } = makeTranscript();
    const jpeg = path.join(directory, "filled.jpg");
    writeSyntheticJpegWithFill(jpeg, 640, 480);

    const tokens = estimateMediaTokens(jpeg, "image/jpeg", directory);
    // 640x480 => 410 tokens; the unparsed-dimensions fallback would be 560.
    assert.equal(tokens, Math.round((640 * 480) / 750));
    assert.notEqual(tokens, DEFAULT_IMAGE_TOKENS);
  });

  it("resolves relative .tempmediaStorage URIs against the conversation directory", () => {
    const { chatDir, file } = makeNestedTranscript();
    const mediaDir = path.join(chatDir, ".tempmediaStorage");
    mkdirSync(mediaDir, { recursive: true });
    writeSyntheticPng(path.join(mediaDir, "shot.png"), 1500, 1500);

    writeRecords(file, [
      userInput(0, "look", [
        { mime_type: "image/png", uri: ".tempmediaStorage/shot.png" },
      ]),
      planner(1, { input: 1000, cache: 0 }),
    ]);

    const result = analyze(file);
    assert.equal(result.mediaCount, 1);
    assert.equal(result.mediaTokens, 3000);
  });

  it("falls back to 560 tokens for absurd image dimensions", () => {
    const { directory, file } = makeTranscript();
    const png = path.join(directory, "huge.png");
    writeSyntheticPng(png, 0xffff_ffff, 100);

    writeRecords(file, [
      userInput(0, "look", [{ mime_type: "image/png", uri: png }]),
    ]);

    assert.equal(analyze(file).mediaTokens, 560);
  });

  it("reads media from the conversation dir and from a sibling chat under brain/", () => {
    const { directory, chatDir, file } = makeNestedTranscript();
    const ownDir = path.join(chatDir, ".tempmediaStorage");
    const siblingDir = path.join(directory, "brain", "chat-2", ".tempmediaStorage");
    mkdirSync(ownDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    const own = path.join(ownDir, "own.png");
    const sibling = path.join(siblingDir, "sibling.png");
    writeSyntheticPng(own, 1500, 1500);
    writeSyntheticPng(sibling, 1200, 800);

    writeRecords(file, [
      userInput(0, "look", [
        { mime_type: "image/png", uri: ".tempmediaStorage/own.png" },
        { mime_type: "image/png", uri: pathToFileURL(sibling).href },
      ]),
    ]);

    const result = analyze(file);
    assert.equal(result.mediaCount, 2);
    // 1500x1500 => 3000, 1200x800 => 1280; neither is the 560 fallback.
    assert.equal(result.mediaTokens, 3000 + 1280);
  });

  it("rejects files outside baseDir and outside brain/", () => {
    const { chatDir } = makeNestedTranscript();
    const external = mkdtempSync(path.join(tmpdir(), "context-tally-external-"));
    temporaryDirectories.push(external);
    const png = path.join(external, "outside.png");
    writeSyntheticPng(png, 1500, 1500);

    assert.equal(estimateMediaTokens(png, "image/png", chatDir), DEFAULT_IMAGE_TOKENS);
    assert.equal(
      estimateMediaTokens(pathToFileURL(png).href, "image/png", chatDir),
      DEFAULT_IMAGE_TOKENS,
    );
  });

  it("rejects UNC and network media URIs without touching the filesystem", () => {
    const { chatDir } = makeNestedTranscript();

    for (const uri of [
      "\\\\evil\\share\\x.png",
      "//evil/share/x.png",
      "file://evil/share/x.png",
    ]) {
      assert.equal(estimateMediaTokens(uri, "image/png", chatDir), DEFAULT_IMAGE_TOKENS, uri);
    }
  });

  it("requires an explicit baseDir before reading media", () => {
    const { directory } = makeTranscript();
    const png = path.join(directory, "screen.png");
    writeSyntheticPng(png, 1500, 1500);

    assert.equal(estimateMediaTokens(png, "image/png", null), DEFAULT_IMAGE_TOKENS);
    assert.equal(estimateMediaTokens(png, "image/png"), DEFAULT_IMAGE_TOKENS);
  });
});

describe("skill reads", () => {
  it("counts GENERIC answers to SKILL.md reads separately", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      planner(1, {
        input: 1000,
        cache: 0,
        toolCalls: [{ name: "read_file", args: { Path: "/repo/.agents/SKILL.md" } }],
      }),
      generic(2, "SKILL BODY TEXT"),
      generic(3, "OTHER TOOL RESULT"),
      planner(4, {
        input: 1200,
        cache: 1000,
        toolCalls: [{ name: "view_file", args: { AbsolutePath: "/repo/notes.md" } }],
      }),
      generic(5, "NOT SKILL"),
    ]);

    const result = analyze(file);
    assert.equal(result.skillReadChars, "SKILL BODY TEXT".length);
    assert.equal(
      result.toolResultChars,
      "SKILL BODY TEXT".length + "OTHER TOOL RESULT".length + "NOT SKILL".length,
    );
  });

  it("matches skill results positionally when SKILL.md is not the first call", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      planner(1, {
        input: 1000,
        cache: 0,
        toolCalls: [
          { name: "read_file", args: { Path: "/repo/a.md" } },
          { name: "read_file", args: { Path: "/repo/b.md" } },
          { name: "read_file", args: { Path: "/repo/.agents/SKILL.md" } },
        ],
      }),
      generic(2, "RESULT A"),
      generic(3, "RESULT B"),
      generic(4, "SKILL BODY"),
    ]);

    const result = analyze(file);
    assert.equal(result.skillReadChars, "SKILL BODY".length);
    assert.equal(
      result.toolResultChars,
      "RESULT A".length + "RESULT B".length + "SKILL BODY".length,
    );
  });
});

describe("incremental cache", () => {
  it("returns the cached snapshot without re-reading unchanged files", () => {
    const { file } = makeTranscript();
    const timestamp = new Date(1_700_000_000_000);
    const cache = new TranscriptCache();

    writeRecords(file, [
      userInput(0, "hello"),
      planner(1, { input: 1000, cache: 500, output: 10 }),
    ]);
    utimesSync(file, timestamp, timestamp);
    assert.equal(cache.analyze(file).lastUsage?.cacheReadTokens, 500);

    // Same byte size, same mtime, different content: a cache hit must win.
    writeRecords(file, [
      userInput(0, "hello"),
      planner(1, { input: 1000, cache: 999, output: 10 }),
    ]);
    utimesSync(file, timestamp, timestamp);
    assert.equal(cache.analyze(file).lastUsage?.cacheReadTokens, 500);

    // A fresh cache sees what is actually on disk.
    assert.equal(new TranscriptCache().analyze(file).lastUsage?.cacheReadTokens, 999);
  });

  it("parses only appended steps and resets on a new checkpoint", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "hello"),
      planner(1, { input: 1000, cache: 500, output: 10 }),
    ]);

    const cache = new TranscriptCache();
    const first = cache.analyze(file);
    assert.equal(first.activePlannerSteps.length, 1);

    appendFileSync(file, `${JSON.stringify(planner(2, { input: 2000, cache: 0, output: 5 }))}\n`);
    const appended = cache.analyze(file);
    assert.equal(appended.lastUsage?.stepIndex, 2);
    assert.equal(appended.lastUsage?.inputTokens, 2000);
    assert.equal(appended.activePlannerSteps.length, 2);
    assert.equal(appended.userTextChars, 5);
    assert.equal(appended.hasCheckpoint, false);

    appendFileSync(file, `${JSON.stringify(checkpoint(3, "cp summary"))}\n`);
    appendFileSync(
      file,
      `${JSON.stringify(
        planner(4, { model: "claude-opus-5-5", input: 3000, cache: 0, output: 7 }),
      )}\n`,
    );

    const afterCheckpoint = cache.analyze(file);
    assert.equal(afterCheckpoint.hasCheckpoint, true);
    assert.equal(afterCheckpoint.checkpointStepIndex, 3);
    assert.equal(afterCheckpoint.checkpointContentChars, "cp summary".length);
    assert.deepEqual(afterCheckpoint.activePlannerSteps, [
      {
        stepIndex: 4,
        inputTokens: 3000,
        cacheReadTokens: 0,
        outputTokens: 7,
        model: "claude-opus-5-5",
        createdAt: createdAt(4),
      },
    ]);
    assert.equal(afterCheckpoint.userTextChars, 0);
    assert.equal(afterCheckpoint.model, "claude-opus-5-5");
  });

  it("picks up a partially written last line on the next read", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "q"),
      planner(1, { input: 1000, cache: 0 }),
    ]);

    const cache = new TranscriptCache();
    assert.equal(cache.analyze(file).lastUsage?.stepIndex, 1);

    appendFileSync(
      file,
      '{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","input_tokens":2',
    );
    const partial = cache.analyze(file);
    assert.equal(partial.lastUsage?.stepIndex, 1);
    assert.equal(partial.activePlannerSteps.length, 1);

    appendFileSync(file, '000,"cache_read_tokens":0,"output_tokens":0}\n');
    const completed = cache.analyze(file);
    assert.equal(completed.lastUsage?.stepIndex, 2);
    assert.equal(completed.lastUsage?.inputTokens, 2000);
    assert.equal(completed.activePlannerSteps.length, 2);
  });

  it("calibrates firstStep when the first planner arrives in an appended step", () => {
    const { file } = makeTranscript();
    writeRecords(file, [userInput(0, "hello")]);

    const cache = new TranscriptCache();
    assert.equal(cache.analyze(file).firstStep, null);

    appendFileSync(
      file,
      `${JSON.stringify(planner(1, { model: "gemini-4-neon", input: 900, cache: 100 }))}\n`,
    );

    const incremental = cache.analyze(file);
    assert.deepEqual(incremental.firstStep, {
      stepIndex: 1,
      totalTokens: 1000,
      userTextChars: 5,
      userMediaTokens: 0,
      model: "gemini-4-neon",
      createdAt: createdAt(1),
    });
    assert.deepEqual(incremental.firstStep, new TranscriptCache().analyze(file).firstStep);
  });

  it("reparses from scratch when the file shrinks", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "a"),
      planner(1, { input: 1000, cache: 0 }),
      planner(2, { input: 2000, cache: 0 }),
      planner(3, { input: 3000, cache: 0 }),
    ]);

    const cache = new TranscriptCache();
    assert.equal(cache.analyze(file).lastUsage?.stepIndex, 3);

    writeRecords(file, [userInput(0, "a"), planner(1, { input: 1111, cache: 0 })]);
    const reparsed = cache.analyze(file);
    assert.equal(reparsed.lastUsage?.stepIndex, 1);
    assert.equal(reparsed.lastUsage?.inputTokens, 1111);
    assert.equal(reparsed.activePlannerSteps.length, 1);
  });
});

describe("large files", () => {
  it("keeps a checkpoint found inside the bounded tail", () => {
    const { file } = makeTranscript();
    const filler = "y".repeat(1200);
    const lines: string[] = [];

    for (let step = 0; step < 3600; step += 1) {
      lines.push(JSON.stringify(userInput(step, filler)));
    }
    lines.push(JSON.stringify(checkpoint(4000, "TAIL CHECKPOINT")));
    lines.push(JSON.stringify(userInput(4001, "after")));
    lines.push(
      JSON.stringify(
        planner(4002, { model: "gemini-4-neon", input: 50_000, cache: 1000, output: 3 }),
      ),
    );
    writeFileSync(file, `${lines.join("\n")}\n`, "utf8");

    assert.ok(statSync(file).size > MAX_ACTIVE_READ_BYTES);

    const result = new TranscriptCache().analyze(file);
    assert.equal(result.isPartial, false);
    assert.equal(result.hasCheckpoint, true);
    assert.equal(result.checkpointStepIndex, 4000);
    assert.equal(result.checkpointContentChars, "TAIL CHECKPOINT".length);
    assert.equal(result.userTextChars, "after".length);
    assert.deepEqual(result.activePlannerSteps.map((step) => step.stepIndex), [4002]);
    assert.equal(result.lastUsage?.inputTokens, 50_000);
  });

  it("matches a cold start when a warm file crosses the 4 MiB limit", () => {
    const { file } = makeTranscript();
    const filler = "q".repeat(800);
    const lines: string[] = [];
    for (let step = 0; step < 3500; step += 1) {
      lines.push(JSON.stringify(userInput(step, filler)));
    }
    writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
    assert.ok(statSync(file).size < MAX_ACTIVE_READ_BYTES);

    const cache = new TranscriptCache();
    const before = cache.analyze(file);
    assert.equal(before.isPartial, false);

    appendFileSync(file, `${JSON.stringify(userInput(3500, "z".repeat(1_000_000)))}\n`);
    assert.ok(statSync(file).size > MAX_ACTIVE_READ_BYTES);

    const warm = cache.analyze(file);
    const cold = new TranscriptCache().analyze(file);

    assert.equal(warm.isPartial, true);
    assert.equal(cold.isPartial, true);
    assert.equal(warm.userTextChars, cold.userTextChars);
    assert.equal(warm.hasCheckpoint, cold.hasCheckpoint);
  });

  it("keeps a checkpoint that starts exactly at the tail boundary", () => {
    const { file } = makeTranscript();
    const prefixLine = `${JSON.stringify(userInput(0, "p".repeat(400)))}\n`;
    const checkpointLine = `${JSON.stringify(checkpoint(5000, "cp at boundary"))}\n`;
    const tailTarget = MAX_ACTIVE_READ_BYTES - Buffer.byteLength(checkpointLine);

    const fillerHead =
      '{"step_index":6000,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-01-01T00:00:00.000Z","content":"';
    const fillerTail = '"}\n';
    const padding = tailTarget - Buffer.byteLength(fillerHead) - Buffer.byteLength(fillerTail);
    assert.ok(padding > 0);
    const filler = `${fillerHead}${"f".repeat(padding)}${fillerTail}`;
    assert.equal(Buffer.byteLength(filler), tailTarget);

    writeFileSync(file, `${prefixLine}${checkpointLine}${filler}`, "utf8");
    assert.equal(
      statSync(file).size,
      Buffer.byteLength(prefixLine) + MAX_ACTIVE_READ_BYTES,
    );

    const result = new TranscriptCache().analyze(file);
    assert.equal(result.hasCheckpoint, true);
    assert.equal(result.isPartial, false);
    assert.equal(result.checkpointStepIndex, 5000);
    assert.equal(result.checkpointContentChars, "cp at boundary".length);
    assert.equal(result.userTextChars, padding);
  });
});

describe("files without a trailing newline", () => {
  it("parses a single complete record", () => {
    const { file } = makeTranscript();
    writeFileSync(
      file,
      JSON.stringify(planner(1, { model: "gemini-4-neon", input: 1000, cache: 100 })),
      "utf8",
    );

    const result = analyze(file);
    assert.equal(result.generation, "gen3");
    assert.equal(result.lastUsage?.inputTokens, 1000);
    assert.equal(result.firstStep?.totalTokens, 1100);
  });
});

describe("partial data", () => {  it("reads a bounded tail and reports partial data for >4 MiB without a checkpoint", () => {
    const { file } = makeTranscript();
    const filler = "x".repeat(1200);
    const lines: string[] = [];

    for (let step = 0; step < 3600; step += 1) {
      lines.push(JSON.stringify(userInput(step, filler)));
    }
    lines.push(
      JSON.stringify(
        planner(3600, { model: "gpt-oss-120b", input: 123_456, cache: 1000, output: 42 }),
      ),
    );
    writeFileSync(file, `${lines.join("\n")}\n`, "utf8");

    assert.ok(
      statSync(file).size > MAX_ACTIVE_READ_BYTES,
      "fixture must exceed the active read limit",
    );

    const result = new TranscriptCache().analyze(file);
    assert.equal(result.isPartial, true);
    assert.equal(result.hasCheckpoint, false);
    assert.deepEqual(result.lastUsage, {
      inputTokens: 123_456,
      cacheReadTokens: 1000,
      outputTokens: 42,
      stepIndex: 3600,
      createdAt: createdAt(3600),
    });
    assert.equal(result.lastTurnHitRate, 1000 / 124_456);
    assert.equal(result.generation, "gen3");
    assert.equal(result.model, "gpt-oss-120b");
    assert.ok(result.userTextChars > 0);
    assert.equal(result.firstStep, null);
  });
});

describe("compaction statistics", () => {
  it("uses token-bearing checkpoints for before/after savings", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "first"),
      planner(1, { model: "gemini-4-neon", input: 900, cache: 100, output: 10 }),
      checkpoint(2, "summary", { input: 1000, cache: 0 }),
      userInput(3, "second"),
      planner(4, { model: "gemini-4-neon", input: 200, cache: 100, output: 5 }),
    ]);

    const result = analyze(file);
    assert.equal(result.compactionCount, 1);
    assert.equal(result.lastCompactionBeforeTokens, 1000);
    assert.equal(result.lastCompactionAfterTokens, 300);
    assert.equal(result.totalCompactionSavedTokens, 700);
    assert.equal(result.isPostCompaction, false);
  });

  it("falls back to the pre-checkpoint usage when the checkpoint has no tokens", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "first"),
      planner(1, { model: "gemini-4-neon", input: 900, cache: 100, output: 10 }),
      checkpoint(2, "summary"),
      userInput(3, "second"),
      planner(4, { model: "gemini-4-neon", input: 250, cache: 50, output: 5 }),
    ]);

    const result = analyze(file);
    assert.equal(result.lastCompactionBeforeTokens, 1000);
    assert.equal(result.lastCompactionAfterTokens, 300);
    assert.equal(result.totalCompactionSavedTokens, 700);
  });

  it("reports post-compaction when no working step followed the checkpoint", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "first"),
      planner(1, { model: "gemini-4-neon", input: 900, cache: 100, output: 10 }),
      checkpoint(2, "summary", { input: 1000, cache: 0 }),
    ]);

    const result = analyze(file);
    assert.equal(result.isPostCompaction, true);
    assert.deepEqual(result.activePlannerSteps, []);
    assert.equal(result.lastCompactionAfterTokens, null);
    assert.equal(result.lastCompactionBeforeTokens, 1000);
    // The pre-compaction usage remains available for the savings calculation.
    assert.equal(result.lastUsage?.inputTokens, 900);
  });

  it("counts several compactions but only totals observed savings", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "a"),
      planner(1, { input: 1000, cache: 0 }),
      checkpoint(2, "cp-1", { input: 1000, cache: 0 }),
      planner(3, { input: 300, cache: 0 }),
      checkpoint(4, "cp-2", { input: 300, cache: 0 }),
      planner(5, { input: 100, cache: 0 }),
    ]);

    const result = analyze(file);
    assert.equal(result.compactionCount, 2);
    assert.equal(result.lastCompactionBeforeTokens, 300);
    assert.equal(result.lastCompactionAfterTokens, 100);
    assert.equal(result.totalCompactionSavedTokens, 900);
  });
});

describe("top heavy steps", () => {
  it("keeps five redacted entries, sorted by weight, and resets on checkpoint", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "u".repeat(400)),
      planner(1, {
        model: "gemini-4-neon",
        input: 1000,
        cache: 0,
        content: "a".repeat(2000),
        thinking: "t".repeat(800),
        toolCalls: [
          {
            name: "read_file",
            args: {
              file_path: "C:\\tmp\\sk-ABCDEFGH12345678.txt",
              padding: "z".repeat(1500),
            },
          },
          { name: "list_dir", args: { path: "D:\\work\\repo\\src" } },
        ],
      }),
      generic(2, "r".repeat(4000)),
      generic(3, "s".repeat(100)),
    ]);

    const result = analyze(file);
    assert.equal(result.topHeavySteps.length, 5);
    const weights = result.topHeavySteps.map((step) => step.tokens);
    assert.deepEqual(weights, [...weights].sort((left, right) => right - left));

    for (const step of result.topHeavySteps) {
      assert.equal(step.estimated, true);
      assert.ok(step.tokens > 0);
      assert.equal(step.label.includes("ABCDEF"), false, step.label);
      assert.equal(step.label.includes("u".repeat(20)), false);
    }

    const labels = result.topHeavySteps.map((step) => step.label);
    assert.ok(labels.includes("User message"));
    assert.ok(labels.includes("Assistant reply"));
    assert.ok(labels.some((label) => label.startsWith("read_file")));

    writeRecords(file, [
      userInput(0, "u".repeat(400)),
      planner(1, { model: "gemini-4-neon", input: 1000, cache: 0 }),
      checkpoint(2, ""),
    ]);
    assert.deepEqual(analyze(file).topHeavySteps, []);
  });
});

describe("unicode character counts", () => {
  it("counts code points, not UTF-16 units, for user text and heavy steps", () => {
    const { file } = makeTranscript();
    writeRecords(file, [userInput(0, "😀".repeat(40))]);

    const result = analyze(file);
    // A single emoji is two UTF-16 code units but one code point.
    assert.equal(result.userTextChars, 40);
    assert.equal(result.topHeavySteps[0]?.kind, "user");
    assert.equal(result.topHeavySteps[0]?.tokens, estimateTokensFromChars(40));
    assert.equal(result.topHeavySteps[0]?.tokens, 10);
  });
});

/* -------------------------------------------------------------------------- */
/* v0.2.0 fields                                                              */
/* -------------------------------------------------------------------------- */

type SessionTotals = Pick<
  TranscriptAnalysis,
  | "sessionInputTokens"
  | "sessionCacheReadTokens"
  | "sessionOutputTokens"
  | "sessionPlannerSteps"
  | "sessionTotalsPartial"
>;

function sessionTotals(analysis: TranscriptAnalysis): SessionTotals {
  return {
    sessionInputTokens: analysis.sessionInputTokens,
    sessionCacheReadTokens: analysis.sessionCacheReadTokens,
    sessionOutputTokens: analysis.sessionOutputTokens,
    sessionPlannerSteps: analysis.sessionPlannerSteps,
    sessionTotalsPartial: analysis.sessionTotalsPartial,
  };
}

type TurnAndDriverState = Pick<
  TranscriptAnalysis,
  | "activeUserTurns"
  | "activeUserTurnSnapshots"
  | "lastStepDriver"
  | "systemMessageStepIndices"
  | "postCheckpointStepIndex"
  | "detectedWorkspaceDir"
>;

function turnAndDriverState(analysis: TranscriptAnalysis): TurnAndDriverState {
  return {
    activeUserTurns: analysis.activeUserTurns,
    activeUserTurnSnapshots: analysis.activeUserTurnSnapshots,
    lastStepDriver: analysis.lastStepDriver,
    systemMessageStepIndices: analysis.systemMessageStepIndices,
    postCheckpointStepIndex: analysis.postCheckpointStepIndex,
    detectedWorkspaceDir: analysis.detectedWorkspaceDir,
  };
}

/** Paths differ in case sensitivity between Windows and POSIX. */
function assertSamePath(actual: string | null, expected: string): void {
  if (actual === null) assert.fail(`expected ${expected}, got null`);
  if (process.platform === "win32") {
    assert.equal(actual.toLowerCase(), expected.toLowerCase());
    return;
  }
  assert.equal(actual, expected);
}

describe("planner step timestamps", () => {
  it("populates createdAt from created_at and reports null when omitted", () => {
    const { file } = makeTranscript();
    const withoutTimestamp: Record<string, unknown> = {
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      input_tokens: 2000,
      cache_read_tokens: 100,
      output_tokens: 5,
    };

    writeRecords(file, [
      userInput(0, "q"),
      planner(1, { input: 1000, cache: 0 }),
      withoutTimestamp,
    ]);

    const result = analyze(file);
    assert.deepEqual(result.activePlannerSteps.map((step) => step.stepIndex), [1, 2]);
    assert.equal(result.activePlannerSteps[0]?.createdAt, createdAt(1));
    assert.equal(result.activePlannerSteps[1]?.createdAt, null);
    assert.equal(result.lastUsage?.stepIndex, 2);
    assert.equal(result.lastUsage?.createdAt, null);
    assert.equal(result.firstActiveStep?.createdAt, createdAt(1));
    assert.equal(result.firstStep?.createdAt, createdAt(1));
  });
});

describe("session accumulators", () => {
  it("survives a checkpoint and ignores checkpoint tokens", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "q"),
      planner(1, { input: 1000, cache: 100, output: 10 }),
      planner(2, { input: 2000, cache: 200, output: 20 }),
      // Token-bearing checkpoint: it describes the prompt, it is not a turn.
      checkpoint(3, "cp", { input: 5000, cache: 4000, output: 900 }),
      userInput(4, "next"),
      planner(5, { input: 3000, cache: 300, output: 30 }),
    ]);

    const result = analyze(file);
    assert.deepEqual(result.activePlannerSteps.map((step) => step.stepIndex), [5]);
    assert.deepEqual(sessionTotals(result), {
      sessionInputTokens: 6000,
      sessionCacheReadTokens: 600,
      sessionOutputTokens: 60,
      sessionPlannerSteps: 3,
      sessionTotalsPartial: false,
    });
    // The checkpoint tokens never became usage.
    assert.equal(result.lastUsage?.stepIndex, 5);
    assert.equal(result.lastUsage?.inputTokens, 3000);
    assert.equal(result.lastUsage?.outputTokens, 30);
  });

  it("matches a cold parse when the session is appended in chunks", () => {
    const { file } = makeTranscript();
    const cache = new TranscriptCache();
    const expected: SessionTotals = {
      sessionInputTokens: 6000,
      sessionCacheReadTokens: 600,
      sessionOutputTokens: 60,
      sessionPlannerSteps: 3,
      sessionTotalsPartial: false,
    };

    writeRecords(file, [
      userInput(0, "q"),
      planner(1, { input: 1000, cache: 100, output: 10 }),
    ]);
    assert.deepEqual(sessionTotals(cache.analyze(file)), {
      sessionInputTokens: 1000,
      sessionCacheReadTokens: 100,
      sessionOutputTokens: 10,
      sessionPlannerSteps: 1,
      sessionTotalsPartial: false,
    });

    appendFileSync(
      file,
      `${JSON.stringify(planner(2, { input: 2000, cache: 200, output: 20 }))}\n`,
    );
    appendFileSync(
      file,
      `${JSON.stringify(checkpoint(3, "cp", { input: 5000, cache: 4000 }))}\n`,
    );
    appendFileSync(file, `${JSON.stringify(userInput(4, "next"))}\n`);
    appendFileSync(
      file,
      `${JSON.stringify(planner(5, { input: 3000, cache: 300, output: 30 }))}\n`,
    );

    const warm = cache.analyze(file);
    const cold = new TranscriptCache().analyze(file);
    assert.deepEqual(sessionTotals(warm), expected);
    assert.deepEqual(sessionTotals(warm), sessionTotals(cold));
  });

  it("flags partial session totals for >4 MiB even with a checkpoint in the tail", () => {
    const { file } = makeTranscript();
    const filler = "y".repeat(1200);
    const lines: string[] = [];
    for (let step = 0; step < 3600; step += 1) {
      lines.push(JSON.stringify(userInput(step, filler)));
    }
    lines.push(JSON.stringify(checkpoint(4000, "TAIL CHECKPOINT")));
    lines.push(JSON.stringify(userInput(4001, "after")));
    lines.push(
      JSON.stringify(planner(4002, { input: 50_000, cache: 1000, output: 3 })),
    );
    writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
    assert.ok(statSync(file).size > MAX_ACTIVE_READ_BYTES);

    const result = new TranscriptCache().analyze(file);
    // The checkpoint bounds the active window, so the window itself is whole.
    assert.equal(result.isPartial, false);
    assert.equal(result.hasCheckpoint, true);
    // The whole session still starts before the read window.
    assert.equal(result.sessionTotalsPartial, true);
    // Actual behavior: the session counters only cover the bytes that were read.
    assert.equal(result.sessionPlannerSteps, 1);
    assert.equal(result.sessionInputTokens, 50_000);
    assert.equal(result.sessionCacheReadTokens, 1000);
    assert.equal(result.sessionOutputTokens, 3);
  });
});

describe("last step driver", () => {
  it("reports the heaviest earlier step, never the newest planner output", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "q"),
      planner(1, {
        input: 1000,
        cache: 0,
        content: "a".repeat(100),
        thinking: "t".repeat(50),
        toolCalls: [{ name: "read_file", args: { file_path: "D:\\work\\repo\\a.ts" } }],
      }),
      generic(2, "r".repeat(4000)),
      planner(3, { input: 2000, cache: 0, content: "z".repeat(9000) }),
    ]);

    const result = analyze(file);
    assert.deepEqual(result.lastStepDriver, {
      label: "Result: read_file: a.ts",
      kind: "tool_result",
      tokens: estimateTokensFromChars(4000),
    });
    // Step 3's own 9000-char answer is heavier, but it feeds the *next* request.
    assert.ok(estimateTokensFromChars(9000) > (result.lastStepDriver?.tokens ?? 0));
  });

  it("can report a previous planner reply or the user message", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "u".repeat(400)),
      planner(1, { input: 1000, cache: 0 }),
      planner(2, { input: 2000, cache: 0, content: "b".repeat(4000) }),
      planner(3, { input: 3000, cache: 0 }),
    ]);
    assert.deepEqual(analyze(file).lastStepDriver, {
      label: "Assistant reply",
      kind: "assistant",
      tokens: estimateTokensFromChars(4000),
    });

    const { file: firstFile } = makeTranscript();
    writeRecords(firstFile, [
      userInput(0, "u".repeat(400)),
      planner(1, { input: 1000, cache: 0 }),
    ]);
    assert.deepEqual(analyze(firstFile).lastStepDriver, {
      label: "User message",
      kind: "user",
      tokens: estimateTokensFromChars(400),
    });
  });

  it("resets to null on a checkpoint", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "q"),
      planner(1, { input: 1000, cache: 0, content: "a".repeat(2000) }),
      checkpoint(2, "summary of the conversation"),
    ]);

    const result = analyze(file);
    assert.equal(result.lastStepDriver, null);
    assert.deepEqual(result.activeUserTurnSnapshots, []);
    assert.equal(result.activeUserTurns, 0);
  });

  it("redacts secrets in driver labels and model switches", () => {
    const { file } = makeTranscript();
    const secretArgs = { file_path: "C:\\tmp\\sk-ABCDEFGH12345678.txt" };
    writeRecords(file, [
      userInput(0, "q"),
      planner(1, {
        input: 1000,
        cache: 0,
        toolCalls: [{ name: "read_file", args: secretArgs }],
      }),
      generic(2, "result body"),
      planner(3, { model: "sk-SECRETMODEL9999", input: 2000, cache: 0 }),
    ]);

    const result = analyze(file);
    const driver = result.lastStepDriver;
    assert.ok(driver !== null);
    assert.equal(driver.kind, "tool_call");
    assert.equal(driver.label, "read_file: [redacted].txt");
    assert.equal(
      driver.tokens,
      estimateTokensFromChars("read_file".length + JSON.stringify(secretArgs).length),
    );
    assert.equal(result.model, "[redacted]");
    assert.equal(result.lastUsage?.stepIndex, 3);

    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes("ABCDEFGH"), false, serialized);
    assert.equal(serialized.includes("SECRETMODEL"), false, serialized);
  });

  it("reports the checkpoint summary as the driver of the first request after it", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      userInput(0, "q"),
      planner(1, { input: 1000, cache: 0, content: "a".repeat(4000) }),
      checkpoint(2, "c".repeat(400)),
      planner(3, { input: 2000, cache: 0 }),
    ]);

    // Actual behavior: `lastStepDriver` is null right after the checkpoint, but
    // the summary is recorded as a candidate for the next request and can win.
    assert.deepEqual(analyze(file).lastStepDriver, {
      label: "Checkpoint summary",
      kind: "checkpoint",
      tokens: estimateTokensFromChars(400),
    });
  });

  it("matches a cold parse after incremental appends", () => {
    const { file } = makeTranscript();
    const cache = new TranscriptCache();
    writeRecords(file, [
      userInput(0, "q"),
      planner(1, { input: 1000, cache: 0, content: "a".repeat(400) }),
    ]);
    cache.analyze(file);

    appendFileSync(file, `${JSON.stringify(generic(2, "r".repeat(800)))}\n`);
    appendFileSync(file, `${JSON.stringify(planner(3, { input: 2000, cache: 0 }))}\n`);

    const warm = cache.analyze(file);
    const cold = new TranscriptCache().analyze(file);
    assert.deepEqual(warm.lastStepDriver, cold.lastStepDriver);
    assert.deepEqual(warm.lastStepDriver, {
      label: "Tool result",
      kind: "tool_result",
      tokens: estimateTokensFromChars(800),
    });
  });
});

describe("active user turns", () => {
  it("keeps one snapshot per user turn and updates it across a tool loop", () => {
    const { file } = makeTranscript();
    const cache = new TranscriptCache();
    writeRecords(file, [
      userInput(0, "q1"),
      planner(1, {
        input: 1000,
        cache: 0,
        toolCalls: [{ name: "read_file", args: { file_path: "D:\\work\\repo\\a.ts" } }],
      }),
      generic(2, "result"),
      planner(3, { input: 1500, cache: 200 }),
      planner(4, { input: 2500, cache: 500 }),
    ]);

    const first = cache.analyze(file);
    assert.equal(first.activeUserTurns, 1);
    // Each token-bearing step updates the snapshot of the current turn.
    assert.deepEqual(first.activeUserTurnSnapshots, [3000]);

    appendFileSync(file, `${JSON.stringify(userInput(5, "q2"))}\n`);
    appendFileSync(file, `${JSON.stringify(planner(6, { input: 4000, cache: 0 }))}\n`);
    const second = cache.analyze(file);
    assert.equal(second.activeUserTurns, 2);
    assert.deepEqual(second.activeUserTurnSnapshots, [3000, 4000]);

    // A trailing user input starts a turn but has no reply to snapshot yet.
    appendFileSync(file, `${JSON.stringify(userInput(7, "q3"))}\n`);
    const trailing = cache.analyze(file);
    assert.equal(trailing.activeUserTurns, 3);
    assert.deepEqual(trailing.activeUserTurnSnapshots, [3000, 4000]);
    assert.equal(trailing.activeUserTurnSnapshots.length, trailing.activeUserTurns - 1);

    const cold = new TranscriptCache().analyze(file);
    assert.deepEqual(
      {
        activeUserTurns: trailing.activeUserTurns,
        activeUserTurnSnapshots: trailing.activeUserTurnSnapshots,
      },
      {
        activeUserTurns: cold.activeUserTurns,
        activeUserTurnSnapshots: cold.activeUserTurnSnapshots,
      },
    );

    appendFileSync(file, `${JSON.stringify(checkpoint(8, "cp"))}\n`);
    const afterCheckpoint = cache.analyze(file);
    assert.equal(afterCheckpoint.activeUserTurns, 0);
    assert.deepEqual(afterCheckpoint.activeUserTurnSnapshots, []);
  });
});

describe("system messages and post-checkpoint step", () => {
  it("limits system indices to the active window and tracks the first post-checkpoint step", () => {
    const { file } = makeTranscript();
    const cache = new TranscriptCache();
    writeRecords(file, [
      systemMessage(0, "sys-0"),
      userInput(1, "q"),
      systemMessage(2, "sys-2"),
      planner(3, { input: 1000, cache: 0 }),
      checkpoint(4, "cp-1"),
      systemMessage(5, "sys-5"),
      userInput(6, "q2"),
      planner(7, { input: 2000, cache: 100 }),
      systemMessage(8, "sys-8"),
      planner(9, { input: 3000, cache: 100 }),
    ]);

    const first = cache.analyze(file);
    assert.equal(first.checkpointStepIndex, 4);
    assert.deepEqual(first.systemMessageStepIndices, [5, 8]);
    assert.equal(first.postCheckpointStepIndex, 7);
    assert.equal(first.systemMessageChars, "sys-5".length + "sys-8".length);

    appendFileSync(file, `${JSON.stringify(checkpoint(10, "cp-2"))}\n`);
    const afterSecondCheckpoint = cache.analyze(file);
    assert.equal(afterSecondCheckpoint.checkpointStepIndex, 10);
    assert.deepEqual(afterSecondCheckpoint.systemMessageStepIndices, []);
    assert.equal(afterSecondCheckpoint.postCheckpointStepIndex, null);

    appendFileSync(file, `${JSON.stringify(planner(11, { input: 4000, cache: 0 }))}\n`);
    appendFileSync(file, `${JSON.stringify(systemMessage(12, "sys-12"))}\n`);
    appendFileSync(file, `${JSON.stringify(planner(13, { input: 5000, cache: 0 }))}\n`);

    const last = cache.analyze(file);
    assert.deepEqual(last.systemMessageStepIndices, [12]);
    // The second post-checkpoint planner must not overwrite the first.
    assert.equal(last.postCheckpointStepIndex, 11);
    assert.equal(last.systemMessageChars, "sys-12".length);
  });

  it("does not set postCheckpointStepIndex for a planner without tokens", () => {
    const { file } = makeTranscript();
    writeRecords(file, [checkpoint(0, "cp"), planner(1, { content: "draft" })]);

    const result = analyze(file);
    assert.equal(result.hasCheckpoint, true);
    assert.equal(result.postCheckpointStepIndex, null);
    assert.deepEqual(result.activePlannerSteps, []);
  });
});

describe("detected workspace directory", () => {
  it("walks up from the common directory to a package.json marker", () => {
    const { directory, file } = makeTranscript();
    const project = path.join(directory, "project");
    const sourceDir = path.join(project, "src");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(path.join(project, "package.json"), "{}", "utf8");

    writeRecords(file, [
      userInput(0, "q"),
      planner(1, {
        input: 1000,
        cache: 0,
        toolCalls: [
          { name: "read_file", args: { file_path: path.join(sourceDir, "a.ts") } },
          { name: "view_file", args: { AbsolutePath: path.join(sourceDir, "b.ts") } },
          { name: "read_file", args: { uri: pathToFileURL(path.join(sourceDir, "c.ts")).href } },
          { name: "grep", args: { Cwd: sourceDir } },
        ],
      }),
    ]);

    assertSamePath(analyze(file).detectedWorkspaceDir, project);
  });

  it("accepts a GEMINI.md marker", () => {
    const { directory, file } = makeTranscript();
    const repo = path.join(directory, "repo");
    mkdirSync(path.join(repo, "src", "nested"), { recursive: true });
    writeFileSync(path.join(repo, "GEMINI.md"), "# rules", "utf8");

    writeRecords(file, [
      planner(1, {
        input: 1000,
        cache: 0,
        toolCalls: [
          { name: "read_file", args: { file_path: path.join(repo, "src", "a.ts") } },
          { name: "read_file", args: { file_path: path.join(repo, "src", "nested", "b.ts") } },
        ],
      }),
    ]);

    assertSamePath(analyze(file).detectedWorkspaceDir, repo);
  });

  it("ignores metadata, SKILL.md, relative and secret paths", () => {
    const { directory, file } = makeTranscript();
    mkdirSync(path.join(directory, "docs"), { recursive: true });

    writeRecords(file, [
      userInput(0, "q"),
      planner(1, {
        input: 1000,
        cache: 0,
        toolCalls: [
          {
            name: "read_file",
            args: { file_path: path.join(directory, ".gemini", "notes.md") },
          },
          {
            name: "read_file",
            args: { file_path: path.join(directory, "docs", "SKILL.md") },
          },
          { name: "read_file", args: { file_path: path.join("relative", "notes.md") } },
          {
            name: "read_file",
            args: { file_path: path.join(directory, "sk-ABCDEFGH12345678", "a.md") },
          },
          {
            name: "read_file",
            args: { file_path: path.join(directory, "Bearer tok12345", "b.md") },
          },
          { name: "read_file", args: { AbsolutePath: "file:///C:/work/repo/.gemini/x/y.md" } },
        ],
      }),
    ]);

    assert.equal(analyze(file).detectedWorkspaceDir, null);
  });

  it("falls back to the common ancestor when it does not exist on disk", () => {
    const { directory, file } = makeTranscript();
    const ghost = path.join(directory, "ghost");

    writeRecords(file, [
      planner(1, {
        input: 1000,
        cache: 0,
        toolCalls: [
          { name: "read_file", args: { file_path: path.join(ghost, "src", "a.ts") } },
          { name: "read_file", args: { file_path: path.join(ghost, "lib", "b.ts") } },
        ],
      }),
    ]);

    assert.equal(existsSync(ghost), false);
    assertSamePath(analyze(file).detectedWorkspaceDir, ghost);
  });

  it("survives a checkpoint and matches a cold parse", () => {
    const { directory, file } = makeTranscript();
    const project = path.join(directory, "project");
    mkdirSync(path.join(project, "src"), { recursive: true });
    writeFileSync(path.join(project, "package.json"), "{}", "utf8");

    const cache = new TranscriptCache();
    writeRecords(file, [
      userInput(0, "q"),
      planner(1, {
        input: 1000,
        cache: 0,
        toolCalls: [
          { name: "read_file", args: { file_path: path.join(project, "src", "a.ts") } },
        ],
      }),
      checkpoint(2, "cp"),
    ]);
    cache.analyze(file);

    appendFileSync(file, `${JSON.stringify(userInput(3, "next"))}\n`);
    appendFileSync(
      file,
      `${JSON.stringify(
        planner(4, {
          input: 2000,
          cache: 0,
          toolCalls: [
            { name: "view_file", args: { file_path: path.join(project, "src", "b.ts") } },
          ],
        }),
      )}\n`,
    );

    const warm = cache.analyze(file);
    const cold = new TranscriptCache().analyze(file);
    assertSamePath(warm.detectedWorkspaceDir, project);
    assert.deepEqual(warm.detectedWorkspaceDir, cold.detectedWorkspaceDir);
    assert.deepEqual(turnAndDriverState(warm), turnAndDriverState(cold));
  });

  it("unwraps JSON-encoded tool argument paths and prefers the dominant workspace marker root", () => {
    const { directory, file } = makeTranscript();
    const vault = path.join(directory, "vault", "notes");
    const repo = path.join(directory, "work", "repo");
    const srcDir = path.join(repo, "src");
    const testDir = path.join(repo, "test");
    mkdirSync(vault, { recursive: true });
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(testDir, { recursive: true });
    writeFileSync(path.join(repo, "package.json"), "{}", "utf8");

    writeRecords(file, [
      userInput(0, "q"),
      planner(1, {
        input: 1000,
        cache: 0,
        toolCalls: [
          { name: "read_file", args: { Path: JSON.stringify(path.join(vault, "handoff.md")) } },
          { name: "read_file", args: { Path: JSON.stringify(path.join(srcDir, "index.ts")) } },
          { name: "edit_file", args: { Path: JSON.stringify(path.join(testDir, "index.test.ts")) } },
        ],
      }),
    ]);

    const analysis = analyze(file);
    assertSamePath(analysis.detectedWorkspaceDir, repo);
    assert.ok(
      analysis.topHeavySteps.some((step) => step.label === "read_file: index.ts"),
      `expected clean basename without trailing quote, got: ${analysis.topHeavySteps.map((s) => s.label).join(", ")}`,
    );
  });

  it("unwraps JSON-quoted strings and truncated JSON strings without breaking shell quotes", () => {
    assert.equal(unwrapToolArgString('"D:\\\\repo\\\\src\\\\app.ts"'), "D:\\repo\\src\\app.ts");
    assert.equal(unwrapToolArgString('"git commit -m \\"fix: ok\\""'), 'git commit -m "fix: ok"');
    assert.equal(
      unwrapToolArgString('"git add a.ts; Write-Output \\"ok\\"; more…'),
      'git add a.ts; Write-Output "ok"; more…',
    );
    assert.equal(
      unwrapToolArgString('"C:\\Program Files\\nodejs\\node.exe" script.js'),
      '"C:\\Program Files\\nodejs\\node.exe" script.js',
    );
    assert.equal(unwrapToolArgString("plain/path.ts"), "plain/path.ts");
  });

  it("treats mixed-case spellings of one directory as the same workspace", (context) => {
    // macOS ships APFS case-insensitive by default (like NTFS); on a
    // case-sensitive filesystem the spellings are genuinely distinct.
    if (process.platform !== "win32" && process.platform !== "darwin") {
      context.skip("the default filesystem is case-sensitive on this platform");
      return;
    }
    const { directory, file } = makeTranscript();
    const project = path.join(directory, "Project");
    mkdirSync(path.join(project, "src"), { recursive: true });
    writeFileSync(path.join(project, "package.json"), "{}", "utf8");

    writeRecords(file, [
      planner(1, {
        input: 1000,
        cache: 0,
        toolCalls: [
          { name: "read_file", args: { file_path: path.join(project, "src", "a.ts") } },
          {
            name: "read_file",
            args: { file_path: path.join(directory, "project", "src", "b.ts") },
          },
        ],
      }),
    ]);

    assertSamePath(analyze(file).detectedWorkspaceDir, project);
  });

  it("does not spend the candidate budget on case-variant duplicates", (context) => {
    // 64 case spellings of one directory must collapse into a single
    // candidate so a unique sibling still fits below MAX_WORKSPACE_CANDIDATES.
    if (process.platform !== "win32" && process.platform !== "darwin") {
      context.skip("the default filesystem is case-sensitive on this platform");
      return;
    }
    const { directory, file } = makeTranscript();
    const base = path.join(directory, "One", "two");
    const alpha = path.join(base, "alphadir");
    mkdirSync(path.join(alpha, "src"), { recursive: true });
    writeFileSync(path.join(alpha, "package.json"), "{}", "utf8");

    const letters = "alphadir".split("");
    const spellings = Array.from({ length: 64 }, (_, index) =>
      letters
        .map((letter, bit) => (((index >> bit) & 1) === 1 ? letter.toUpperCase() : letter))
        .join(""),
    );

    writeRecords(file, [
      planner(1, {
        input: 1000,
        cache: 0,
        toolCalls: [
          ...spellings.map((spelling, index) => ({
            name: "read_file",
            args: { file_path: path.join(base, spelling, "src", `a${index}.ts`) },
          })),
          {
            name: "read_file",
            args: { file_path: path.join(alpha, "lib", "nested", "deep.ts") },
          },
        ],
      }),
    ]);

    assertSamePath(analyze(file).detectedWorkspaceDir, alpha);
  });
});

describe("incremental snapshot parity", () => {
  it("matches a cold parse for the whole analysis of a rich fixture", () => {
    const { directory, file } = makeTranscript();
    const project = path.join(directory, "project");
    mkdirSync(path.join(project, "src"), { recursive: true });
    writeFileSync(path.join(project, "package.json"), "{}", "utf8");
    const png = path.join(directory, "screen.png");
    writeSyntheticPng(png, 1500, 1500);

    const chunks: Record<string, unknown>[][] = [
      [systemMessage(0, "system rules")],
      [
        userInput(1, "hello", [
          { mime_type: "image/png", uri: pathToFileURL(png).href },
        ]),
      ],
      [
        planner(2, {
          model: "gemini-4-neon",
          input: 1000,
          cache: 500,
          output: 20,
          content: "answer",
          thinking: "reasoning",
          toolCalls: [
            { name: "read_file", args: { file_path: path.join(project, "src", "a.ts") } },
          ],
        }),
      ],
      [generic(3, "tool output")],
      [
        planner(4, {
          model: "gemini-4-neon",
          input: 2000,
          cache: 1000,
          output: 30,
          content: "more",
        }),
      ],
      [checkpoint(5, "summary", { input: 3000, cache: 0 })],
      [
        userInput(6, "next", [
          { mime_type: "image/png", uri: pathToFileURL(png).href },
        ]),
      ],
      [
        planner(7, {
          model: "claude-opus-5-5",
          input: 1200,
          cache: 100,
          output: 40,
          toolCalls: [
            { name: "grep", args: { Cwd: path.join(project, "src"), query: "x" } },
          ],
        }),
      ],
      [generic(8, "grep output")],
      [systemMessage(9, "extra rules")],
      [
        planner(10, {
          model: "claude-opus-5-5",
          input: 1500,
          cache: 200,
          output: 50,
          content: "final",
        }),
      ],
    ];

    // The first chunk creates the file; every later chunk is an append.
    const cache = new TranscriptCache();
    for (const chunk of chunks) {
      for (const record of chunk) appendFileSync(file, `${JSON.stringify(record)}\n`);
      cache.analyze(file);
    }

    const warm = cache.analyze(file);
    const cold = new TranscriptCache().analyze(file);
    assert.deepEqual(warm, cold);

    // Sanity checks: the fixture really exercises the v0.2.0 fields.
    assert.equal(warm.sessionPlannerSteps, 4);
    assert.equal(warm.sessionInputTokens, 1000 + 2000 + 1200 + 1500);
    assert.equal(warm.sessionCacheReadTokens, 500 + 1000 + 100 + 200);
    assert.equal(warm.sessionOutputTokens, 20 + 30 + 40 + 50);
    assert.equal(warm.sessionTotalsPartial, false);
    assert.equal(warm.activeUserTurns, 1);
    assert.deepEqual(warm.activeUserTurnSnapshots, [1700]);
    assert.equal(warm.postCheckpointStepIndex, 7);
    assert.deepEqual(warm.systemMessageStepIndices, [9]);
    assert.equal(warm.lastStepDriver?.kind, "tool_call");
    assertSamePath(warm.detectedWorkspaceDir, project);
    assert.equal(warm.mediaCount, 1);
    assert.equal(warm.mediaTokens, 3000);
  });
});

describe("incremental full-text index", () => {
  it("merges appended transcript_full.jsonl lines and matches a cold parse", () => {
    const { directory, file } = makeTranscript();
    const fullFile = path.join(directory, "transcript_full.jsonl");
    const cache = new TranscriptCache();

    const firstContent = "A".repeat(120);

    writeRecords(file, [
      userInput(0, "q"),
      planner(1, { input: 1000, cache: 0, content: "short...", truncated: ["content"] }),
    ]);
    writeRecords(fullFile, [planner(1, { content: firstContent })]);

    const initial = cache.analyze(file);
    assert.equal(initial.assistantTextChars, firstContent.length);

    const firstResult = "B".repeat(140);
    const secondResult = "D".repeat(180);
    const secondContent = "C".repeat(160);

    appendFileSync(
      file,
      `${JSON.stringify(generic(5, "first...", undefined, ["content"]))}\n`,
    );
    // Two truncated records of one step share `GENERIC#5`; the incremental
    // index must keep both ranges in file order.
    appendFileSync(
      file,
      `${JSON.stringify(generic(5, "second...", undefined, ["content"]))}\n`,
    );
    appendFileSync(file, `${JSON.stringify(userInput(6, "follow up"))}\n`);
    appendFileSync(
      file,
      `${JSON.stringify(planner(7, { input: 2000, cache: 100, content: secondContent }))}\n`,
    );
    appendFileSync(fullFile, `${JSON.stringify(generic(5, firstResult))}\n`);
    appendFileSync(fullFile, `${JSON.stringify(generic(5, secondResult))}\n`);

    const warm = cache.analyze(file);
    const cold = new TranscriptCache().analyze(file);

    assert.deepEqual(warm, cold);
    assert.equal(warm.toolResultChars, firstResult.length + secondResult.length);
    assert.equal(warm.assistantTextChars, firstContent.length + secondContent.length);
  });

  it("rebuilds the index when the previous last line had no trailing newline", () => {
    const { directory, file } = makeTranscript();
    const fullFile = path.join(directory, "transcript_full.jsonl");
    const cache = new TranscriptCache();

    const firstContent = "E".repeat(90);
    writeRecords(file, [
      planner(1, { input: 1000, cache: 0, content: "short...", truncated: ["content"] }),
    ]);
    // A partially written last line: indexed once, but not appendable.
    writeFileSync(fullFile, JSON.stringify(planner(1, { content: firstContent })), "utf8");
    assert.equal(cache.analyze(file).assistantTextChars, firstContent.length);

    const secondContent = "F".repeat(110);
    appendFileSync(
      file,
      `${JSON.stringify(
        planner(2, { input: 2000, cache: 0, content: "short 2...", truncated: ["content"] }),
      )}\n`,
    );
    appendFileSync(fullFile, `\n${JSON.stringify(planner(2, { content: secondContent }))}\n`);

    const warm = cache.analyze(file);
    const cold = new TranscriptCache().analyze(file);

    // The tail line must not be counted twice after the full rebuild.
    assert.deepEqual(warm, cold);
    assert.equal(warm.assistantTextChars, firstContent.length + secondContent.length);
  });
});

describe("cache bounds", () => {
  it("evicts the oldest transcript entries past MAX_TRANSCRIPT_CACHE_ENTRIES", () => {
    const cache = new TranscriptCache();
    const files: string[] = [];

    for (let index = 0; index < MAX_TRANSCRIPT_CACHE_ENTRIES + 5; index += 1) {
      const { file } = makeTranscript();
      writeRecords(file, [
        userInput(0, `q${index}`),
        planner(1, { input: 1000 + index, cache: 0 }),
      ]);
      cache.analyze(file);
      files.push(file);
    }

    assert.ok(cache.size <= MAX_TRANSCRIPT_CACHE_ENTRIES);
    assert.equal(cache.size, MAX_TRANSCRIPT_CACHE_ENTRIES);

    // The oldest entry was evicted, yet re-reading it still yields its data.
    assert.equal(cache.analyze(files[0]).lastUsage?.inputTokens, 1000);
    assert.ok(cache.size <= MAX_TRANSCRIPT_CACHE_ENTRIES);
  });

  it("evicts the oldest full-text indexes past MAX_FULL_TEXT_INDEXES", () => {
    const cache = new TranscriptCache();

    for (let index = 0; index < MAX_FULL_TEXT_INDEXES + 3; index += 1) {
      const { directory, file } = makeTranscript();
      writeRecords(file, [
        planner(1, {
          input: 1000 + index,
          cache: 0,
          content: "short...",
          truncated: ["content"],
        }),
      ]);
      writeRecords(path.join(directory, "transcript_full.jsonl"), [
        planner(1, { content: `FULL ${index}` }),
      ]);
      assert.equal(cache.analyze(file).assistantTextChars, `FULL ${index}`.length);
    }

    assert.ok(cache.fullTextIndexSize <= MAX_FULL_TEXT_INDEXES);
    assert.equal(cache.fullTextIndexSize, MAX_FULL_TEXT_INDEXES);
  });
});

/* -------------------------------------------------------------------------- */
/* v0.6.0 — per-tool usage and large results                                  */
/* -------------------------------------------------------------------------- */

describe("toolUsage and large tool results (v0.6.0)", () => {
  it("accumulates calls and matched results per raw tool name", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      planner(1, {
        input: 100,
        cache: 0,
        toolCalls: [
          { name: "read_file", args: { path: "/tmp/a.ts" } },
          { name: "grep_search", args: { query: "x" } },
        ],
      }),
      generic(1, "result one"),
      generic(1, "result two"),
    ]);

    const analysis = analyze(file);
    const names = (analysis.toolUsage ?? []).map((entry) => entry.name);
    assert.deepEqual(names, ["grep_search", "read_file"]);
    const read = (analysis.toolUsage ?? []).find((entry) => entry.name === "read_file");
    assert.equal(read?.calls, 1);
    assert.equal(read?.results, 1);
    assert.ok((read?.resultTokens ?? 0) > 0);
  });

  it("counts results at the 4k-token threshold", () => {
    const { file } = makeTranscript();
    const big = "x".repeat(20_000);
    writeRecords(file, [
      planner(1, { input: 100, cache: 0, toolCalls: [{ name: "read_file", args: {} }] }),
      generic(1, big),
    ]);

    const analysis = analyze(file);
    assert.equal(analysis.largeToolResults?.count, 1);
    assert.ok((analysis.largeToolResults?.tokens ?? 0) >= 4_000);
  });

  it("resets tool usage at a checkpoint like the rest of the active window", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      planner(1, { input: 100, cache: 0, toolCalls: [{ name: "before_tool", args: {} }] }),
      generic(1, "before"),
      checkpoint(2, "compacted"),
      planner(3, { input: 50, cache: 0, toolCalls: [{ name: "after_tool", args: {} }] }),
      generic(3, "after"),
    ]);

    const analysis = analyze(file);
    assert.deepEqual(
      (analysis.toolUsage ?? []).map((entry) => entry.name),
      ["after_tool"],
    );
  });

  it("exposes each checkpoint with before/after deltas", () => {
    const { file } = makeTranscript();
    writeRecords(file, [
      planner(1, { input: 900, cache: 100 }),
      checkpoint(2, "compacted", { input: 1_000, cache: 0 }),
      planner(3, { input: 200, cache: 100 }),
    ]);

    const analysis = analyze(file);
    assert.equal(analysis.checkpoints?.length, 1);
    const record = analysis.checkpoints?.[0];
    assert.equal(record?.beforeTokens, 1_000);
    assert.equal(record?.afterTokens, 300);
    assert.equal(record?.savedTokens, 700);
  });
});
