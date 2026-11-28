/**
 * Diagnostics engine for Context Lens v0.2.0.
 *
 * Everything here is pure: it derives small, redacted payloads from an already
 * parsed transcript, an optional database snapshot and a cached config scan.
 * The heavy lists (category drill-down, cache drops) are served on demand by
 * the app-only `get_context_diagnostics` tool, so `refresh_context_lens` keeps
 * its < 50 KB payload and its cheap fast path.
 *
 * Invariants:
 *
 * - no raw message text leaves this module: every label is sanitized, and only
 *   numbers, kinds and safe file URIs are exposed;
 * - exact (log / database) and estimated numbers are never mixed silently —
 *   estimated rows always carry `estimated: true`, which is what drives the
 *   "Est." badge and the mismatch note in the view;
 * - `SCHEMA_VERSION` stays `1`: every payload here is additive.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { sanitizeTitle } from "../shared/redact.ts";
import type {
  BreakdownSource,
  BurnRateMetrics,
  BurnRatePoint,
  CacheDiagnosticsPayload,
  CacheDropEvent,
  CacheDropReason,
  CategoryDrilldownPayload,
  CategoryId,
  DrilldownItem,
  SessionTotals,
  StepDelta,
} from "../shared/types.ts";
import { SCHEMA_VERSION } from "../shared/types.ts";
import type { ConfigScanResult } from "./config_reader.ts";
import type { DbConversationSnapshot } from "./db_reader.ts";
import { TOKEN_GROUP } from "./db_reader.ts";
import { estimateTokensFromChars } from "./tokens.ts";
import type { PlannerStepInfo, TranscriptAnalysis } from "./transcript.ts";

/** Maximum number of burn-rate points kept in the payload (sparkline window). */
export const BURN_RATE_SERIES_LIMIT = 40;

/** Transitions used by the rolling medians; immune to a single huge read. */
export const BURN_RATE_SAMPLE_SIZE = 8;

/** Drop in hit rate (0.15 = 15 points) that counts as a real anomaly. */
export const CACHE_DROP_THRESHOLD = 0.15;

/** Pause between two steps that reliably expires the provider cache. */
export const CACHE_TTL_PAUSE_MS = 5 * 60 * 1000;

/** Below this hit rate the first step after a checkpoint is always a drop. */
export const POST_CHECKPOINT_MIN_HIT_RATE = 0.5;

/** Upper bound for the skill rows of one drill-down. */
export const MAX_SKILL_ITEMS = 100;

/** Labels are free-form once they come from config, so they are capped. */
const LABEL_MAX_CODE_POINTS = 80;

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

/** Locale-independent ascending comparison (SQLite and JSON keys agree). */
function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** `input_tokens + cache_read_tokens` — the prompt size of one request. */
function totalTokensOf(step: PlannerStepInfo): number {
  return step.inputTokens + step.cacheReadTokens;
}

/**
 * Median of a numeric sample.
 *
 * An even-length sample is averaged and rounded, so every burn-rate number in
 * the payload stays an integer (and the UI never formats `3.5K` for a count).
 */
function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;

  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 0;
  if (sorted.length % 2 === 1) return upper;

  const lower = sorted[mid - 1] ?? 0;
  return Math.round((lower + upper) / 2);
}

/**
 * Converts a local path into a `file:///` URI the host can open.
 *
 * Only absolute paths qualify: a relative path would resolve against the
 * server's working directory and point at an unrelated file. Any failure
 * (surrogates, huge strings, unusual drive mappings) degrades to `undefined`
 * instead of surfacing a broken link in the UI.
 */
function safeFileUri(filePath: string | null | undefined): string | undefined {
  if (typeof filePath !== "string") return undefined;
  const trimmed = filePath.trim();
  if (trimmed.length === 0 || !path.isAbsolute(trimmed)) return undefined;

  try {
    return pathToFileURL(path.resolve(trimmed)).href;
  } catch {
    return undefined;
  }
}

/** Tokens descending, then label ascending, so equal sizes stay stable. */
function byTokensDescThenLabel(left: DrilldownItem, right: DrilldownItem): number {
  if (right.tokens !== left.tokens) return right.tokens - left.tokens;
  return compareStrings(left.label, right.label);
}

/** `true` when `step` is the first active planner step after a checkpoint. */
function isPostCheckpointStep(
  analysis: TranscriptAnalysis,
  step: PlannerStepInfo,
): boolean {
  return (
    analysis.postCheckpointStepIndex !== null &&
    step.stepIndex === analysis.postCheckpointStepIndex
  );
}

/* -------------------------------------------------------------------------- */
/* Step delta                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Growth of the newest active step over the one before it.
 *
 * A negative value is legitimate (the prefix shrank after a tool result was
 * dropped), so it is reported as-is rather than clamped to zero. Fewer than
 * two steps means there is nothing to compare against.
 */
export function buildStepDelta(analysis: TranscriptAnalysis): StepDelta | null {
  const steps = analysis.activePlannerSteps;
  if (steps.length < 2) return null;

  const curr = steps[steps.length - 1];
  const prev = steps[steps.length - 2];

  const driver = analysis.lastStepDriver;
  const driverLabel =
    driver === null ? null : sanitizeTitle(driver.label, 60) || null;

  return {
    tokens: totalTokensOf(curr) - totalTokensOf(prev),
    stepIndex: curr.stepIndex,
    driverLabel,
    driverKind: driver?.kind ?? null,
  };
}

/* -------------------------------------------------------------------------- */
/* Burn rate                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Rolling burn-rate series plus the two forecasts the sparkline card shows.
 *
 * `tokensPerAgentStep` and `tokensPerUserTurn` are medians of positive deltas
 * over a short window, because a single giant `read_file` would otherwise
 * dominate a mean and produce a forecast of "one step left" on a fresh window.
 */
export function buildBurnRate(
  analysis: TranscriptAnalysis,
  effectiveLimitTokens: number | null,
): BurnRateMetrics | null {
  const steps = analysis.activePlannerSteps;
  if (steps.length < 2) return null;

  const start = Math.max(0, steps.length - BURN_RATE_SERIES_LIMIT);
  const series: BurnRatePoint[] = [];
  for (let index = start; index < steps.length; index += 1) {
    const step = steps[index];
    const totalTokens = totalTokensOf(step);
    const previous = index > 0 ? steps[index - 1] : null;
    series.push({
      stepIndex: step.stepIndex,
      totalTokens,
      deltaTokens: previous === null ? 0 : totalTokens - totalTokensOf(previous),
    });
  }

  const stepDeltas: number[] = [];
  const firstTransition = Math.max(1, steps.length - BURN_RATE_SAMPLE_SIZE);
  for (let index = firstTransition; index < steps.length; index += 1) {
    const current = steps[index];
    const previous = steps[index - 1];
    const delta = totalTokensOf(current) - totalTokensOf(previous);
    if (delta > 0) stepDeltas.push(delta);
  }
  const tokensPerAgentStep = median(stepDeltas);

  // One snapshot per user turn: the delta between two of them is what one
  // extra request actually cost on top of the previous turn.
  const snapshots = analysis.activeUserTurnSnapshots;
  const turnDeltas: number[] = [];
  for (let index = 1; index < snapshots.length; index += 1) {
    turnDeltas.push((snapshots[index] ?? 0) - (snapshots[index - 1] ?? 0));
  }
  // The sample is taken first, then filtered: a turn that did not grow (for
  // example a retry) must not pull older, unrelated turns into the median.
  const tokensPerUserTurn = median(
    turnDeltas.slice(-BURN_RATE_SAMPLE_SIZE).filter((delta) => delta > 0),
  );

  const last = steps[steps.length - 1];
  const currentTotal = totalTokensOf(last);

  let estAgentStepsLeft: number | null = null;
  let estUserTurnsLeft: number | null = null;

  if (effectiveLimitTokens !== null && effectiveLimitTokens > 0) {
    const remaining = Math.max(0, effectiveLimitTokens - currentTotal);
    if (tokensPerAgentStep !== null && tokensPerAgentStep > 0) {
      estAgentStepsLeft = Math.floor(remaining / tokensPerAgentStep);
    }
    if (tokensPerUserTurn !== null && tokensPerUserTurn > 0) {
      estUserTurnsLeft = Math.floor(remaining / tokensPerUserTurn);
    }
  }

  return {
    series,
    tokensPerAgentStep,
    tokensPerUserTurn,
    estAgentStepsLeft,
    estUserTurnsLeft,
  };
}

/* -------------------------------------------------------------------------- */
/* Session totals                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Whole-session accumulators (they survive `CHECKPOINT`).
 *
 * `cacheSavedTokens` mirrors the cache-read total: those tokens were paid for
 * at least once, but not again on this request, which is exactly the saving
 * the footer reports. `partial` marks a session whose first byte range was
 * never read, so the numbers are a floor rather than a total.
 */
export function buildSessionTotals(analysis: TranscriptAnalysis): SessionTotals | null {
  if (analysis.sessionPlannerSteps <= 0) return null;

  return {
    inputTokens: analysis.sessionInputTokens,
    cacheReadTokens: analysis.sessionCacheReadTokens,
    outputTokens: analysis.sessionOutputTokens,
    cacheSavedTokens: analysis.sessionCacheReadTokens,
    plannerSteps: analysis.sessionPlannerSteps,
    partial: analysis.sessionTotalsPartial || analysis.isPartial,
  };
}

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
  };
}

/* -------------------------------------------------------------------------- */
/* Cache diagnostics                                                          */
/* -------------------------------------------------------------------------- */

/** Inputs of {@link buildCacheDiagnostics}. */
export type CacheDiagnosticsInput = {
  analysis: TranscriptAnalysis;
  config: ConfigScanResult;
  generatedAt?: string;
};

/**
 * Recorded prompt-cache drops with the most likely reason for each.
 *
 * Two signatures count as a drop: a loss of at least 15 hit-rate points, and a
 * first step after a `CHECKPOINT` that still hits less than 50%. Reasons are
 * marked `exact` only when the evidence is in the log itself (checkpoint,
 * model switch, TTL pause) and `heuristic` otherwise; `prefix_shift` is the
 * explicit "we do not know" bucket, never a guess dressed up as a fact.
 */
export function buildCacheDiagnostics(
  input: CacheDiagnosticsInput,
): CacheDiagnosticsPayload {
  const { analysis, config } = input;
  const steps = analysis.activePlannerSteps;
  const drops: CacheDropEvent[] = [];

  const sliceStart = Math.max(0, steps.length - BURN_RATE_SERIES_LIMIT);
  for (let index = sliceStart; index < steps.length; index += 1) {
    const curr = steps[index];
    const currTotal = totalTokensOf(curr);
    if (currTotal <= 0) continue;
    const currRate = curr.cacheReadTokens / currTotal;

    if (index === 0) {
      // The window starts right after the last checkpoint: there is no
      // previous step to compare against, so only the checkpoint rule applies.
      const postCheckpoint = isPostCheckpointStep(analysis, curr);
      if (postCheckpoint && currRate < POST_CHECKPOINT_MIN_HIT_RATE) {
        drops.push({
          stepIndex: curr.stepIndex,
          fromHitRate: null,
          toHitRate: currRate,
          dropPoints: 0,
          reasons: [{ kind: "checkpoint", confidence: "exact" }],
        });
      }
      continue;
    }

    const prev = steps[index - 1];
    const prevTotal = totalTokensOf(prev);
    if (prevTotal <= 0) continue;
    const prevRate = prev.cacheReadTokens / prevTotal;

    const postCheckpoint = isPostCheckpointStep(analysis, curr);
    const isDrop =
      prevRate - currRate >= CACHE_DROP_THRESHOLD - 1e-9 ||
      (postCheckpoint && currRate < POST_CHECKPOINT_MIN_HIT_RATE);
    if (!isDrop) continue;

    const reasons: CacheDropReason[] = [];

    if (postCheckpoint) {
      reasons.push({ kind: "checkpoint", confidence: "exact" });
    }

    if (prev.model !== null && curr.model !== null && prev.model !== curr.model) {
      reasons.push({
        kind: "model_switch",
        confidence: "exact",
        detail: sanitizeTitle(`${prev.model} -> ${curr.model}`, LABEL_MAX_CODE_POINTS),
      });
    }

    const prevMs = prev.createdAt !== null ? Date.parse(prev.createdAt) : Number.NaN;
    const currMs = curr.createdAt !== null ? Date.parse(curr.createdAt) : Number.NaN;
    const timed = Number.isFinite(prevMs) && Number.isFinite(currMs);

    if (timed && currMs - prevMs >= CACHE_TTL_PAUSE_MS) {
      reasons.push({
        kind: "ttl_pause",
        confidence: "exact",
        detail: `${Math.round((currMs - prevMs) / 60_000)}m`,
      });
    }

    if (
      timed &&
      config.maxConfigMtimeMs > 0 &&
      config.maxConfigMtimeMs > prevMs &&
      config.maxConfigMtimeMs <= currMs
    ) {
      reasons.push({ kind: "config_changed", confidence: "heuristic" });
    }

    if (
      analysis.systemMessageStepIndices.some(
        (stepIndex) => stepIndex > prev.stepIndex && stepIndex < curr.stepIndex,
      )
    ) {
      reasons.push({ kind: "system_message", confidence: "heuristic" });
    }

    if (reasons.length === 0) {
      reasons.push({ kind: "prefix_shift", confidence: "heuristic" });
    }

    drops.push({
      stepIndex: curr.stepIndex,
      fromHitRate: prevRate,
      toHitRate: currRate,
      dropPoints: Math.max(0, Math.round((prevRate - currRate) * 100)),
      reasons,
    });
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "cache",
    activeSteps: steps.length,
    drops,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
  };
}
