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
import type { SummaryRow } from "./summaries.ts";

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
  if (!isSafeConversationId(parentId)) return [];
  const directory = path.join(
    paths.brainDir,
    parentId,
    ".system_generated",
    "subagents",
  );
  try {
    return readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .filter((id) => isSafeConversationId(id))
      .sort();
  } catch {
    return [];
  }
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
  if (activeId === null) return null;

  const roots = summaries.filter((row) => row.parentId === null).length;
  const allChildren = summaries.filter((row) => row.parentId !== null);
  const depth = summaries.reduce(
    (max, row) => Math.max(max, Math.max(0, row.nestingDepth ?? 0)),
    0,
  );

  let directIds: string[];
  let manifestsKnown = 0;
  let manifestsMissing = 0;

  if (summaries.length > 0) {
    const direct = allChildren.filter((row) => row.parentId === activeId);
    directIds = direct.slice(0, MAX_DIRECT_CHILDREN).map((row) => row.id);
    for (const child of allChildren) {
      if (child.parentId === null) continue;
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
