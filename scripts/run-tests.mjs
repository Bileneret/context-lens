#!/usr/bin/env node
/**
 * Cross-platform test entry point.
 *
 * `node --import tsx --test test/*.test.ts` relies on the shell to expand the
 * glob. POSIX shells do it, but `cmd.exe` (the default shell on Windows GitHub
 * runners and in npm scripts on Node 20.19) does not, so the test files are
 * listed explicitly here instead.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const testDir = path.join(projectRoot, "test");

const files = readdirSync(testDir)
  .filter((name) => name.endsWith(".test.ts"))
  // Deterministic order keeps CI logs stable across operating systems.
  .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  .map((name) => path.join(testDir, name));

if (files.length === 0) {
  console.error("run-tests: no *.test.ts files found in test/");
  process.exit(1);
}

// A fresh clone has no `dist/server.mjs`; tests that load the bundle need it,
// so build it once here instead of failing with a missing module error.
const serverBundle = path.join(projectRoot, "dist", "server.mjs");
if (!existsSync(serverBundle)) {
  console.log("run-tests: dist/server.mjs is missing, building it first");
  const build = spawnSync(
    process.execPath,
    [path.join(projectRoot, "scripts", "build-server.mjs")],
    { cwd: projectRoot, stdio: "inherit" },
  );
  if (build.error) {
    console.error(
      `run-tests: failed to build dist/server.mjs: ${build.error.message}`,
    );
    process.exit(1);
  }
  if (build.status !== 0) {
    console.error(
      `run-tests: building dist/server.mjs failed (exit code ${build.status ?? "unknown"})`,
    );
    process.exit(1);
  }
}

const result = spawnSync(
  process.execPath,
  ["--import", "tsx", "--test", ...files],
  { cwd: projectRoot, stdio: "inherit" },
);

if (result.error) throw result.error;

process.exit(result.status ?? 1);
