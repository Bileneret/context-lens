import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  annotationPath,
  resolveGeminiPaths,
  transcriptPath,
  type GeminiPaths,
} from "../src/server/paths.ts";
import {
  describeConversation,
  discoverConversations,
  parseAnnotationPbtxt,
  resolveActiveConversation,
} from "../src/server/discovery.ts";

const temporaryDirectories: string[] = [];

function makePaths(): { root: string; paths: GeminiPaths } {
  const root = mkdtempSync(path.join(tmpdir(), "context-tally-discovery-"));
  temporaryDirectories.push(root);
  return { root, paths: resolveGeminiPaths(root) };
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function writeTranscript(paths: GeminiPaths, id: string, mtimeMs: number): void {
  const file = transcriptPath(paths, id);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "synthetic" })}\n`,
    "utf8",
  );
  const date = new Date(mtimeMs);
  utimesSync(file, date, date);
}

function writeAnnotation(paths: GeminiPaths, id: string, content: string): void {
  mkdirSync(paths.annotationsDir, { recursive: true });
  writeFileSync(annotationPath(paths, id), content, "utf8");
}

/**
 * Lets case-differing directory names coexist: NTFS merges `ABC` and `abc`
 * unless the parent opts into per-directory case sensitivity. No-op outside
 * Windows; tests fall back to `t.skip` when the volume refuses.
 */
function enableCaseSensitiveDirectories(directory: string): void {
  if (process.platform !== "win32") return;
  spawnSync("fsutil", ["file", "setCaseSensitiveInfo", directory, "enable"], {
    stdio: "ignore",
  });
}

describe("parseAnnotationPbtxt", () => {
  it("decodes escaped quotes, backslashes and unicode escapes", () => {
    const content =
      'title:"He said \\"hi\\" and \\\\ done \\u041F\\u0440\\u0438\\u0432\\u0435\\u0442" last_user_view_time:{seconds:1762000000 nanos:375000000}';

    const parsed = parseAnnotationPbtxt(content);
    assert.equal(parsed.title, 'He said "hi" and \\ done Привет');
    assert.equal(parsed.lastUserViewMs, 1_762_000_000_375);
  });

  it("supports the camelCase view-time field and single quotes", () => {
    const parsed = parseAnnotationPbtxt(
      "title:'quoted title'\nlastUserViewTime { seconds: 10 nanos: 999999999 }",
    );
    assert.equal(parsed.title, "quoted title");
    assert.equal(parsed.lastUserViewMs, 10_000 + 999);
  });

  it("does not truncate titles at an escaped quote", () => {
    const parsed = parseAnnotationPbtxt('title:"a \\"b\\" c"');
    assert.equal(parsed.title, 'a "b" c');
  });

  it("returns nulls for malformed input without throwing", () => {
    assert.deepEqual(parseAnnotationPbtxt(""), { title: null, lastUserViewMs: null });
    assert.deepEqual(parseAnnotationPbtxt('title:"unterminated'), {
      title: null,
      lastUserViewMs: null,
    });
    assert.deepEqual(parseAnnotationPbtxt("last_user_view_time:{nanos:5}"), {
      title: null,
      lastUserViewMs: null,
    });
  });

  it("rejects timestamps outside the Date range", () => {
    const parsed = parseAnnotationPbtxt(
      'title:"far future" last_user_view_time:{seconds:999999999999999999 nanos:0}',
    );
    assert.equal(parsed.title, "far future");
    assert.equal(parsed.lastUserViewMs, null);
    assert.equal(
      parseAnnotationPbtxt("last_user_view_time:{seconds:-10 nanos:0}").lastUserViewMs,
      null,
    );
  });

  it("decodes one- and two-digit hex escapes", () => {
    // `\x09` and `\x41` are the two-digit forms; the following `b` is literal.
    assert.equal(parseAnnotationPbtxt('title:"a\\x09b \\x41"').title, "a\tb A");
    // A single hex digit is valid as well: `\x9` is TAB, the space stays literal.
    assert.equal(parseAnnotationPbtxt('title:"a\\x9 b"').title, "a\t b");
  });

  it("keeps a malformed hex escape literal instead of throwing", () => {
    const parsed = parseAnnotationPbtxt('title:"a\\xZZ"');
    assert.equal(typeof parsed.title, "string");
    assert.equal(parsed.title, "axZZ");
  });

  it("only reads top-level title fields, not nested ones", () => {
    assert.equal(parseAnnotationPbtxt('meta { title: "inner" }\ntitle: "outer"').title, "outer");
    assert.equal(parseAnnotationPbtxt('meta { title: "only inner" }').title, null);
  });

  it("ignores title fields inside comments", () => {
    assert.equal(parseAnnotationPbtxt('# title: "commented"\ntitle: "real"').title, "real");
  });

  it("ignores title text inside other string literals", () => {
    assert.equal(
      parseAnnotationPbtxt('note: "see title: \\"fake\\""\ntitle: "real"').title,
      "real",
    );
  });
});

describe("discoverConversations", () => {
  it("merges annotations with transcript mtimes and sorts newest first", () => {
    const { paths } = makePaths();

    writeTranscript(paths, "alpha-1", 1_600_000_000_000);
    writeAnnotation(
      paths,
      "alpha-1",
      'title:"Alpha with sk-ABCDEFGH12345678"\nlast_user_view_time:{seconds:1700000100 nanos:0}',
    );

    writeTranscript(paths, "beta-2-conversation", 1_700_000_200_000);

    writeTranscript(paths, "gamma-3", 1_600_000_000_000);
    writeAnnotation(
      paths,
      "gamma-3",
      'title:"Gamma \\"quoted\\" title"\nlast_user_view_time:{seconds:1700000050 nanos:0}',
    );

    const entries = discoverConversations(paths);
    // Strict `last_user_view_time` priority: viewed chats come first even
    // though the unannotated one has a newer transcript.
    assert.deepEqual(
      entries.map((entry) => entry.id),
      ["alpha-1", "gamma-3", "beta-2-conversation"],
    );

    const [alpha, gamma, beta] = entries;
    assert.equal(beta.title, "Conversation beta-2-c");
    assert.equal(beta.annotationPath, null);
    assert.equal(beta.hasAnnotation, false);
    assert.equal(beta.isSubagent, true);
    assert.equal(beta.lastUserViewMs, null);
    assert.equal(beta.updatedAt, new Date(1_700_000_200_000).toISOString());

    assert.equal(alpha.title, "Alpha with [redacted]");
    assert.equal(alpha.lastUserViewMs, 1_700_000_100_000);
    assert.equal(alpha.hasAnnotation, true);
    assert.equal(alpha.isSubagent, false);
    assert.equal(alpha.updatedAt, new Date(1_700_000_100_000).toISOString());
    assert.deepEqual(alpha.annotationPath, annotationPath(paths, "alpha-1"));

    assert.equal(gamma.title, 'Gamma "quoted" title');
    assert.equal(gamma.updatedAt, new Date(1_700_000_050_000).toISOString());
  });

  it("uses transcript mtimes when there are no annotations at all", () => {
    const { paths } = makePaths();

    writeTranscript(paths, "older-chat", 1_650_000_000_000);
    writeTranscript(paths, "newer-chat", 1_700_000_000_000);

    const entries = discoverConversations(paths);
    assert.deepEqual(
      entries.map((entry) => entry.id),
      ["newer-chat", "older-chat"],
    );
    for (const entry of entries) {
      assert.equal(entry.annotationPath, null);
      assert.equal(entry.lastUserViewMs, null);
      assert.match(entry.title, /^Conversation /);
    }
  });

  it("breaks view-time ties by codepoint order, not the machine locale", (t) => {
    const { paths } = makePaths();
    mkdirSync(paths.brainDir, { recursive: true });
    enableCaseSensitiveDirectories(paths.brainDir);

    writeTranscript(paths, "ABC", 1_700_000_000_000);
    writeTranscript(paths, "abc", 1_700_000_000_000);
    writeAnnotation(
      paths,
      "ABC",
      'title:"Upper"\nlast_user_view_time:{seconds:1700000000 nanos:0}',
    );
    writeAnnotation(
      paths,
      "abc",
      'title:"Lower"\nlast_user_view_time:{seconds:1700000000 nanos:0}',
    );

    // A case-insensitive volume (fsutil refused) merges the two ids into one.
    if (readdirSync(paths.brainDir).length !== 2) {
      t.skip("case-sensitive directories are unavailable on this volume");
      return;
    }

    const entries = discoverConversations(paths);
    // 'A' = U+0041 sorts before 'a' = U+0061; ICU collations (en/uk/ru)
    // reverse this, so the tie-break must not go through localeCompare.
    assert.deepEqual(
      entries.map((entry) => entry.id),
      ["ABC", "abc"],
    );
    // The auto-selected chat follows the same deterministic order.
    assert.equal(resolveActiveConversation(paths)?.id, "ABC");
  });

  it("orders id tie-breaks by codepoints: 'abc-1' before 'abc_1'", () => {
    const { paths } = makePaths();

    writeTranscript(paths, "abc_1", 1_700_000_000_000);
    writeTranscript(paths, "abc-1", 1_700_000_000_000);
    writeAnnotation(
      paths,
      "abc_1",
      'title:"Underscore"\nlast_user_view_time:{seconds:1700000000 nanos:0}',
    );
    writeAnnotation(
      paths,
      "abc-1",
      'title:"Hyphen"\nlast_user_view_time:{seconds:1700000000 nanos:0}',
    );

    // '-' = U+002D sorts before '_' = U+005F; some ICU collations (e.g. th)
    // treat them as equal and the order would then depend on readdir.
    assert.deepEqual(
      discoverConversations(paths).map((entry) => entry.id),
      ["abc-1", "abc_1"],
    );
  });

  it("never lets a background transcript outrank a chat the user viewed", () => {
    const { paths } = makePaths();

    // The user clicked `clicked-chat` at 10:00 while a background agent kept
    // writing to `background-chat` until 10:05.
    writeTranscript(paths, "clicked-chat", 1_700_000_000_000);
    writeAnnotation(
      paths,
      "clicked-chat",
      'title:"Clicked"\nlast_user_view_time:{seconds:1700000400 nanos:0}',
    );

    writeTranscript(paths, "background-chat", 1_700_000_600_000);
    writeAnnotation(
      paths,
      "background-chat",
      'title:"Background"\nlast_user_view_time:{seconds:1700000000 nanos:0}',
    );

    const entries = discoverConversations(paths);
    assert.deepEqual(
      entries.map((entry) => entry.id),
      ["clicked-chat", "background-chat"],
    );

    const background = entries[1];
    assert.equal(background.lastUserViewMs, 1_700_000_000_000);
    // `updatedAt` follows the view time, not the newer transcript write.
    assert.equal(background.updatedAt, new Date(1_700_000_000_000).toISOString());
    assert.equal(background.transcriptMtimeMs, 1_700_000_600_000);
    assert.equal(resolveActiveConversation(paths)?.id, "clicked-chat");
  });

  it("honours an explicit, safe conversation id", () => {
    const { paths } = makePaths();
    writeTranscript(paths, "alpha-1", 1_650_000_000_000);
    writeTranscript(paths, "beta-2-conversation", 1_700_000_000_000);

    const explicit = resolveActiveConversation(paths, { conversationId: "alpha-1" });
    assert.equal(explicit?.id, "alpha-1");

    const missing = resolveActiveConversation(paths, { conversationId: "missing-id" });
    assert.equal(missing?.id, "beta-2-conversation");

    const unsafe = resolveActiveConversation(paths, { conversationId: "../alpha-1" });
    assert.equal(unsafe?.id, "beta-2-conversation");

    assert.equal(describeConversation(paths, "alpha-1")?.id, "alpha-1");
    assert.equal(describeConversation(paths, "../alpha-1"), null);
  });

  it("ignores entries without transcripts and unsafe directory names", () => {
    const { paths } = makePaths();
    writeTranscript(paths, "valid-chat", 1_700_000_000_000);

    // A directory with a dot in its name is not a safe conversation id.
    mkdirSync(
      path.join(paths.brainDir, "bad.name", ".system_generated", "logs"),
      { recursive: true },
    );
    writeFileSync(
      path.join(paths.brainDir, "bad.name", ".system_generated", "logs", "transcript.jsonl"),
      "{}\n",
      "utf8",
    );

    // A directory without a transcript must be skipped as well.
    mkdirSync(path.join(paths.brainDir, "no-transcript"), { recursive: true });

    const entries = discoverConversations(paths);
    assert.deepEqual(entries.map((entry) => entry.id), ["valid-chat"]);
  });

  it("returns an empty list when the brain directory is missing", () => {
    const { paths } = makePaths();
    assert.deepEqual(discoverConversations(paths), []);
    assert.equal(resolveActiveConversation(paths), null);
  });

  it("caps the number of entries via limit", () => {
    const { paths } = makePaths();
    writeTranscript(paths, "chat-a", 1_700_000_000_000);
    writeTranscript(paths, "chat-b", 1_700_000_100_000);
    writeTranscript(paths, "chat-c", 1_700_000_200_000);

    const entries = discoverConversations(paths, { limit: 2 });
    assert.deepEqual(entries.map((entry) => entry.id), ["chat-c", "chat-b"]);

    assert.deepEqual(discoverConversations(paths, { limit: 0 }), []);
    assert.deepEqual(discoverConversations(paths, { limit: -1 }), []);
  });

  it("survives an annotation whose timestamp is out of range", () => {
    const { paths } = makePaths();
    writeTranscript(paths, "broken-time", 1_700_000_000_000);
    writeAnnotation(
      paths,
      "broken-time",
      'title:"broken" last_user_view_time:{seconds:999999999999999999 nanos:0}',
    );

    const entries = discoverConversations(paths);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].lastUserViewMs, null);
    assert.equal(entries[0].updatedAt, new Date(1_700_000_000_000).toISOString());
    assert.equal(resolveActiveConversation(paths)?.id, "broken-time");
  });

  it("refreshes cached annotations when the file changes", () => {
    const { paths } = makePaths();
    writeTranscript(paths, "cached-chat", 1_700_000_000_000);
    writeAnnotation(paths, "cached-chat", 'title:"first title"');

    assert.equal(discoverConversations(paths)[0]?.title, "first title");

    writeAnnotation(paths, "cached-chat", 'title:"second title with more text"');
    assert.equal(discoverConversations(paths)[0]?.title, "second title with more text");
  });
});

describe("active conversation priority", () => {
  it("prefers an annotated main chat over a newer background agent", () => {
    const { paths } = makePaths();

    writeTranscript(paths, "main-chat", 1_650_000_000_000);
    writeAnnotation(paths, "main-chat", 'title:"Main chat"');

    writeTranscript(paths, "background-worker", 1_700_000_000_000);

    const entries = discoverConversations(paths);
    assert.deepEqual(entries.map((entry) => entry.id), ["background-worker", "main-chat"]);
    assert.equal(entries[0]?.isSubagent, true);

    // Auto-follow skips the newer background agent.
    assert.equal(resolveActiveConversation(paths)?.id, "main-chat");
  });

  it("honours the pinned chat, then ANTIGRAVITY_CONVERSATION_ID", () => {
    const { paths } = makePaths();
    writeTranscript(paths, "chat-a", 1_700_000_000_000);
    writeTranscript(paths, "chat-b", 1_650_000_000_000);
    writeTranscript(paths, "chat-c", 1_600_000_000_000);
    for (const id of ["chat-a", "chat-b", "chat-c"]) {
      writeAnnotation(paths, id, `title:"${id}"`);
    }

    assert.equal(
      resolveActiveConversation(paths, { pinnedConversationId: "chat-b" })?.id,
      "chat-b",
    );
    assert.equal(
      resolveActiveConversation(paths, { envConversationId: "chat-c" })?.id,
      "chat-c",
    );
    // Explicit still beats the pin.
    assert.equal(
      resolveActiveConversation(paths, {
        conversationId: "chat-a",
        pinnedConversationId: "chat-b",
      })?.id,
      "chat-a",
    );
    // A pin that points at a deleted conversation falls through.
    assert.equal(
      resolveActiveConversation(paths, { pinnedConversationId: "missing" })?.id,
      "chat-a",
    );
  });

  it("treats worktree and swarm titles as subagents", () => {
    const { paths } = makePaths();
    writeTranscript(paths, "worktree-chat", 1_700_000_000_000);
    writeAnnotation(paths, "worktree-chat", 'title:"Fix tests in a worktree"');
    writeTranscript(paths, "swarm-chat", 1_690_000_000_000);
    writeAnnotation(paths, "swarm-chat", 'title:"Swarm worker 3"');
    writeTranscript(paths, "normal-chat", 1_600_000_000_000);
    writeAnnotation(paths, "normal-chat", 'title:"Regular conversation"');

    const entries = discoverConversations(paths);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    assert.equal(byId.get("worktree-chat")?.isSubagent, true);
    assert.equal(byId.get("swarm-chat")?.isSubagent, true);
    assert.equal(byId.get("normal-chat")?.isSubagent, false);
    assert.equal(resolveActiveConversation(paths)?.id, "normal-chat");
  });

  it("detects a worktree suffix beyond the 80-character title limit", () => {
    const { paths } = makePaths();

    // 85 characters: sanitizeTitle truncates at 80, dropping " (worktree)".
    const longTitle = `${"A".repeat(74)} (worktree)`;
    writeTranscript(paths, "long-worktree", 1_700_000_000_000);
    writeAnnotation(paths, "long-worktree", `title:"${longTitle}"`);
    writeTranscript(paths, "plain-chat", 1_600_000_000_000);
    writeAnnotation(paths, "plain-chat", 'title:"Plain chat"');

    const entries = discoverConversations(paths);
    const longWorktree = entries.find((entry) => entry.id === "long-worktree");
    assert.equal(longWorktree?.isSubagent, true);
    // The visible title is still truncated by sanitizeTitle.
    assert.ok((longWorktree?.title.length ?? 0) <= 80);
    assert.equal(resolveActiveConversation(paths)?.id, "plain-chat");
  });
});
