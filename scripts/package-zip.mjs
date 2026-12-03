#!/usr/bin/env node
/**
 * Builds `release/context-tally-v<version>.zip` without any third-party tooling.
 *
 * The archive is written by hand (local headers + central directory + EOCD) so
 * packaging behaves identically on Windows, macOS and Linux: `deflateRawSync`
 * from `node:zlib` compresses, a local CRC-32 table provides checksums (Node
 * 20.19 has no `zlib.crc32`), and entry names always use POSIX separators.
 *
 * The archive is deterministic: every entry is stamped with the same fixed DOS
 * timestamp, so repackaging unchanged inputs produces byte-identical output.
 */
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));

/** `--out-dir <path>` / `--out-dir=<path>` overrides the default `release/`. */
function requestedOutDir(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--out-dir") return argv[index + 1] ?? "";
    if (arg.startsWith("--out-dir=")) return arg.slice("--out-dir=".length);
  }
  return null;
}

const outDirArg = requestedOutDir(process.argv.slice(2));
if (outDirArg !== null && outDirArg.trim() === "") {
  throw new Error("--out-dir requires a path");
}
const releaseDir = outDirArg === null
  ? path.resolve(projectRoot, "release")
  : path.resolve(outDirArg);

/** Fixed timestamp (2026-01-01 00:00:00) keeps archives reproducible. */
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

const REQUIRED_ENTRIES = [
  "plugin.json",
  "mcp_config.json",
  "LICENSE",
  "assets/logo.svg",
  "dist/server.mjs",
  "dist/app.html",
];
const OPTIONAL_ENTRIES = ["README.md"];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toPosix(name) {
  return name.split(path.sep).join("/");
}

/** Prefix that mcp_config.json uses to point into the installed plugin. */
const PLUGIN_ROOT_PREFIX = "${PLUGIN_ROOT}/";

/** Normalizes a manifest/MCP path to the POSIX form used by archive entries. */
function normalizeEntryPath(name) {
  return name.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Fails fast when a manifest reference would not be part of the archive. */
function assertRequiredEntry(entryPath, label) {
  if (!REQUIRED_ENTRIES.includes(entryPath)) {
    throw new Error(
      `${label} points to ${entryPath}, which is not a required archive entry (${REQUIRED_ENTRIES.join(", ")})`,
    );
  }
}

/**
 * Verifies that the paths declared by `plugin.json` and `mcp_config.json` are
 * exactly the files the archive ships. Runs before `collectEntries()` so a
 * mismatch fails before anything is written.
 */
function validateManifestConsistency() {
  if (manifest.logo !== undefined && manifest.logo !== null) {
    if (typeof manifest.logo !== "string") {
      throw new Error("plugin.json: logo must be a string path");
    }
    assertRequiredEntry(normalizeEntryPath(manifest.logo), "plugin.json: logo");
  }

  const mcpConfigPath = path.resolve(projectRoot, "mcp_config.json");
  if (!existsSync(mcpConfigPath)) {
    throw new Error("mcp_config.json is missing");
  }
  const mcpConfig = JSON.parse(readFileSync(mcpConfigPath, "utf8"));
  const servers = mcpConfig.mcpServers;
  if (servers === undefined) return;
  if (servers === null || typeof servers !== "object" || Array.isArray(servers)) {
    throw new Error("mcp_config.json: mcpServers must be an object");
  }

  for (const [serverName, server] of Object.entries(servers)) {
    if (server === null || typeof server !== "object") continue;

    const references = [];
    if (
      typeof server.command === "string" &&
      server.command.startsWith(PLUGIN_ROOT_PREFIX)
    ) {
      references.push(server.command);
    }
    if (Array.isArray(server.args)) {
      for (const arg of server.args) {
        if (typeof arg === "string" && arg.startsWith(PLUGIN_ROOT_PREFIX)) {
          references.push(arg);
        }
      }
    }

    for (const reference of references) {
      const entryPath = normalizeEntryPath(
        reference.slice(PLUGIN_ROOT_PREFIX.length),
      );
      assertRequiredEntry(
        entryPath,
        `mcp_config.json: server "${serverName}"`,
      );
    }
  }
}

function collectEntries() {
  const entries = [];

  for (const name of [...REQUIRED_ENTRIES, ...OPTIONAL_ENTRIES]) {
    const absolute = path.resolve(projectRoot, name);
    if (!existsSync(absolute)) {
      if (OPTIONAL_ENTRIES.includes(name)) continue;
      throw new Error(
        `missing required file: ${name} (run \`npm run build\` before packaging)`,
      );
    }
    entries.push({ name: toPosix(name), data: readFileSync(absolute) });
  }

  return entries;
}

function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.data, { level: 9 });
    const checksum = crc32(entry.data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed to extract
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 file names
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(DOS_TIME, 10);
    localHeader.writeUInt16LE(DOS_DATE, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    chunks.push(localHeader, nameBytes, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(DOS_TIME, 12);
    centralHeader.writeUInt16LE(DOS_DATE, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra field length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number
    centralHeader.writeUInt16LE(0, 36); // internal attributes
    centralHeader.writeUInt32LE(0, 38); // external attributes
    centralHeader.writeUInt32LE(offset, 42);

    central.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4); // disk number
  end.writeUInt16LE(0, 6); // disk with central directory
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...chunks, centralDirectory, end]);
}

/** Reads the archive back and validates names, CRCs and payloads. */
function verifyZip(archive, expectedNames) {
  const endOffset = archive.length - 22;
  if (archive.readUInt32LE(endOffset) !== 0x06054b50) {
    throw new Error("zip verification failed: end of central directory not found");
  }
  const total = archive.readUInt16LE(endOffset + 10);
  let cursor = archive.readUInt32LE(endOffset + 16);
  const names = [];

  for (let index = 0; index < total; index += 1) {
    if (archive.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`zip verification failed: bad central header at entry ${index}`);
    }
    const checksum = archive.readUInt32LE(cursor + 16);
    const compressedSize = archive.readUInt32LE(cursor + 20);
    const uncompressedSize = archive.readUInt32LE(cursor + 24);
    const nameLength = archive.readUInt16LE(cursor + 28);
    const extraLength = archive.readUInt16LE(cursor + 30);
    const commentLength = archive.readUInt16LE(cursor + 32);
    const localOffset = archive.readUInt32LE(cursor + 42);
    const name = archive
      .subarray(cursor + 46, cursor + 46 + nameLength)
      .toString("utf8");

    const localNameLength = archive.readUInt16LE(localOffset + 26);
    const localExtraLength = archive.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = inflateRawSync(archive.subarray(dataStart, dataStart + compressedSize));

    if (data.length !== uncompressedSize) {
      throw new Error(`zip verification failed: size mismatch for ${name}`);
    }
    if (crc32(data) !== checksum) {
      throw new Error(`zip verification failed: CRC mismatch for ${name}`);
    }
    if (name.includes("\\")) {
      throw new Error(`zip verification failed: non-POSIX separator in ${name}`);
    }

    names.push(name);
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  if (names.join("|") !== expectedNames.join("|")) {
    throw new Error(
      `zip verification failed: unexpected entries\n  got:      ${names.join(", ")}\n  expected: ${expectedNames.join(", ")}`,
    );
  }

  return names;
}

const manifest = JSON.parse(
  readFileSync(path.resolve(projectRoot, "plugin.json"), "utf8"),
);
if (typeof manifest.version !== "string" || manifest.version.length === 0) {
  throw new Error("plugin.json is missing a version");
}

validateManifestConsistency();

const entries = collectEntries();
const archive = buildZip(entries);
verifyZip(
  archive,
  entries.map((entry) => entry.name),
);

mkdirSync(releaseDir, { recursive: true });

const zipName = `context-tally-v${manifest.version}.zip`;
const target = path.join(releaseDir, zipName);
const checksum = createHash("sha256").update(archive).digest("hex");
writeFileSync(target, archive);

// Standard `sha256sum -c` line: hash, two spaces, file name, LF ending (POSIX
// tooling on Windows would otherwise choke on CRLF).
const sumsPath = path.join(releaseDir, "SHA256SUMS.txt");
writeFileSync(sumsPath, `${checksum}  ${zipName}\n`, "utf8");

const shownDir = outDirArg === null ? "release" : releaseDir;
console.log(path.join(shownDir, zipName));
console.log(`  size:   ${archive.length} bytes`);
console.log(`  sha256: ${checksum}`);
console.log(path.join(shownDir, "SHA256SUMS.txt"));
for (const entry of entries) {
  console.log(`  ${entry.name} (${entry.data.length} bytes)`);
}
