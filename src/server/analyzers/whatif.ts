/**
 * Read-only What-If catalog.
 *
 * Moved verbatim out of `diagnostics.ts` (F-0.5.0.9). The catalog only lists
 * local configuration and estimates; it never promises savings.
 */

import { sanitizeTitle } from "../../shared/redact.ts";
import type { BreakdownSource, WhatIfCatalogPayload } from "../../shared/types.ts";
import { SCHEMA_VERSION } from "../../shared/types.ts";
import type { ConfigScanResult } from "../config_reader.ts";
import { LAZY_TOKENS_PER_TOOL } from "../config_reader.ts";
import { safeFileUri } from "./format.ts";
import { MAX_SKILL_ITEMS } from "./drilldown.ts";
import { compareStrings } from "./shared.ts";

/** Inputs of {@link buildWhatIfCatalog}. */
export type WhatIfCatalogInput = {
  config: ConfigScanResult;
  baselinePromptTokens: number | null;
  effectiveLimitTokens: number | null;
  breakdownSource: BreakdownSource;
  generatedAt?: string;
  /** Conversation the baseline was measured in; echoed back for race detection. */
  conversationId?: string | null;
};

/** Non-negative integer token count; `config` numbers are estimates. */
function nonNegativeTokens(value: number): number {
  return Math.max(0, Math.round(value));
}

/**
 * Read-only inventory the What-If simulator subtracts savings from.
 *
 * Rows are sorted heaviest first so the view can show the biggest levers
 * without further work, and every free-form label is sanitized and capped. The
 * skill list is truncated only after sorting, so the cap keeps the heaviest
 * entries rather than an arbitrary slice of the scan order.
 */
export function buildWhatIfCatalog(
  input: WhatIfCatalogInput,
): WhatIfCatalogPayload {
  const { config } = input;

  const plugins = (config.plugins ?? [])
    .map((plugin) => ({
      name: sanitizeTitle(plugin.name, 80),
      skillNames: plugin.skillNames
        .map((name) => sanitizeTitle(name, 80))
        .filter(Boolean),
      mcpServerNames: plugin.mcpServerNames
        .map((name) => sanitizeTitle(name, 80))
        .filter(Boolean),
      totalTokens: nonNegativeTokens(plugin.skillTokens + plugin.mcpTokens),
      configFileUri: safeFileUri(plugin.configPath),
    }))
    .sort((left, right) => {
      if (right.totalTokens !== left.totalTokens) {
        return right.totalTokens - left.totalTokens;
      }
      return compareStrings(left.name, right.name);
    });

  const mcpServers = config.mcpServers
    .map((server) => ({
      name: sanitizeTitle(server.name, 80),
      pluginName: server.pluginName
        ? sanitizeTitle(server.pluginName, 80) || null
        : null,
      toolCount: nonNegativeTokens(server.toolCount),
      eager: server.eager,
      lazyTokens: nonNegativeTokens(
        server.lazyTokens ??
          (server.eager
            ? server.toolCount * LAZY_TOKENS_PER_TOOL
            : server.tokens),
      ),
      eagerTokens: nonNegativeTokens(
        server.eagerTokens ?? (server.eager ? server.tokens : 0),
      ),
      configFileUri: safeFileUri(server.configPath),
    }))
    .sort((left, right) => {
      const leftWeight = Math.max(left.lazyTokens, left.eagerTokens);
      const rightWeight = Math.max(right.lazyTokens, right.eagerTokens);
      if (rightWeight !== leftWeight) return rightWeight - leftWeight;
      return compareStrings(left.name, right.name);
    });

  const skills = config.skills
    .map((skill) => ({
      name: sanitizeTitle(skill.name, 80),
      source: sanitizeTitle(skill.source, 40),
      tokens: nonNegativeTokens(skill.tokens),
      fileUri: safeFileUri(skill.path),
    }))
    .sort((left, right) => {
      if (right.tokens !== left.tokens) return right.tokens - left.tokens;
      return compareStrings(left.name, right.name);
    })
    .slice(0, MAX_SKILL_ITEMS);

  const metaFiles = config.metaFiles
    .map((file) => ({
      label: sanitizeTitle(file.label, 80),
      scope: file.scope,
      tokens: nonNegativeTokens(file.tokens),
      fileUri: safeFileUri(file.path),
    }))
    .sort((left, right) => {
      if (right.tokens !== left.tokens) return right.tokens - left.tokens;
      return compareStrings(left.label, right.label);
    });

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "what_if",
    breakdownSource: input.breakdownSource,
    baselinePromptTokens: input.baselinePromptTokens,
    effectiveLimitTokens: input.effectiveLimitTokens,
    plugins,
    mcpServers,
    skills,
    metaFiles,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    ...(input.conversationId !== undefined
      ? { conversationId: input.conversationId }
      : {}),
  };
}
