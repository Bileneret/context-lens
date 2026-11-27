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
import { readdirSync } from "node:fs";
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

const result = spawnSync(
  process.execPath,
  ["--import", "tsx", "--test", ...files],
  { cwd: projectRoot, stdio: "inherit" },
);

if (result.error) throw result.error;

process.exit(result.status ?? 1);
