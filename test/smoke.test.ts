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
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const serverPath = path.join(projectRoot, "dist", "server.mjs");
const PROTOCOL_VERSION = "2025-06-18";
const APP_URI = "ui://context-lens/app.html";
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
    clientInfo: { name: "context-lens-smoke", version: "0.0.0" },
  });

  assert.equal(init.serverInfo?.name, "context-lens", "unexpected server name");
  assert.equal(init.serverInfo?.version, "0.2.0", "unexpected server version");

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
  const root = makeTempDir("context-lens-smoke-");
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
    env: { CONTEXT_LENS_GEMINI_DIR: fixture.geminiDir, ...env },
  };
}

/** Multi-step chat (user turn plus two token-bearing planner steps). */
function createDiagnosticsFixture(): Fixture {
  const root = makeTempDir("context-lens-diag-");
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
  const root = makeTempDir("context-lens-workspace-");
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
    '{"name":"context-lens-workspace-fixture","private":true}\n',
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
        CONTEXT_LENS_SMOKE_SECRET: "value-that-must-never-be-logged",
      }),
    );

    try {
      const tools = await client.request<ToolListResult>("tools/list");
      const show = findTool(tools, "show_context_lens");
      assert.ok(show, "show_context_lens is not registered");

      const showMeta = metaOf(show);
      const showUi = showMeta.ui as Record<string, unknown> | undefined;
      assert.ok(showUi, "show_context_lens is missing _meta.ui");
      assert.equal(showUi.resourceUri, APP_URI);
      assert.deepEqual(showUi.visibility, ["app"]);

      const antigravity = showMeta["com.google.antigravity/ui"] as
        | { entrypoints?: Array<{ type?: string; title?: string }> }
        | undefined;
      assert.ok(antigravity, "show_context_lens is missing antigravity entrypoints");
      assert.deepEqual(antigravity.entrypoints, [
        { type: "aux_pane", title: "Context Lens" },
        { type: "global", title: "Context Lens" },
      ]);
      assert.deepEqual(
        Object.keys(show.inputSchema?.properties ?? {}),
        ["conversationId"],
      );

      const refresh = findTool(tools, "refresh_context_lens");
      assert.ok(refresh, "refresh_context_lens is not registered");
      assert.deepEqual((metaOf(refresh).ui as { visibility?: string[] }).visibility, ["app"]);
      assert.equal(metaOf(refresh)["com.google.antigravity/ui"], undefined);
      assert.deepEqual(
        Object.keys(refresh.inputSchema?.properties ?? {}).sort(),
        ["conversationId", "lastRevision"],
      );

      const save = findTool(tools, "save_lens_settings");
      assert.ok(save, "save_lens_settings is not registered");
      assert.deepEqual((metaOf(save).ui as { visibility?: string[] }).visibility, ["app"]);
      assert.equal(metaOf(save)["com.google.antigravity/ui"], undefined);
      assert.deepEqual(
        Object.keys(save.inputSchema?.properties ?? {}).sort(),
        [
          "alerts",
          "conversationId",
          "eagerMcpServers",
          "language",
          "modelWindowOverrides",
          "pinnedConversationId",
          "surfaces",
          "windowLimitOverrides",
        ],
      );

      assert.equal(findTool(tools, "show_context_lens_inline"), undefined);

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
        name: "show_context_lens",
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
        name: "refresh_context_lens",
        arguments: { lastRevision: payload.revision },
      });
      assert.equal(unchanged.structuredContent?.unchanged, true);
      assert.equal(unchanged.structuredContent?.revision, payload.revision);
      assert.equal(unchanged.content?.[0]?.text, "Context Lens: unchanged");

      const refreshed = await client.request<ToolCallResult>("tools/call", {
        name: "refresh_context_lens",
        arguments: {},
      });
      assert.equal(refreshed.structuredContent?.status, "ok");
      assert.equal(refreshed.structuredContent?.surface, undefined);

      // A settings save must not move the view away from a selected chat.
      const preserved = await client.request<ToolCallResult>("tools/call", {
        name: "save_lens_settings",
        arguments: { conversationId: "smoke-chat-2" },
      });
      assert.equal(
        (preserved.structuredContent?.conversation as { id?: string } | null)?.id,
        "smoke-chat-2",
      );

      // Without an explicit id the annotated chat is still auto-followed.
      const autoFollowed = await client.request<ToolCallResult>("tools/call", {
        name: "save_lens_settings",
        arguments: {},
      });
      assert.equal(
        (autoFollowed.structuredContent?.conversation as { id?: string } | null)?.id,
        fixture.conversationId,
      );

      // Language-only changes do not require a restart.
      const languageOnly = await client.request<ToolCallResult>("tools/call", {
        name: "save_lens_settings",
        arguments: { language: "ru" },
      });
      assert.equal(languageOnly.structuredContent?.restartRequired, false);
      assert.equal(languageOnly.structuredContent?.surface, undefined);
      assert.equal(
        (languageOnly.structuredContent?.settings as { language: string }).language,
        "ru",
      );

      // Enabling inline requires a restart because the host caches tools/list.
      const inlineSaved = await client.request<ToolCallResult>("tools/call", {
        name: "save_lens_settings",
        arguments: { surfaces: { inline: true } },
      });
      assert.equal(inlineSaved.structuredContent?.restartRequired, true);
      assert.equal(
        (inlineSaved.structuredContent?.settings as { surfaces: { inline: boolean } })
          .surfaces.inline,
        true,
      );

      const overridden = await client.request<ToolCallResult>("tools/call", {
        name: "save_lens_settings",
        arguments: {
          windowLimitOverrides: { [fixture.conversationId]: 100_000 },
        },
      });
      assert.equal(overridden.structuredContent?.effectiveLimitTokens, 100_000);
      assert.equal(overridden.structuredContent?.effectiveLimitSource, "conversation_override");
      assert.equal(overridden.structuredContent?.usedFraction, 1500 / 100_000);

      const cleared = await client.request<ToolCallResult>("tools/call", {
        name: "save_lens_settings",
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
        () => client.stderr.includes("env vars present"),
        "startup diagnostics on stderr",
      );
      const stderr = client.stderr;
      assert.match(stderr, /\[context-lens\] v0\.2\.0 started on Node v/);
      assert.ok(
        stderr.includes("CONTEXT_LENS_SMOKE_SECRET"),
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
      const inline = findTool(tools, "show_context_lens_inline");
      assert.ok(inline, "show_context_lens_inline was not registered after restart");
      const inlineMeta = metaOf(inline);
      assert.deepEqual((inlineMeta.ui as { visibility?: string[] }).visibility, ["model"]);
      assert.equal(inlineMeta["com.google.antigravity/ui"], undefined);

      const show = findTool(tools, "show_context_lens");
      assert.ok(show);
      assert.deepEqual(
        (metaOf(show)["com.google.antigravity/ui"] as { entrypoints: unknown }).entrypoints,
        [
          { type: "aux_pane", title: "Context Lens" },
          { type: "global", title: "Context Lens" },
        ],
      );

      const inlineCall = await restarted.request<ToolCallResult>("tools/call", {
        name: "show_context_lens_inline",
        arguments: {},
      });
      assert.equal(inlineCall.structuredContent?.schemaVersion, 1);
      assert.equal(inlineCall.structuredContent?.status, "ok");
      assert.equal(inlineCall.structuredContent?.surface, "inline");
    } finally {
      await restarted.close();
    }
  });

  it("honours CONTEXT_LENS_APP_HTML for local UI iteration", async () => {
    const directory = makeTempDir("context-lens-");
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
        CONTEXT_LENS_APP_HTML: overridePath,
        CONTEXT_LENS_GEMINI_DIR: emptyGemini,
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
        "CONTEXT_LENS_APP_HTML override was not served",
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
        name: "show_context_lens",
        arguments: { conversationId: fixture.conversationId },
      });
      const payload = diagnosticsPayloadOf(shown);
      assert.equal(payload.status, "ok");
      assert.equal(typeof payload.revision, "string");

      // Workspace files are informational: detecting them must not move the
      // revision, otherwise every refresh would be a full snapshot again.
      const unchanged = await client.request<ToolCallResult>("tools/call", {
        name: "refresh_context_lens",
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
