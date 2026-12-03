import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";
import {
  probePluginDataWritable,
  readPluginDataFile,
  removePluginDataFile,
  saveSettings,
  writeHandoffBundle,
  writePluginDataFile,
} from "../src/server/storage.ts";
import type { TallySettingsPatch } from "../src/shared/types.ts";
import { isInsideRootReal } from "../src/shared/pathsafe.ts";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const sourceRoot = path.join(projectRoot, "src");
const binRoot = path.join(projectRoot, "bin");
const serverPath = path.join(projectRoot, "dist", "server.mjs");
const PROTOCOL_VERSION = "2025-06-18";

const temporaryDirectories: string[] = [];

function makeTempDir(prefix: string): string {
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

/* -------------------------------------------------------------------------- */
/* Plugin data path safety                                                    */
/* -------------------------------------------------------------------------- */

describe("plugin data path safety", () => {
  it("refuses a name that escapes the directory", () => {
    const root = makeTempDir("context-tally-pathsafe-");
    const dataDir = path.join(root, "data");
    mkdirSync(dataDir, { recursive: true });

    assert.equal(writePluginDataFile(dataDir, "../escape.json", "nope"), false);
    assert.equal(existsSync(path.join(root, "escape.json")), false);
    assert.equal(readPluginDataFile(dataDir, "../escape.json"), null);
    assert.equal(removePluginDataFile(dataDir, "../escape.json"), false);

    // Separators and absolute paths are not one segment either.
    assert.equal(writePluginDataFile(dataDir, "nested/file.json", "nope"), false);
    assert.equal(writePluginDataFile(dataDir, path.join(root, "abs.json"), "nope"), false);
  });

  it("writes and removes a normal file inside the directory", () => {
    const root = makeTempDir("context-tally-pathsafe-");
    const dataDir = path.join(root, "data");
    assert.equal(writePluginDataFile(dataDir, "index.json", '{"ok":true}'), true);
    assert.equal(readPluginDataFile(dataDir, "index.json"), '{"ok":true}');
    assert.equal(removePluginDataFile(dataDir, "index.json"), true);
    assert.equal(readPluginDataFile(dataDir, "index.json"), null);
    assert.equal(probePluginDataWritable(dataDir), true);
  });

  it("refuses a symlinked target that points outside", () => {
    const root = makeTempDir("context-tally-pathsafe-");
    const dataDir = path.join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    const outside = path.join(root, "outside.json");
    writeFileSync(outside, "secret", "utf8");

    try {
      symlinkSync(outside, path.join(dataDir, "link.json"), "file");
    } catch {
      return; // Windows without developer mode cannot create symlinks.
    }

    assert.equal(writePluginDataFile(dataDir, "link.json", "hijacked"), false);
    assert.equal(readPluginDataFile(dataDir, "link.json"), null);
    assert.equal(readFileSync(outside, "utf8"), "secret");
  });

  it("sees through a junction that points outside", () => {
    const root = makeTempDir("context-tally-pathsafe-");
    const dataDir = path.join(root, "data");
    const outsideDir = path.join(root, "outside");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    try {
      symlinkSync(outsideDir, path.join(dataDir, "junction"), "junction");
      symlinkSync(outsideDir, path.join(dataDir, "handoff"), "junction");
    } catch {
      return; // The platform refused a link; the lexical guard still applies.
    }

    assert.equal(
      isInsideRootReal(path.join(dataDir, "junction", "x.json"), dataDir),
      false,
    );
    // A handoff directory that resolves outside must not be written to.
    assert.equal(writeHandoffBundle(dataDir, "b1", "{}"), null);
  });

  it("keeps settings inside the plugin data directory", () => {
    const root = makeTempDir("context-tally-pathsafe-");
    const dataDir = path.join(root, "data");
    const patch: TallySettingsPatch = { language: "en" };
    const saved = saveSettings(dataDir, patch);
    assert.equal(saved.language, "en");
    assert.equal(existsSync(path.join(dataDir, "settings.json")), true);
  });
});

/* -------------------------------------------------------------------------- */
/* Static scan (AST, not text)                                                */
/* -------------------------------------------------------------------------- */

const NETWORK_MODULES = new Set([
  "node:http",
  "node:https",
  "node:http2",
  "node:net",
  "node:dns",
  "node:dns/promises",
  "node:tls",
  "node:dgram",
  "node:child_process",
  "http",
  "https",
  "http2",
  "net",
  "dns",
  "dns/promises",
  "tls",
  "dgram",
  "child_process",
]);
const GLOBAL_CALLS = new Set(["fetch", "XMLHttpRequest", "WebSocket", "EventSource"]);
const FS_MODULES = new Set(["node:fs/promises", "fs/promises"]);
const FS_MUTATORS = new Set([
  "writeFileSync",
  "appendFileSync",
  "createWriteStream",
  "mkdirSync",
  "renameSync",
  "unlinkSync",
  "rmSync",
  "rmdirSync",
  "copyFileSync",
  "chmodSync",
  "truncateSync",
  "writeFile",
  "appendFile",
  "mkdir",
  "rename",
  "unlink",
  "rm",
  "rmdir",
  "copyFile",
  "chmod",
  "truncate",
]);

function listSourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSyncRecursive(directory)) {
    if (entry.endsWith(".ts") || entry.endsWith(".mjs")) files.push(entry);
  }
  return files;
}

function readdirSyncRecursive(directory: string): string[] {
  const result: string[] = [];
  const walk = (current: string): void => {
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else result.push(full);
    }
  };
  walk(directory);
  return result;
}

function relativePosix(file: string): string {
  return path.relative(projectRoot, file).split(path.sep).join("/");
}

function moduleName(node: ts.ImportDeclaration | ts.ExportDeclaration): string | null {
  if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
    return node.moduleSpecifier.text;
  }
  return null;
}

type Violation = { file: string; line: number; message: string };

function scanSource(relative: string, text: string): Violation[] {
  const source = ts.createSourceFile(
    relative,
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const isServerOrBin =
    relative.startsWith("src/server/") || relative.startsWith("bin/");
  const isStorage = relative === "src/server/storage.ts";
  const isLogger = relative === "src/server/log.ts";
  const isMiniBridge = relative === "src/ui/mini-bridge.ts";
  const violations: Violation[] = [];

  const isAllowedNetworkImport = (node: ts.ImportDeclaration): boolean => {
    const allowed =
      relative === "src/server/mini-server.ts"
        ? node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) &&
          node.moduleSpecifier.text === "node:http"
          ? new Set(["createServer"])
          : null
        : relative === "src/server/mini-window.ts"
          ? node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) &&
            node.moduleSpecifier.text === "node:child_process"
            ? new Set(["spawn", "execFile"])
            : null
          : null;
    if (allowed === null) return false;
    const clause = node.importClause;
    if (!clause) return false;
    if (clause.isTypeOnly) return true;
    if (clause.name) return false;
    if (!clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) return false;
    return clause.namedBindings.elements.every(
      (specifier) => specifier.isTypeOnly || allowed.has(specifier.name.text),
    );
  };

  const isAllowedMiniApiFetch = (node: ts.CallExpression): boolean => {
    if (!isMiniBridge) return false;
    const firstArg = node.arguments[0];
    return firstArg !== undefined && ts.isStringLiteral(firstArg) && firstArg.text.startsWith("/api/");
  };

  const report = (node: ts.Node, message: string): void => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    violations.push({ file: relative, line: line + 1, message });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const name = moduleName(node);
      if (
        name !== null &&
        NETWORK_MODULES.has(name) &&
        !(ts.isImportDeclaration(node) && isAllowedNetworkImport(node))
      ) {
        report(node, `imports a network/process module: ${name}`);
      }
      if (name !== null && FS_MODULES.has(name) && relative.startsWith("src/") && !isStorage) {
        report(node, `imports async fs outside storage.ts: ${name}`);
      }
    }

    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      const name = node.arguments[0].text;
      if (NETWORK_MODULES.has(name)) {
        report(node, `dynamically imports a network/process module: ${name}`);
      }
      if (FS_MODULES.has(name) && relative.startsWith("src/") && !isStorage) {
        report(node, `dynamically imports async fs outside storage.ts: ${name}`);
      }
    }

    if (ts.isCallExpression(node)) {
      const text = node.expression.getText(source);
      const property = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : null;
      const callee = property ?? text;

      // `require()` is the CommonJS form of the same forbidden modules.
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length > 0 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        const required = node.arguments[0].text;
        if (NETWORK_MODULES.has(required)) {
          report(node, `requires a network module: ${required}`);
        }
        if (FS_MODULES.has(required) && relative.startsWith("src/") && !isStorage) {
          report(node, `requires async fs outside storage.ts: ${required}`);
        }
      }

      // Member calls matter too: `fs.writeFileSync`, `globalThis.fetch`, ...
      if (GLOBAL_CALLS.has(callee) && !(callee === "fetch" && isAllowedMiniApiFetch(node))) {
        report(node, `calls ${text}`);
      }
      if (callee === "sendBeacon") report(node, `calls ${text}`);
      if (/(^|\.)console\./.test(text) && isServerOrBin) {
        report(node, `uses ${text} in the server`);
      }
      if (/(^|\.)process\.stdout\.(write|end)$/.test(text) && isServerOrBin) {
        report(node, "writes to stdout");
      }
      if (/(^|\.)process\.stderr\.(write|end)$/.test(text) && !isLogger) {
        report(node, "writes to stderr outside log.ts");
      }
      if (FS_MUTATORS.has(callee) && relative.startsWith("src/") && !isStorage) {
        report(node, `mutates the filesystem outside storage.ts: ${text}`);
      }
    }

    if (ts.isNewExpression(node)) {
      const text = node.expression.getText(source);
      const name = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : text;
      if (GLOBAL_CALLS.has(name)) report(node, `constructs ${text}`);
    }

    ts.forEachChild(node, visit);
  };

  visit(source);
  return violations;
}

function scanFile(file: string): Violation[] {
  return scanSource(relativePosix(file), readFileSync(file, "utf8"));
}

describe("static source scan", () => {
  it("actually detects the patterns it forbids", () => {
    const forbidden = scanSource(
      "src/server/evil.ts",
      [
        'import http from "node:http";',
        'fetch("https://x");',
        'console.log("x");',
        'process.stdout.write("x");',
        'writeFileSync("x", "y");',
        'fs.writeFileSync("x", "y");',
        'fs.promises.writeFile("x", "y");',
        'globalThis.fetch("https://x");',
        'require("node:http");',
        'process.stderr.end("x");',
        'globalThis.console.log("x");',
      ].join("\n"),
    );
    assert.ok(forbidden.length >= 10, "the scanner missed a forbidden pattern");

    // Mini-window confinement: external URLs and cross-module escapes still fail.
    assert.ok(
      scanSource("src/ui/mini-bridge.ts", 'fetch("https://evil.example/api");').length === 1,
    );
    assert.ok(
      scanSource("src/server/mini-server.ts", 'import https from "node:https";').length === 1,
    );
    assert.ok(
      scanSource("src/server/mini-window.ts", 'import http from "node:http";').length === 1,
    );
    assert.ok(
      scanSource("src/server/mini-server.ts", 'import { createServer } from "node:http";').length ===
        0,
    );
    assert.ok(
      scanSource("src/server/mini-server.ts", 'import { request } from "node:http";').length === 1,
    );
    assert.ok(
      scanSource("src/server/mini-server.ts", 'import * as http from "node:http";').length === 1,
    );
    assert.ok(
      scanSource("src/server/mini-window.ts", 'import { spawn, execFile } from "node:child_process";')
        .length === 0,
    );
    assert.ok(
      scanSource("src/server/mini-window.ts", 'import { exec } from "node:child_process";').length ===
        1,
    );
    assert.ok(
      scanSource("src/server/mini-server.ts", 'require("node:http");').length === 1,
    );
    assert.ok(
      scanSource("src/ui/mini-bridge.ts", 'fetch("//evil.example/api");').length === 1,
    );

    // Comments and the SVG namespace string are not calls or imports.
    const harmless = scanSource(
      "src/ui/Sparkline.ts",
      [
        "// fetch is mentioned only in this comment",
        'const SVG_NS = "http://www.w3.org/2000/svg";',
      ].join("\n"),
    );
    assert.deepEqual(harmless, []);
  });

  it("has no network, process or stray output calls", () => {
    const files = [...listSourceFiles(sourceRoot), ...listSourceFiles(binRoot)];
    const violations = files.flatMap((file) => scanFile(file));
    assert.deepEqual(
      violations,
      [],
      violations.map((item) => `${item.file}:${item.line} ${item.message}`).join("\n"),
    );
  });
});

/* -------------------------------------------------------------------------- */
/* stderr smoke                                                               */
/* -------------------------------------------------------------------------- */

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

class PrivacyClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private stderrText = "";
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  constructor(env: NodeJS.ProcessEnv, args: string[]) {
    this.child = spawn(process.execPath, [serverPath, ...args], {
      cwd: projectRoot,
      env,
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

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line === "") continue;
      let message: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue;
      }
      if (typeof message.id !== "number") continue;
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message ?? "error"));
      else pending.resolve(message.result);
    }
  }

  request<T>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId;
    this.nextId += 1;
    const payload = { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timed out waiting for "${method}"`));
      }, 10_000);
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method: string, params?: unknown): void {
    const payload = { jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) };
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
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const ALLOWED_LOG_KEYS = new Set([
  "v",
  "event",
  "code",
  "count",
  "durationMs",
  "root",
  "mode",
  "envNames",
]);

function ensureServerBundle(): boolean {
  if (existsSync(serverPath)) return true;
  const build = spawnSync(
    process.execPath,
    [path.join(projectRoot, "scripts", "build-server.mjs")],
    { cwd: projectRoot, encoding: "utf8" },
  );
  return build.status === 0 && existsSync(serverPath);
}

describe("stderr privacy", () => {
  it("emits only structured log lines and no paths, ids or env values", async (context) => {
    if (!ensureServerBundle()) return context.skip("dist/server.mjs is unavailable");

    const root = makeTempDir("context-tally-privacy-");
    const geminiDir = path.join(root, "marker-gemini-dir");
    const dataDir = path.join(root, "marker-data-dir");
    const conversationId = "privacy-marker-chat";
    const logsDir = path.join(
      geminiDir,
      "antigravity",
      "brain",
      conversationId,
      ".system_generated",
      "logs",
    );
    mkdirSync(logsDir, { recursive: true });
    const transcriptLines = [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-01-01T00:00:00.000Z",
        content: "TEXT-MARKER-456",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-01-01T00:00:01.000Z",
        model: "gemini-4-neon",
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 10,
        content: "answer",
      },
    ];
    const newline = String.fromCharCode(10);
    writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      transcriptLines.map((line) => JSON.stringify(line)).join(newline) + newline,
      "utf8",
    );
    const annotationsDir = path.join(geminiDir, "antigravity", "annotations");
    mkdirSync(annotationsDir, { recursive: true });
    writeFileSync(
      path.join(annotationsDir, `${conversationId}.pbtxt`),
      `title: "TITLE-MARKER-123"${newline}`,
      "utf8",
    );

    const results: unknown[] = [];
    const client = new PrivacyClient(
      {
        ...process.env,
        CONTEXT_TALLY_GEMINI_DIR: geminiDir,
        CONTEXT_TALLY_PRIVACY_MARKER: "secret-env-val-999",
        CONTEXT_TALLY_DISABLE_OS_POPOUT: "1",
      },
      [`--data-dir=${dataDir}`],
    );
    try {
      await client.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "context-tally-privacy", version: "0.0.0" },
      });
      client.notify("notifications/initialized");

      // Successful and failing calls alike must produce path-free diagnostics.
      const calls: Array<[string, unknown]> = [
        ["show_context_usage", { conversationId }],
        ["get_context_diagnostics", { kind: "env" }],
        ["get_corpus_overview", {}],
        ["save_view_settings", { language: "en" }],
        ["build_handoff_summary", { conversationId }],
        ["open_mini_window", { conversationId }],
        ["show_context_usage", { conversationId: "../../escape" }],
        ["build_handoff_summary", { conversationId: "../../etc/passwd" }],
      ];
      for (const [name, args] of calls) {
        try {
          results.push(await client.request("tools/call", { name, arguments: args }));
        } catch {
          // A rejected call is expected input for this test.
        }
      }
    } finally {
      await client.close();
    }

    const lines = client.stderr.split(newline).filter((line) => line.trim() !== "");
    assert.ok(lines.length > 0, "the server wrote no diagnostics");

    const markers = [
      "marker-gemini-dir",
      "marker-data-dir",
      conversationId,
      "TITLE-MARKER-123",
      "TEXT-MARKER-456",
      "secret-env-val-999",
      "escape",
      "passwd",
      "transcript.jsonl",
    ];
    const entries: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      // Node 22.13 prints the SQLite experimental warning on stderr itself.
      if (
        line.includes("ExperimentalWarning") ||
        line.startsWith("(Use `node --trace-warnings")
      ) {
        continue;
      }
      let entry: Record<string, unknown> = {};
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        assert.fail(`non-JSON stderr line: ${line}`);
      }
      entries.push(entry);
      assert.equal(entry.v, 1, `unexpected log version: ${line}`);
      for (const key of Object.keys(entry)) {
        assert.ok(ALLOWED_LOG_KEYS.has(key), `unexpected log key ${key}: ${line}`);
      }
      assert.match(String(entry.event), /^[A-Za-z0-9_]+$/);
      for (const marker of markers) {
        assert.equal(line.includes(marker), false, `stderr leaked "${marker}": ${line}`);
      }
    }

    assert.ok(
      results.some((result) =>
        Boolean((result as { structuredContent?: unknown } | null)?.structuredContent),
      ),
      "no successful tool result was produced",
    );
    assert.ok(entries.length > 0, "no structured log lines reached stderr");
    assert.ok(
      entries.some(
        (entry) =>
          Array.isArray(entry.envNames) &&
          (entry.envNames as unknown[]).includes("CONTEXT_TALLY_PRIVACY_MARKER"),
      ),
      "the environment variable name was not reported",
    );
  });
});
