/**
 * Category drill-down rows for one of the five categories.
 *
 * Moved verbatim out of `diagnostics.ts` (F-0.5.0.9). Every label is sanitized
 * and capped; only numbers, kinds and safe file URIs leave this module.
 */

import { sanitizeTitle } from "../../shared/redact.ts";
import type {
  BreakdownSource,
  CategoryDrilldownPayload,
  CategoryId,
  DrilldownItem,
} from "../../shared/types.ts";
import { SCHEMA_VERSION } from "../../shared/types.ts";
import type { ConfigScanResult } from "../config_reader.ts";
import type { DbConversationSnapshot } from "../db_reader.ts";
import { TOKEN_GROUP } from "../db_reader.ts";
import { estimateTokensFromChars } from "../tokens.ts";
import type { TranscriptAnalysis } from "../transcript.ts";
import { byTokensDescThenLabel, safeFileUri } from "./format.ts";
import { compareStrings } from "./shared.ts";

/** Upper bound for the skill rows of one drill-down. */
export const MAX_SKILL_ITEMS = 100;

/** Labels are free-form once they come from config, so they are capped. */
const LABEL_MAX_CODE_POINTS = 80;

/* -------------------------------------------------------------------------- */
/* Drill-down: messages                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Active-window message rows, in tokens estimated from characters.
 *
 * `SKILL.md` reads are subtracted from the tool-result total because they are
 * billed as the skill index (`skills` category) — counting them twice would
 * make the two categories disagree in a way the user cannot explain.
 */
function buildMessagesItems(analysis: TranscriptAnalysis): DrilldownItem[] {
  const items: DrilldownItem[] = [];

  const pushChars = (label: string, chars: number): void => {
    const tokens = estimateTokensFromChars(chars);
    if (tokens <= 0) return;
    items.push({
      label: sanitizeTitle(label, LABEL_MAX_CODE_POINTS),
      tokens,
      estimated: true,
      group: "steps",
    });
  };

  pushChars("User messages", analysis.userTextChars);
  pushChars("Assistant replies", analysis.assistantTextChars);
  pushChars("Thinking", analysis.thinkingChars);
  pushChars("Tool calls", analysis.toolCallChars);
  pushChars(
    "Tool results",
    Math.max(0, analysis.toolResultChars - analysis.skillReadChars),
  );
  pushChars("Checkpoint summary", analysis.checkpointContentChars);

  // Media is priced in tokens, not characters: images carry no text at all yet
  // can dominate a single message.
  if (analysis.mediaTokens > 0 || analysis.mediaCount > 0) {
    const count = analysis.mediaCount;
    items.push({
      label: sanitizeTitle("Media attachments", LABEL_MAX_CODE_POINTS),
      tokens: Math.max(0, Math.round(analysis.mediaTokens)),
      estimated: true,
      meta: `${count} ${count === 1 ? "item" : "items"}`,
      group: "steps",
    });
  }

  return items.sort(byTokensDescThenLabel);
}

/* -------------------------------------------------------------------------- */
/* Drill-down: MCP tools                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Active MCP servers, heaviest first.
 *
 * A `Lazy` server only bills its tool names (~9 tokens each), an `Eager` one
 * bills the full schemas, and the tag makes that difference visible next to
 * the number instead of hiding it behind one total.
 */
function buildMcpItems(config: ConfigScanResult): DrilldownItem[] {
  const servers = [...config.mcpServers].sort((left, right) => {
    if (right.tokens !== left.tokens) return right.tokens - left.tokens;
    return compareStrings(left.name, right.name);
  });

  return servers.map((server) => {
    const toolCount = server.toolCount;
    return {
      label: sanitizeTitle(server.name, LABEL_MAX_CODE_POINTS),
      tokens: Math.max(0, Math.round(server.tokens)),
      estimated: true,
      meta: `${server.eager ? "Eager" : "Lazy"} · ${toolCount} ${
        toolCount === 1 ? "tool" : "tools"
      }`,
      fileUri: safeFileUri(server.configPath),
      group: "servers",
    };
  });
}

/* -------------------------------------------------------------------------- */
/* Drill-down: database aggregates                                            */
/* -------------------------------------------------------------------------- */

/** Sum of every top-level group of one type. */
function groupTokens(db: DbConversationSnapshot, type: number): number {
  let total = 0;
  for (const group of db.groups) {
    if (group.type === type) total += group.tokens;
  }
  return total;
}

/** Sum of the named children across every `SYSTEM_PROMPT` group. */
function systemPromptChildTokens(
  db: DbConversationSnapshot,
  names: readonly string[],
): number {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  let total = 0;
  for (const group of db.groups) {
    if (group.type !== TOKEN_GROUP.SYSTEM_PROMPT) continue;
    for (const child of group.children) {
      if (wanted.has(child.name.toLowerCase())) total += child.tokens;
    }
  }
  return total;
}

function dbItem(label: string, tokens: number): DrilldownItem {
  return {
    label: sanitizeTitle(label, LABEL_MAX_CODE_POINTS),
    tokens: Math.max(0, Math.round(tokens)),
    estimated: false,
    group: "db",
  };
}

/* -------------------------------------------------------------------------- */
/* Drill-down: skills                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Skill index rows.
 *
 * In `exact_db` mode the database's own numbers come first (they are the ones
 * the context window really bills), then the runtime `SKILL.md` reads of the
 * active window, then the per-skill local estimates with their source tag.
 */
function buildSkillsItems(
  analysis: TranscriptAnalysis,
  config: ConfigScanResult,
  db: DbConversationSnapshot | null,
): DrilldownItem[] {
  const items: DrilldownItem[] = [];

  if (db !== null) {
    const groupTotal = groupTokens(db, TOKEN_GROUP.SKILLS);
    if (groupTotal > 0) items.push(dbItem("Skills (database)", groupTotal));

    const childTotal = systemPromptChildTokens(db, ["skills"]);
    if (childTotal > 0) {
      items.push(dbItem("System prompt: skills", childTotal));
    }
  }

  if (analysis.skillReadChars > 0) {
    items.push({
      label: sanitizeTitle("Loaded SKILL.md reads", LABEL_MAX_CODE_POINTS),
      tokens: estimateTokensFromChars(analysis.skillReadChars),
      estimated: true,
      group: "steps",
    });
  }

  const skills = [...config.skills]
    .sort((left, right) => {
      if (right.tokens !== left.tokens) return right.tokens - left.tokens;
      return compareStrings(left.name, right.name);
    })
    .slice(0, MAX_SKILL_ITEMS);

  for (const skill of skills) {
    items.push({
      label: sanitizeTitle(skill.name, LABEL_MAX_CODE_POINTS),
      tokens: Math.max(0, Math.round(skill.tokens)),
      estimated: true,
      meta: sanitizeTitle(skill.source, 40) || undefined,
      fileUri: safeFileUri(skill.path),
      group: "skills",
    });
  }

  return items;
}

/* -------------------------------------------------------------------------- */
/* Drill-down: meta context                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Rules, subagents, workflows, plugins and flows, then the local files that
 * contribute to them.
 *
 * The database rows are `exact`; the file rows are estimates of the same
 * content measured from disk, which is precisely the situation the mismatch
 * note exists for.
 */
function buildMetaItems(
  analysis: TranscriptAnalysis,
  config: ConfigScanResult,
  db: DbConversationSnapshot | null,
): DrilldownItem[] {
  const items: DrilldownItem[] = [];

  if (db !== null) {
    const subgroups: DrilldownItem[] = [
      dbItem("Rules", groupTokens(db, TOKEN_GROUP.RULES)),
      dbItem(
        "Subagents",
        groupTokens(db, TOKEN_GROUP.SUBAGENTS) +
          systemPromptChildTokens(db, ["subagents"]),
      ),
      dbItem(
        "Workflows",
        groupTokens(db, TOKEN_GROUP.WORKFLOWS) +
          systemPromptChildTokens(db, ["workflows"]),
      ),
      dbItem("Plugins", groupTokens(db, TOKEN_GROUP.PLUGINS)),
      dbItem(
        "Flows",
        groupTokens(db, TOKEN_GROUP.FLOWS) + systemPromptChildTokens(db, ["flows"]),
      ),
    ].filter((item) => item.tokens > 0);

    items.push(...subgroups.sort(byTokensDescThenLabel));
  }

  const files = [...config.metaFiles].sort((left, right) => {
    if (right.tokens !== left.tokens) return right.tokens - left.tokens;
    return compareStrings(left.label, right.label);
  });

  for (const file of files) {
    items.push({
      label: sanitizeTitle(file.label, LABEL_MAX_CODE_POINTS),
      tokens: Math.max(0, Math.round(file.tokens)),
      estimated: true,
      meta: file.scope,
      fileUri: safeFileUri(file.path),
      group: "files",
    });
  }

  if (analysis.systemMessageChars > 0) {
    items.push({
      label: sanitizeTitle("System messages", LABEL_MAX_CODE_POINTS),
      tokens: estimateTokensFromChars(analysis.systemMessageChars),
      estimated: true,
      group: "steps",
    });
  }

  return items;
}

/* -------------------------------------------------------------------------- */
/* Drill-down: system base                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Honest split of the system base.
 *
 * `exact_db`: `SYSTEM_PROMPT` minus the children already attributed to other
 * categories (skills, subagents, flows, workflows) is the prompt core, and
 * `SYSTEM_TOOLS` is the built-in tool surface. Any other child is reported on
 * its own row and subtracted as well, so the rows add up to the category total
 * instead of double-counting the same tokens.
 *
 * `estimated` / `none`: there is nothing to split, so a single calibrated row
 * carries the number and the badge says it is an estimate.
 */
function buildSystemBaseItems(
  db: DbConversationSnapshot | null,
  breakdownSource: BreakdownSource,
  categoryTokens: number,
): DrilldownItem[] {
  if (breakdownSource === "exact_db" && db !== null) {
    let systemPromptCore = 0;
    let systemTools = 0;
    let hasSystemPrompt = false;
    let hasSystemTools = false;
    const otherChildren: DrilldownItem[] = [];

    for (const group of db.groups) {
      if (group.type === TOKEN_GROUP.SYSTEM_PROMPT) {
        hasSystemPrompt = true;
        let remaining = group.tokens;

        for (const child of group.children) {
          const name = child.name.toLowerCase();
          if (
            name === "skills" ||
            name === "subagents" ||
            name === "flows" ||
            name === "workflows"
          ) {
            remaining -= child.tokens;
            continue;
          }
          if (child.tokens <= 0) continue;

          otherChildren.push(
            dbItem(`System prompt: ${child.name}`, child.tokens),
          );
          remaining -= child.tokens;
        }

        systemPromptCore += Math.max(0, remaining);
      } else if (group.type === TOKEN_GROUP.SYSTEM_TOOLS) {
        hasSystemTools = true;
        systemTools += group.tokens;
      }
    }

    if (!hasSystemPrompt && !hasSystemTools) {
      // The database has groups but no system base of its own: the calibrated
      // remainder is still exact relative to the other four categories.
      return categoryTokens > 0
        ? [dbItem("System base (remainder)", categoryTokens)]
        : [];
    }

    const items: DrilldownItem[] = [];
    if (systemPromptCore > 0) items.push(dbItem("System prompt", systemPromptCore));
    if (systemTools > 0) items.push(dbItem("Built-in tools", systemTools));
    items.push(...otherChildren);
    return items.sort(byTokensDescThenLabel);
  }

  if (categoryTokens > 0) {
    return [
      {
        label: sanitizeTitle("System base (calibrated)", LABEL_MAX_CODE_POINTS),
        tokens: Math.round(categoryTokens),
        estimated: true,
        group: "steps",
      },
    ];
  }

  return [];
}

/* -------------------------------------------------------------------------- */
/* Category drill-down                                                        */
/* -------------------------------------------------------------------------- */

/** Inputs of {@link buildCategoryDrilldown}. */
export type CategoryDrilldownInput = {
  categoryId: CategoryId;
  analysis: TranscriptAnalysis;
  db: DbConversationSnapshot | null;
  config: ConfigScanResult;
  breakdownSource: BreakdownSource;
  /** Total of the same category in the parent payload, in tokens. */
  categoryTokens: number;
  generatedAt?: string;
  /** Conversation the drill-down describes; echoed back for race detection. */
  conversationId?: string | null;
};

/**
 * Drill-down rows for one of the five categories.
 *
 * `categoryTokens` is taken from the parent payload so the panel total always
 * matches the row the user clicked, even when the per-item estimates below it
 * do not add up exactly.
 */
export function buildCategoryDrilldown(
  input: CategoryDrilldownInput,
): CategoryDrilldownPayload {
  const { categoryId, analysis, db, config, breakdownSource, categoryTokens } = input;
  const exactDb = breakdownSource === "exact_db" ? db : null;

  let items: DrilldownItem[];
  switch (categoryId) {
    case "messages":
      items = buildMessagesItems(analysis);
      break;
    case "mcp_tools":
      items = buildMcpItems(config);
      break;
    case "skills":
      items = buildSkillsItems(analysis, config, exactDb);
      break;
    case "meta_context":
      items = buildMetaItems(analysis, config, exactDb);
      break;
    case "system_base":
      items = buildSystemBaseItems(db, breakdownSource, categoryTokens);
      break;
    default:
      // `CategoryId` is closed, but a future host may send anything: an empty
      // panel is a better outcome than a thrown tool call.
      items = [];
      break;
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "category",
    categoryId,
    breakdownSource,
    totalTokens: Math.max(0, Math.round(categoryTokens)),
    items,
    // Only worth saying when exact and estimated rows sit side by side.
    hasEstimatedMismatchNote:
      breakdownSource === "exact_db" && items.some((item) => item.estimated),
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    // Only present when the caller passed an id: unit tests that build a
    // drill-down from analysis alone keep their exact object shape.
    ...(input.conversationId !== undefined
      ? { conversationId: input.conversationId }
      : {}),
  };
}
