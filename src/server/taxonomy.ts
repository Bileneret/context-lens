/**
 * Group taxonomy (F-0.6.0.4): the eight token-group types the host writes.
 *
 * This is a **separate representation** from the five `CATEGORY_IDS` slices:
 * its rows have their own ids (`system_prompt`, `system_tools`, …), so the
 * canonical breakdown tuple, its ordering and its rounding never change.
 *
 * Fail-closed rule: a non-zero group type outside 1–7/9 (types 8 and 10 are
 * gone from the corpus but a future host may add more) makes the whole
 * taxonomy `unavailable` — no row is emitted with a guessed bucket.
 *
 * `type 0` groups are *untyped*: their tokens are reported in `unattributed`
 * and counted in the sum check, never folded into a row.
 */

import type { DbTokenGroup } from "./db_reader.ts";
import type { TaxonomyPayload, TaxonomyRowId } from "../shared/types.ts";
import { SCHEMA_VERSION } from "../shared/types.ts";

/** Row ids in render order (eight group types, never a `CategoryId`). */
export const TAXONOMY_ROW_IDS = [
  "system_prompt",
  "system_tools",
  "rules",
  "mcp_tools",
  "skills",
  "subagents",
  "chat_messages",
  "plugins",
] as const satisfies readonly TaxonomyRowId[];

/** Group type behind each row id. */
export const TAXONOMY_GROUP_TYPES: Readonly<Record<TaxonomyRowId, number>> =
  Object.freeze({
    system_prompt: 1,
    system_tools: 2,
    rules: 3,
    mcp_tools: 4,
    skills: 5,
    subagents: 6,
    chat_messages: 7,
    plugins: 9,
  });

/** Child buckets inside the system-prompt group (used by the 5-slice view). */
export type SystemPromptChildren = {
  skills: number;
  subagents: number;
  flows: number;
};

/** Result of {@link mapExactGroups}. */
export type ExactGroupMapping = {
  /** Group-level tokens per taxonomy row. */
  rows: Record<TaxonomyRowId, number>;
  /** Type-1 children that the 5-slice breakdown splits out. */
  children: SystemPromptChildren;
  /** `type = 0` groups. */
  unattributed: { tokens: number; groups: number };
  /** Unknown non-zero types (fail-closed signal). */
  unknown: { tokens: number; groups: number };
  /** Groups with a known, non-zero type. */
  typedGroups: number;
  totalGroups: number;
  /** Tokens in every row (excludes `unattributed` and `unknown`). */
  mappedTokens: number;
};

function emptyRows(): Record<TaxonomyRowId, number> {
  return {
    system_prompt: 0,
    system_tools: 0,
    rules: 0,
    mcp_tools: 0,
    skills: 0,
    subagents: 0,
    chat_messages: 0,
    plugins: 0,
  };
}

const TYPE_TO_ROW: ReadonlyMap<number, TaxonomyRowId> = new Map(
  TAXONOMY_ROW_IDS.map((id) => [TAXONOMY_GROUP_TYPES[id], id]),
);

/**
 * Maps decoded groups to the eight rows plus the two side buckets.
 *
 * One traversal feeds both the taxonomy payload and the five-category
 * breakdown, so the two views can never drift apart.
 */
export function mapExactGroups(groups: readonly DbTokenGroup[]): ExactGroupMapping {
  const rows = emptyRows();
  const children: SystemPromptChildren = { skills: 0, subagents: 0, flows: 0 };
  let unattributedTokens = 0;
  let unattributedGroups = 0;
  let unknownTokens = 0;
  let unknownGroups = 0;
  let typedGroups = 0;

  for (const group of groups) {
    const rowId = TYPE_TO_ROW.get(group.type);
    if (rowId === undefined) {
      if (group.type === 0) {
        if (group.tokens > 0) {
          unattributedTokens += group.tokens;
          unattributedGroups += 1;
        }
      } else if (group.tokens > 0) {
        unknownTokens += group.tokens;
        unknownGroups += 1;
      }
      continue;
    }

    typedGroups += 1;
    rows[rowId] += group.tokens;

    if (rowId === "system_prompt") {
      for (const child of group.children) {
        const name = child.name.toLowerCase();
        if (name === "skills") children.skills += child.tokens;
        else if (name === "subagents") children.subagents += child.tokens;
        else if (name === "flows" || name === "workflows") children.flows += child.tokens;
      }
    }
  }

  const mappedTokens = TAXONOMY_ROW_IDS.reduce((sum, id) => sum + rows[id], 0);

  return {
    rows,
    children,
    unattributed: { tokens: unattributedTokens, groups: unattributedGroups },
    unknown: { tokens: unknownTokens, groups: unknownGroups },
    typedGroups,
    totalGroups: groups.length,
    mappedTokens,
  };
}

/** Inputs of {@link buildTaxonomy}. */
export type TaxonomyInput = {
  /** Newest generation snapshot, or `null` without a database. */
  groups: readonly DbTokenGroup[] | null;
  /** Prompt total used by the sum check, or `null`. */
  totalPromptTokens: number | null;
  generatedAt?: string;
};

/** Relative tolerance of the sum check (1%). */
export const TAXONOMY_SUM_TOLERANCE = 0.01;

/**
 * Builds the taxonomy payload.
 *
 * Without a database or with an unknown group type the payload is
 * `unavailable`: every row is `null`, so the view cannot render a fabricated
 * 100%.
 */
export function buildTaxonomy(input: TaxonomyInput): TaxonomyPayload {
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const groups = input.groups;

  if (groups === null) {
    return {
      schemaVersion: SCHEMA_VERSION,
      kind: "taxonomy",
      state: "unavailable",
      rows: TAXONOMY_ROW_IDS.map((id) => ({
        id,
        tokens: null,
        share: null,
        status: "unavailable" as const,
        source: "db_groups" as const,
      })),
      unattributed: { tokens: 0, groups: 0 },
      sumCheck: { partsSum: 0, totalPromptTokens: input.totalPromptTokens, ok: false },
      coverage: { mappedGroups: 0, totalGroups: 0 },
      generatedAt,
    };
  }

  const mapping = mapExactGroups(groups);
  const failClosed = mapping.unknown.tokens > 0;
  const total = input.totalPromptTokens;

  const rows = TAXONOMY_ROW_IDS.map((id) => {
    const tokens = failClosed ? null : mapping.rows[id];
    return {
      id,
      tokens,
      share:
        tokens === null || total === null || total <= 0 ? null : tokens / total,
      status: failClosed ? ("unavailable" as const) : ("ok" as const),
      source: "db_groups" as const,
    };
  });

  const partsSum = mapping.mappedTokens + mapping.unattributed.tokens;
  const ok =
    total !== null &&
    total > 0 &&
    Math.abs(partsSum - total) / total <= TAXONOMY_SUM_TOLERANCE;

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "taxonomy",
    state: failClosed ? "unavailable" : "ok",
    rows,
    unattributed: { ...mapping.unattributed },
    ...(failClosed
      ? { warningCode: "db_groups_unmapped" as const }
      : mapping.unattributed.tokens > 0
        ? { warningCode: "db_groups_untyped" as const }
        : {}),
    sumCheck: { partsSum, totalPromptTokens: total, ok },
    coverage: {
      mappedGroups: mapping.typedGroups,
      totalGroups: mapping.totalGroups,
    },
    generatedAt,
  };
}
