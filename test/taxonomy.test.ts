/**
 * Unit tests for the v0.6.0 taxonomy (`src/server/taxonomy.ts`).
 *
 * Pins the three invariants: eight own row ids (never a sixth `CategoryId`),
 * `unattributed` outside the rows but inside the sum, and fail-closed on an
 * unknown group type.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DbTokenGroup } from "../src/server/db_reader.ts";
import {
  TAXONOMY_ROW_IDS,
  TAXONOMY_SUM_TOLERANCE,
  buildTaxonomy,
  mapExactGroups,
} from "../src/server/taxonomy.ts";

function group(type: number, tokens: number, children: DbTokenGroup["children"] = []): DbTokenGroup {
  return { type, tokens, children };
}

const EIGHT_GROUPS: DbTokenGroup[] = [
  group(1, 1_000, [
    { name: "skills", tokens: 100 },
    { name: "subagents", tokens: 50 },
    { name: "flows", tokens: 25 },
  ]),
  group(2, 200),
  group(3, 300),
  group(4, 400),
  group(5, 500),
  group(6, 600),
  group(7, 700),
  group(9, 900),
];

describe("mapExactGroups", () => {
  it("maps every known type to its own row", () => {
    const mapping = mapExactGroups(EIGHT_GROUPS);
    assert.deepEqual(mapping.rows, {
      system_prompt: 1_000,
      system_tools: 200,
      rules: 300,
      mcp_tools: 400,
      skills: 500,
      subagents: 600,
      chat_messages: 700,
      plugins: 900,
    });
    assert.equal(mapping.typedGroups, 8);
    assert.equal(mapping.totalGroups, 8);
    assert.equal(mapping.mappedTokens, 4_600);
    assert.deepEqual(mapping.children, { skills: 100, subagents: 50, flows: 25 });
  });

  it("keeps type 0 in its own bucket and unknown types separate", () => {
    const mapping = mapExactGroups([
      group(0, 40),
      group(7, 100),
      group(8, 10),
    ]);
    assert.deepEqual(mapping.unattributed, { tokens: 40, groups: 1 });
    assert.deepEqual(mapping.unknown, { tokens: 10, groups: 1 });
    assert.equal(mapping.rows.chat_messages, 100);
    assert.equal(mapping.typedGroups, 1);
  });
});

describe("buildTaxonomy", () => {
  it("emits exactly eight rows in the fixed order", () => {
    const payload = buildTaxonomy({
      groups: EIGHT_GROUPS,
      totalPromptTokens: 4_600,
      generatedAt: "2026-12-01T00:00:00.000Z",
    });
    assert.equal(payload.state, "ok");
    assert.deepEqual(
      payload.rows.map((row) => row.id),
      [...TAXONOMY_ROW_IDS],
    );
    assert.equal(payload.rows.length, 8);
    assert.ok(payload.rows.every((row) => row.status === "ok"));
    assert.equal(payload.sumCheck.ok, true);
    assert.equal(payload.coverage.mappedGroups, 8);
  });

  it("counts untyped groups in the sum and warns without failing closed", () => {
    const payload = buildTaxonomy({
      groups: [group(0, 40), group(7, 100)],
      totalPromptTokens: 140,
    });
    assert.equal(payload.state, "ok");
    assert.deepEqual(payload.unattributed, { tokens: 40, groups: 1 });
    assert.equal(payload.warningCode, "db_groups_untyped");
    assert.equal(payload.sumCheck.partsSum, 140);
    assert.equal(payload.sumCheck.ok, true);
  });

  it("fails closed on an unknown type (8, 10 or a future id)", () => {
    for (const type of [8, 10, 42]) {
      const payload = buildTaxonomy({
        groups: [group(7, 100), group(type, 5)],
        totalPromptTokens: 105,
      });
      assert.equal(payload.state, "unavailable");
      assert.ok(payload.rows.every((row) => row.tokens === null));
      assert.ok(payload.rows.every((row) => row.status === "unavailable"));
      assert.equal(payload.warningCode, "db_groups_unmapped");
    }
  });

  it("marks a sum mismatch outside the 1% tolerance", () => {
    const ok = buildTaxonomy({ groups: [group(7, 100)], totalPromptTokens: 101 });
    assert.equal(ok.sumCheck.ok, true);
    assert.equal(TAXONOMY_SUM_TOLERANCE, 0.01);

    const mismatch = buildTaxonomy({ groups: [group(7, 100)], totalPromptTokens: 200 });
    assert.equal(mismatch.sumCheck.ok, false);
    assert.equal(mismatch.sumCheck.partsSum, 100);
  });

  it("is unavailable without a database", () => {
    const payload = buildTaxonomy({ groups: null, totalPromptTokens: null });
    assert.equal(payload.state, "unavailable");
    assert.equal(payload.rows.length, 8);
    assert.ok(payload.rows.every((row) => row.tokens === null));
    assert.equal(payload.sumCheck.ok, false);
  });
});
