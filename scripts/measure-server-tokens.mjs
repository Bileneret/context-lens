#!/usr/bin/env node
/**
 * Prints the measured model cost of the MCP server header for one conversation
 * database: `TopLevelTokenGroup` type 4 (`mcp_servers`), summed over the group.
 *
 * The database has no per-server child rows for this group, so the whole group
 * is the honest unit. Read-only; prints a single JSON object.
 *
 * Usage:
 *   node scripts/measure-server-tokens.mjs --db <conversation.db>
 *   node scripts/measure-server-tokens.mjs --id <conversation-id> [--root <antigravity>]
 */

import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";

function parseArgs(argv) {
  const options = { db: null, id: null, root: null };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--db") options.db = argv[++index];
    else if (argv[index] === "--id") options.id = argv[++index];
    else if (argv[index] === "--root") options.root = argv[++index];
    else if (argv[index] === "--help" || argv[index] === "-h") {
      console.log("usage: measure-server-tokens.mjs --db <file> | --id <id> [--root <antigravity>]");
      process.exit(0);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const root = options.root ?? path.join(os.homedir(), ".gemini", "antigravity");
const file =
  options.db ??
  (options.id === null ? null : path.join(root, "conversations", `${options.id}.db`));

if (file === null || !existsSync(file)) {
  console.log(JSON.stringify({ found: false, tokens: null, reason: "database not found" }));
  process.exit(2);
}

function varint(buffer, start) {
  let value = 0n;
  let shift = 0n;
  let position = start;
  for (let index = 0; index < 10; index += 1) {
    if (position >= buffer.length) return null;
    const byte = buffer[position];
    position += 1;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, pos: position };
    shift += 7n;
  }
  return null;
}

function walk(buffer) {
  const fields = [];
  let position = 0;
  while (position < buffer.length) {
    const tag = varint(buffer, position);
    if (!tag) break;
    position = tag.pos;
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (wire === 0) {
      const value = varint(buffer, position);
      if (!value) break;
      position = value.pos;
      fields.push({ field, num: Number(value.value), bytes: null });
    } else if (wire === 2) {
      const length = varint(buffer, position);
      if (!length) break;
      position = length.pos;
      const size = Number(length.value);
      fields.push({ field, num: null, bytes: buffer.subarray(position, position + size) });
      position += size;
    } else if (wire === 1) {
      position += 8;
    } else if (wire === 5) {
      position += 4;
    } else break;
  }
  return fields;
}

function pick(fields, number) {
  return fields.find((entry) => entry.field === number);
}

function numberValue(field) {
  return field && field.num !== null && Number.isSafeInteger(field.num) ? field.num : null;
}

const { DatabaseSync } = await import("node:sqlite");
const database = new DatabaseSync(file, { readOnly: true });
let row;
try {
  row = database.prepare("SELECT data FROM gen_metadata ORDER BY rowid DESC LIMIT 1").get();
} finally {
  database.close();
}

if (!row?.data) {
  console.log(JSON.stringify({ found: false, tokens: null, reason: "no gen_metadata row" }));
  process.exit(0);
}

const chat = pick(walk(Buffer.from(row.data)), 1)?.bytes;
const chatStart = chat ? pick(walk(chat), 9)?.bytes : null;
const contextWindow = chatStart ? pick(walk(chatStart), 10)?.bytes : null;
const breakdown = contextWindow ? pick(walk(contextWindow), 3)?.bytes : null;

let tokens = 0;
let found = false;
if (breakdown) {
  for (const entry of walk(breakdown)) {
    if (entry.field !== 1 || !entry.bytes) continue;
    const groupFields = walk(entry.bytes);
    const type = numberValue(pick(groupFields, 2));
    const groupTokens = numberValue(pick(groupFields, 4)) ?? 0;
    if (type !== 4) continue;
    found = true;
    tokens += groupTokens;
  }
}

console.log(
  JSON.stringify({
    found,
    tokens: found ? tokens : null,
    group: "mcp_servers",
    note: "entire type-4 group; per-server rows are not stored",
  }),
);
