#!/usr/bin/env node
/**
 * Proves that two builds and two packages of unchanged sources are identical.
 *
 * Builds run through `process.execPath` and the script paths directly — a bare
 * `npm` spawn fails with ENOENT on Windows runners. The release archive is
 * written to temporary directories, so `release/context-tally-v<version>.zip`
 * is never touched by this check.
 *
 * Byte equality holds within one OS/EOL: Windows CRLF and Linux LF produce
 * different archives, which is expected and documented in the plan.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const node = process.execPath;

function run(args, label) {
  const result = spawnSync(node, args, { cwd: projectRoot, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status}`);
  }
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function build() {
  run([path.join(projectRoot, "scripts", "build-server.mjs")], "build-server");
  run([path.join(projectRoot, "node_modules", "vite", "bin", "vite.js"), "build"], "vite build");
  return {
    server: sha256(path.join(projectRoot, "dist", "server.mjs")),
    app: sha256(path.join(projectRoot, "dist", "app.html")),
  };
}

function packageInto(directory) {
  run(
    [path.join(projectRoot, "scripts", "package-zip.mjs"), "--out-dir", directory],
    "package-zip",
  );
  const zip = readdirSync(directory).find((name) => name.endsWith(".zip"));
  if (zip === undefined) throw new Error(`no zip written to ${directory}`);
  return sha256(path.join(directory, zip));
}

const first = build();
const second = build();
if (first.server !== second.server || first.app !== second.app) {
  console.error(
    JSON.stringify({ ok: false, reason: "build mismatch", first, second }, null, 2),
  );
  process.exit(1);
}

const firstOut = mkdtempSync(path.join(tmpdir(), "context-tally-repro-a-"));
const secondOut = mkdtempSync(path.join(tmpdir(), "context-tally-repro-b-"));
let zipFirst;
let zipSecond;
try {
  zipFirst = packageInto(firstOut);
  zipSecond = packageInto(secondOut);
} finally {
  rmSync(firstOut, { recursive: true, force: true });
  rmSync(secondOut, { recursive: true, force: true });
}

const report = {
  node: process.versions.node,
  build: { server: first.server, app: first.app },
  zip: { first: zipFirst, second: zipSecond },
  ok: first.server === second.server && first.app === second.app && zipFirst === zipSecond,
};
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
