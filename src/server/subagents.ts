/**
 * Direct subagent tree of the active conversation (F-0.5.0.6).
 *
 * Children are taken from `conversation_summaries.db` (`parent_conversation_id
 * === activeId`) and capped at {@link MAX_DIRECT_CHILDREN}. Only depth 1 is
 * resolved: recursing would mean reading an unbounded part of the corpus on a
 * poll, which v0.5.0 deliberately does not do.
 *
 * Tokens are read from each direct child's own database (read-only); a missing
 * or unreadable database yields `tokens: null` with `"unavailable"`, never a
 * guessed number. `quotaShare` is always `null` because the host exposes no
 * quota API.
 */

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { SubagentNode, SubagentSummary } from "../shared/types.ts";
import {
  readConversationDbDetailed,
  type DbReaderOptions,
} from "./db_reader.ts";
import { conversationDbPath, isSafeConversationId, type GeminiPaths } from "./paths.ts";
import type { SummaryRow, SummariesStatus } from "./summaries.ts";

/** Hard cap on resolved direct children (never the corpus). */
export const MAX_DIRECT_CHILDREN = 25;

/** `<brain>/<parent>/.system_generated/subagents/<child>.json`. */
export function subagentManifestPath(
  paths: GeminiPaths,
  parentId: string,
  childId: string,
): string {
  return path.join(
    paths.brainDir,
    parentId,
    ".system_generated",
    "subagents",
    `${childId}.json`,
  );
}

/** Child ids discovered from manifest files, used when summaries are absent. */
function manifestChildren(paths: GeminiPaths, parentId: string): string[] {
  return scanManifestChildren(paths, parentId).ids;
}

/** Manifest stems plus how many were rejected by {@link isSafeConversationId}. */
function scanManifestChildren(
  paths: GeminiPaths,
  parentId: string,
): { ids: string[]; unsafe: number } {
  if (!isSafeConversationId(parentId)) return { ids: [], unsafe: 0 };
  const directory = path.join(
    paths.brainDir,
    parentId,
    ".system_generated",
    "subagents",
  );
  try {
    const ids: string[] = [];
    let unsafe = 0;
    for (const name of readdirSync(directory)) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      if (!isSafeConversationId(id)) {
        unsafe += 1;
        continue;
      }
      ids.push(id);
    }
    return { ids: ids.sort(), unsafe };
  } catch {
    return { ids: [], unsafe: 0 };
  }
}

/** Child source chosen for one root. */
type ChildSource = "summaries" | "manifests";

/**
 * Decides whether children come from summaries or manifest files.
 *
 * A successfully read summaries database is authoritative even when it has no
 * rows: an existing but empty (or table-less) database means "no children",
 * not "no data source". Only an absent database or Node 20 without
 * `node:sqlite` falls back to manifests. A read failure is treated as an
 * authoritative empty result, matching the plan's "битый → пусто".
 */
function childSource(
  status: SummariesStatus | undefined,
  rowCount: number,
): ChildSource {
  if (status === undefined) return rowCount > 0 ? "summaries" : "manifests";
  return status === "absent" || status === "sqlite_unavailable"
    ? "manifests"
    : "summaries";
}

/** Direct children of one root, with provenance and the pre-cap total. */
export type DirectChildren = {
  /** Safe, de-duplicated child ids (self-parent excluded), capped at 25. */
  ids: string[];
  /** Valid direct children **before** the cap. */
  childrenTotal: number;
  groupSource: "summaries" | "manifests" | "none";
  /** `killed` flag by child id (all children known to the source). */
  killed: Map<string, boolean>;
  /** Entries dropped because the id was not path-safe. */
  skippedUnsafe: number;
};

/**
 * Resolves the direct children of `activeId` without building the whole tree.
 *
 * A successful summaries read wins even when it returned no rows (Node
 * ≥ 22.13.0). Only a missing database or an unavailable `node:sqlite` falls
 * back to manifest files under `<brain>/<activeId>/.system_generated/subagents/`.
 * Ids are filtered with {@link isSafeConversationId}, de-duplicated, never
 * include the root itself (self-parent) and are capped at
 * {@link MAX_DIRECT_CHILDREN}. `childrenTotal` reports the pre-cap count so the
 * UI can say "25 of 30".
 */
export function resolveDirectChildren(input: {
  activeId: string | null;
  summaries: readonly SummaryRow[];
  /** Status of the summaries read; distinguishes an empty DB from a missing one. */
  summariesStatus?: SummariesStatus;
  paths: GeminiPaths;
}): DirectChildren {
  const { activeId, summaries, paths } = input;
  if (activeId === null) {
    return {
      ids: [],
      childrenTotal: 0,
      groupSource: "none",
      killed: new Map<string, boolean>(),
      skippedUnsafe: 0,
    };
  }

  const killed = new Map<string, boolean>();
  const seen = new Set<string>();
  const direct: string[] = [];
  let skippedUnsafe = 0;
  const source = childSource(input.summariesStatus, summaries.length);

  if (source === "summaries") {
    for (const row of summaries) {
      if (row.parentId !== activeId) continue;
      if (row.id === activeId) continue; // Self-parent is never a child.
      if (!isSafeConversationId(row.id)) {
        skippedUnsafe += 1;
        continue;
      }
      // A duplicate row never inflates the count or the member list.
      if (seen.has(row.id)) {
        killed.set(row.id, (killed.get(row.id) ?? false) || row.killed);
        continue;
      }
      seen.add(row.id);
      direct.push(row.id);
      killed.set(row.id, row.killed);
    }
  } else {
    const manifests = scanManifestChildren(paths, activeId);
    skippedUnsafe = manifests.unsafe;
    for (const id of manifests.ids) {
      if (id === activeId) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      direct.push(id);
      killed.set(id, false);
    }
  }

  const childrenTotal = direct.length;
  const ids = direct.slice(0, MAX_DIRECT_CHILDREN);
  return {
    ids,
    childrenTotal,
    groupSource: ids.length === 0 ? "none" : source,
    killed,
    skippedUnsafe,
  };
}

/** Prompt tokens of one child database: usage counters, else group sum. */
function snapshotTokens(snapshot: {
  usage: { inputTokens: number | null; cacheReadTokens: number | null } | null;
  groups: ReadonlyArray<{ tokens: number }>;
} | null): number | null {
  if (snapshot === null) return null;
  if (snapshot.usage !== null) {
    const total =
      (snapshot.usage.inputTokens ?? 0) + (snapshot.usage.cacheReadTokens ?? 0);
    if (total > 0) return total;
  }
  const groupTotal = snapshot.groups.reduce((acc, group) => acc + group.tokens, 0);
  return groupTotal > 0 ? groupTotal : null;
}

export type SubagentTreeInput = {
  activeId: string | null;
  summaries: readonly SummaryRow[];
  /** Status of the summaries read; distinguishes an empty DB from a missing one. */
  summariesStatus?: SummariesStatus;
  paths: GeminiPaths;
  /** Read each direct child's database for its token count. */
  readChildTokens?: boolean;
  dbOptions?: DbReaderOptions;
};

/**
 * Builds the depth-1 tree. Returns `null` when there is nothing to describe
 * (no active conversation, no summaries and no manifests).
 */
export async function buildSubagentTree(
  input: SubagentTreeInput,
): Promise<SubagentSummary | null> {
  const { activeId, summaries, paths } = input;
  // The active id becomes a path segment below; an unsafe one would read
  // outside `<brain>` instead of simply yielding no tree.
  if (activeId === null || !isSafeConversationId(activeId)) return null;

  const roots = summaries.filter((row) => row.parentId === null).length;
  const allChildren = summaries.filter((row) => row.parentId !== null);
  const depth = summaries.reduce(
    (max, row) => Math.max(max, Math.max(0, row.nestingDepth ?? 0)),
    0,
  );

  let directIds: string[];
  let manifestsKnown = 0;
  let manifestsMissing = 0;
  const source = childSource(input.summariesStatus, summaries.length);

  if (source === "summaries") {
    const direct = allChildren.filter((row) => row.parentId === activeId);
    // A summary row is data from disk, not a trusted path component: dropping
    // an unsafe id here keeps it out of the manifest and child-db paths.
    directIds = direct
      .filter((row) => isSafeConversationId(row.id))
      .slice(0, MAX_DIRECT_CHILDREN)
      .map((row) => row.id);
    for (const child of allChildren) {
      if (child.parentId === null) continue;
      if (!isSafeConversationId(child.parentId) || !isSafeConversationId(child.id)) continue;
      if (existsSync(subagentManifestPath(paths, child.parentId, child.id))) {
        manifestsKnown += 1;
      } else {
        manifestsMissing += 1;
      }
    }
  } else {
    // Node 20 / missing summaries: the manifest directory is the only evidence.
    directIds = manifestChildren(paths, activeId).slice(0, MAX_DIRECT_CHILDREN);
    manifestsKnown = directIds.length;
  }

  if (summaries.length === 0 && directIds.length === 0) return null;

  const stateById = new Map(
    allChildren.map((row) => [row.id, row.killed ? "killed" : "active"] as const),
  );

  const nodes: SubagentNode[] = [];
  for (const id of directIds) {
    const manifest = existsSync(subagentManifestPath(paths, activeId, id));
    let tokens: number | null = null;
    let tokensBasis: SubagentNode["tokensBasis"] = "unavailable";

    if (input.readChildTokens === true) {
      const result = await readConversationDbDetailed(
        conversationDbPath(paths, id),
        input.dbOptions ?? {},
      );
      tokens = snapshotTokens(result.snapshot);
      if (tokens !== null) tokensBasis = "child_db";
    }

    nodes.push({
      id,
      state: stateById.get(id) ?? "active",
      depth: 1,
      manifest,
      tokens,
      tokensBasis,
      quotaShare: null,
    });
  }

  return {
    roots,
    children: allChildren.length,
    manifestsKnown,
    manifestsMissing,
    depth,
    nodes,
  };
}
