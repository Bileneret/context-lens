#!/usr/bin/env node
/**
 * Prints the runtime mode Context Tally will use on this machine.
 *
 * `exact_db` requires `node:sqlite`; `transcript_fallback` is the documented
 * Node 20.19 mode. A version outside `^20.19.0 || >=22.13.0` (the `engines`
 * range) exits 1 so CI and release checks fail early instead of shipping a
 * runtime that cannot parse the databases.
 *
 * `CONTEXT_TALLY_DISABLE_SQLITE=1` forces the fallback so one machine can
 * exercise both paths without changing Node.
 */

const [major, minor] = process.versions.node.split(".").map(Number);
const supported =
  (major === 20 && minor >= 19) ||
  (major === 22 && minor >= 13) ||
  major >= 23;

let sqlite = false;
if (process.env.CONTEXT_TALLY_DISABLE_SQLITE !== "1") {
  try {
    const specifier = "node:sqlite";
    const module = await import(specifier);
    sqlite = typeof module.DatabaseSync === "function";
  } catch {
    sqlite = false;
  }
}

const report = {
  node: process.versions.node,
  sqlite,
  mode: sqlite ? "exact_db" : "transcript_fallback",
  supported,
};

console.log(JSON.stringify(report, null, 2));
process.exit(supported ? 0 : 1);
