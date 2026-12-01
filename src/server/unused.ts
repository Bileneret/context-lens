/**
 * Unused declared surfaces (F-0.6.0.4): declared vs observed.
 *
 * The join is by tool name only: S1 (paths inside `tool_calls.args`) is not
 * verified, so nothing here claims a call's arguments were parsed. Skills are
 * `unknown` by construction — the log never says which `SKILL.md` a read hit.
 *
 * The `declared_not_observed` verdict is gated on coverage (≥0.6 of calls
 * matched) **and** volume (≥30 calls), so a short or poorly matched window
 * cannot accuse a tool of being unused.
 */

import type { UnusedItem, UnusedPayload } from "../shared/types.ts";
import { SCHEMA_VERSION } from "../shared/types.ts";
import { sanitizeTitle } from "../shared/redact.ts";
import { compareStrings } from "./analyzers/shared.ts";
import type { ConfigScanResult } from "./config_reader.ts";
import type { TranscriptAnalysis } from "./transcript.ts";

/** Minimum calls before `declared_not_observed` may be claimed. */
export const UNUSED_MIN_CALLS = 30;
/** Minimum fraction of calls matched by name before the verdict is allowed. */
export const UNUSED_MIN_COVERAGE = 0.6;
/** Hard cap on rows so one huge config cannot blow the payload. */
export const UNUSED_MAX_ITEMS = 200;

/** Inputs of {@link buildUnused}. */
export type UnusedInput = {
  analysis: TranscriptAnalysis;
  config: ConfigScanResult;
  conversationId?: string | null;
  generatedAt?: string;
};

/** Lower-case identity used for every name comparison. */
export function normalizeToolName(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * `mcp__server__tool` and `server:tool` both resolve to `tool`.
 *
 * Namespaced names are the host's habit, not a different tool; matching the
 * last segment keeps the join from missing every namespaced call.
 */
function nameVariants(name: string): string[] {
  const normalized = normalizeToolName(name);
  const variants = new Set<string>([normalized]);
  const doubleUnderscore = normalized.lastIndexOf("__");
  if (doubleUnderscore >= 0 && doubleUnderscore + 2 < normalized.length) {
    variants.add(normalized.slice(doubleUnderscore + 2));
  }
  const colon = normalized.lastIndexOf(":");
  if (colon >= 0 && colon + 1 < normalized.length) {
    variants.add(normalized.slice(colon + 1));
  }
  return [...variants];
}

type Observed = {
  calls: number;
  byName: Map<string, number>;
};

function observedCalls(observed: Observed, rawName: string): number {
  for (const variant of nameVariants(rawName)) {
    const count = observed.byName.get(variant);
    if (count !== undefined) return count;
  }
  return 0;
}

function sumCalls(observed: Observed, predicate: (variant: string) => boolean): number {
  let total = 0;
  for (const [name, count] of observed.byName) {
    if (predicate(name)) total += count;
  }
  return total;
}

/** Status of one declared row. */
function statusOf(
  observed: number | null,
  coverage: number,
  totalCalls: number,
): UnusedItem["status"] {
  if (observed === null) return "unknown";
  if (observed > 0) return "observed";
  if (coverage >= UNUSED_MIN_COVERAGE && totalCalls >= UNUSED_MIN_CALLS) {
    return "declared_not_observed";
  }
  return "unknown";
}

const STATUS_ORDER: Record<UnusedItem["status"], number> = {
  declared_not_observed: 0,
  observed: 1,
  unknown: 2,
};

/**
 * Builds the declared-vs-observed rows.
 *
 * Every declared MCP tool, server and skill becomes one row; the coverage gate
 * decides whether a zero-observed row may be called unused.
 */
export function buildUnused(input: UnusedInput): UnusedPayload {
  const usage = input.analysis.toolUsage ?? [];
  const observed: Observed = { calls: 0, byName: new Map() };
  for (const entry of usage) {
    observed.calls += entry.calls;
    for (const variant of nameVariants(entry.name)) {
      observed.byName.set(variant, (observed.byName.get(variant) ?? 0) + entry.calls);
    }
  }

  const declaredTools = new Set<string>();
  for (const server of input.config.mcpServers) {
    for (const tool of server.toolNames ?? []) {
      declaredTools.add(normalizeToolName(tool));
    }
    declaredTools.add(normalizeToolName(server.name));
  }

  let mappedCalls = 0;
  for (const [name, count] of observed.byName) {
    if (declaredTools.has(name)) mappedCalls += count;
  }
  const totalCalls = observed.calls;
  const coverage = totalCalls > 0 ? mappedCalls / totalCalls : 0;

  const items: UnusedItem[] = [];
  const seenTools = new Set<string>();

  for (const server of input.config.mcpServers) {
    const serverName = sanitizeTitle(server.name, 80);
    if (serverName.length === 0) continue;

    const tools = server.toolNames ?? [];
    const perToolCost =
      tools.length > 0 ? Math.max(0, Math.round(server.tokens / tools.length)) : null;

    for (const tool of tools) {
      const name = sanitizeTitle(tool, 80);
      const key = normalizeToolName(name);
      if (name.length === 0 || seenTools.has(key)) continue;
      seenTools.add(key);
      const observedForTool = observedCalls(observed, name);
      items.push({
        name,
        type: "tool",
        declared: true,
        observedCalls: observedForTool,
        costTokens: perToolCost,
        confidence: "heuristic",
        status: statusOf(observedForTool, coverage, totalCalls),
      });
    }

    // A server is "used" when any of its declared tools ran (or the host
    // called the server by name). Without a tool list the row stays unknown.
    const observedForServer =
      tools.length === 0
        ? null
        : tools.reduce((sum, tool) => sum + observedCalls(observed, tool), 0) +
          sumCalls(observed, (name) => name === normalizeToolName(serverName));
    items.push({
      name: serverName,
      type: "server",
      declared: true,
      observedCalls: observedForServer,
      costTokens: server.tokens,
      confidence: observedForServer === null ? "unknown" : "heuristic",
      status: statusOf(observedForServer, coverage, totalCalls),
    });
  }

  for (const skill of input.config.skills) {
    const name = sanitizeTitle(skill.name, 80);
    if (name.length === 0) continue;
    items.push({
      name,
      type: "skill",
      declared: true,
      // S1: the log never says which SKILL.md a read hit.
      observedCalls: null,
      costTokens: skill.tokens,
      confidence: "unknown",
      status: "unknown",
    });
  }

  const sorted = items
    .sort((left, right) => {
      const byStatus = STATUS_ORDER[left.status] - STATUS_ORDER[right.status];
      if (byStatus !== 0) return byStatus;
      const leftCost = left.costTokens ?? 0;
      const rightCost = right.costTokens ?? 0;
      if (rightCost !== leftCost) return rightCost - leftCost;
      return compareStrings(left.name, right.name);
    })
    .slice(0, UNUSED_MAX_ITEMS);

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "unused",
    items: sorted,
    coverage: { mappedCalls, totalCalls },
    thresholds: { minCalls: UNUSED_MIN_CALLS, minCoverage: UNUSED_MIN_COVERAGE },
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    ...(input.conversationId !== undefined
      ? { conversationId: input.conversationId }
      : {}),
  };
}
