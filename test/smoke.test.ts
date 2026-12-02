import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { APP_VERSION } from "../src/shared/version.ts";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const serverPath = path.join(projectRoot, "dist", "server.mjs");
const PROTOCOL_VERSION = "2025-06-18";
const APP_URI = "ui://context-tally/app.html";
const APP_MIME = "text/html;profile=mcp-app";
const MAX_HTML_BYTES = 10 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = 50 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  result?: unknown;
  error?: { code: number; message: string };
};

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

type ClientOptions = {
  env?: NodeJS.ProcessEnv;
  args?: string[];
};

/** Minimal newline-delimited JSON-RPC client speaking to a real child process. */
class StdioClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly malformedLines: string[] = [];
  private buffer = "";
  private stderrText = "";
  private nextId = 1;

  constructor(options: ClientOptions = {}) {
    this.child = spawn(process.execPath, [serverPath, ...(options.args ?? [])], {
      cwd: projectRoot,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrText += chunk;
    });
  }

  get stderr(): string {
    return this.stderrText;
  }

  /** Lines that were written to stdout but are not valid JSON-RPC messages. */
  get stdoutNoise(): string[] {
    return this.malformedLines;
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length > 0) this.onLine(line);
    }
  }

  private onLine(line: string): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      this.malformedLines.push(line);
      return;
    }

    if (typeof message.id !== "number") return; // server-initiated notification
    const pending = this.pending.get(message.id);
    if (!pending) return;

    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(
        new Error(`JSON-RPC error ${message.error.code}: ${message.error.message}`),
      );
    } else {
      pending.resolve(message.result);
    }
  }

  request<T>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId;
    this.nextId += 1;
    const payload = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    };

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timed out waiting for "${method}"`));
      }, REQUEST_TIMEOUT_MS);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method: string, params?: unknown): void {
    const payload = {
      jsonrpc: "2.0",
      method,
      ...(params === undefined ? {} : { params }),
    };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async close(): Promise<void> {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("client closed"));
    }
    this.pending.clear();
    this.child.stdin.end();
    this.child.kill();
  }
}

async function waitFor(
  predicate: () => boolean,
  description: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${description}`);
}

async function connectClient(options: ClientOptions = {}): Promise<StdioClient> {
  const client = new StdioClient(options);
  const init = await client.request<{
    protocolVersion?: string;
    serverInfo?: { name?: string; version?: string };
  }>("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "context-tally-smoke", version: "0.0.0" },
  });

  assert.equal(init.serverInfo?.name, "context-tally", "unexpected server name");
  assert.equal(init.serverInfo?.version, APP_VERSION, "unexpected server version");

  client.notify("notifications/initialized");
  return client;
}

type ToolListResult = {
  tools?: Array<{
    name?: string;
    _meta?: Record<string, unknown>;
    inputSchema?: { properties?: Record<string, unknown> };
  }>;
};

type ResourceListResult = {
  resources?: Array<{ uri?: string; mimeType?: string }>;
};

type ReadResourceResult = {
  contents?: Array<{ uri?: string; mimeType?: string; text?: string }>;
};

type ToolCallResult = {
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const temporaryDirectories: string[] = [];

function makeTempDir(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

type Fixture = {
  geminiDir: string;
  dataDir: string;
  conversationId: string;
};

function createFixture(): Fixture {
  const root = makeTempDir("context-tally-smoke-");
  const geminiDir = path.join(root, "gemini");
  const dataDir = path.join(root, "data");
  const conversationId = "smoke-chat-1";

  const logs = path.join(
    geminiDir,
    "antigravity",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
  );
  mkdirSync(logs, { recursive: true });

  const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString();
  const records = [
    {
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: createdAt,
      content: "hello smoke",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: createdAt,
      model: "gemini-4-neon",
      input_tokens: 1000,
      cache_read_tokens: 500,
      output_tokens: 10,
      content: "ok",
    },
  ];
  writeFileSync(
    path.join(logs, "transcript.jsonl"),
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
    "utf8",
  );

  const annotations = path.join(geminiDir, "antigravity", "annotations");
  mkdirSync(annotations, { recursive: true });
  writeFileSync(
    path.join(annotations, `${conversationId}.pbtxt`),
    'title:"Smoke chat"\nlast_user_view_time:{seconds:1767225600 nanos:0}\n',
    "utf8",
  );

  // A second, unannotated (background-style) chat: it never becomes the
  // auto-followed conversation, but the view can select it explicitly.
  const secondLogs = path.join(
    geminiDir,
    "antigravity",
    "brain",
    "smoke-chat-2",
    ".system_generated",
    "logs",
  );
  mkdirSync(secondLogs, { recursive: true });
  writeFileSync(
    path.join(secondLogs, "transcript.jsonl"),
    `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "second" })}\n`,
    "utf8",
  );

  return { geminiDir, dataDir, conversationId };
}

function clientOptions(fixture: Fixture, env: NodeJS.ProcessEnv = {}): ClientOptions {
  return {
    args: [`--data-dir=${fixture.dataDir}`],
    env: { CONTEXT_TALLY_GEMINI_DIR: fixture.geminiDir, ...env },
  };
}

/** `<geminiDir>/antigravity/conversations/<id>.db` (parent directory created). */
function conversationDbPathIn(fixture: Fixture, conversationId: string): string {
  const directory = path.join(fixture.geminiDir, "antigravity", "conversations");
  mkdirSync(directory, { recursive: true });
  return path.join(directory, `${conversationId}.db`);
}

/** Writes one chat transcript under `brain/<id>/.../logs/transcript.jsonl`. */
function writeTranscript(
  geminiDir: string,
  conversationId: string,
  records: Array<Record<string, unknown>>,
): void {
  const logs = path.join(
    geminiDir,
    "antigravity",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
  );
  mkdirSync(logs, { recursive: true });
  writeFileSync(
    path.join(logs, "transcript.jsonl"),
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
    "utf8",
  );
}

type SqliteExecCtor = new (
  path: string,
  options?: { readOnly?: boolean },
) => { exec: (sql: string) => void; close: () => void };

/** `node:sqlite` handle for fixture databases; `null` on older Node builds. */
async function loadSqliteExecCtor(): Promise<SqliteExecCtor | null> {
  const specifier = "node:sqlite";
  try {
    const module = (await import(specifier)) as { DatabaseSync?: SqliteExecCtor };
    return module.DatabaseSync ?? null;
  } catch {
    return null;
  }
}

/** Multi-step chat (user turn plus two token-bearing planner steps). */
function createDiagnosticsFixture(): Fixture {
  const root = makeTempDir("context-tally-diag-");
  const geminiDir = path.join(root, "gemini");
  const dataDir = path.join(root, "data");
  const conversationId = "diag-chat-1";

  const logs = path.join(
    geminiDir,
    "antigravity",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
  );
  mkdirSync(logs, { recursive: true });

  const records = [
    {
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-01-01T00:00:00.000Z",
      content: "why did my prompt cache drop?",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-01-01T00:00:10.000Z",
      model: "gemini-4-neon",
      input_tokens: 1200,
      cache_read_tokens: 800,
      output_tokens: 120,
      content: "The cache dropped because the prefix changed.",
    },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-01-01T00:01:10.000Z",
      model: "gemini-4-neon",
      input_tokens: 1600,
      cache_read_tokens: 100,
      output_tokens: 80,
      content: "Here is the detail you asked for.",
    },
  ];
  writeFileSync(
    path.join(logs, "transcript.jsonl"),
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
    "utf8",
  );

  return { geminiDir, dataDir, conversationId };
}

type WorkspaceFixture = Fixture & { workspaceDir: string; geminiMdPath: string };

/**
 * Chat whose planner step points at an absolute path inside a real workspace
 * root marked by `GEMINI.md`, so `detectWorkspaceDir` has something to find.
 */
function createWorkspaceFixture(): WorkspaceFixture {
  const root = makeTempDir("context-tally-workspace-");
  const workspaceDir = path.join(root, "workspace");
  const sourceDir = path.join(workspaceDir, "src");
  mkdirSync(sourceDir, { recursive: true });

  const geminiMdPath = path.join(workspaceDir, "GEMINI.md");
  writeFileSync(
    geminiMdPath,
    "# Workspace instructions\n\n- keep the fixture tidy\n",
    "utf8",
  );
  writeFileSync(
    path.join(workspaceDir, "package.json"),
    '{"name":"context-tally-workspace-fixture","private":true}\n',
    "utf8",
  );
  const sourceFile = path.join(sourceDir, "app.ts");
  writeFileSync(sourceFile, "export const answer = 42;\n", "utf8");

  const geminiDir = path.join(root, "gemini");
  const dataDir = path.join(root, "data");
  const conversationId = "workspace-chat-1";

  const logs = path.join(
    geminiDir,
    "antigravity",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
  );
  mkdirSync(logs, { recursive: true });

  const records = [
    {
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-01-01T00:00:00.000Z",
      content: "look at src/app.ts",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-01-01T00:00:10.000Z",
      model: "gemini-4-neon",
      input_tokens: 800,
      cache_read_tokens: 200,
      output_tokens: 42,
      content: "Reading the file.",
      tool_calls: [
        {
          name: "read_file",
          args: { file_path: sourceFile },
        },
      ],
    },
  ];
  writeFileSync(
    path.join(logs, "transcript.jsonl"),
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
    "utf8",
  );

  return { geminiDir, dataDir, conversationId, workspaceDir, geminiMdPath };
}

type HandoffFixture = Fixture & { harnessRoot: string };

/** Creates parent directories and writes one UTF-8 fixture file. */
function writeFixtureFile(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
}

/**
 * Handoff fixture: artifacts, a usable command, an edited file and a user turn
 * that carries both a secret and a marker the summary must keep.
 *
 * Layout: `<root>/gemini/antigravity/brain/<id>/{task.md,implementation_plan.md,scratch/,transcript}`.
 */
function createHandoffFixture(): HandoffFixture {
  const root = makeTempDir("context-tally-handoff-");
  const geminiDir = path.join(root, "gemini");
  const dataDir = path.join(root, "data");
  const conversationId = "handoff-chat-1";

  const brainDir = path.join(geminiDir, "antigravity", "brain", conversationId);
  const logs = path.join(brainDir, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });

  writeFileSync(path.join(brainDir, "task.md"), "# Plan\n- [x] done\n- [ ] open\n", "utf8");
  writeFileSync(
    path.join(brainDir, "implementation_plan.md"),
    "# Implementation plan\n- [ ] step one\n",
    "utf8",
  );
  const scratchDir = path.join(brainDir, "scratch");
  mkdirSync(scratchDir, { recursive: true });
  writeFileSync(path.join(scratchDir, "notes.md"), "# Scratch notes\n", "utf8");

  // Absolute path under the temp root: the summary must reduce it to a basename.
  const editedFile = path.join(root, "workspace", "src", "app.ts");

  const records = [
    {
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-01-01T00:00:00.000Z",
      content: "SMOKEUSERMARKER use key sk-smoketest1234567890 for the build",
    },
    {
      step_index: 1,
      type: "CHECKPOINT",
      status: "DONE",
      created_at: "2026-01-01T00:00:05.000Z",
      content: "SMOKEGOALMARKER finish the smoke fixture",
    },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-01-01T00:00:10.000Z",
      model: "gemini-4-neon",
      input_tokens: 1200,
      cache_read_tokens: 800,
      output_tokens: 30,
      content: "SMOKEASSISTANTMARKER",
      tool_calls: [
        { name: "run_command", args: { CommandLine: "npm run build" } },
        { name: "write_file", args: { file_path: editedFile } },
      ],
    },
  ];
  writeFileSync(
    path.join(logs, "transcript.jsonl"),
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
    "utf8",
  );

  // ---- Group handoff fixture: one direct child reached through a manifest ---
  // Manifest fallback works on every supported Node version, so the smoke
  // group test does not depend on `conversation_summaries.db`/`node:sqlite`.
  const childId = "handoff-child-1";
  const childLogs = path.join(
    geminiDir,
    "antigravity",
    "brain",
    childId,
    ".system_generated",
    "logs",
  );
  mkdirSync(childLogs, { recursive: true });
  writeFileSync(
    path.join(childLogs, "transcript.jsonl"),
    `${JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-01-01T00:00:01.000Z",
      content: "CHILDUSERMARKER child handoff text",
    })}\n`,
    "utf8",
  );
  writeFixtureFile(
    path.join(brainDir, ".system_generated", "subagents", `${childId}.json`),
    JSON.stringify({ title: "SMOKECHILDTITLE" }),
  );

  const annotations = path.join(geminiDir, "antigravity", "annotations");
  mkdirSync(annotations, { recursive: true });
  writeFileSync(
    path.join(annotations, `${conversationId}.pbtxt`),
    'title:"ZZSMOKETITLEZZ"\nlast_user_view_time:{seconds:1767225600 nanos:0}\n',
    "utf8",
  );

  // ---- Configuration on disk, mirroring test/config_reader.test.ts --------
  const configDir = path.join(geminiDir, "config");

  // Global instruction file: one `scope: "global"` meta row.
  writeFixtureFile(
    path.join(geminiDir, "GEMINI.md"),
    "# Global rules\nPrefer tests.\n",
  );

  // Global MCP server with two cached tool schemas (lazy + eager > 0).
  writeFixtureFile(
    path.join(configDir, "mcp_config.json"),
    JSON.stringify({
      mcpServers: { ZZSMOKEMCPZZ: { command: "node", args: ["server.js"] } },
    }),
  );
  const mcpCacheDir = path.join(geminiDir, "antigravity", "mcp", "ZZSMOKEMCPZZ");
  writeFixtureFile(path.join(mcpCacheDir, "tool_a.json"), '{"name":"tool_a"}');
  writeFixtureFile(
    path.join(mcpCacheDir, "tool_b.json"),
    '{"name":"tool_b","description":"second tool schema"}',
  );

  // Global skill.
  writeFixtureFile(
    path.join(configDir, "skills", "zz-smoke-skill", "SKILL.md"),
    "---\nname: zz-smoke-skill\ndescription: Smoke skill for diagnostics\n---\n",
  );

  // Enabled plugin with its own MCP server and skill.
  const pluginDir = path.join(configDir, "plugins", "zz-smoke-plugin");
  writeFixtureFile(
    path.join(pluginDir, "plugin.json"),
    JSON.stringify({ name: "zz-smoke-plugin" }),
  );
  const pluginMcp = JSON.stringify({
    mcpServers: { ZZSMOKEPLUGINMCPZZ: { command: "node" } },
  });
  // The scanner reads `mcp_config.json`; the dot-prefixed variant is harmless.
  writeFixtureFile(path.join(pluginDir, "mcp_config.json"), pluginMcp);
  writeFixtureFile(path.join(pluginDir, ".mcp_config.json"), pluginMcp);
  writeFixtureFile(
    path.join(pluginDir, "skills", "zz-plugin-skill", "SKILL.md"),
    "---\nname: zz-plugin-skill\ndescription: Plugin skill\n---\n",
  );
  writeFixtureFile(
    path.join(configDir, "config.json"),
    JSON.stringify({ plugins: { "zz-smoke-plugin": { enabled: true } } }),
  );

  return { geminiDir, dataDir, conversationId, harnessRoot: root };
}

/** Partial `file:///` check for every row that carries a URI. */
function assertSafeFileUris(rows: unknown, label: string, rootUri: string): void {
  assert.ok(Array.isArray(rows), `${label} is not an array`);
  for (const row of rows) {
    assert.ok(
      row !== null && typeof row === "object",
      `${label} row is not an object`,
    );
    const record = row as Record<string, unknown>;
    for (const key of ["fileUri", "configFileUri"] as const) {
      const uri = record[key];
      if (uri === undefined) continue;
      assert.equal(typeof uri, "string", `${label}.${key} is not a string`);
      const href = uri as string;
      assert.ok(
        href.startsWith("file:///"),
        `${label}.${key} is not an absolute file URI: ${String(uri)}`,
      );
      assert.ok(
        href.startsWith(rootUri),
        `${label}.${key} escapes the fixture tree: ${String(uri)}`,
      );
    }
  }
}

/** `settings.alerts` of a settings-bearing tool result, or `undefined`. */
function alertsOf(result: ToolCallResult): Record<string, unknown> | undefined {
  const settings = result.structuredContent?.settings;
  if (settings === null || typeof settings !== "object") return undefined;
  const alerts = (settings as Record<string, unknown>).alerts;
  return alerts !== null && typeof alerts === "object"
    ? (alerts as Record<string, unknown>)
    : undefined;
}

/**
 * Diagnostics payload from `structuredContent`, or parsed JSON text content.
 *
 * The tools always send structuredContent today; the text fallback keeps the
 * assertion meaningful if a future host strips structured results.
 */
function diagnosticsPayloadOf(result: ToolCallResult): Record<string, unknown> {
  if (result.structuredContent !== undefined) return result.structuredContent;

  const text = result.content?.[0]?.text ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    assert.fail(`diagnostics text is not JSON: ${text}`);
  }
  assert.ok(parsed !== null && typeof parsed === "object", "diagnostics JSON is not an object");
  return parsed as Record<string, unknown>;
}

/** Windows path identity: case-insensitive on win32, exact elsewhere. */
function sameAbsolutePath(left: string, right: string): boolean {
  if (process.platform === "win32") {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}

function findTool(tools: ToolListResult, name: string) {
  return tools.tools?.find((tool) => tool.name === name);
}

function metaOf(tool: NonNullable<ReturnType<typeof findTool>>): Record<string, unknown> {
  return tool._meta ?? {};
}

describe("dist/server.mjs", () => {
  it("is built before the test suite runs", () => {
    assert.ok(
      existsSync(serverPath),
      "dist/server.mjs is missing — run `npm run build` first",
    );
  });

  it("publishes the MCP App contract with real structuredContent", async () => {
    const fixture = createFixture();
    const client = await connectClient(
      clientOptions(fixture, {
        CONTEXT_TALLY_SMOKE_SECRET: "value-that-must-never-be-logged",
      }),
    );

    try {
      const tools = await client.request<ToolListResult>("tools/list");
      const show = findTool(tools, "show_context_usage");
      assert.ok(show, "show_context_usage is not registered");

      const showMeta = metaOf(show);
      const showUi = showMeta.ui as Record<string, unknown> | undefined;
      assert.ok(showUi, "show_context_usage is missing _meta.ui");
      assert.equal(showUi.resourceUri, APP_URI);
      assert.deepEqual(showUi.visibility, ["app"]);

      const antigravity = showMeta["com.google.antigravity/ui"] as
        | { entrypoints?: Array<{ type?: string; title?: string }> }
        | undefined;
      assert.ok(antigravity, "show_context_usage is missing antigravity entrypoints");
      assert.deepEqual(antigravity.entrypoints, [
        { type: "aux_pane", title: "Context Tally" },
        { type: "global", title: "Context Tally" },
      ]);
      assert.deepEqual(
        Object.keys(show.inputSchema?.properties ?? {}),
        ["conversationId"],
      );

      const refresh = findTool(tools, "refresh_context_usage");
      assert.ok(refresh, "refresh_context_usage is not registered");
      assert.deepEqual((metaOf(refresh).ui as { visibility?: string[] }).visibility, ["app"]);
      assert.equal(metaOf(refresh)["com.google.antigravity/ui"], undefined);
      assert.deepEqual(
        Object.keys(refresh.inputSchema?.properties ?? {}).sort(),
        ["conversationId", "lastRevision"],
      );

      const save = findTool(tools, "save_view_settings");
      assert.ok(save, "save_view_settings is not registered");
      assert.deepEqual((metaOf(save).ui as { visibility?: string[] }).visibility, ["app"]);
      assert.equal(metaOf(save)["com.google.antigravity/ui"], undefined);
      assert.deepEqual(
        Object.keys(save.inputSchema?.properties ?? {}).sort(),
        [
          "alerts",
          "cacheIndex",
          "conversationId",
          "eagerMcpServers",
          "efficiencyGoals",
          "language",
          "modelWindowOverrides",
          "pinnedConversationId",
          "surfaces",
          "windowLimitOverrides",
        ],
      );

      assert.equal(findTool(tools, "show_context_inline"), undefined);

      const resources = await client.request<ResourceListResult>("resources/list");
      const resource = resources.resources?.find((entry) => entry.uri === APP_URI);
      assert.ok(resource, `resource ${APP_URI} is not listed`);
      assert.equal(resource.mimeType, APP_MIME);

      const read = await client.request<ReadResourceResult>("resources/read", {
        uri: APP_URI,
      });
      const html = read.contents?.[0];
      assert.ok(html, "resources/read returned no contents");
      assert.equal(html.mimeType, APP_MIME);
      assert.equal(html.uri, APP_URI);

      const text = html.text ?? "";
      assert.ok(text.includes("<html") || text.includes("<!doctype"), "HTML payload looks empty");
      assert.ok(
        Buffer.byteLength(text, "utf8") < MAX_HTML_BYTES,
        "app.html exceeds the 10 MiB resource limit",
      );
      assert.doesNotMatch(
        text,
        /<(?:script|link)\b[^>]*(?:src|href)\s*=\s*["']?https?:\/\//i,
        "app.html references an external script or stylesheet",
      );

      const call = await client.request<ToolCallResult>("tools/call", {
        name: "show_context_usage",
        arguments: {},
      });
      const payload = call.structuredContent ?? {};
      assert.equal(payload.schemaVersion, 1);
      // Only the opt-in inline tool marks the payload as a chat card.
      assert.equal(payload.surface, undefined);
      assert.equal(payload.status, "ok");
      assert.equal(payload.totalPromptTokens, 1500);
      assert.equal(payload.effectiveLimitTokens, 512_000);
      assert.equal(payload.effectiveLimitSource, "builtin");
      assert.equal(payload.nativeWindowTokens, 1_048_576);
      assert.equal(payload.contextWindowTokens, 512_000);
      assert.equal(payload.usedFraction, 1500 / 512_000);
      assert.equal(payload.breakdownSource, "estimated");
      assert.equal((payload.categories as unknown[]).length, 5);

      const shares = (payload.categories as Array<{ share: number }>).reduce(
        (acc, category) => acc + category.share,
        0,
      );
      assert.ok(Math.abs(shares - 1) < 1e-9, `category shares sum to ${shares}`);

      const conversation = payload.conversation as Record<string, unknown>;
      assert.equal(conversation.id, fixture.conversationId);
      assert.equal(conversation.title, "Smoke chat");
      assert.equal(conversation.hasAnnotation, true);
      assert.equal(conversation.isSubagent, false);

      assert.equal((payload.settings as { surfaces: { inline: boolean } }).surfaces.inline, false);
      assert.equal(typeof payload.revision, "string");
      assert.ok(
        Buffer.byteLength(JSON.stringify(payload), "utf8") < MAX_PAYLOAD_BYTES,
        "structuredContent exceeds 50 KB",
      );
      assert.match(call.content?.[0]?.text ?? "", /1500 prompt tokens/);

      const unchanged = await client.request<ToolCallResult>("tools/call", {
        name: "refresh_context_usage",
        arguments: { lastRevision: payload.revision },
      });
      assert.equal(unchanged.structuredContent?.unchanged, true);
      assert.equal(unchanged.structuredContent?.revision, payload.revision);
      assert.equal(unchanged.content?.[0]?.text, "Context Tally: unchanged");

      const refreshed = await client.request<ToolCallResult>("tools/call", {
        name: "refresh_context_usage",
        arguments: {},
      });
      assert.equal(refreshed.structuredContent?.status, "ok");
      assert.equal(refreshed.structuredContent?.surface, undefined);

      // A settings save must not move the view away from a selected chat.
      const preserved = await client.request<ToolCallResult>("tools/call", {
        name: "save_view_settings",
        arguments: { conversationId: "smoke-chat-2" },
      });
      assert.equal(
        (preserved.structuredContent?.conversation as { id?: string } | null)?.id,
        "smoke-chat-2",
      );

      // Without an explicit id the annotated chat is still auto-followed.
      const autoFollowed = await client.request<ToolCallResult>("tools/call", {
        name: "save_view_settings",
        arguments: {},
      });
      assert.equal(
        (autoFollowed.structuredContent?.conversation as { id?: string } | null)?.id,
        fixture.conversationId,
      );

      // Language-only changes do not require a restart.
      const languageOnly = await client.request<ToolCallResult>("tools/call", {
        name: "save_view_settings",
        arguments: { language: "ru" },
      });
      assert.equal(languageOnly.structuredContent?.restartRequired, false);
      assert.equal(languageOnly.structuredContent?.surface, undefined);
      assert.equal(
        (languageOnly.structuredContent?.settings as { language: string }).language,
        "ru",
      );

      // Efficiency goals travel through the full JSON-RPC schema, not only
      // through the unit-level storage helpers.
      const goalsSaved = await client.request<ToolCallResult>("tools/call", {
        name: "save_view_settings",
        arguments: {
          efficiencyGoals: { tokensPerStepMax: 1234, cacheShareMin: 0.5 },
        },
      });
      const savedGoals = (
        goalsSaved.structuredContent?.settings as {
          efficiencyGoals?: { tokensPerStepMax?: number; cacheShareMin?: number };
        }
      ).efficiencyGoals;
      assert.equal(savedGoals?.tokensPerStepMax, 1234);
      assert.equal(savedGoals?.cacheShareMin, 0.5);

      // Enabling inline requires a restart because the host caches tools/list.
      const inlineSaved = await client.request<ToolCallResult>("tools/call", {
        name: "save_view_settings",
        arguments: { surfaces: { inline: true } },
      });
      assert.equal(inlineSaved.structuredContent?.restartRequired, true);
      assert.equal(
        (inlineSaved.structuredContent?.settings as { surfaces: { inline: boolean } })
          .surfaces.inline,
        true,
      );

      const overridden = await client.request<ToolCallResult>("tools/call", {
        name: "save_view_settings",
        arguments: {
          windowLimitOverrides: { [fixture.conversationId]: 100_000 },
        },
      });
      assert.equal(overridden.structuredContent?.effectiveLimitTokens, 100_000);
      assert.equal(overridden.structuredContent?.effectiveLimitSource, "conversation_override");
      assert.equal(overridden.structuredContent?.usedFraction, 1500 / 100_000);

      const cleared = await client.request<ToolCallResult>("tools/call", {
        name: "save_view_settings",
        arguments: {
          windowLimitOverrides: { [fixture.conversationId]: null },
        },
      });
      assert.equal(cleared.structuredContent?.effectiveLimitTokens, 512_000);

      const settingsOnDisk = JSON.parse(
        readFileSync(path.join(fixture.dataDir, "settings.json"), "utf8"),
      ) as { language: string; surfaces: { inline: boolean } };
      assert.equal(settingsOnDisk.language, "ru");
      assert.equal(settingsOnDisk.surfaces.inline, true);

      await waitFor(
        () => client.stderr.includes('"event":"startup"'),
        "startup diagnostics on stderr",
      );
      const stderr = client.stderr;
      assert.ok(
        stderr.includes(`"mode":"v${APP_VERSION}"`),
        "startup log should name the running version",
      );
      assert.ok(
        stderr.includes("CONTEXT_TALLY_SMOKE_SECRET"),
        "env variable names should be reported",
      );
      assert.ok(
        !stderr.includes("value-that-must-never-be-logged"),
        "env variable values must never be logged",
      );

      assert.deepEqual(client.stdoutNoise, [], "stdout must only carry JSON-RPC");
    } finally {
      await client.close();
    }

    // A restarted server registers the opt-in inline tool.
    const restarted = await connectClient(clientOptions(fixture));
    try {
      const tools = await restarted.request<ToolListResult>("tools/list");
      const inline = findTool(tools, "show_context_inline");
      assert.ok(inline, "show_context_inline was not registered after restart");
      const inlineMeta = metaOf(inline);
      assert.deepEqual((inlineMeta.ui as { visibility?: string[] }).visibility, ["model"]);
      assert.equal(inlineMeta["com.google.antigravity/ui"], undefined);

      const show = findTool(tools, "show_context_usage");
      assert.ok(show);
      assert.deepEqual(
        (metaOf(show)["com.google.antigravity/ui"] as { entrypoints: unknown }).entrypoints,
        [
          { type: "aux_pane", title: "Context Tally" },
          { type: "global", title: "Context Tally" },
        ],
      );

      const inlineCall = await restarted.request<ToolCallResult>("tools/call", {
        name: "show_context_inline",
        arguments: {},
      });
      assert.equal(inlineCall.structuredContent?.schemaVersion, 1);
      assert.equal(inlineCall.structuredContent?.status, "ok");
      assert.equal(inlineCall.structuredContent?.surface, "inline");
    } finally {
      await restarted.close();
    }
  });

  it("honours CONTEXT_TALLY_APP_HTML for local UI iteration", async () => {
    const directory = makeTempDir("context-tally-");
    const emptyGemini = path.join(directory, "gemini");
    mkdirSync(emptyGemini, { recursive: true });

    const overridePath = path.join(directory, "override.html");
    writeFileSync(
      overridePath,
      "<!doctype html><html><body><p id=\"marker\">overridden-by-env</p></body></html>",
      "utf8",
    );

    const client = await connectClient({
      env: {
        CONTEXT_TALLY_APP_HTML: overridePath,
        CONTEXT_TALLY_GEMINI_DIR: emptyGemini,
      },
    });
    try {
      await client.request<ResourceListResult>("resources/list");
      const read = await client.request<ReadResourceResult>("resources/read", {
        uri: APP_URI,
      });
      const html = read.contents?.[0];
      assert.equal(html?.mimeType, APP_MIME);
      assert.ok(
        (html?.text ?? "").includes("overridden-by-env"),
        "CONTEXT_TALLY_APP_HTML override was not served",
      );
    } finally {
      await client.close();
    }
  });

  it("registers get_context_diagnostics as an app-only, entrypoint-free tool", async () => {
    const fixture = createFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const tools = await client.request<ToolListResult>("tools/list");
      const diagnostics = findTool(tools, "get_context_diagnostics");
      assert.ok(diagnostics, "get_context_diagnostics is not registered");

      const metadata = metaOf(diagnostics);
      const ui = metadata.ui as Record<string, unknown> | undefined;
      assert.ok(ui, "get_context_diagnostics is missing _meta.ui");
      assert.equal(ui.resourceUri, APP_URI);
      assert.deepEqual(ui.visibility, ["app"]);
      // App-only: no host entrypoints key, so the model never sees this tool.
      assert.equal(metadata["com.google.antigravity/ui"], undefined);

      const properties = diagnostics.inputSchema?.properties ?? {};
      assert.ok("categoryId" in properties, "inputSchema is missing categoryId");
      assert.ok("conversationId" in properties, "inputSchema is missing conversationId");
      assert.ok("kind" in properties, "inputSchema is missing kind");
      assert.deepEqual(Object.keys(properties).sort(), [
        "categoryId",
        "conversationId",
        "kind",
      ]);
    } finally {
      await client.close();
    }
  });

  it("registers six app-only tools and a transcript-fallback snapshot without a database", async () => {
    const fixture = createFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const tools = await client.request<ToolListResult>("tools/list");
      const appOnly = [
        "show_context_usage",
        "refresh_context_usage",
        "save_view_settings",
        "get_context_diagnostics",
        "build_handoff_summary",
        "get_corpus_overview",
      ];
      for (const name of appOnly) {
        const tool = findTool(tools, name);
        assert.ok(tool, `${name} is not registered`);
        const ui = metaOf(tool).ui as Record<string, unknown> | undefined;
        assert.deepEqual(ui?.visibility, ["app"], `${name} is not app-only`);
      }

      // The corpus tool is app-only and must stay small on an empty corpus.
      const corpus = await client.request<ToolCallResult>("tools/call", {
        name: "get_corpus_overview",
        arguments: {},
      });
      const corpusPayload = corpus.structuredContent as Record<string, unknown>;
      assert.equal(corpusPayload.kind, "corpus");
      assert.ok(
        Buffer.byteLength(JSON.stringify(corpusPayload), "utf8") < MAX_PAYLOAD_BYTES,
        "get_corpus_overview payload exceeds the 50 KiB cap",
      );

      // Every diagnostics kind must serve a small, well-formed payload.
      for (const kind of [
        "trace",
        "autopsy",
        "cache_dynamics",
        "waste",
        "unused",
        "skill_tax",
        "taxonomy",
        "efficiency",
      ] as const) {
        const diag = await client.request<ToolCallResult>("tools/call", {
          name: "get_context_diagnostics",
          arguments: { kind },
        });
        assert.notEqual(diag.isError, true, `${kind} returned an error`);
        const body = diag.structuredContent as Record<string, unknown>;
        assert.equal(body.kind, kind, `${kind} returned kind ${String(body.kind)}`);
        assert.ok(
          Buffer.byteLength(JSON.stringify(body), "utf8") < MAX_PAYLOAD_BYTES,
          `${kind} payload exceeds the 50 KiB cap`,
        );
      }

      const result = await client.request<ToolCallResult>("tools/call", {
        name: "show_context_usage",
        arguments: {},
      });
      const payload = result.structuredContent as Record<string, unknown>;
      // No conversation database in the fixture: the transcript path is used.
      assert.equal(payload.dataMode, "transcript_fallback");
      assert.equal(payload.dbStatus, "absent");
    } finally {
      await client.close();
    }
  });

  it("drills into the messages category for a multi-step chat", async () => {
    const fixture = createDiagnosticsFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const result = await client.request<ToolCallResult>("tools/call", {
        name: "get_context_diagnostics",
        arguments: {
          conversationId: fixture.conversationId,
          kind: "category",
          categoryId: "messages",
        },
      });
      assert.notEqual(result.isError, true, "messages drill-down reported an error");

      const payload = diagnosticsPayloadOf(result);
      assert.equal(payload.schemaVersion, 1);
      assert.equal(payload.kind, "category");
      assert.equal(payload.categoryId, "messages");
      assert.ok(Array.isArray(payload.items), "items is not an array");
      assert.ok((payload.items as unknown[]).length > 0, "messages drill-down is empty");
    } finally {
      await client.close();
    }
  });

  it("rejects a category drill-down without a categoryId", async () => {
    const fixture = createDiagnosticsFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const result = await client.request<ToolCallResult>("tools/call", {
        name: "get_context_diagnostics",
        arguments: {
          conversationId: fixture.conversationId,
          kind: "category",
        },
      });
      assert.equal(result.isError, true, "missing categoryId must be an error result");
      assert.match(result.content?.[0]?.text ?? "", /categoryId/);
    } finally {
      await client.close();
    }
  });

  it("returns prompt-cache diagnostics with the active step count", async () => {
    // The base fixture has exactly one token-bearing active planner step.
    const fixture = createFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const result = await client.request<ToolCallResult>("tools/call", {
        name: "get_context_diagnostics",
        arguments: {
          conversationId: fixture.conversationId,
          kind: "cache",
        },
      });
      assert.notEqual(result.isError, true, "cache diagnostics reported an error");

      const payload = diagnosticsPayloadOf(result);
      assert.equal(payload.schemaVersion, 1);
      assert.equal(payload.kind, "cache");
      assert.equal(payload.activeSteps, 1);
      assert.ok(Array.isArray(payload.drops), "drops is not an array");
    } finally {
      await client.close();
    }
  });

  it("keeps the refresh fast path stable when a workspace is detected", async () => {
    const fixture = createWorkspaceFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const shown = await client.request<ToolCallResult>("tools/call", {
        name: "show_context_usage",
        arguments: { conversationId: fixture.conversationId },
      });
      const payload = diagnosticsPayloadOf(shown);
      assert.equal(payload.status, "ok");
      assert.equal(typeof payload.revision, "string");

      // Workspace files are informational: detecting them must not move the
      // revision, otherwise every refresh would be a full snapshot again.
      const unchanged = await client.request<ToolCallResult>("tools/call", {
        name: "refresh_context_usage",
        arguments: {
          conversationId: fixture.conversationId,
          lastRevision: payload.revision,
        },
      });
      assert.equal(unchanged.structuredContent?.unchanged, true);
      assert.equal(unchanged.structuredContent?.revision, payload.revision);

      const meta = await client.request<ToolCallResult>("tools/call", {
        name: "get_context_diagnostics",
        arguments: {
          conversationId: fixture.conversationId,
          kind: "category",
          categoryId: "meta_context",
        },
      });
      const metaPayload = diagnosticsPayloadOf(meta);
      const items = metaPayload.items as Array<{
        label?: string;
        meta?: string;
        fileUri?: string;
      }>;
      assert.ok(Array.isArray(items), "meta_context items is not an array");

      const workspaceRow = items.find(
        (item) => typeof item.meta === "string" && item.meta.includes("workspace"),
      );
      assert.ok(
        workspaceRow,
        `no workspace-scoped meta_context row: ${JSON.stringify(items)}`,
      );
      assert.ok(
        typeof workspaceRow.fileUri === "string" &&
          workspaceRow.fileUri.startsWith("file:///"),
        `workspace row has no file:/// URI: ${String(workspaceRow.fileUri)}`,
      );

      const resolved = path.resolve(fileURLToPath(workspaceRow.fileUri as string));
      const expected = path.resolve(fixture.geminiMdPath);
      assert.ok(
        sameAbsolutePath(resolved, expected),
        `workspace row points at ${resolved}, expected ${expected}`,
      );
    } finally {
      await client.close();
    }
  });

  it("keeps the refresh fast path stable with an empty SQLite database", async (context) => {
    const ctor = await loadSqliteExecCtor();
    if (ctor === null) {
      context.skip("node:sqlite is unavailable on this runtime");
      return;
    }

    const fixture = createFixture();
    const dbFile = conversationDbPathIn(fixture, fixture.conversationId);
    const database = new ctor(dbFile);
    // A valid database without the Antigravity tables reads as "empty".
    database.exec("CREATE TABLE probe (id INTEGER)");
    database.close();

    const client = await connectClient(clientOptions(fixture));
    try {
      const shown = await client.request<ToolCallResult>("tools/call", {
        name: "show_context_usage",
        arguments: {},
      });
      const payload = diagnosticsPayloadOf(shown);
      assert.equal(payload.status, "ok");
      assert.equal(typeof payload.revision, "string");
      // An empty-but-readable database is not a degraded state.
      assert.equal(payload.warningCodes, undefined);

      const unchanged = await client.request<ToolCallResult>("tools/call", {
        name: "refresh_context_usage",
        arguments: { lastRevision: payload.revision },
      });
      assert.equal(unchanged.structuredContent?.unchanged, true);
      assert.equal(unchanged.structuredContent?.revision, payload.revision);
    } finally {
      await client.close();
    }
  });

  it("flags a corrupt conversation database and never reports it as unchanged", async (context) => {
    const ctor = await loadSqliteExecCtor();
    if (ctor === null) {
      context.skip("node:sqlite is unavailable on this runtime");
      return;
    }

    const fixture = createFixture();
    const dbFile = conversationDbPathIn(fixture, fixture.conversationId);
    writeFileSync(dbFile, "this is not a database", "utf8");

    const client = await connectClient(clientOptions(fixture));
    try {
      const shown = await client.request<ToolCallResult>("tools/call", {
        name: "show_context_usage",
        arguments: {},
      });
      const payload = diagnosticsPayloadOf(shown);
      // The transcript is healthy, so the snapshot still renders...
      assert.equal(payload.status, "ok");
      assert.deepEqual(payload.warningCodes, ["db_read_failed"]);
      assert.ok(
        (payload.warnings as string[]).some((warning) =>
          warning.includes("database could not be read"),
        ),
        "the degraded database warning is missing",
      );

      // ...but its error marker must not match the error-free fast path.
      const refreshed = await client.request<ToolCallResult>("tools/call", {
        name: "refresh_context_usage",
        arguments: { lastRevision: payload.revision as string },
      });
      assert.notEqual(refreshed.structuredContent?.unchanged, true);
      assert.equal(refreshed.structuredContent?.revision, payload.revision);
      assert.deepEqual(refreshed.structuredContent?.warningCodes, ["db_read_failed"]);
    } finally {
      await client.close();
    }
  });

  it("returns a fresh snapshot when only the annotation title changes", async () => {
    const fixture = createFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const shown = await client.request<ToolCallResult>("tools/call", {
        name: "show_context_usage",
        arguments: {},
      });
      const payload = diagnosticsPayloadOf(shown);
      assert.equal(
        (payload.conversation as { title?: string } | null)?.title,
        "Smoke chat",
      );

      // The transcript is untouched; only the annotation sidecar changes.
      writeFileSync(
        path.join(
          fixture.geminiDir,
          "antigravity",
          "annotations",
          `${fixture.conversationId}.pbtxt`,
        ),
        'title:"Renamed chat"\nlast_user_view_time:{seconds:1767225600 nanos:0}\n',
        "utf8",
      );

      const refreshed = await client.request<ToolCallResult>("tools/call", {
        name: "refresh_context_usage",
        arguments: { lastRevision: payload.revision as string },
      });
      assert.notEqual(refreshed.structuredContent?.unchanged, true);
      assert.equal(
        (refreshed.structuredContent?.conversation as { title?: string } | null)?.title,
        "Renamed chat",
      );
    } finally {
      await client.close();
    }
  });

  it("returns an updated conversation list when a new chat appears", async () => {
    const fixture = createFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const shown = await client.request<ToolCallResult>("tools/call", {
        name: "show_context_usage",
        arguments: {},
      });
      const payload = diagnosticsPayloadOf(shown);
      const before = payload.conversations as Array<{ id?: string }>;
      assert.equal(before.some((entry) => entry.id === "smoke-chat-3"), false);

      writeTranscript(fixture.geminiDir, "smoke-chat-3", [
        { step_index: 0, type: "USER_INPUT", content: "third chat" },
      ]);

      const refreshed = await client.request<ToolCallResult>("tools/call", {
        name: "refresh_context_usage",
        arguments: { lastRevision: payload.revision as string },
      });
      assert.notEqual(refreshed.structuredContent?.unchanged, true);
      const after = refreshed.structuredContent?.conversations as Array<{ id?: string }>;
      assert.equal(after.some((entry) => entry.id === "smoke-chat-3"), true);
    } finally {
      await client.close();
    }
  });

  it("echoes the conversation id in diagnostics payloads but never in the env dump", async () => {
    const fixture = createHandoffFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const shapes: Array<{ kind: "category" | "cache" | "what_if"; extra: Record<string, unknown> }> = [
        { kind: "category", extra: { categoryId: "messages" } },
        { kind: "cache", extra: {} },
        { kind: "what_if", extra: {} },
      ];

      for (const shape of shapes) {
        const result = await client.request<ToolCallResult>("tools/call", {
          name: "get_context_diagnostics",
          arguments: {
            conversationId: fixture.conversationId,
            kind: shape.kind,
            ...shape.extra,
          },
        });
        assert.notEqual(result.isError, true, `${shape.kind} diagnostics reported an error`);
        const payload = diagnosticsPayloadOf(result);
        assert.equal(
          payload.conversationId,
          fixture.conversationId,
          `${shape.kind} did not echo the conversation id`,
        );
      }

      // The anonymized dump must stay id-free: the field is absent and the id
      // never appears in the serialized result.
      const env = await client.request<ToolCallResult>("tools/call", {
        name: "get_context_diagnostics",
        arguments: { conversationId: fixture.conversationId, kind: "env" },
      });
      assert.notEqual(env.isError, true, "env diagnostics reported an error");
      const envPayload = diagnosticsPayloadOf(env);
      assert.equal(envPayload.kind, "env");
      assert.equal(envPayload.conversationId, undefined);
      assert.equal(
        JSON.stringify(env).includes(fixture.conversationId),
        false,
        "env dump leaked the conversation id",
      );
    } finally {
      await client.close();
    }
  });

  it("requires a restart only when a surface changed", async () => {
    const fixture = createFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const languageOnly = await client.request<ToolCallResult>("tools/call", {
        name: "save_view_settings",
        arguments: { language: "ru" },
      });
      assert.notEqual(languageOnly.isError, true, "language save reported an error");
      assert.equal(languageOnly.structuredContent?.restartRequired, false);

      const surfaceChanged = await client.request<ToolCallResult>("tools/call", {
        name: "save_view_settings",
        arguments: { surfaces: { inline: true } },
      });
      assert.notEqual(surfaceChanged.isError, true, "surface save reported an error");
      assert.equal(surfaceChanged.structuredContent?.restartRequired, true);
    } finally {
      await client.close();
    }
  });
});

describe("v0.3.0 handoff and diagnostics tools", () => {
  it("registers build_handoff_summary as app-only and entrypoint-free", async () => {
    const fixture = createHandoffFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const tools = await client.request<ToolListResult>("tools/list");
      const handoff = findTool(tools, "build_handoff_summary");
      assert.ok(handoff, "build_handoff_summary is not registered");

      const metadata = metaOf(handoff);
      const ui = metadata.ui as Record<string, unknown> | undefined;
      assert.ok(ui, "build_handoff_summary is missing _meta.ui");
      assert.deepEqual(ui.visibility, ["app"]);
      assert.equal(ui.resourceUri, APP_URI);
      // App-only: no host entrypoints key, so the model never sees this tool.
      assert.equal(metadata["com.google.antigravity/ui"], undefined);
      // Default settings register no model-facing inline card (0 prompt tokens).
      assert.equal(findTool(tools, "show_context_inline"), undefined);

      assert.deepEqual(
        Object.keys(handoff.inputSchema?.properties ?? {}).sort(),
        ["conversationId", "includeTranscript", "locale", "memberId", "mode", "scope"],
      );
    } finally {
      await client.close();
    }
  });

  it("builds a redacted standard handoff with files, commands and artifacts", async () => {
    const fixture = createHandoffFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const result = await client.request<ToolCallResult>("tools/call", {
        name: "build_handoff_summary",
        arguments: { mode: "standard" },
      });
      assert.notEqual(result.isError, true, "standard handoff reported an error");

      const payload = result.structuredContent ?? {};
      assert.equal(payload.mode, "standard");
      assert.equal(payload.schemaVersion, 1);
      assert.equal(payload.conversationId, fixture.conversationId);

      const markdown = payload.markdown as string;
      const redactionCount = payload.redactionCount as number;
      assert.ok(redactionCount > 0, "the pasted secret was not counted");
      assert.equal(markdown.includes("sk-smoketest"), false);
      assert.ok(markdown.includes("[redacted]"));

      // The user quote is kept, the secret inside it is not.
      assert.ok(markdown.includes("SMOKEUSERMARKER"), "the user quote is missing");
      assert.ok(markdown.includes("## Artifacts"));
      assert.ok(markdown.includes("task.md"));
      assert.ok(markdown.includes("## Commands"));
      // `- [x] done` + `- [ ] open` from task.md.
      assert.ok(markdown.includes("1/2 done"));

      assert.ok((payload.filesCount as number) >= 1);
      assert.ok((payload.commandsCount as number) >= 1);
      assert.ok(
        (payload.artifactsIncluded as string[]).includes("task.md"),
        "task.md was not reported as included",
      );
      // `scratch/` is never an artifact.
      assert.equal((payload.artifactsIncluded as string[]).includes("notes.md"), false);

      assert.equal(payload.estimatedTokens, Math.ceil(markdown.length / 4));
      assert.ok(markdown.length <= 12_000, `markdown length was ${markdown.length}`);
    } finally {
      await client.close();
    }
  });

  it("builds a group bundle from the direct-child manifest and rejects a foreign memberId", async () => {
    const fixture = createHandoffFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const result = await client.request<ToolCallResult>("tools/call", {
        name: "build_handoff_summary",
        arguments: { scope: "group", mode: "standard" },
      });
      assert.notEqual(result.isError, true, "group handoff reported an error");
      const payload = result.structuredContent ?? {};
      assert.equal(payload.kind, "handoff_bundle");
      assert.equal(payload.scope, "group");
      assert.equal(payload.groupSource, "manifests");
      const members = payload.members as Array<{ conversationId?: string }>;
      assert.equal(members.length, 2, "root plus the manifest child");
      assert.ok(
        (payload.markdown as string).includes("CHILDUSERMARKER"),
        "the child transcript is missing from the group markdown",
      );

      const foreign = await client.request<ToolCallResult>("tools/call", {
        name: "build_handoff_summary",
        arguments: { scope: "group", memberId: "not-in-this-group" },
      });
      assert.equal(foreign.isError, true, "a foreign memberId must be rejected");
    } finally {
      await client.close();
    }
  });

  it("omits free-form conversation text in structural mode", async () => {
    const fixture = createHandoffFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const result = await client.request<ToolCallResult>("tools/call", {
        name: "build_handoff_summary",
        arguments: { mode: "structural" },
      });
      assert.notEqual(result.isError, true, "structural handoff reported an error");

      const payload = result.structuredContent ?? {};
      assert.equal(payload.mode, "structural");

      const markdown = payload.markdown as string;
      assert.equal(markdown.includes("SMOKEUSERMARKER"), false);
      assert.equal(markdown.includes("SMOKEASSISTANTMARKER"), false);
      assert.equal(markdown.includes("sk-smoketest"), false);
      // Files, commands and artifact metadata survive structural mode.
      assert.ok(markdown.includes("task.md"));
      assert.ok(markdown.includes("npm run build"));

      // Actual behavior: structural mode reads no quotes, so nothing matched a
      // secret pattern and the tally stays at zero (no `> 0` guarantee here).
      assert.equal(payload.redactionCount, 0);
    } finally {
      await client.close();
    }
  });

  it("localizes the handoff headings for the ru locale", async () => {
    const fixture = createHandoffFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const result = await client.request<ToolCallResult>("tools/call", {
        name: "build_handoff_summary",
        arguments: { mode: "standard", locale: "ru" },
      });
      assert.notEqual(result.isError, true, "ru handoff reported an error");

      const markdown = (result.structuredContent ?? {}).markdown as string;
      assert.ok(markdown.includes("# Handoff по контексту"));
      assert.ok(markdown.includes("## Файлы"));
      assert.ok(markdown.includes("## Команды"));
      assert.ok(markdown.includes("## Артефакты"));
    } finally {
      await client.close();
    }
  });

  it("returns a non-vacuous what-if catalog with safe file URIs", async () => {
    const fixture = createHandoffFixture();
    const rootUri = pathToFileURL(fixture.harnessRoot).href.replace(/\/$/, "");
    const client = await connectClient(clientOptions(fixture));
    try {
      const result = await client.request<ToolCallResult>("tools/call", {
        name: "get_context_diagnostics",
        arguments: { conversationId: fixture.conversationId, kind: "what_if" },
      });
      assert.notEqual(result.isError, true, "what_if diagnostics reported an error");

      const payload = diagnosticsPayloadOf(result);
      assert.equal(payload.kind, "what_if");
      assert.equal(payload.schemaVersion, 1);
      // The fixture has planner steps, so both numbers are real.
      assert.equal(typeof payload.baselinePromptTokens, "number");
      assert.equal(typeof payload.effectiveLimitTokens, "number");

      // MCP servers: the global one and the plugin-declared one.
      const servers = payload.mcpServers as Array<Record<string, unknown>>;
      assert.ok(servers.length >= 2, `expected >= 2 MCP servers, got ${servers.length}`);
      for (const server of servers) {
        assert.equal(typeof server.name, "string");
        assert.ok((server.name as string).length > 0);
        assert.equal(typeof server.lazyTokens, "number");
        assert.equal(typeof server.eagerTokens, "number");
        assert.equal(typeof server.eager, "boolean");
      }
      const globalServer = servers.find((server) => server.name === "ZZSMOKEMCPZZ");
      assert.ok(globalServer, "global MCP server is missing");
      assert.equal(globalServer.pluginName, null);
      assert.ok((globalServer.lazyTokens as number) > 0);
      assert.ok((globalServer.eagerTokens as number) > 0);

      const pluginServer = servers.find(
        (server) => server.name === "ZZSMOKEPLUGINMCPZZ",
      );
      assert.ok(pluginServer, "plugin MCP server is missing");
      assert.equal(pluginServer.pluginName, "zz-smoke-plugin");

      // Skills: one global, one owned by the enabled plugin.
      const skills = payload.skills as Array<Record<string, unknown>>;
      assert.ok(skills.length >= 2, `expected >= 2 skills, got ${skills.length}`);
      assert.ok(skills.some((skill) => skill.name === "zz-smoke-skill"));
      assert.ok(skills.some((skill) => skill.name === "zz-plugin-skill"));

      const metaFiles = payload.metaFiles as Array<Record<string, unknown>>;
      assert.ok(metaFiles.length >= 1, "expected at least one meta file");
      assert.ok(metaFiles.every((file) => file.scope === "global"));
      assert.ok(metaFiles.some((file) => file.label === "GEMINI.md"));

      // Plugin grouping: skills and its own MCP server.
      const plugins = payload.plugins as Array<Record<string, unknown>>;
      assert.ok(plugins.length >= 1, "expected at least one plugin");
      const plugin = plugins.find((entry) => entry.name === "zz-smoke-plugin");
      assert.ok(plugin, "zz-smoke-plugin was not grouped");
      assert.ok(Array.isArray(plugin.skillNames));
      assert.ok((plugin.skillNames as string[]).length > 0);
      assert.ok(Array.isArray(plugin.mcpServerNames));
      assert.ok((plugin.mcpServerNames as string[]).includes("ZZSMOKEPLUGINMCPZZ"));
      assert.ok((plugin.totalTokens as number) > 0);

      // Non-vacuous URI check: every row resolves inside the fixture root.
      for (const key of ["plugins", "mcpServers", "skills", "metaFiles"]) {
        assert.ok(Array.isArray(payload[key]), `${key} is not an array`);
        assertSafeFileUris(payload[key], key, rootUri);
      }
      const uriRows = [...plugins, ...servers, ...skills, ...metaFiles];
      assert.ok(
        uriRows.some(
          (row) =>
            typeof row.fileUri === "string" ||
            typeof row.configFileUri === "string",
        ),
        "no row exposed a file URI, so the URI check would be vacuous",
      );
    } finally {
      await client.close();
    }
  });

  it("returns a strictly anonymized environment dump", async () => {
    const fixture = createHandoffFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const result = await client.request<ToolCallResult>("tools/call", {
        name: "get_context_diagnostics",
        arguments: { conversationId: fixture.conversationId, kind: "env" },
      });
      assert.notEqual(result.isError, true, "env diagnostics reported an error");

      const payload = diagnosticsPayloadOf(result);
      assert.equal(payload.kind, "env");
      assert.equal(payload.schemaVersion, 1);
      assert.equal(payload.pluginVersion, APP_VERSION);
      assert.equal(payload.nodeVersion, process.version);

      const text = payload.text as string;
      assert.equal(typeof text, "string");
      assert.ok(text.length > 0, "env text is empty");

      const counts = payload.counts as Record<string, number>;
      assert.ok(counts !== null && typeof counts === "object");
      for (const [key, value] of Object.entries(counts)) {
        assert.equal(typeof value, "number", `counts.${key} is not a number`);
      }
      // The enriched fixture stays visible only as non-zero counters.
      assert.ok(counts.plugins >= 1, "plugin count was lost");
      assert.ok(counts.mcpServers >= 2, "MCP server count was lost");
      assert.ok(counts.skills >= 2, "skill count was lost");
      assert.ok(counts.metaFiles >= 1, "meta-file count was lost");
      assert.ok(text.includes(`plugins ${counts.plugins}`), "text lost the plugin count");
      assert.ok(
        text.includes(`MCP servers ${counts.mcpServers}`),
        "text lost the MCP server count",
      );
      assert.ok(text.includes(`skills ${counts.skills}`), "text lost the skill count");
      assert.ok(
        text.includes(`meta files ${counts.metaFiles}`),
        "text lost the meta-file count",
      );

      // JSON escapes backslashes on Windows, so probe both forms.
      const serialized = JSON.stringify(result);
      const needles = [
        fixture.harnessRoot,
        fixture.conversationId,
        "ZZSMOKETITLEZZ",
        "ZZSMOKEMCPZZ",
        "zz-smoke-plugin",
        "zz-smoke-skill",
      ];
      for (const needle of needles) {
        const escaped = JSON.stringify(needle).slice(1, -1);
        assert.equal(serialized.includes(needle), false, `JSON leaked ${needle}`);
        assert.equal(serialized.includes(escaped), false, `JSON leaked escaped ${needle}`);
        assert.equal(text.includes(needle), false, `text leaked ${needle}`);
      }

      // Skip the home-directory probe only when the temp dir already lives
      // inside it (the fixture path would then match for an unrelated reason).
      const home = homedir();
      const temp = tmpdir();
      const homeContainsTemp =
        home.length > 0 &&
        (temp.startsWith(home) || temp.toLowerCase().startsWith(home.toLowerCase()));
      if (home.length > 0 && !homeContainsTemp) {
        assert.equal(serialized.includes(home), false, "JSON leaked the home directory");
        assert.equal(text.includes(home), false, "text leaked the home directory");
      }
    } finally {
      await client.close();
    }
  });

  it("persists partial alert settings and honours the master switch", async () => {
    const fixture = createHandoffFixture();
    const client = await connectClient(clientOptions(fixture));
    try {
      const saved = await client.request<ToolCallResult>("tools/call", {
        name: "save_view_settings",
        arguments: { alerts: { compactionWarnPercent: 90, heavyStepTokens: 1000 } },
      });
      const alerts = alertsOf(saved);
      assert.ok(alerts, "saved settings have no alerts block");
      assert.equal(alerts.compactionWarnPercent, 90);
      assert.equal(alerts.heavyStepTokens, 1000);
      // A partial patch must keep the fields it did not mention.
      assert.equal(alerts.brokenCacheHitPercent, 30);
      assert.equal(alerts.enabled, true);
      assert.equal(alerts.tier200kWarn, true);

      const refreshed = await client.request<ToolCallResult>("tools/call", {
        name: "refresh_context_usage",
        arguments: {},
      });
      const refreshedAlerts = alertsOf(refreshed);
      assert.ok(refreshedAlerts);
      assert.equal(refreshedAlerts.compactionWarnPercent, 90);

      const onDisk = JSON.parse(
        readFileSync(path.join(fixture.dataDir, "settings.json"), "utf8"),
      ) as {
        alerts?: {
          enabled?: boolean;
          compactionWarnPercent?: number;
          heavyStepTokens?: number;
        };
      };
      assert.ok(onDisk.alerts, "settings.json has no alerts block");
      assert.equal(onDisk.alerts.compactionWarnPercent, 90);
      assert.equal(onDisk.alerts.heavyStepTokens, 1000);

      const disabled = await client.request<ToolCallResult>("tools/call", {
        name: "save_view_settings",
        arguments: { alerts: { enabled: false } },
      });
      const disabledAlerts = alertsOf(disabled);
      assert.ok(disabledAlerts);
      assert.equal(disabledAlerts.enabled, false);
      assert.deepEqual(disabled.structuredContent?.alerts, []);

      const afterDisable = await client.request<ToolCallResult>("tools/call", {
        name: "refresh_context_usage",
        arguments: {},
      });
      assert.deepEqual(afterDisable.structuredContent?.alerts, []);
    } finally {
      await client.close();
    }
  });
});

process.on("exit", () => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup at process exit.
      }
    }
  }
});
