/**
 * Diagnostics facade for Context Tally.
 *
 * The analyzers live in `./analyzers/*` and are independent of each other; this
 * module is the single public entry point the server, `breakdown.ts` and the
 * tests import. Every export keeps its v0.4.0 name and signature, so the split
 * is purely structural (F-0.5.0.9).
 *
 * Invariants that still hold across every analyzer:
 *
 * - no raw message text leaves this layer: labels are sanitized, and only
 *   numbers, kinds and safe file URIs are exposed;
 * - exact (log / database) and estimated numbers are never mixed silently —
 *   estimated rows always carry `estimated: true`;
 * - `SCHEMA_VERSION` stays `1`: every payload here is additive.
 */

export {
  buildStepDelta,
  buildBurnRate,
  buildSessionTotals,
  BURN_RATE_SERIES_LIMIT,
  BURN_RATE_SAMPLE_SIZE,
} from "./analyzers/burn-rate.ts";

export {
  buildCacheDiagnostics,
  CACHE_DROP_THRESHOLD,
  CACHE_TTL_PAUSE_MS,
  POST_CHECKPOINT_MIN_HIT_RATE,
  type CacheDiagnosticsInput,
} from "./analyzers/cache-drops.ts";

export {
  buildContextAlerts,
  BROKEN_CACHE_MIN_STREAK,
  TIER_200K_TOKENS,
  type ContextAlertsInput,
} from "./analyzers/alerts.ts";

export {
  buildCategoryDrilldown,
  MAX_SKILL_ITEMS,
  type CategoryDrilldownInput,
} from "./analyzers/drilldown.ts";

export {
  buildWhatIfCatalog,
  type WhatIfCatalogInput,
} from "./analyzers/whatif.ts";

export {
  buildDiagnosticInfo,
  type DiagnosticInfoInput,
} from "./analyzers/env.ts";

export { buildTrace, TRACE_STEP_CAP, type TraceInput } from "./trace.ts";

export {
  buildCompactionAutopsy,
  AUTOPSY_MAX_SCAN_BYTES,
  scanTranscriptKeys,
  type AutopsyInput,
} from "./autopsy.ts";

export {
  buildCacheDynamics,
  cacheStatusOf,
  CACHE_OK_THRESHOLD,
  CACHE_WARM_THRESHOLD,
  CACHE_CLIFF_DROP,
  CACHE_DRIFT_DROP,
  type CacheDynamicsInput,
} from "./cache_dynamics.ts";

export {
  buildWaste,
  S1_VERIFIED,
  REPEAT_WINDOW_STEPS,
  type WasteInput,
} from "./waste.ts";

export {
  buildUnused,
  UNUSED_MIN_CALLS,
  UNUSED_MIN_COVERAGE,
  UNUSED_MAX_ITEMS,
  normalizeToolName,
  type UnusedInput,
} from "./unused.ts";

export {
  buildSkillTax,
  PLUGIN_SKILL_LARGE_BYTES,
  type SkillTaxInput,
} from "./skill_tax.ts";

export {
  buildTaxonomy,
  mapExactGroups,
  TAXONOMY_ROW_IDS,
  TAXONOMY_GROUP_TYPES,
  TAXONOMY_SUM_TOLERANCE,
  type TaxonomyInput,
  type ExactGroupMapping,
} from "./taxonomy.ts";

export {
  buildModelEfficiency,
  evaluateGoals,
  advisorFor,
  HEURISTIC_TOKENS_PER_STEP_MAX,
  HEURISTIC_CACHE_SHARE_MIN,
  HEURISTIC_TPS_COVERAGE_MIN,
  GOAL_EPSILON,
  type EfficiencyRows,
  type ModelEfficiencyInput,
} from "./efficiency.ts";
