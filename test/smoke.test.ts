import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

/** Minimal newline-delimited JSON-RPC client speaking to a real child process. */
class StdioClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly malformedLines: string[] = [];
  private buffer = "";
  private stderrText = "";
  private nextId = 1;

  constructor(env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [serverPath], {
      cwd: projectRoot,
      env: { ...process.env, ...env },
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

async function connectClient(env: NodeJS.ProcessEnv = {}): Promise<StdioClient> {
  const client = new StdioClient(env);
  const init = await client.request<{ protocolVersion?: string; serverInfo?: { name?: string; version?: string } }>(
    "initialize",
    {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "context-lens-smoke", version: "0.0.0" },
    },
  );

  assert.equal(init.serverInfo?.name, "context-lens", "unexpected server name");
  assert.equal(init.serverInfo?.version, "0.1.0", "unexpected server version");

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
};

describe("dist/server.mjs", () => {
  it("is built before the test suite runs", () => {
    assert.ok(
      existsSync(serverPath),
      "dist/server.mjs is missing — run `npm run build` first",
    );
  });

  it("serves the MCP App contract over stdio", async () => {
    const client = await connectClient({
      CONTEXT_LENS_SMOKE_SECRET: "value-that-must-never-be-logged",
    });

    try {
      const tools = await client.request<ToolListResult>("tools/list");
      const tool = tools.tools?.find((entry) => entry.name === "show_context_lens");
      assert.ok(tool, "show_context_lens is not registered");

      const meta = tool._meta ?? {};
      const ui = meta.ui as Record<string, unknown> | undefined;
      assert.ok(ui, "tool is missing _meta.ui");
      assert.equal(ui.resourceUri, APP_URI);
      assert.deepEqual(ui.visibility, ["app"]);

      const antigravity = meta["com.google.antigravity/ui"] as
        | { entrypoints?: Array<{ type?: string; title?: string }> }
        | undefined;
      assert.ok(antigravity, "tool is missing _meta['com.google.antigravity/ui']");
      assert.deepEqual(antigravity.entrypoints, [
        { type: "aux_pane", title: "Context Lens" },
        { type: "global", title: "Context Lens" },
      ]);
      assert.deepEqual(
        Object.keys(tool.inputSchema?.properties ?? {}),
        ["conversationId"],
        "conversationId must be the only (optional) argument",
      );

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
      assert.equal(call.content?.[0]?.text, "Context Lens ready (scaffold)");
      assert.ok(call.structuredContent, "tools/call returned no structuredContent");
      assert.equal(call.structuredContent.schemaVersion, 1);
      assert.equal(call.structuredContent.status, "scaffold");

      await waitFor(
        () => client.stderr.includes("env vars present"),
        "startup diagnostics on stderr",
      );
      const stderr = client.stderr;
      assert.match(stderr, /\[context-lens\] v0\.1\.0 started on Node v/);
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
  });

  it("honours CONTEXT_LENS_APP_HTML for local UI iteration", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "context-lens-"));
    const overridePath = path.join(directory, "override.html");
    writeFileSync(
      overridePath,
      "<!doctype html><html><body><p id=\"marker\">overridden-by-env</p></body></html>",
      "utf8",
    );

    const client = await connectClient({ CONTEXT_LENS_APP_HTML: overridePath });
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
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
