import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { clearDbCache, type SqliteModuleLike } from "../src/server/db_reader.ts";
import { resolveGeminiPaths } from "../src/server/paths.ts";
import {
  buildSubagentTree,
  MAX_DIRECT_CHILDREN,
  subagentManifestPath,
} from "../src/server/subagents.ts";
import type { SummaryRow } from "../src/server/summaries.ts";

const temporaryDirectories: string[] = [];

function makeTempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "context-tally-subagents-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  clearDbCache();
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function varint(value: number | bigint): Buffer {
  let remaining = BigInt(value);
  const bytes: number[] = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function fieldVarint(field: number, value: number | bigint): Buffer {
  return Buffer.concat([varint((BigInt(field) << 3n) | 0n), varint(value)]);
}

function fieldBytes(field: number, value: Buffer): Buffer {
  return Buffer.concat([
    varint((BigInt(field) << 3n) | 2n),
    varint(value.length),
    value,
  ]);
}

/** Generation blob with usage counters (`chat → f4`). */
function genBlob(input: number, cache: number): Buffer {
  const usage = Buffer.concat([
    fieldVarint(2, input),
    fieldVarint(5, cache),
  ]);
  const chat = Buffer.concat([
    fieldBytes(4, usage),
    fieldBytes(19, Buffer.from("gemini-4-neon", "utf8")),
  ]);
  return fieldBytes(1, chat);
}

function makeSqliteStub(blob: Buffer): { sqlite: SqliteModuleLike; opens: string[] } {
  const opens: string[] = [];
  const DatabaseSync = function (this: unknown, file: string) {
    opens.push(file);
    return {
      prepare: (sql: string) => ({
        get: () => (sql.includes("gen_metadata") ? { data: blob } : undefined),
        all: () => [],
      }),
      close: () => {},
    };
  };
  return { sqlite: { DatabaseSync } as unknown as SqliteModuleLike, opens };
}

function summary(overrides: Partial<SummaryRow> & { id: string }): SummaryRow {
  return {
    title: "",
    stepCount: 1,
    lastModifiedMs: null,
    parentId: null,
    nestingDepth: 0,
    killed: false,
    ...overrides,
  };
}

function writeManifest(
  root: ReturnType<typeof resolveGeminiPaths>,
  parentId: string,
  childId: string,
): void {
  const file = subagentManifestPath(root, parentId, childId);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "{}", "utf8");
}

describe("buildSubagentTree", () => {
  it("returns the depth-1 tree with states, manifests and child tokens", async () => {
    const root = resolveGeminiPaths(makeTempDir());
    mkdirSync(root.conversationsDir, { recursive: true });
    for (const id of ["active", "child-1", "child-2"]) {
      writeFileSync(path.join(root.conversationsDir, `${id}.db`), "");
    }
    writeManifest(root, "active", "child-1");

    const stub = makeSqliteStub(genBlob(1000, 500));
    const summaries = [
      summary({ id: "active" }),
      summary({ id: "other-root" }),
      summary({ id: "child-1", parentId: "active", nestingDepth: 1 }),
      summary({ id: "child-2", parentId: "active", nestingDepth: 1, killed: true }),
      summary({ id: "grandchild", parentId: "child-1", nestingDepth: 2 }),
    ];

    const tree = await buildSubagentTree({
      activeId: "active",
      summaries,
      paths: root,
      readChildTokens: true,
      dbOptions: { loadSqlite: async () => stub.sqlite },
    });

    assert.ok(tree);
    assert.equal(tree.roots, 2);
    assert.equal(tree.children, 3);
    // child-1 has a manifest; child-2 and grandchild do not.
    assert.equal(tree.manifestsKnown, 1);
    assert.equal(tree.manifestsMissing, 2);
    assert.equal(tree.depth, 2);
    // Depth > 1 is never resolved.
    assert.deepEqual(tree.nodes.map((node) => node.id), ["child-1", "child-2"]);

    const first = tree.nodes[0];
    assert.equal(first.state, "active");
    assert.equal(first.depth, 1);
    assert.equal(first.manifest, true);
    assert.equal(first.tokens, 1500);
    assert.equal(first.tokensBasis, "child_db");
    assert.equal(first.quotaShare, null);

    const second = tree.nodes[1];
    assert.equal(second.state, "killed");
    assert.equal(second.manifest, false);
    assert.equal(second.tokens, 1500);
    // Only the two direct children were opened; grandchild was not.
    assert.equal(stub.opens.length, 2);
  });

  it("caps the direct children at MAX_DIRECT_CHILDREN", async () => {
    const root = resolveGeminiPaths(makeTempDir());
    mkdirSync(root.conversationsDir, { recursive: true });
    const children = Array.from({ length: 30 }, (_, index) => `child-${index}`);
    for (const id of children) {
      writeFileSync(path.join(root.conversationsDir, `${id}.db`), "");
    }

    const stub = makeSqliteStub(genBlob(10, 5));
    const tree = await buildSubagentTree({
      activeId: "active",
      summaries: [
        summary({ id: "active" }),
        ...children.map((id) => summary({ id, parentId: "active", nestingDepth: 1 })),
      ],
      paths: root,
      readChildTokens: true,
      dbOptions: { loadSqlite: async () => stub.sqlite },
    });

    assert.ok(tree);
    assert.equal(MAX_DIRECT_CHILDREN, 25);
    assert.equal(tree.children, 30);
    assert.equal(tree.nodes.length, 25);
    assert.equal(stub.opens.length, 25);
    assert.equal(tree.manifestsMissing, 30);
  });

  it("falls back to manifest files when summaries are absent", async () => {
    const root = resolveGeminiPaths(makeTempDir());
    writeManifest(root, "active", "child-1");
    writeManifest(root, "active", "child-2");

    const tree = await buildSubagentTree({
      activeId: "active",
      summaries: [],
      paths: root,
      readChildTokens: false,
    });

    assert.ok(tree);
    assert.deepEqual(tree.nodes.map((node) => node.id), ["child-1", "child-2"]);
    assert.equal(tree.nodes[0]?.tokens, null);
    assert.equal(tree.nodes[0]?.tokensBasis, "unavailable");
    assert.equal(tree.nodes[0]?.state, "active");
    assert.equal(tree.roots, 0);
    assert.equal(tree.manifestsKnown, 2);
  });

  it("returns null without an active conversation or any evidence", async () => {
    const root = resolveGeminiPaths(makeTempDir());
    assert.equal(
      await buildSubagentTree({ activeId: null, summaries: [], paths: root }),
      null,
    );
    assert.equal(
      await buildSubagentTree({ activeId: "active", summaries: [], paths: root }),
      null,
    );
  });
});
