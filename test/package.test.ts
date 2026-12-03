import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const scriptPath = path.join(projectRoot, "scripts", "package-zip.mjs");
const appHtml = path.join(projectRoot, "dist", "app.html");
const serverBundle = path.join(projectRoot, "dist", "server.mjs");

const temporaryDirectories: string[] = [];

function makeTempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "context-tally-package-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function packageInto(directory: string): { zip: string; sha256: string } {
  const result = spawnSync(
    process.execPath,
    [scriptPath, "--out-dir", directory],
    { cwd: projectRoot, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const zip = readdirSync(directory).find((name) => name.endsWith(".zip"));
  assert.ok(zip, "no zip was written");
  const bytes = readFileSync(path.join(directory, zip));
  return {
    zip,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

/** Entry names from the zip central directory (no third-party tooling). */
function zipEntryNames(file: string): string[] {
  const buffer = readFileSync(file);
  let eocd = -1;
  for (let index = buffer.length - 22; index >= 0; index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index;
      break;
    }
  }
  assert.ok(eocd >= 0, "zip end-of-central-directory record is missing");

  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const names: string[] = [];
  for (let index = 0; index < count; index += 1) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50, "bad central directory header");
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    names.push(buffer.toString("utf8", offset + 46, offset + 46 + nameLength));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return names;
}

function listFiles(directory: string, skip: ReadonlySet<string>): string[] {
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(directory);
  return files;
}

const SKIP_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "dist",
  "release",
  ".zcode",
]);

describe("release package", () => {
  it("uses an isolated output directory and a deterministic archive", (context) => {
    if (!existsSync(appHtml) || !existsSync(serverBundle)) {
      return context.skip("dist/ is not built; run npm run build first");
    }

    const firstDir = makeTempDir();
    const secondDir = makeTempDir();
    const first = packageInto(firstDir);
    const second = packageInto(secondDir);

    const packageJson = JSON.parse(
      readFileSync(path.join(projectRoot, "package.json"), "utf8"),
    ) as { version: string };
    const manifest = JSON.parse(
      readFileSync(path.join(projectRoot, "plugin.json"), "utf8"),
    ) as { version: string };
    const lock = JSON.parse(
      readFileSync(path.join(projectRoot, "package-lock.json"), "utf8"),
    ) as { version: string; packages?: Record<string, { version?: string }> };

    assert.equal(manifest.version, packageJson.version);
    assert.equal(lock.version, packageJson.version);
    assert.equal(lock.packages?.[""]?.version, packageJson.version);
    assert.equal(first.zip, `context-tally-v${packageJson.version}.zip`);

    // Repackaging unchanged inputs is byte-identical on this OS.
    assert.equal(first.sha256, second.sha256);

    const sums = readFileSync(path.join(firstDir, "SHA256SUMS.txt"), "utf8");
    assert.equal(sums, `${first.sha256}  ${first.zip}\n`);

    const names = zipEntryNames(path.join(firstDir, first.zip)).sort();
    // The archive is an exact allowlist: six required entries plus README.
    assert.deepEqual(names, [
      "LICENSE",
      "README.md",
      "assets/logo.svg",
      "dist/app.html",
      "dist/server.mjs",
      "mcp_config.json",
      "plugin.json",
    ]);
    assert.deepEqual(
      names.filter((name) => {
        const base = path.posix.basename(name);
        return base.endsWith(".py") || base === "requirements.txt" || base === ".env";
      }),
      [],
    );
  });

  it("publishes only Python-free files", () => {
    const packageJson = JSON.parse(
      readFileSync(path.join(projectRoot, "package.json"), "utf8"),
    ) as { files?: string[] };

    // Scan what npm would publish and the source tree — not the repo root, where
    // a developer may keep a gitignored `.env`.
    const roots = [
      path.join(projectRoot, "src"),
      path.join(projectRoot, "bin"),
      ...(packageJson.files ?? []).map((entry) => path.join(projectRoot, entry)),
    ];
    const files = roots.flatMap((entry) => {
      try {
        return statSync(entry).isDirectory()
          ? listFiles(entry, SKIP_DIRECTORIES)
          : [entry];
      } catch {
        return [];
      }
    });
    const published = files.map((file) =>
      path.relative(projectRoot, file).split(path.sep).join("/"),
    );
    const forbidden = published.filter((file) => {
      const base = path.posix.basename(file);
      return base.endsWith(".py") || base === "requirements.txt" || base === ".env";
    });
    assert.deepEqual(forbidden, []);
  });
});

describe("runtime verification", () => {
  it("reports the real mode and the forced fallback", () => {
    const script = path.join(projectRoot, "scripts", "verify-runtime.mjs");

    const plain = spawnSync(process.execPath, [script], {
      cwd: projectRoot,
      encoding: "utf8",
    });
    assert.equal(plain.status, 0, plain.stderr || plain.stdout);
    const report = JSON.parse(plain.stdout) as {
      sqlite: boolean;
      mode: string;
      supported: boolean;
    };
    assert.equal(report.supported, true);
    assert.equal(report.mode, report.sqlite ? "exact_db" : "transcript_fallback");

    const forced = spawnSync(process.execPath, [script], {
      cwd: projectRoot,
      encoding: "utf8",
      env: { ...process.env, CONTEXT_TALLY_DISABLE_SQLITE: "1" },
    });
    assert.equal(forced.status, 0, forced.stderr || forced.stdout);
    const fallback = JSON.parse(forced.stdout) as { mode: string };
    assert.equal(fallback.mode, "transcript_fallback");
  });
});
