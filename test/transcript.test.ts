import assert from "node:assert/strict";
import {
  appendFileSync,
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
  MAX_ACTIVE_READ_BYTES,
  TranscriptCache,
} from "../src/server/transcript.ts";

const temporaryDirectories: string[] = [];
const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);

function makeTranscript(): { directory: string; file: string } {
  const directory = mkdtempSync(path.join(tmpdir(), "context-lens-transcript-"));
  temporaryDirectories.push(directory);
  return { directory, file: path.join(directory, "transcript.jsonl") };
}

/** Mimics `brain/<id>/.system_generated/logs/transcript.jsonl`. */
function makeNestedTranscript(): { directory: string; chatDir: string; file: string } {
  const directory = mkdtempSync(path.join(tmpdir(), "context-lens-transcript-"));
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
