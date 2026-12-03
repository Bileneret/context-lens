/**
 * Localised strings plus the pure formatting helpers shared by every view
 * component.
 *
 * The module is deliberately DOM-free: `test/ui.test.ts` imports it directly
 * under Node, so nothing here may touch `document`, `window` or the host.
 *
 * Compact numbers (`12.3K`, `1.05M`) keep a `.` decimal separator in both
 * locales: they are units, not prose, and stable output keeps snapshots,
 * clipboard text and tests predictable.
 */

import { SCHEMA_VERSION } from "../shared/types.ts";
import type {
  AdvisorCode,
  AutopsyPayload,
  BreakdownCategory,
  BreakdownSource,
  BurnRatePoint,
  CacheDiagnosticsPayload,
  CacheDynamicsPayload,
  CategoryDrilldownPayload,
  ContextTallyPayload,
  ContextTallyStatus,
  ContextTallyUnchanged,
  CorpusPayload,
  DiagnosticInfoPayload,
  EffectiveLimitSource,
  EfficiencyGoalId,
  HandoffBundlePayload,
  HandoffMode,
  HandoffScope,
  HandoffSummaryPayload,
  Language,
  ModelEfficiencyPayload,
  Provenance,
  SkillTaxPayload,
  TaxonomyPayload,
  TopHeavyStepKind,
  TracePayload,
  UnusedPayload,
  WarningCode,
  WastePayload,
  WhatIfCatalogPayload,
  WhatIfMetaFile,
} from "../shared/types.ts";

/** Placeholder used wherever a value is genuinely unavailable. */
export const DASH = "—";

/** English is the source of truth for the key set. */
export const EN_MESSAGES = {
  "status.connecting": "Connecting…",
  "status.connected": "Live",
  "status.disconnected": "Not connected",
  "status.waiting": "Waiting for context data…",
  "status.error": "The host reported an error while running the tool.",
  "status.noData": "The tool returned no context data.",
  "status.schemaMismatch": "Unsupported payload schema ({actual}, expected {expected}). Update the plugin.",
  "status.paused": "Paused",
  "status.polling": "Refreshing every {seconds}s",
  "status.updated": "Updated {time}",
  "status.static": "Static snapshot",

  "state.empty.title": "Empty chat",
  "state.empty.body": "Send a message to start measuring the context window.",
  "state.postCompaction.title": "Post-compaction",
  "state.postCompaction.body": "Updates on the next turn.",
  "state.noTokens.title": "No token data",
  "state.noTokens.body": "Legacy log format without token counters.",
  "state.partial.title": "Partial data",
  "state.partial.body": "Log exceeds 4 MiB without a checkpoint; cache metrics come from the recent tail.",
  "state.unknownLimit.title": "Window limit unknown",
  "state.unknownLimit.body": "Set an override in Settings to see a percentage.",

  "accuracy.exact": "Exact (DB)",
  "accuracy.estimated": "Estimated",
  "accuracy.partial": "Partial",
  "accuracy.legacy": "Legacy Gen 1",
  "accuracy.postCompaction": "Post-compaction",
  "accuracy.empty": "Empty 0%",
  "accuracy.none": "No breakdown",
  "accuracy.dbReadFailed": "DB read failed",
  "accuracy.transcriptNode": "Transcript (Node)",
  "accuracy.transcriptNoDb": "Transcript (no DB)",
  "accuracy.dbEmpty": "DB empty",
  "accuracy.dbGroupsMissing": "DB groups missing",

  "provenance.tooltip": "{source} · {basis} · {n}/{total} groups · {asOf}",
  "provenance.noCoverage": "{source} · {basis} · {asOf}",
  "provenance.source.db_groups": "DB groups",
  "provenance.source.db_usage": "DB counters",
  "provenance.source.transcript": "Transcript",
  "provenance.source.none": "No source",
  "provenance.basis.exact": "exact",
  "provenance.basis.inferred": "inferred",
  "provenance.basis.estimated": "estimate",
  "provenance.basis.assumption": "assumption",
  "provenance.basis.unavailable": "unavailable",

  "source.conversation_override": "Override",
  "source.db_request_budget": "DB budget",
  "source.db_checkpointer": "DB checkpointer",
  "source.model_override": "Model override",
  "source.builtin": "Built-in",
  "source.unknown": "Unknown",

  "header.model": "Model",
  "header.nativeWindow": "Native window",
  "header.nativeWindowAssumption":
    "Assumption: the window comes from the product table, not from the host",
  "header.builtinAssumption":
    "Assumption: the built-in compaction budget is a product default",
  "header.output": "Last turn output",
  "header.scale": "Scale",
  "header.scale.compaction": "Compaction",
  "header.scale.native": "Native window",
  "header.remaining": "{tokens} left before compaction",
  "header.noLimit": "Limit unknown",
  "header.exactTokens": "{tokens} tokens",

  "bar.viewLabel": "Breakdown view",
  "bar.view.bar": "Bar",
  "bar.view.grid": "Grid",
  "bar.aria": "Context window usage: {percent}% of {limit}",
  "bar.empty": "No breakdown available",
  "bar.compactionMark": "Compaction threshold",
  "bar.tierMark": "200K tier",
  "bar.free": "Free space",

  "category.messages": "Messages",
  "category.mcp_tools": "MCP tools",
  "category.skills": "Skills",
  "category.meta_context": "Meta context",
  "category.system_base": "System base",
  "category.exact": "Exact",
  "category.estimated": "Est.",

  "heavy.title": "Top-5 heaviest steps",
  "heavy.step": "step {index}",
  "kind.user": "User",
  "kind.assistant": "Assistant",
  "kind.tool_call": "Tool call",
  "kind.tool_result": "Tool result",
  "kind.checkpoint": "Checkpoint",

  "cache.title": "Cache",
  "cache.lastTurn": "Last turn cache hit",
  "cache.activeWindow": "Active window average",
  "cache.noData": "No cache data yet",
  "cache.burnRateWindowed":
    "Sparkline shows the last 40 steps; drop scan covers all active steps.",

  "compaction.title": "Compaction",
  "compaction.count": "Compactions: {count}",
  "compaction.lastSaved": "Last: {before} → {after}",
  "compaction.totalSaved": "Total saved: {tokens}",

  "controls.conversation": "Conversation",
  "controls.autoLatest": "Auto (latest)",
  "controls.subagent": "[subagent]",
  "controls.pin": "Pin",
  "controls.unpin": "Unpin",
  "controls.refresh": "Refresh",
  "controls.pause": "Pause",
  "controls.resume": "Resume",
  "controls.copy": "Copy /context",
  "controls.copyDone": "Copied to clipboard",
  "controls.copyFailed": "Clipboard blocked — the report is selected instead",
  "controls.attach": "Attach context summary",
  "controls.attached": "Attached to next message",
  "controls.attachFailed": "Could not attach the summary",
  "controls.settings": "Settings",
  "controls.language": "Language",
  "controls.surfaces": "Surfaces",
  "controls.surface.auxPane": "Side pane",
  "controls.surface.global": "Global tab",
  "controls.surface.inline": "Inline card on request (costs tokens)",
  "controls.restartRequired": "Restart the MCP server (and start a new chat for the inline card; ask the agent to show context to render it) to apply surface changes.",
  "controls.conversationLimit": "Limit for this chat",
  "controls.modelLimit": "Limit for this model",
  "controls.apply": "Apply",
  "controls.clear": "Clear",
  "controls.eagerServers": "Eager MCP servers",
  "controls.eagerHint": "Comma-separated names whose full schemas count toward the prompt",
  "controls.saved": "Saved",
  "controls.invalidLimit": "Enter a positive number of tokens",
  "controls.goalsTitle": "Efficiency goals",
  "controls.goalsHint": "Percent fields accept 0–100; leave a field empty to unset it. Changes are saved with Apply.",
  "controls.goalInvalid": "Enter a number in the allowed range",

  "summary.title": "Context Tally",
  "summary.state": "State",
  "summary.model": "Model",
  "summary.context": "Context",
  "summary.remaining": "{tokens} left before compaction",
  "summary.nativeWindow": "Native window",
  "summary.limitSource": "limit from {source}",
  "summary.categories": "Categories",
  "summary.noCategories": "No category breakdown",
  "summary.cache": "Cache",
  "summary.cacheLastTurn": "last turn {percent}",
  "summary.cacheWindow": "window avg {percent}",
  "summary.heavy": "Heaviest steps",
  "summary.emptyState": "Empty chat (0%)",
  "summary.noTokensState": "No token data (legacy log format)",
  "summary.postCompactionState": "Post-compaction, updates on the next turn",
  "summary.partialState": "Partial data (long log without a checkpoint)",
  "summary.exactSuffix": "exact",
  "summary.estimatedSuffix": "est.",

  "time.justNow": "just now",
  "time.minutesAgo": "{count} min ago",
  "time.hoursAgo": "{count} h ago",
  "time.daysAgo": "{count} d ago",

  /* v0.2.0 — step delta, burn rate, drilldown, cache diagnostics, session totals. */
  "header.deltaTitle": "Last step change: {delta}",
  "header.deltaDriver": "Last step change: {delta} ({driver})",

  "sparkline.title": "Context growth",
  "sparkline.aria": "Context growth over {count} active steps, latest {tokens}",
  "sparkline.perStep": "~{tokens} / step",
  "sparkline.perTurn": "~{tokens} / turn",
  "sparkline.stepsLeft": "~{count} steps left",
  "sparkline.turnsLeft": "~{count} turns left",
  "sparkline.compactionLine": "Compaction",
  "sparkline.tierLine": "200K",
  "sparkline.spikeHint": "Step {index}: {delta}",

  "drilldown.loading": "Loading breakdown…",
  "drilldown.error": "Could not load category details.",
  "drilldown.empty": "No items recorded in this category.",
  "drilldown.mismatchNote": "Local file estimates (Est.) may not sum to the exact database total.",
  "drilldown.openFile": "Open file",
  "drilldown.pathCopied": "File path copied to clipboard",
  "drilldown.expand": "Inspect {category}",

  "cache.inspectHint": "Click to inspect cache drops",
  "cache.diagTitle": "Prompt cache diagnostics",
  "cache.diagLoading": "Analyzing cache history…",
  "cache.diagError": "Could not load cache diagnostics.",
  "cache.noDrops": "No sharp cache drops detected in the active window.",
  "cache.dynTitle": "Cache dynamics",
  "cache.dynLoading": "Reading the cache timeline…",
  "cache.dynError": "Could not read the cache timeline.",
  "cache.dynTtl": "TTL: heuristic (the 5-minute provider TTL is not confirmed).",
  "cache.dynCoverage": "Steps with a cache pair: {paired} of {total}",
  "cache.dynNoSteps": "No step carries a cache denominator yet.",
  "cache.dynLine": "Step #{index} · {status}",
  "cache.dynRate": "hit {rate}",
  "cache.dynPause": "pause {seconds}s",
  "cache.dynModelChanged": "model changed",
  "cache.dynPostCheckpoint": "post-checkpoint",
  "cache.dropLine": "Step {index}: {from} → {to} (-{points} pp)",
  "cache.dropPostCheckpoint": "Step {index}: post-checkpoint → {to}",
  "cache.confidence.exact": "Exact",
  "cache.confidence.heuristic": "Heuristic",
  "cache.reason.checkpoint": "After checkpoint compaction",
  "cache.reason.model_switch": "Model changed ({detail})",
  "cache.reason.model_switch_plain": "Model changed",
  "cache.reason.ttl_pause": "Idle pause ≥ 5m ({detail})",
  "cache.reason.ttl_pause_plain": "Idle pause ≥ 5m",
  "cache.reason.config_changed": "Local config modified between turns",
  "cache.reason.system_message": "System message inserted",
  "cache.reason.prefix_shift": "Prompt prefix changed",

  "session.title": "Session total",
  "session.line": "{steps} steps · {saved} saved by cache",
  "session.linePartial": "{steps}+ steps · {saved}+ saved by cache (tail only)",
  "session.detail": "In {input} · Cache {cache} · Out {output}",
  "summary.burnRate": "Burn rate",
  "summary.session": "Session",

  /* v0.3.0 — alerts, handoff, What-If simulator, alert settings, diag dump. */
  "alerts.regionLabel": "Context alerts",
  "alerts.badgeTooltip": "Active alerts: {count}",
  "alerts.compaction_near.title": "Compaction at {percent}",
  "alerts.compaction_near.body":
    "Context fill crossed the {threshold}% warning line. Build a handoff before the checkpoint trims history.",
  "alerts.broken_cache.title": "Prompt cache hit rate {percent}",
  "alerts.broken_cache.body":
    "{streak} steps in a row stayed below {threshold}%. The prompt prefix is being re-sent without cache hits.",
  "alerts.tier_200k.title": "Long-context tier ({tokens} tokens)",
  "alerts.tier_200k.body":
    "The prompt crossed 200K tokens, so long-context pricing may apply.",
  "alerts.heavy_step.title": "Heavy step: {delta}",
  "alerts.heavy_step.body": "The last step added at least {threshold} tokens.",
  "alerts.heavy_step.bodyDriver":
    "The last step added at least {threshold} tokens ({driver}).",
  "alerts.action.handoff": "Build handoff",
  "alerts.action.cache_diag": "Cache details",
  "alerts.action.inspect_messages": "Inspect messages",

  "controls.handoff": "Handoff",
  "controls.whatIf": "What-If",
  "controls.alertsTitle": "Alerts",
  "controls.alertsEnabled": "Enable threshold alerts",
  "controls.alertsTier200k": "Warn at the 200K tier",
  "controls.alertsCompactionPercent": "Compaction warn %",
  "controls.alertsHeavyStepTokens": "Heavy step tokens",
  "controls.alertsBrokenCachePercent": "Broken cache %",
  "controls.alertsInvalid":
    "Enter a valid value (compaction 50–98%, broken cache 0–95%, heavy step ≥ 0)",
  "controls.cacheIndex": "Corpus index",
  "controls.cacheIndexHint":
    "Writes a JSON index on demand when the Corpus panel opens; off keeps the scan in memory.",
  "controls.corpus": "Corpus",
  "controls.timeline": "Timeline",

  "trace.title": "Timeline",
  "trace.close": "Close",
  "trace.refresh": "Refresh",
  "trace.tab.timeline": "Trace",
  "trace.tab.autopsy": "Compaction autopsy",
  "trace.loading": "Reading the timeline…",
  "trace.error": "Could not read the timeline.",
  "trace.empty": "No paired steps in this database.",
  "trace.omitted": "{count} older steps are hidden by the 200-step cap.",
  "trace.coverage": "Coverage: {f11}/{total} steps with TTFT ({percent}), {f8} tool windows",
  "trace.overlaps": "Overlaps: {toolModel} model/tool, {stepStart} step start inside a tool window",
  "trace.ttft": "TTFT",
  "trace.stream": "stream",
  "trace.tool": "tool",
  "trace.overlap": "overlap",

  "autopsy.checkpoints": "Checkpoints",
  "autopsy.none": "No CHECKPOINT records in this transcript.",
  "autopsy.delta": "{before} → {after}, saved {saved}",
  "autopsy.diff": "Lines: main {main} · full {full} · missing in full {missingInFull} · missing in main {missingInMain}",
  "autopsy.diffUnavailable": "Line diff unavailable: the full transcript is missing or too large.",
  "autopsy.fullAvailable": "Full transcript available: {value}",
  "autopsy.evidence": "Evidence:",
  "autopsy.yes": "yes",
  "autopsy.no": "no",

  "controls.hygiene": "Hygiene",
  "hygiene.title": "Context hygiene",
  "hygiene.close": "Close",
  "hygiene.refresh": "Refresh",
  "hygiene.loading": "Reading hygiene data…",
  "hygiene.error": "Could not read hygiene data.",
  "hygiene.tab.waste": "Waste",
  "hygiene.tab.unused": "Unused",
  "hygiene.tab.skillTax": "Skill tax",
  "waste.coverage": "Calls: {calls} across {toolCalls} tool names · argument mapping: {mapped}",
  "waste.yes": "yes",
  "waste.no": "no (S1 unverified)",
  "waste.repeatsHidden": "Repeated calls are not shown: tool-argument paths are not verified (S1).",
  "waste.empty": "No waste findings in the active window.",
  "waste.finding.large_tool_result": "Large tool results",
  "waste.finding.tool_output": "Tool output",
  "waste.finding.media": "Images and media",
  "waste.evidence.threshold": "threshold {tokens}",
  "waste.evidence.mappedByName": "matched by name: {count}",
  "waste.evidence.estimated": "dimensions estimated",
  "waste.evidence.generic": "details available",
  "unused.coverage": "Matched calls: {mapped} of {total} · unused verdict needs ≥{minCalls} calls and ≥{minCoverage}% coverage",
  "unused.skillsUnknown": "Skills stay unknown until tool-argument paths are verified (S1).",
  "unused.empty": "No declared surfaces to compare.",
  "unused.status.observed": "observed",
  "unused.status.notObserved": "declared, not observed",
  "unused.status.unknown": "unknown",
  "skilltax.exact": "Exact (DB skills child): {tokens}",
  "skilltax.exactUnavailable": "Exact skills cost unavailable without a database.",
  "skilltax.index": "Index: {skills} skills · {indexTokens} tokens · body reads {bodyTokens}",
  "skilltax.tax": "Estimated skill tax: {tokens} ({confidence})",
  "skilltax.rules": "Rules",
  "skilltax.noRules": "No rule files found.",
  "skilltax.largeSkills": "Large plugin skills (> 16 KiB)",
  "skilltax.noLargeSkills": "No plugin skill exceeds 16 KiB.",

  "controls.taxonomy": "8 groups",
  "taxonomy.title": "Token group taxonomy",
  "taxonomy.close": "Close",
  "taxonomy.refresh": "Refresh",
  "taxonomy.loading": "Reading token groups…",
  "taxonomy.error": "Could not read token groups.",
  "taxonomy.state.ok": "Mapping complete",
  "taxonomy.state.unavailable": "Mapping unavailable",
  "taxonomy.unavailable":
    "An unknown token-group type is present; rows are withheld instead of guessed.",
  "taxonomy.sumCheck": "Sum: {parts} of {total} · {ok}",
  "taxonomy.ok": "consistent",
  "taxonomy.notOk": "mismatch",
  "taxonomy.coverage": "Mapped groups: {mapped} of {total}",
  "taxonomy.unattributed": "Unattributed (type 0)",
  "taxonomy.groups": "{count} groups",
  "taxonomy.row.system_prompt": "System prompt",
  "taxonomy.row.system_tools": "System tools",
  "taxonomy.row.rules": "Rules",
  "taxonomy.row.mcp_tools": "MCP tools",
  "taxonomy.row.skills": "Skills",
  "taxonomy.row.subagents": "Subagents",
  "taxonomy.row.chat_messages": "Chat messages",
  "taxonomy.row.plugins": "Plugins",

  "controls.efficiency": "Efficiency",
  "controls.miniWindow": "Mini window",
  "controls.miniOpening": "Opening…",
  "controls.miniFailed": "Could not open the mini window",
  "mini.pinOnTop": "Pin on top",
  "mini.unpinOnTop": "Unpin from top",
  "mini.pinFailed": "Could not change always-on-top state",
  "mini.settings": "Mini settings",
  "mini.back": "Back",
  "mini.close": "Close",
  "mini.usedPercent": "{percent} used",
  "mini.sectionsTitle": "Visible sections",
  "mini.section.bar": "Progress bar",
  "mini.section.categories": "Category breakdown",
  "mini.section.badges": "Exact / Est. badges",
  "mini.section.scale": "Compaction / Native switch",
  "mini.section.cache": "Cache hit rate",
  "mini.section.alerts": "Alerts",
  "mini.section.controls": "Chat selector & Pin",
  "mini.section.growth": "Context growth",
  "mini.section.cacheDetails": "Cache, compaction & session",
  "mini.section.heavySteps": "Top-5 heaviest steps",
  "mini.section.toolsPanel": "Tools (Handoff, What-If, Corpus…)",
  "mini.section.fullSettings": "Context Tally settings",
  "mini.barStyle": "Breakdown view",
  "mini.windowTitle": "Window",
  "mini.onTopLabel": "Always on top",
  "mini.onTop.smart": "Antigravity",
  "mini.onTop.always": "Always",
  "mini.onTop.off": "Off",
  "mini.hideBorder": "Hide system border",
  "mini.scale.native": "Native",
  "mini.cacheCompact": "Last {last} · Window {window}",
  "efficiency.title": "Model efficiency",
  "efficiency.close": "Close",
  "efficiency.refresh": "Refresh",
  "efficiency.loading": "Reading efficiency data…",
  "efficiency.error": "Could not read efficiency data.",
  "efficiency.partial": "Partial session data: the values are a floor (inferred).",
  "efficiency.tokensPerStep": "Tokens per planner step",
  "efficiency.cacheShare": "Cache share",
  "efficiency.tpsCoverage": "TPS coverage",
  "efficiency.tpsP50": "Median TPS: {value}",
  "efficiency.coverage": "{n} of {total} pairs",
  "efficiency.confidence.exact": "exact",
  "efficiency.confidence.inferred": "inferred",
  "efficiency.confidence.unavailable": "n/a",
  "efficiency.advisor.more_efficient": "More efficient",
  "efficiency.advisor.less_efficient": "Less efficient",
  "efficiency.advisor.neutral": "Within range",
  "efficiency.code.within_goals": "Within goals",
  "efficiency.code.tokens_per_step_high": "High tokens per step",
  "efficiency.code.cache_share_low": "Low cache share",
  "efficiency.code.tps_coverage_low": "Low TPS coverage",
  "efficiency.code.mixed": "Several goals breached",
  "efficiency.code.insufficient_data": "Not enough data",
  "efficiency.goal.tokens_per_step_max": "Max tokens per step",
  "efficiency.goal.cache_share_min": "Min cache share",
  "efficiency.goal.tps_coverage_min": "Min TPS coverage",
  "efficiency.status.ok": "ok",
  "efficiency.status.warn": "warn",
  "efficiency.status.breach": "breach",
  "efficiency.status.unset": "not set",
  "efficiency.status.unavailable": "n/a",
  "efficiency.goalRow": "{observed} · limit {threshold}",
  "efficiency.goalRowUnset": "{observed} · not set",
  "efficiency.defaults":
    "No goals set: default thresholds are 50K tokens/step, 30% cache share and 20% TPS coverage.",

  "corpus.title": "Corpus overview",
  "corpus.close": "Close",
  "corpus.refresh": "Refresh",
  "corpus.loading": "Scanning the corpus…",
  "corpus.error": "Could not scan the corpus.",
  "corpus.state.ready": "Index up to date",
  "corpus.state.partial": "Partial scan",
  "corpus.state.disabled": "Multi-session disabled",
  "corpus.dbs": "Databases",
  "corpus.dbsShort": "DBs",
  "corpus.recorded": "Recorded",
  "corpus.tokens": "Group tokens",
  "corpus.untyped": "Untyped groups",
  "corpus.index": "Index: {hits} hits · {decoded} decoded · {stale} stale · {mode}",
  "corpus.mode.auto": "on demand",
  "corpus.mode.off": "memory only",
  "corpus.coverage": "Coverage: {withGroups} of {total} databases have token groups",
  "corpus.retry": "Bounded scan: retry in {seconds}s.",
  "corpus.byModel": "By model",
  "corpus.modelUnknown": "Model unknown",
  "corpus.empty": "No token groups found.",

  "handoff.title": "Context handoff",
  "handoff.close": "Close",
  "handoff.modeLabel": "Mode",
  "handoff.mode.standard": "Standard",
  "handoff.mode.structural": "Structural (no quotes)",
  "handoff.scopeLabel": "Scope",
  "handoff.scope.conversation": "Conversation",
  "handoff.scope.group": "Group",
  "handoff.loading": "Building the handoff summary…",
  "handoff.error": "Could not build the handoff summary.",
  "handoff.empty": "No handoff content recorded for this conversation yet.",
  "handoff.tokensBadge": "~{tokens} tokens",
  "handoff.zeroLlmBadge": "0 LLM tokens",
  "handoff.redactedBadge": "Redacted {count} secrets",
  "handoff.truncatedBadge": "Trimmed to fit 1 MiB ({bytes} bytes)",
  "handoff.metaCounts": "{files} files · {commands} commands · {artifacts} artifacts",
  "handoff.membersBadge": "{count} members",
  "handoff.groupMeta": "{children} direct children · source: {source}",
  "handoff.groupSource.summaries": "summaries",
  "handoff.groupSource.manifests": "manifests",
  "handoff.groupSource.none": "none",
  "handoff.storedPathLabel": "Bundle file",
  "handoff.copyPath": "Copy path",
  "handoff.pathCopied": "Bundle path copied to clipboard",
  "handoff.storedHint":
    "The group bundle exceeds the inline limit. The redacted JSON was written inside the plugin data directory; copy the path below to open it.",
  "handoff.memberAll": "All members",
  "handoff.memberSelectAria": "Handoff only this member",
  "handoff.copy": "Copy Handoff",
  "handoff.copied": "Handoff copied to clipboard",
  "handoff.copyFailed": "Clipboard blocked — copy from the preview field instead",
  "handoff.startNewChat": "Start new chat",
  "handoff.newChatSent": "Handoff sent to a background chat",
  "handoff.backgroundChatId": "Background chat: {id}",
  "handoff.newChatFallback": "Could not open a new chat — the handoff is copied instead",
  "handoff.askAiSummary": "Ask chat for AI summary",
  "handoff.aiSummarySent": "Summary request sent to this chat",
  "handoff.aiSummaryFailed": "Could not send the summary request",
  "handoff.aiHintRecommended": "Good window ({percent} fill): the request still fits before compaction.",
  "handoff.aiHintHighFill": "At {percent} fill this request may itself trigger a checkpoint.",
  "handoff.aiPrompt":
    "Write a handoff summary of this conversation that I can paste into a new chat to continue the same task. Use these sections and keep each one short and factual: 1) Goal — what we are trying to achieve; 2) Completed work — what is already done; 3) Key files and decisions — paths plus the reasons behind the choices; 4) Current state and open items — what works, what is broken, what is pending; 5) Concrete next step — the single next action. No preamble, no restating this request and no long code dumps.",
  "handoff.aiPromptFill": "Current context fill: {percent} (~{tokens} tokens).",

  "whatif.title": "What-If optimizer",
  "whatif.close": "Close",
  "whatif.disclaimer": "Read-only simulation · projected numbers are estimates, not savings",
  "whatif.reset": "Reset",
  "whatif.baseline.manual": "Custom baseline",
  "whatif.baseline.measured": "Measured baseline: {tokens}",
  "whatif.baseline.aria": "Baseline prompt tokens",
  "whatif.baseline.invalid": "Enter a whole number of tokens (0 or more)",
  "whatif.baseline.none": "Measured baseline unavailable",
  "whatif.loading": "Loading the configuration catalog…",
  "whatif.error": "Could not load the What-If catalog.",
  "whatif.empty": "Nothing to simulate: no plugins, MCP servers, skills or rule files found.",
  "whatif.savingsZero": "No simulated changes yet",
  "whatif.savingsPositive": "Estimated change: −{tokens}",
  "whatif.savingsNegative": "Estimated change: +{tokens}",
  "whatif.projected": "Projected prompt: {tokens} ({percent} of budget)",
  "whatif.projectedNoLimit": "Projected prompt: {tokens}",
  "whatif.changesCount": "Simulated changes: {count}",
  "whatif.section.plugins": "Plugins",
  "whatif.section.mcp": "MCP servers",
  "whatif.section.skills": "Skills",
  "whatif.section.meta": "Rules & meta",
  "whatif.sectionEmpty": "Nothing here",
  "whatif.pluginSummary": "{skills} skills · {servers} MCP servers",
  "whatif.disabledByPlugin": "Disabled with plugin {plugin}",
  "whatif.modeLazy": "Lazy",
  "whatif.modeEager": "Eager",
  "whatif.modeToggleAria": "Switch {name} to {mode} mode",
  "whatif.copyName": "Copy name",
  "whatif.openFile": "Open file",
  "whatif.copiedName": "Copied: {name}",
  "whatif.scope.global": "Global",
  "whatif.scope.workspace": "Workspace",

  "footer.copyDiag": "Copy diagnostic info",
  "footer.diagCopied": "Diagnostic info copied",
  "footer.diagFailed": "Could not copy diagnostic info",

  /* v0.3.1 — machine-readable degradation warnings shown in the header note. */
  "warning.db_read_failed":
    "Could not read the conversation database; showing log estimates.",
  "warning.transcript_read_failed":
    "Could not read the conversation log; waiting for retry.",
  "warning.db_groups_unmapped":
    "Database token groups use an unrecognized schema; falling back to estimates.",
  "warning.db_groups_unreadable":
    "Database token groups could not be parsed; falling back to estimates.",
  "warning.db_groups_untyped":
    "Untyped database groups are counted separately from the five categories.",
  "warning.db_schema_changed":
    "Conversation database schema changed; exact numbers are withheld.",
  "warning.cache_index_unavailable":
    "Plugin data is not writable; the corpus index stays in memory for this session.",
  "warning.multi_session_disabled":
    "Multi-session history needs Node 22.13+ or a saved index; only this chat is measured.",
  "warning.index_stale":
    "Corpus index was out of date; changed databases were re-read.",
} as const;

/** Every translatable key. */
export type MessageKey = keyof typeof EN_MESSAGES;

/**
 * Russian dictionary.
 *
 * Typed as `Record<MessageKey, string>` so a forgotten translation is a
 * compile-time error rather than an English leak in the UI.
 */
export const RU_MESSAGES: Record<MessageKey, string> = {
  "status.connecting": "Подключение…",
  "status.connected": "Активно",
  "status.disconnected": "Нет подключения",
  "status.waiting": "Ожидание данных о контексте…",
  "status.error": "Хост сообщил об ошибке при выполнении инструмента.",
  "status.noData": "Инструмент не вернул данные о контексте.",
  "status.schemaMismatch": "Неподдерживаемая схема данных ({actual}, ожидается {expected}). Обновите плагин.",
  "status.paused": "Пауза",
  "status.polling": "Обновление каждые {seconds} с",
  "status.updated": "Обновлено {time}",
  "status.static": "Статический снимок",

  "state.empty.title": "Пустой чат",
  "state.empty.body": "Отправьте сообщение, чтобы начать измерять контекстное окно.",
  "state.postCompaction.title": "После компакции",
  "state.postCompaction.body": "Обновится на следующем ходе.",
  "state.noTokens.title": "Нет данных о токенах",
  "state.noTokens.body": "Устаревший формат лога без счётчиков токенов.",
  "state.partial.title": "Частичные данные",
  "state.partial.body": "Лог больше 4 МиБ без контрольной точки; метрики кэша взяты из свежего хвоста.",
  "state.unknownLimit.title": "Лимит окна неизвестен",
  "state.unknownLimit.body": "Задайте лимит в настройках, чтобы увидеть процент.",

  "accuracy.exact": "Точно (БД)",
  "accuracy.estimated": "Оценка",
  "accuracy.partial": "Частичные",
  "accuracy.legacy": "Gen 1 (устаревший)",
  "accuracy.postCompaction": "После компакции",
  "accuracy.empty": "Пусто 0%",
  "accuracy.none": "Нет разбивки",
  "accuracy.dbReadFailed": "Ошибка чтения БД",
  "accuracy.transcriptNode": "Лог (Node)",
  "accuracy.transcriptNoDb": "Лог (без БД)",
  "accuracy.dbEmpty": "БД пуста",
  "accuracy.dbGroupsMissing": "Групп БД нет",

  "provenance.tooltip": "{source} · {basis} · {n}/{total} групп · {asOf}",
  "provenance.noCoverage": "{source} · {basis} · {asOf}",
  "provenance.source.db_groups": "Группы БД",
  "provenance.source.db_usage": "Счётчики БД",
  "provenance.source.transcript": "Лог",
  "provenance.source.none": "Нет источника",
  "provenance.basis.exact": "точно",
  "provenance.basis.inferred": "выведено",
  "provenance.basis.estimated": "оценка",
  "provenance.basis.assumption": "допущение",
  "provenance.basis.unavailable": "недоступно",

  "source.conversation_override": "Переопределение",
  "source.db_request_budget": "Бюджет из БД",
  "source.db_checkpointer": "Из БД (checkpointer)",
  "source.model_override": "Переопределение модели",
  "source.builtin": "Встроенный",
  "source.unknown": "Неизвестно",

  "header.model": "Модель",
  "header.nativeWindow": "Нативное окно",
  "header.nativeWindowAssumption":
    "Допущение: окно взято из таблицы продукта, а не из данных хоста",
  "header.builtinAssumption":
    "Допущение: встроенный бюджет компакции — значение продукта по умолчанию",
  "header.output": "Последний вывод",
  "header.scale": "Шкала",
  "header.scale.compaction": "До компакции",
  "header.scale.native": "Нативное окно",
  "header.remaining": "{tokens} до компакции",
  "header.noLimit": "Лимит неизвестен",
  "header.exactTokens": "{tokens} токенов",

  "bar.viewLabel": "Вид разбивки",
  "bar.view.bar": "Полоса",
  "bar.view.grid": "Сетка",
  "bar.aria": "Заполнение контекстного окна: {percent}% из {limit}",
  "bar.empty": "Разбивка недоступна",
  "bar.compactionMark": "Порог компакции",
  "bar.tierMark": "Тир 200K",
  "bar.free": "Свободно",

  "category.messages": "Сообщения",
  "category.mcp_tools": "Инструменты MCP",
  "category.skills": "Навыки",
  "category.meta_context": "Метаконтекст",
  "category.system_base": "Системная база",
  "category.exact": "Точно",
  "category.estimated": "Оценка",

  "heavy.title": "Топ-5 тяжёлых шагов",
  "heavy.step": "шаг {index}",
  "kind.user": "Пользователь",
  "kind.assistant": "Ассистент",
  "kind.tool_call": "Вызов инструмента",
  "kind.tool_result": "Результат инструмента",
  "kind.checkpoint": "Контрольная точка",

  "cache.title": "Кэш",
  "cache.lastTurn": "Кэш последнего хода",
  "cache.activeWindow": "Среднее по активному окну",
  "cache.noData": "Данных о кэше пока нет",
  "cache.burnRateWindowed":
    "График показывает последние 40 шагов; анализ просадок охватывает все активные шаги.",

  "compaction.title": "Компакция",
  "compaction.count": "Компакций: {count}",
  "compaction.lastSaved": "Последняя: {before} → {after}",
  "compaction.totalSaved": "Всего сэкономлено: {tokens}",

  "controls.conversation": "Диалог",
  "controls.autoLatest": "Авто (последний)",
  "controls.subagent": "[сабагент]",
  "controls.pin": "Закрепить",
  "controls.unpin": "Открепить",
  "controls.refresh": "Обновить",
  "controls.pause": "Пауза",
  "controls.resume": "Продолжить",
  "controls.copy": "Копировать /context",
  "controls.copyDone": "Скопировано в буфер",
  "controls.copyFailed": "Буфер недоступен — отчёт выделен вместо копирования",
  "controls.attach": "Прикрепить сводку контекста",
  "controls.attached": "Прикреплено к следующему сообщению",
  "controls.attachFailed": "Не удалось прикрепить сводку",
  "controls.settings": "Настройки",
  "controls.language": "Язык",
  "controls.surfaces": "Поверхности",
  "controls.surface.auxPane": "Боковая панель",
  "controls.surface.global": "Вкладка",
  "controls.surface.inline": "Встроенная карточка по запросу (тратит токены)",
  "controls.restartRequired": "Перезапустите MCP-сервер (и начните новый чат для встроенной карточки; попросите агента показать контекст для вывода) для применения изменений.",
  "controls.conversationLimit": "Лимит для этого чата",
  "controls.modelLimit": "Лимит для этой модели",
  "controls.apply": "Применить",
  "controls.clear": "Сбросить",
  "controls.eagerServers": "Eager MCP-серверы",
  "controls.eagerHint": "Имена через запятую, чьи полные схемы учитываются в промпте",
  "controls.saved": "Сохранено",
  "controls.invalidLimit": "Введите положительное число токенов",
  "controls.goalsTitle": "Цели эффективности",
  "controls.goalsHint": "Поля процентов принимают 0–100; пустое поле снимает цель. Изменения сохраняются кнопкой «Применить».",
  "controls.goalInvalid": "Введите число в допустимом диапазоне",

  "summary.title": "Context Tally",
  "summary.state": "Состояние",
  "summary.model": "Модель",
  "summary.context": "Контекст",
  "summary.remaining": "{tokens} до компакции",
  "summary.nativeWindow": "Нативное окно",
  "summary.limitSource": "лимит: {source}",
  "summary.categories": "Категории",
  "summary.noCategories": "Разбивки по категориям нет",
  "summary.cache": "Кэш",
  "summary.cacheLastTurn": "последний ход {percent}",
  "summary.cacheWindow": "среднее в окне {percent}",
  "summary.heavy": "Самые тяжёлые шаги",
  "summary.emptyState": "Пустой чат (0%)",
  "summary.noTokensState": "Нет данных о токенах (устаревший формат)",
  "summary.postCompactionState": "После компакции, обновится на следующем ходе",
  "summary.partialState": "Частичные данные (длинный лог без контрольной точки)",
  "summary.exactSuffix": "точно",
  "summary.estimatedSuffix": "оценка",

  "time.justNow": "только что",
  "time.minutesAgo": "{count} мин назад",
  "time.hoursAgo": "{count} ч назад",
  "time.daysAgo": "{count} дн назад",

  /* v0.2.0 — step delta, burn rate, drilldown, cache diagnostics, session totals. */
  "header.deltaTitle": "Изменение за последний шаг: {delta}",
  "header.deltaDriver": "Изменение за последний шаг: {delta} ({driver})",

  "sparkline.title": "Рост контекста",
  "sparkline.aria": "Рост контекста за {count} активных шагов, сейчас {tokens}",
  "sparkline.perStep": "~{tokens} / шаг",
  "sparkline.perTurn": "~{tokens} / запрос",
  "sparkline.stepsLeft": "~{count} шагов до лимита",
  "sparkline.turnsLeft": "~{count} запросов до лимита",
  "sparkline.compactionLine": "Компакция",
  "sparkline.tierLine": "200K",
  "sparkline.spikeHint": "Шаг {index}: {delta}",

  "drilldown.loading": "Загрузка детализации…",
  "drilldown.error": "Не удалось загрузить детали категории.",
  "drilldown.empty": "В этой категории нет записей.",
  "drilldown.mismatchNote": "Локальные оценки файлов (Оценка) могут не совпадать с точным итогом БД.",
  "drilldown.openFile": "Открыть файл",
  "drilldown.pathCopied": "Путь к файлу скопирован в буфер",
  "drilldown.expand": "Раскрыть {category}",

  "cache.inspectHint": "Нажмите для разбора просадок кэша",
  "cache.diagTitle": "Диагностика prompt-кэша",
  "cache.diagLoading": "Анализ истории кэша…",
  "cache.diagError": "Не удалось загрузить диагностику кэша.",
  "cache.noDrops": "Резких просадок кэша в активном окне не обнаружено.",
  "cache.dynTitle": "Динамика кэша",
  "cache.dynLoading": "Читаю таймлайн кэша…",
  "cache.dynError": "Не удалось прочитать таймлайн кэша.",
  "cache.dynTtl": "TTL: эвристика (5-минутный TTL провайдера не подтверждён).",
  "cache.dynCoverage": "Шагов с парой кэша: {paired} из {total}",
  "cache.dynNoSteps": "Пока ни один шаг не имеет знаменателя кэша.",
  "cache.dynLine": "Шаг #{index} · {status}",
  "cache.dynRate": "попадание {rate}",
  "cache.dynPause": "пауза {seconds} с",
  "cache.dynModelChanged": "модель сменилась",
  "cache.dynPostCheckpoint": "после чекпоинта",
  "cache.dropLine": "Шаг {index}: {from} → {to} (-{points} п.п.)",
  "cache.dropPostCheckpoint": "Шаг {index}: после компакции → {to}",
  "cache.confidence.exact": "Точно",
  "cache.confidence.heuristic": "Эвристика",
  "cache.reason.checkpoint": "После компакции (CHECKPOINT)",
  "cache.reason.model_switch": "Смена модели ({detail})",
  "cache.reason.model_switch_plain": "Смена модели",
  "cache.reason.ttl_pause": "Пауза ≥ 5 мин ({detail})",
  "cache.reason.ttl_pause_plain": "Пауза ≥ 5 мин",
  "cache.reason.config_changed": "Изменён локальный конфиг между ходами",
  "cache.reason.system_message": "Вставлено системное сообщение",
  "cache.reason.prefix_shift": "Изменение префикса промпта",

  "session.title": "Итого за сессию",
  "session.line": "{steps} шагов · кэш сэкономил {saved}",
  "session.linePartial": "{steps}+ шагов · кэш сэкономил {saved}+ (только хвост)",
  "session.detail": "Вход {input} · Кэш {cache} · Выход {output}",
  "summary.burnRate": "Скорость роста",
  "summary.session": "Сессия",

  /* v0.3.0 — alerts, handoff, What-If simulator, alert settings, diag dump. */
  "alerts.regionLabel": "Предупреждения о контексте",
  "alerts.badgeTooltip": "Активные предупреждения: {count}",
  "alerts.compaction_near.title": "Компакция при {percent}",
  "alerts.compaction_near.body":
    "Заполнение контекста превысило порог {threshold}%. Соберите handoff до того, как контрольная точка обрежет историю.",
  "alerts.broken_cache.title": "Попадание в prompt-кэш {percent}",
  "alerts.broken_cache.body":
    "{streak} шагов подряд держалось ниже {threshold}%. Префикс промпта отправляется без попаданий в кэш.",
  "alerts.tier_200k.title": "Длинноконтекстный тир ({tokens} токенов)",
  "alerts.tier_200k.body":
    "Промпт превысил 200K токенов, поэтому может действовать тариф длинного контекста.",
  "alerts.heavy_step.title": "Тяжёлый шаг: {delta}",
  "alerts.heavy_step.body": "Последний шаг добавил не менее {threshold} токенов.",
  "alerts.heavy_step.bodyDriver":
    "Последний шаг добавил не менее {threshold} токенов ({driver}).",
  "alerts.action.handoff": "Собрать handoff",
  "alerts.action.cache_diag": "Детали кэша",
  "alerts.action.inspect_messages": "Разобрать сообщения",

  "controls.handoff": "Handoff",
  "controls.whatIf": "What-If",
  "controls.alertsTitle": "Предупреждения",
  "controls.alertsEnabled": "Включить пороговые предупреждения",
  "controls.alertsTier200k": "Предупреждать на тире 200K",
  "controls.alertsCompactionPercent": "Порог компакции, %",
  "controls.alertsHeavyStepTokens": "Токены тяжёлого шага",
  "controls.alertsBrokenCachePercent": "Просадка кэша, %",
  "controls.alertsInvalid":
    "Введите корректное значение (компакция 50–98%, кэш 0–95%, тяжёлый шаг ≥ 0)",
  "controls.cacheIndex": "Индекс корпуса",
  "controls.cacheIndexHint":
    "Пишет JSON-индекс по требованию при открытии панели Corpus; «выкл.» хранит скан только в памяти.",
  "controls.corpus": "Корпус",
  "controls.timeline": "Таймлайн",

  "trace.title": "Таймлайн",
  "trace.close": "Закрыть",
  "trace.refresh": "Обновить",
  "trace.tab.timeline": "Трасса",
  "trace.tab.autopsy": "Разбор компакции",
  "trace.loading": "Читаю таймлайн…",
  "trace.error": "Не удалось прочитать таймлайн.",
  "trace.empty": "В этой БД нет парных шагов.",
  "trace.omitted": "Скрыто {count} старых шагов лимитом в 200.",
  "trace.coverage": "Покрытие: {f11}/{total} шагов с TTFT ({percent}), окон инструментов: {f8}",
  "trace.overlaps": "Перекрытия: {toolModel} модель/инструмент, {stepStart} стартов внутри окна инструмента",
  "trace.ttft": "TTFT",
  "trace.stream": "стрим",
  "trace.tool": "инструмент",
  "trace.overlap": "перекрытие",

  "autopsy.checkpoints": "Чекпоинты",
  "autopsy.none": "В этом транскрипте нет записей CHECKPOINT.",
  "autopsy.delta": "{before} → {after}, сохранено {saved}",
  "autopsy.diff": "Строки: main {main} · full {full} · нет в full {missingInFull} · нет в main {missingInMain}",
  "autopsy.diffUnavailable": "Дифф недоступен: полный транскрипт отсутствует или слишком велик.",
  "autopsy.fullAvailable": "Полный транскрипт доступен: {value}",
  "autopsy.evidence": "Доказательства:",
  "autopsy.yes": "да",
  "autopsy.no": "нет",

  "controls.hygiene": "Гигиена",
  "hygiene.title": "Гигиена контекста",
  "hygiene.close": "Закрыть",
  "hygiene.refresh": "Обновить",
  "hygiene.loading": "Читаю данные гигиены…",
  "hygiene.error": "Не удалось прочитать данные гигиены.",
  "hygiene.tab.waste": "Потери",
  "hygiene.tab.unused": "Неиспользуемое",
  "hygiene.tab.skillTax": "Налог скиллов",
  "waste.coverage": "Вызовы: {calls} по {toolCalls} именам · разбор аргументов: {mapped}",
  "waste.yes": "да",
  "waste.no": "нет (S1 не подтверждён)",
  "waste.repeatsHidden": "Повторы не показываются: пути в аргументах инструментов не проверены (S1).",
  "waste.empty": "В активном окне потерь не найдено.",
  "waste.finding.large_tool_result": "Крупные результаты инструментов",
  "waste.finding.tool_output": "Вывод инструментов",
  "waste.finding.media": "Изображения и медиа",
  "waste.evidence.threshold": "порог {tokens}",
  "waste.evidence.mappedByName": "сопоставлено по имени: {count}",
  "waste.evidence.estimated": "размеры оценены",
  "waste.evidence.generic": "детали доступны",
  "unused.coverage": "Сопоставлено вызовов: {mapped} из {total} · вердикт «не используется» требует ≥{minCalls} вызовов и ≥{minCoverage}% покрытия",
  "unused.skillsUnknown": "Скиллы остаются unknown, пока пути в аргументах не проверены (S1).",
  "unused.empty": "Нет объявленных поверхностей для сравнения.",
  "unused.status.observed": "используется",
  "unused.status.notObserved": "объявлено, не наблюдалось",
  "unused.status.unknown": "неизвестно",
  "skilltax.exact": "Точно (дочерняя строка БД): {tokens}",
  "skilltax.exactUnavailable": "Точная стоимость скиллов недоступна без БД.",
  "skilltax.index": "Индекс: {skills} скиллов · {indexTokens} токенов · чтение тел {bodyTokens}",
  "skilltax.tax": "Оценка налога скиллов: {tokens} ({confidence})",
  "skilltax.rules": "Правила",
  "skilltax.noRules": "Файлы правил не найдены.",
  "skilltax.largeSkills": "Крупные скиллы плагинов (> 16 КиБ)",
  "skilltax.noLargeSkills": "Ни один скилл плагина не превышает 16 КиБ.",

  "controls.taxonomy": "8 групп",
  "taxonomy.title": "Таксономия групп токенов",
  "taxonomy.close": "Закрыть",
  "taxonomy.refresh": "Обновить",
  "taxonomy.loading": "Читаю группы токенов…",
  "taxonomy.error": "Не удалось прочитать группы токенов.",
  "taxonomy.state.ok": "Сопоставление полное",
  "taxonomy.state.unavailable": "Сопоставление недоступно",
  "taxonomy.unavailable":
    "Обнаружен неизвестный тип группы; строки скрыты, а не угаданы.",
  "taxonomy.sumCheck": "Сумма: {parts} из {total} · {ok}",
  "taxonomy.ok": "сходится",
  "taxonomy.notOk": "расхождение",
  "taxonomy.coverage": "Сопоставлено групп: {mapped} из {total}",
  "taxonomy.unattributed": "Без типа (type 0)",
  "taxonomy.groups": "групп: {count}",
  "taxonomy.row.system_prompt": "Системный промпт",
  "taxonomy.row.system_tools": "Системные инструменты",
  "taxonomy.row.rules": "Правила",
  "taxonomy.row.mcp_tools": "MCP-инструменты",
  "taxonomy.row.skills": "Скиллы",
  "taxonomy.row.subagents": "Субагенты",
  "taxonomy.row.chat_messages": "Сообщения чата",
  "taxonomy.row.plugins": "Плагины",

  "controls.efficiency": "Эффективность",
  "controls.miniWindow": "Мини-окно",
  "controls.miniOpening": "Открываю…",
  "controls.miniFailed": "Не удалось открыть мини-окно",
  "mini.pinOnTop": "Поверх окон",
  "mini.unpinOnTop": "Не поверх окон",
  "mini.pinFailed": "Не удалось изменить режим поверх окон",
  "mini.settings": "Настройки мини-окна",
  "mini.back": "Назад",
  "mini.close": "Закрыть",
  "mini.usedPercent": "занято {percent}",
  "mini.sectionsTitle": "Отображаемые блоки",
  "mini.section.bar": "Полоса контекста",
  "mini.section.categories": "Разбивка по категориям",
  "mini.section.badges": "Бейджи Точно / Оценка",
  "mini.section.scale": "Переключатель Сжатие / Окно",
  "mini.section.cache": "Попадания в кэш",
  "mini.section.alerts": "Предупреждения",
  "mini.section.controls": "Выбор и закрепление чата",
  "mini.section.growth": "Рост контекста",
  "mini.section.cacheDetails": "Кеш, сжатие и сессия",
  "mini.section.heavySteps": "Топ-5 тяжёлых шагов",
  "mini.section.toolsPanel": "Инструменты (Handoff, What-If, Corpus…)",
  "mini.section.fullSettings": "Настройки Context Tally",
  "mini.barStyle": "Вид шкалы",
  "mini.windowTitle": "Окно",
  "mini.onTopLabel": "Поверх окон",
  "mini.onTop.smart": "Antigravity",
  "mini.onTop.always": "Всегда",
  "mini.onTop.off": "Выкл",
  "mini.hideBorder": "Скрыть системную рамку",
  "mini.scale.native": "Окно",
  "mini.cacheCompact": "Ход {last} · Окно {window}",
  "efficiency.title": "Эффективность модели",
  "efficiency.close": "Закрыть",
  "efficiency.refresh": "Обновить",
  "efficiency.loading": "Чтение данных об эффективности…",
  "efficiency.error": "Не удалось прочитать данные об эффективности.",
  "efficiency.partial": "Неполные данные сессии: значения — нижняя оценка (inferred).",
  "efficiency.tokensPerStep": "Токенов на шаг планировщика",
  "efficiency.cacheShare": "Доля кэша",
  "efficiency.tpsCoverage": "Покрытие TPS",
  "efficiency.tpsP50": "Медиана TPS: {value}",
  "efficiency.coverage": "{n} из {total} пар",
  "efficiency.confidence.exact": "точно",
  "efficiency.confidence.inferred": "оценка",
  "efficiency.confidence.unavailable": "н/д",
  "efficiency.advisor.more_efficient": "Эффективнее",
  "efficiency.advisor.less_efficient": "Менее эффективно",
  "efficiency.advisor.neutral": "В пределах нормы",
  "efficiency.code.within_goals": "В рамках целей",
  "efficiency.code.tokens_per_step_high": "Много токенов на шаг",
  "efficiency.code.cache_share_low": "Низкая доля кэша",
  "efficiency.code.tps_coverage_low": "Низкое покрытие TPS",
  "efficiency.code.mixed": "Нарушено несколько целей",
  "efficiency.code.insufficient_data": "Недостаточно данных",
  "efficiency.goal.tokens_per_step_max": "Макс. токенов на шаг",
  "efficiency.goal.cache_share_min": "Мин. доля кэша",
  "efficiency.goal.tps_coverage_min": "Мин. покрытие TPS",
  "efficiency.status.ok": "норма",
  "efficiency.status.warn": "внимание",
  "efficiency.status.breach": "нарушено",
  "efficiency.status.unset": "не задано",
  "efficiency.status.unavailable": "н/д",
  "efficiency.goalRow": "{observed} · порог {threshold}",
  "efficiency.goalRowUnset": "{observed} · порог не задан",
  "efficiency.defaults":
    "Цели не заданы: по умолчанию 50K токенов/шаг, 30% доли кэша и 20% покрытия TPS.",

  "corpus.title": "Обзор корпуса",
  "corpus.close": "Закрыть",
  "corpus.refresh": "Обновить",
  "corpus.loading": "Сканирую корпус…",
  "corpus.error": "Не удалось просканировать корпус.",
  "corpus.state.ready": "Индекс актуален",
  "corpus.state.partial": "Частичный скан",
  "corpus.state.disabled": "Мульти-сессии отключены",
  "corpus.dbs": "Базы",
  "corpus.dbsShort": "БД",
  "corpus.recorded": "Записано",
  "corpus.tokens": "Токены групп",
  "corpus.untyped": "Нетипизированные",
  "corpus.index": "Индекс: попаданий {hits} · декодировано {decoded} · устарело {stale} · {mode}",
  "corpus.mode.auto": "по требованию",
  "corpus.mode.off": "только память",
  "corpus.coverage": "Покрытие: {withGroups} из {total} баз имеют группы токенов",
  "corpus.retry": "Скан ограничен: повтор через {seconds} с.",
  "corpus.byModel": "По моделям",
  "corpus.modelUnknown": "Модель неизвестна",
  "corpus.empty": "Группы токенов не найдены.",

  "handoff.title": "Перенос контекста",
  "handoff.close": "Закрыть",
  "handoff.modeLabel": "Режим",
  "handoff.mode.standard": "Стандартный",
  "handoff.mode.structural": "Структурный (без цитат)",
  "handoff.scopeLabel": "Охват",
  "handoff.scope.conversation": "Беседа",
  "handoff.scope.group": "Группа",
  "handoff.loading": "Сборка сводки для переноса…",
  "handoff.error": "Не удалось собрать сводку для переноса.",
  "handoff.empty": "Для этого диалога пока нет содержимого для переноса.",
  "handoff.tokensBadge": "~{tokens} токенов",
  "handoff.zeroLlmBadge": "0 токенов модели",
  "handoff.redactedBadge": "Скрыто секретов: {count}",
  "handoff.truncatedBadge": "Обрезано до 1 МиБ ({bytes} байт)",
  "handoff.metaCounts": "{files} файлов · {commands} команд · {artifacts} артефактов",
  "handoff.membersBadge": "Участников: {count}",
  "handoff.groupMeta": "Прямых детей: {children} · источник: {source}",
  "handoff.groupSource.summaries": "сводки",
  "handoff.groupSource.manifests": "манифесты",
  "handoff.groupSource.none": "нет",
  "handoff.storedPathLabel": "Файл бандла",
  "handoff.copyPath": "Копировать путь",
  "handoff.pathCopied": "Путь к бандлу скопирован в буфер",
  "handoff.storedHint":
    "Групповой бандл превышает инлайн-лимит. Отредактированный JSON записан в каталог данных плагина; скопируйте путь ниже, чтобы открыть его.",
  "handoff.memberAll": "Все участники",
  "handoff.memberSelectAria": "Handoff только этого участника",
  "handoff.copy": "Копировать handoff",
  "handoff.copied": "Handoff скопирован в буфер",
  "handoff.copyFailed": "Буфер недоступен — скопируйте из поля предпросмотра",
  "handoff.startNewChat": "Новый чат",
  "handoff.newChatSent": "Handoff отправлен в фоновый чат",
  "handoff.backgroundChatId": "Фоновая беседа: {id}",
  "handoff.newChatFallback": "Не удалось открыть новый чат — handoff скопирован в буфер",
  "handoff.askAiSummary": "Попросить ИИ о сводке",
  "handoff.aiSummarySent": "Запрос сводки отправлен в этот чат",
  "handoff.aiSummaryFailed": "Не удалось отправить запрос сводки",
  "handoff.aiHintRecommended": "Удачный момент ({percent}): запрос ещё помещается до компакции.",
  "handoff.aiHintHighFill": "При заполнении {percent} сам запрос может вызвать контрольную точку.",
  "handoff.aiPrompt":
    "Составь сводку этого диалога, которую можно вставить в новый чат и продолжить ту же задачу. Используй разделы и держи каждый коротким и фактическим: 1) Цель — чего мы добиваемся; 2) Сделанная работа — что уже готово; 3) Ключевые файлы и решения — пути и причины выбора; 4) Текущее состояние и открытые вопросы — что работает, что сломано, что осталось; 5) Конкретный следующий шаг — одно следующее действие. Без вступлений, без пересказа этой просьбы и без длинных дампов кода.",
  "handoff.aiPromptFill": "Текущее заполнение контекста: {percent} (~{tokens} токенов).",

  "whatif.title": "Оптимизатор What-If",
  "whatif.close": "Закрыть",
  "whatif.disclaimer": "Симуляция только для чтения · прогноз — оценка, а не экономия",
  "whatif.reset": "Сброс",
  "whatif.baseline.manual": "Своя база сравнения",
  "whatif.baseline.measured": "Измеренная база: {tokens}",
  "whatif.baseline.aria": "Токены базового промпта",
  "whatif.baseline.invalid": "Целое число токенов, 0 или больше",
  "whatif.baseline.none": "Измеренная база недоступна",
  "whatif.loading": "Загрузка каталога конфигурации…",
  "whatif.error": "Не удалось загрузить каталог What-If.",
  "whatif.empty": "Нечего симулировать: плагины, MCP-серверы, навыки и файлы правил не найдены.",
  "whatif.savingsZero": "Симулированных изменений пока нет",
  "whatif.savingsPositive": "Оценка изменения: −{tokens}",
  "whatif.savingsNegative": "Оценка изменения: +{tokens}",
  "whatif.projected": "Прогноз промпта: {tokens} ({percent} от бюджета)",
  "whatif.projectedNoLimit": "Прогноз промпта: {tokens}",
  "whatif.changesCount": "Симулированных изменений: {count}",
  "whatif.section.plugins": "Плагины",
  "whatif.section.mcp": "MCP-серверы",
  "whatif.section.skills": "Навыки",
  "whatif.section.meta": "Правила и мета",
  "whatif.sectionEmpty": "Здесь пусто",
  "whatif.pluginSummary": "{skills} навыков · {servers} MCP-серверов",
  "whatif.disabledByPlugin": "Отключено вместе с плагином {plugin}",
  "whatif.modeLazy": "Lazy",
  "whatif.modeEager": "Eager",
  "whatif.modeToggleAria": "Переключить {name} в режим {mode}",
  "whatif.copyName": "Копировать имя",
  "whatif.openFile": "Открыть файл",
  "whatif.copiedName": "Скопировано: {name}",
  "whatif.scope.global": "Глобально",
  "whatif.scope.workspace": "Воркспейс",

  "footer.copyDiag": "Копировать диагностику",
  "footer.diagCopied": "Диагностика скопирована",
  "footer.diagFailed": "Не удалось скопировать диагностику",

  /* v0.3.1 — machine-readable degradation warnings shown in the header note. */
  "warning.db_read_failed":
    "Не удалось прочитать БД диалога; показаны оценки по логу.",
  "warning.transcript_read_failed":
    "Не удалось прочитать лог диалога; ожидание повтора.",
  "warning.db_groups_unmapped":
    "Группы токенов БД имеют неизвестную схему; используется оценка.",
  "warning.db_groups_unreadable":
    "Не удалось разобрать группы токенов БД; используется оценка.",
  "warning.db_groups_untyped":
    "Нетипизированные группы БД учтены отдельно от пяти категорий.",
  "warning.db_schema_changed":
    "Схема БД диалога изменилась; точные числа не показываются.",
  "warning.cache_index_unavailable":
    "Каталог плагина недоступен для записи; индекс корпуса хранится в памяти сессии.",
  "warning.multi_session_disabled":
    "История всех бесед требует Node 22.13+ или сохранённого индекса; измеряется только этот чат.",
  "warning.index_stale":
    "Индекс корпуса устарел; изменённые БД перечитаны.",
};

/** Picks the dictionary for a locale; unknown values fall back to English. */
export function messagesFor(locale: Language | string | null | undefined): Record<MessageKey, string> {
  return locale === "ru" ? RU_MESSAGES : EN_MESSAGES;
}

/** Looks up one message, interpolating `{placeholder}` tokens. */
export function t(
  locale: Language | string | null | undefined,
  key: MessageKey,
  params?: Record<string, string | number>,
): string {
  const template = messagesFor(locale)[key];
  if (params === undefined) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

/* -------------------------------------------------------------------------- */
/* Host surface                                                               */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `true` when the view is rendering the opt-in inline chat card.
 *
 * Two signals are trusted, in order:
 *
 * 1. `payload.surface === "inline"` — set by `show_context_inline`, the
 *    deterministic 100% signal;
 * 2. a finite, positive `hostContext.containerDimensions.maxHeight` — the host
 *    only passes a bounded height for inline frames.
 *
 * `hostContext.displayMode === "inline"` is deliberately **not** a signal:
 * Antigravity sends it on every surface, including the full dashboard.
 */
export function isInlineSurface(
  payload: { surface?: string } | null | undefined,
  hostContext: unknown,
): boolean {
  if (payload?.surface === "inline") return true;
  if (!isPlainObject(hostContext)) return false;

  const dimensions = hostContext.containerDimensions;
  if (!isPlainObject(dimensions)) return false;

  const maxHeight = dimensions.maxHeight;
  return typeof maxHeight === "number" && Number.isFinite(maxHeight) && maxHeight > 0;
}

/* -------------------------------------------------------------------------- */
/* Background chat result metadata                                            */
/* -------------------------------------------------------------------------- */

/** `_meta` key Antigravity uses for the `ui/message` routing hints. */
const ANTIGRAVITY_MESSAGE_META = "com.google.antigravity/message";

/** Ids are opaque; anything longer than this is a host bug, not an id. */
const MAX_CONVERSATION_ID_LENGTH = 256;

/**
 * Pulls the background conversation id out of a `ui/message` result.
 *
 * The SDK result schema is passthrough, so a host may return the id under
 * `_meta["com.google.antigravity/message"].conversationId`. Anything else
 * (missing, malformed, control characters, an unreasonable length) yields
 * `null` and the caller keeps its neutral "sent to a background chat" text.
 * Pure and DOM-free: unit-testable without a browser.
 */
export function extractBackgroundConversationId(result: unknown): string | null {
  if (!isPlainObject(result)) return null;

  const meta = result["_meta"];
  if (!isPlainObject(meta)) return null;

  const message = meta[ANTIGRAVITY_MESSAGE_META];
  if (!isPlainObject(message)) return null;

  const raw = message["conversationId"];
  if (typeof raw !== "string") return null;

  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CONVERSATION_ID_LENGTH) return null;
  // Control characters (including newlines and NUL) never belong in an id and
  // would make the status line hard to read or copy.
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;

  return trimmed;
}

/** Minimal shape of a `ui/message` result the F.7 helper reads. */
export type BackgroundChatResult = {
  /** F-7 contract: the host may report the chat id at the top level. */
  conversationId?: string;
  _meta?: unknown;
};

/**
 * Background chat id from a `ui/message` result (F.7).
 *
 * Prefers the top-level `conversationId` the contract allows and falls back to
 * the documented `_meta["com.google.antigravity/message"].conversationId`.
 * Both candidates go through {@link extractBackgroundConversationId}, so
 * trimming, control-character and length rules stay in one place.
 */
export function backgroundConversationId(
  result: BackgroundChatResult | null | undefined,
): string | null {
  if (result === null || result === undefined) return null;
  if (typeof result.conversationId === "string") {
    const direct = extractBackgroundConversationId({
      _meta: { [ANTIGRAVITY_MESSAGE_META]: { conversationId: result.conversationId } },
    });
    if (direct !== null) return direct;
  }
  return extractBackgroundConversationId(result);
}

/* -------------------------------------------------------------------------- */
/* Structured tool results                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Localised sentence for a machine-readable degraded-data warning.
 *
 * The switch is exhaustive over {@link WarningCode}, so a new code becomes a
 * compile error here instead of a silently missing line in the header note.
 */
export function formatWarningCode(
  locale: Language | string | null | undefined,
  code: WarningCode,
): string {
  switch (code) {
    case "db_read_failed":
      return t(locale, "warning.db_read_failed");
    case "transcript_read_failed":
      return t(locale, "warning.transcript_read_failed");
    case "db_groups_unmapped":
      return t(locale, "warning.db_groups_unmapped");
    case "db_groups_unreadable":
      return t(locale, "warning.db_groups_unreadable");
    case "db_groups_untyped":
      return t(locale, "warning.db_groups_untyped");
    case "db_schema_changed":
      return t(locale, "warning.db_schema_changed");
    case "cache_index_unavailable":
      return t(locale, "warning.cache_index_unavailable");
    case "multi_session_disabled":
      return t(locale, "warning.multi_session_disabled");
    case "index_stale":
      return t(locale, "warning.index_stale");
  }
}

/** Discriminated shapes one tool result can carry in `structuredContent`. */
export type ClassifiedToolResult =
  | { kind: "payload"; payload: ContextTallyPayload }
  | { kind: "unchanged"; payload: ContextTallyUnchanged }
  | { kind: "category"; payload: CategoryDrilldownPayload }
  | { kind: "cache"; payload: CacheDiagnosticsPayload }
  | { kind: "what_if"; payload: WhatIfCatalogPayload }
  | { kind: "env"; payload: DiagnosticInfoPayload }
  | { kind: "handoff"; payload: HandoffSummaryPayload }
  | { kind: "handoff_bundle"; payload: HandoffBundlePayload }
  | { kind: "corpus"; payload: CorpusPayload }
  | { kind: "trace"; payload: TracePayload }
  | { kind: "autopsy"; payload: AutopsyPayload }
  | { kind: "cache_dynamics"; payload: CacheDynamicsPayload }
  | { kind: "waste"; payload: WastePayload }
  | { kind: "unused"; payload: UnusedPayload }
  | { kind: "skill_tax"; payload: SkillTaxPayload }
  | { kind: "taxonomy"; payload: TaxonomyPayload }
  | { kind: "efficiency"; payload: ModelEfficiencyPayload }
  | { kind: "unknown" };

/**
 * Single dispatcher from a raw `structuredContent` value to its known shape.
 *
 * Every component used to carry its own duck-typing guard; one ordered
 * classifier keeps them from drifting apart. The specific payloads
 * (`category`, `cache`, `what_if`, `env`, `handoff`) are recognised only on a
 * matching `schemaVersion` — an unknown version is not trusted enough to be
 * rendered. The full snapshot is deliberately matched on
 * `typeof schemaVersion === "number"`, so `applyPayload` can keep showing the
 * `status.schemaMismatch` banner instead of degrading to "no data".
 */
export function classifyToolResult(value: unknown): ClassifiedToolResult {
  if (!isPlainObject(value)) return { kind: "unknown" };

  const schemaVersion = value.schemaVersion;
  const schemaMatches = schemaVersion === SCHEMA_VERSION;

  if (
    value.unchanged === true &&
    typeof value.revision === "string" &&
    (schemaVersion === undefined || schemaMatches)
  ) {
    return { kind: "unchanged", payload: value as unknown as ContextTallyUnchanged };
  }

  if (schemaMatches && value.kind === "category" && Array.isArray(value.items)) {
    return { kind: "category", payload: value as unknown as CategoryDrilldownPayload };
  }

  if (schemaMatches && value.kind === "cache" && Array.isArray(value.drops)) {
    return { kind: "cache", payload: value as unknown as CacheDiagnosticsPayload };
  }

  if (
    schemaMatches &&
    value.kind === "what_if" &&
    Array.isArray(value.plugins) &&
    Array.isArray(value.mcpServers) &&
    Array.isArray(value.skills) &&
    Array.isArray(value.metaFiles)
  ) {
    return { kind: "what_if", payload: value as unknown as WhatIfCatalogPayload };
  }

  if (schemaMatches && value.kind === "env" && typeof value.text === "string") {
    return { kind: "env", payload: value as unknown as DiagnosticInfoPayload };
  }

  // The group bundle is matched **before** the single-conversation handoff:
  // both carry `mode`, and an inline bundle also carries a Markdown string.
  if (
    schemaMatches &&
    value.kind === "handoff_bundle" &&
    value.scope === "group" &&
    Array.isArray(value.members) &&
    Array.isArray(value.sections) &&
    typeof value.inline === "boolean" &&
    (value.markdown === null || typeof value.markdown === "string")
  ) {
    return { kind: "handoff_bundle", payload: value as unknown as HandoffBundlePayload };
  }

  if (
    schemaMatches &&
    (value.mode === "standard" || value.mode === "structural") &&
    typeof value.markdown === "string"
  ) {
    return { kind: "handoff", payload: value as unknown as HandoffSummaryPayload };
  }

  if (
    schemaMatches &&
    value.kind === "corpus" &&
    typeof value.state === "string" &&
    isPlainObject(value.totals)
  ) {
    return { kind: "corpus", payload: value as unknown as CorpusPayload };
  }

  if (schemaMatches && value.kind === "trace" && Array.isArray(value.steps)) {
    return { kind: "trace", payload: value as unknown as TracePayload };
  }

  if (
    schemaMatches &&
    value.kind === "autopsy" &&
    value.status === "inferred" &&
    Array.isArray(value.checkpoints)
  ) {
    return { kind: "autopsy", payload: value as unknown as AutopsyPayload };
  }

  if (
    schemaMatches &&
    value.kind === "cache_dynamics" &&
    Array.isArray(value.steps) &&
    isPlainObject(value.ttl)
  ) {
    return {
      kind: "cache_dynamics",
      payload: value as unknown as CacheDynamicsPayload,
    };
  }

  if (schemaMatches && value.kind === "waste" && Array.isArray(value.findings)) {
    return { kind: "waste", payload: value as unknown as WastePayload };
  }

  if (
    schemaMatches &&
    value.kind === "unused" &&
    Array.isArray(value.items) &&
    isPlainObject(value.coverage)
  ) {
    return { kind: "unused", payload: value as unknown as UnusedPayload };
  }

  if (
    schemaMatches &&
    value.kind === "skill_tax" &&
    isPlainObject(value.index) &&
    isPlainObject(value.tax)
  ) {
    return { kind: "skill_tax", payload: value as unknown as SkillTaxPayload };
  }

  if (
    schemaMatches &&
    value.kind === "taxonomy" &&
    Array.isArray(value.rows) &&
    isPlainObject(value.sumCheck)
  ) {
    return { kind: "taxonomy", payload: value as unknown as TaxonomyPayload };
  }

  if (
    schemaMatches &&
    value.kind === "efficiency" &&
    isPlainObject(value.tokensPerStep) &&
    isPlainObject(value.cacheShare) &&
    isPlainObject(value.tpsCoverage) &&
    isPlainObject(value.advisor) &&
    Array.isArray(value.goals)
  ) {
    return { kind: "efficiency", payload: value as unknown as ModelEfficiencyPayload };
  }

  if (
    typeof schemaVersion === "number" &&
    typeof value.status === "string" &&
    Array.isArray(value.categories)
  ) {
    return { kind: "payload", payload: value as unknown as ContextTallyPayload };
  }

  return { kind: "unknown" };
}

/* -------------------------------------------------------------------------- */
/* Handoff request and view helpers                                           */
/* -------------------------------------------------------------------------- */

/** Inputs of one `build_handoff_summary` call. */
export type HandoffToolArgsInput = {
  mode: HandoffMode;
  locale: Language;
  scope: HandoffScope;
  conversationId?: string | null;
  includeTranscript?: boolean;
  memberId?: string | null;
};

/**
 * Builds the arguments for `build_handoff_summary`.
 *
 * `memberId` and `includeTranscript` are group-only: the server ignores them
 * for a single conversation, so the caller never sends them there. Structural
 * mode forces transcripts off, matching the server contract.
 */
export function buildHandoffToolArgs(input: HandoffToolArgsInput): Record<string, unknown> {
  const args: Record<string, unknown> = {
    mode: input.mode,
    locale: input.locale,
    scope: input.scope,
  };

  const conversationId = input.conversationId?.trim() ?? "";
  if (conversationId.length > 0) args.conversationId = conversationId;

  if (input.scope === "group") {
    args.includeTranscript =
      input.mode === "structural" ? false : input.includeTranscript !== false;
    const memberId = input.memberId?.trim() ?? "";
    if (memberId.length > 0) args.memberId = memberId;
  }

  return args;
}

/** How the panel should present one handoff payload (DOM-free). */
export type HandoffViewPlan = {
  /** Textarea value / copy source, or `null` when nothing is inline. */
  markdown: string | null;
  /** Absolute path of the stored bundle inside the plugin data directory. */
  storedPath: string | null;
  showMarkdown: boolean;
  showEmpty: boolean;
  showStoredPath: boolean;
};

/**
 * Splits "payload has text", "payload was stored on disk" and "payload is
 * really empty".
 *
 * A bundle persisted because it exceeded the inline limit has `markdown:null`;
 * that is a normal outcome, so it must not surface as `handoff.empty`.
 */
export function resolveHandoffView(
  payload: HandoffSummaryPayload | HandoffBundlePayload,
): HandoffViewPlan {
  const bundle = "kind" in payload && payload.kind === "handoff_bundle" ? payload : null;
  const markdown = payload.markdown;
  const storedPath = bundle?.storedPath ?? null;
  const hasText = typeof markdown === "string" && markdown.trim().length > 0;

  return {
    markdown,
    storedPath,
    showMarkdown: hasText,
    // Only an inline payload can be empty; `null` means stored mode.
    showEmpty: markdown !== null && !hasText,
    showStoredPath: storedPath !== null && storedPath.length > 0,
  };
}

/* -------------------------------------------------------------------------- */
/* Efficiency labels                                                          */
/* -------------------------------------------------------------------------- */

/** Localised verdict code ("Low cache share", "Mixed", ...). */
export function efficiencyAdvisorText(
  locale: Language | string | null | undefined,
  code: AdvisorCode,
): string {
  return t(locale, `efficiency.code.${code}` as MessageKey);
}

/** Localised direction of the verdict. */
export function efficiencyDirectionText(
  locale: Language | string | null | undefined,
  direction: "more_efficient" | "less_efficient" | "neutral",
): string {
  return t(locale, `efficiency.advisor.${direction}` as MessageKey);
}

/** Localised goal name. */
export function efficiencyGoalText(
  locale: Language | string | null | undefined,
  id: EfficiencyGoalId,
): string {
  return t(locale, `efficiency.goal.${id}` as MessageKey);
}

/** Localised goal status (`ok`, `warn`, `breach`, `unset`, `unavailable`). */
export function efficiencyStatusText(
  locale: Language | string | null | undefined,
  status: "ok" | "warn" | "breach" | "unset" | "unavailable",
): string {
  return t(locale, `efficiency.status.${status}` as MessageKey);
}

/* -------------------------------------------------------------------------- */
/* Numbers                                                                    */
/* -------------------------------------------------------------------------- */

function trimFraction(value: string): string {
  return value.includes(".") ? value.replace(/\.?0+$/, "") : value;
}

/** `0` → `0`, `999` → `999`, `12345` → `12.3K`, `1048576` → `1.05M`. */
export function formatTokens(tokens: number | null | undefined): string {
  if (typeof tokens !== "number" || !Number.isFinite(tokens)) return DASH;
  const rounded = Math.round(tokens);
  const magnitude = Math.abs(rounded);
  if (magnitude < 1_000) return String(rounded);
  // At `999.95K` the K form gains a 4th digit (`1000K`) — jump to M one tier early.
  if (magnitude < 999_950) return `${trimFraction((rounded / 1_000).toFixed(1))}K`;
  return `${trimFraction((rounded / 1_000_000).toFixed(2))}M`;
}

/**
 * Signed token delta for the header badge: `+14.2K`, `-1.5K`, `0`.
 *
 * A rounded-to-zero delta renders as `0`, never `-0`; missing values use
 * {@link DASH} so the badge can be omitted instead of lying.
 */
export function formatDeltaTokens(tokens: number | null | undefined): string {
  if (typeof tokens !== "number" || !Number.isFinite(tokens)) return DASH;
  const rounded = Math.round(tokens);
  if (rounded === 0) return "0";
  const formatted = formatTokens(rounded);
  return rounded > 0 ? `+${formatted}` : formatted;
}

/** `0.225` → `22.5%`, `0` → `0%`, `null` → `—`. */
export function formatPercent(
  fraction: number | null | undefined,
  digits = 1,
): string {
  if (typeof fraction !== "number" || !Number.isFinite(fraction)) return DASH;
  const places = Number.isFinite(digits) ? Math.min(3, Math.max(0, Math.floor(digits))) : 1;
  return `${trimFraction((fraction * 100).toFixed(places))}%`;
}

/** Locale-aware relative time for the conversation timestamp. */
export function formatRelativeTime(
  iso: string | null | undefined,
  locale: Language | string | null | undefined,
  nowMs = Date.now(),
): string {
  if (typeof iso !== "string" || iso.length === 0) return DASH;
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return DASH;

  const deltaMs = Math.max(0, nowMs - timestamp);
  const minutes = Math.floor(deltaMs / 60_000);
  if (minutes < 1) return t(locale, "time.justNow");
  if (minutes < 60) return t(locale, "time.minutesAgo", { count: minutes });

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t(locale, "time.hoursAgo", { count: hours });

  return t(locale, "time.daysAgo", { count: Math.floor(hours / 24) });
}

/* -------------------------------------------------------------------------- */
/* Sparkline (burn rate)                                                      */
/* -------------------------------------------------------------------------- */

/** One plotted point of the burn-rate sparkline. */
export type SparklinePointCoord = {
  x: number;
  y: number;
  stepIndex: number;
  totalTokens: number;
  deltaTokens: number;
  isSpike: boolean;
};

/** Everything `SparklineCard` needs to draw the series with plain SVG nodes. */
export type SparklineGeometry = {
  points: SparklinePointCoord[];
  polyline: string;
  areaPolygon: string;
  maxYTokens: number;
  thresholdY: number | null;
};

/**
 * Median of a list of numbers, or `null` when there are none.
 *
 * Even-length lists average the two middle values. The input is never mutated:
 * the list is copied before sorting.
 */
function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Y coordinate of a horizontal threshold line, or `null` when it cannot be drawn. */
export function sparklineThresholdY(
  tokens: number | null | undefined,
  maxYTokens: number,
  height: number,
  padY = 6,
): number | null {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (!Number.isFinite(maxYTokens) || maxYTokens <= 0) return null;
  if (!Number.isFinite(height) || height <= 0) return null;
  const innerH = Math.max(1, height - padY * 2);
  const ratio = Math.min(1, Math.max(0, tokens / maxYTokens));
  return padY + (1 - ratio) * innerH;
}

/**
 * Lays the burn-rate series out inside the SVG viewBox.
 *
 * `capTokens` only widens the Y scale (so the compaction threshold stays on
 * screen); it is never used to clip the data. Points whose delta exceeds
 * 2.5× the median positive delta are flagged as spikes.
 */
export function computeSparklinePoints(
  series: readonly BurnRatePoint[],
  width: number,
  height: number,
  capTokens: number | null,
): SparklineGeometry {
  const empty: SparklineGeometry = {
    points: [],
    polyline: "",
    areaPolygon: "",
    maxYTokens: 0,
    thresholdY: null,
  };
  if (
    series.length < 2 ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return empty;
  }

  const padX = 4;
  const padY = 6;
  const innerW = Math.max(1, width - padX * 2);
  const innerH = Math.max(1, height - padY * 2);

  let maxSeries = 0;
  for (const point of series) {
    if (Number.isFinite(point.totalTokens) && point.totalTokens > 0) {
      maxSeries = Math.max(maxSeries, point.totalTokens);
    }
  }
  const cap =
    capTokens !== null && Number.isFinite(capTokens) && capTokens > 0 ? capTokens : 0;
  const maxYTokens = Math.max(maxSeries, cap, 1);

  const positiveDeltas: number[] = [];
  for (let index = 1; index < series.length; index += 1) {
    const delta = series[index].deltaTokens;
    if (Number.isFinite(delta) && delta > 0) positiveDeltas.push(delta);
  }
  const medianDelta = medianOf(positiveDeltas);

  const points: SparklinePointCoord[] = series.map((point, index) => {
    const clampedTokens =
      Number.isFinite(point.totalTokens) && point.totalTokens > 0 ? point.totalTokens : 0;
    return {
      x: padX + (index / (series.length - 1)) * innerW,
      y: padY + (1 - Math.min(1, clampedTokens / maxYTokens)) * innerH,
      stepIndex: point.stepIndex,
      totalTokens: clampedTokens,
      deltaTokens: point.deltaTokens,
      isSpike:
        index > 0 &&
        medianDelta !== null &&
        medianDelta > 0 &&
        point.deltaTokens > 2.5 * medianDelta,
    };
  });

  const polyline = points
    .map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`)
    .join(" ");
  const bottomY = (padY + innerH).toFixed(1);
  const first = points[0];
  const last = points[points.length - 1];
  const areaPolygon = `${first.x.toFixed(1)},${bottomY} ${polyline} ${last.x.toFixed(1)},${bottomY}`;

  return {
    points,
    polyline,
    areaPolygon,
    maxYTokens,
    thresholdY: cap > 0 ? sparklineThresholdY(cap, maxYTokens, height, padY) : null,
  };
}

/* -------------------------------------------------------------------------- */
/* Labels                                                                     */
/* -------------------------------------------------------------------------- */

/** Category labels are keyed by their payload id. */
export function categoryLabel(
  locale: Language | string | null | undefined,
  id: BreakdownCategory["id"],
): string {
  return t(locale, `category.${id}` as MessageKey);
}

/** Localised label for an effective-limit source. */
export function limitSourceLabel(
  locale: Language | string | null | undefined,
  source: EffectiveLimitSource,
): string {
  return t(locale, `source.${source}` as MessageKey);
}

/** Localised label for a Top-5 step kind. */
export function stepKindLabel(
  locale: Language | string | null | undefined,
  kind: TopHeavyStepKind,
): string {
  return t(locale, `kind.${kind}` as MessageKey);
}

/**
 * Accuracy badge for the current payload.
 *
 * Order matters: the empty/post-compaction states describe the whole snapshot,
 * the source badge only describes the numbers. `dataMode`/`dbStatus` are the
 * v0.5.0 contract (five database states plus the exact path); payloads written
 * before v0.5.0 fall back to the `breakdownSource` rules.
 */
export function accuracyBadge(
  locale: Language | string | null | undefined,
  payload: Pick<
    ContextTallyPayload,
    "status" | "breakdownSource" | "generation" | "totalPromptTokens"
  > & {
    dataMode?: ContextTallyPayload["dataMode"];
    dbStatus?: ContextTallyPayload["dbStatus"];
  },
): { label: string; tone: "exact" | "estimated" | "muted" } {
  switch (payload.status) {
    case "empty":
      return { label: t(locale, "accuracy.empty"), tone: "muted" };
    case "post_compaction":
      return { label: t(locale, "accuracy.postCompaction"), tone: "muted" };
    case "partial":
      return { label: t(locale, "accuracy.partial"), tone: "estimated" };
    case "no_tokens":
      return { label: t(locale, "accuracy.legacy"), tone: "muted" };
    default:
      break;
  }

  if (payload.dataMode === "exact_db") {
    return { label: t(locale, "accuracy.exact"), tone: "exact" };
  }
  if (payload.dataMode === "transcript_fallback") {
    switch (payload.dbStatus) {
      case "read_failed":
        return { label: t(locale, "accuracy.dbReadFailed"), tone: "muted" };
      case "sqlite_unavailable":
        return { label: t(locale, "accuracy.transcriptNode"), tone: "estimated" };
      case "absent":
        return { label: t(locale, "accuracy.transcriptNoDb"), tone: "estimated" };
      case "empty":
        return { label: t(locale, "accuracy.dbEmpty"), tone: "estimated" };
      case "ok":
      default:
        return { label: t(locale, "accuracy.dbGroupsMissing"), tone: "estimated" };
    }
  }

  if (payload.breakdownSource === "exact_db") {
    return { label: t(locale, "accuracy.exact"), tone: "exact" };
  }
  if (payload.breakdownSource === "estimated") {
    return {
      label:
        payload.generation === "gen1"
          ? t(locale, "accuracy.legacy")
          : t(locale, "accuracy.estimated"),
      tone: "estimated",
    };
  }
  return { label: t(locale, "accuracy.none"), tone: "muted" };
}

/**
 * Tooltip for one provenance block: source, basis, group coverage and the
 * timestamp of the underlying data. Kept compact because it sits on a badge.
 */
export function provenanceTooltip(
  locale: Language | string | null | undefined,
  provenance: Provenance,
): string {
  const source = t(locale, `provenance.source.${provenance.source}` as MessageKey);
  const basis = t(locale, `provenance.basis.${provenance.basis}` as MessageKey);
  const asOf = provenance.asOf.slice(0, 16).replace("T", " ");
  const coverage = provenance.coverage;
  return coverage === null
    ? t(locale, "provenance.noCoverage", { source, basis, asOf })
    : t(locale, "provenance.tooltip", {
        source,
        basis,
        n: coverage.n,
        total: coverage.total,
        asOf,
      });
}

/** Human-readable status used by the header banner and the copied report. */
export function statusHeadline(
  locale: Language | string | null | undefined,
  status: ContextTallyStatus,
): string {
  switch (status) {
    case "empty":
      return t(locale, "summary.emptyState");
    case "post_compaction":
      return t(locale, "summary.postCompactionState");
    case "no_tokens":
      return t(locale, "summary.noTokensState");
    case "partial":
      return t(locale, "summary.partialState");
    default:
      return "";
  }
}

/* -------------------------------------------------------------------------- */
/* Clipboard / model-context report                                           */
/* -------------------------------------------------------------------------- */

/** The denominator a scale toggle currently points at. */
export function scaleLimit(
  payload: Pick<ContextTallyPayload, "effectiveLimitTokens" | "nativeWindowTokens">,
  scale: "compaction" | "native",
): number | null {
  if (scale === "native") {
    return payload.nativeWindowTokens ?? payload.effectiveLimitTokens;
  }
  return payload.effectiveLimitTokens ?? payload.nativeWindowTokens;
}

/** Remaining tokens before the next compaction, or `null` when unknown. */
export function remainingBeforeCompaction(
  payload: Pick<ContextTallyPayload, "totalPromptTokens" | "effectiveLimitTokens">,
): number | null {
  if (payload.totalPromptTokens === null || payload.effectiveLimitTokens === null) {
    return null;
  }
  return Math.max(0, payload.effectiveLimitTokens - payload.totalPromptTokens);
}

/**
 * Builds the plain-text report used by both "Copy `/context`" and
 * `updateModelContext`.
 *
 * Only payload fields are used, so the output is already redacted: titles are
 * sanitized on the server and Top-5 labels never carry raw message text.
 */
export function formatContextSummaryText(
  payload: ContextTallyPayload,
  locale: Language | string | null | undefined,
): string {
  const lines: string[] = [];
  const title = payload.conversation?.title ?? t(locale, "summary.title");
  lines.push(`${t(locale, "summary.title")} — ${title}`);
  lines.push(`${t(locale, "summary.model")}: ${payload.conversation?.model ?? DASH}`);

  const headline = statusHeadline(locale, payload.status);
  if (headline.length > 0) {
    lines.push(`${t(locale, "summary.state")}: ${headline}`);
  }

  if (payload.totalPromptTokens !== null) {
    const used = formatTokens(payload.totalPromptTokens);
    if (payload.usedFraction !== null && payload.effectiveLimitTokens !== null) {
      lines.push(
        `${t(locale, "summary.context")}: ${used} / ${formatTokens(payload.effectiveLimitTokens)} (${formatPercent(payload.usedFraction)})`,
      );
    } else {
      lines.push(`${t(locale, "summary.context")}: ${used}`);
    }
  }

  const remaining = remainingBeforeCompaction(payload);
  if (remaining !== null) {
    lines.push(t(locale, "summary.remaining", { tokens: formatTokens(remaining) }));
  }

  if (payload.nativeWindowTokens !== null) {
    const source = limitSourceLabel(locale, payload.effectiveLimitSource);
    lines.push(
      `${t(locale, "summary.nativeWindow")}: ${formatTokens(payload.nativeWindowTokens)} (${t(locale, "summary.limitSource", { source })})`,
    );
  }

  if (payload.categories.length > 0) {
    lines.push(`${t(locale, "summary.categories")}:`);
    for (const category of payload.categories) {
      const suffix = category.estimated
        ? t(locale, "summary.estimatedSuffix")
        : t(locale, "summary.exactSuffix");
      lines.push(
        `- ${categoryLabel(locale, category.id)}: ${formatTokens(category.tokens)} (${formatPercent(category.share)}, ${suffix})`,
      );
    }
  } else {
    lines.push(`${t(locale, "summary.categories")}: ${t(locale, "summary.noCategories")}`);
  }

  const cacheParts: string[] = [];
  if (payload.cache.lastTurnHitRate !== null) {
    cacheParts.push(
      t(locale, "summary.cacheLastTurn", {
        percent: formatPercent(payload.cache.lastTurnHitRate),
      }),
    );
  }
  if (payload.cache.activeWindowHitRate !== null) {
    cacheParts.push(
      t(locale, "summary.cacheWindow", {
        percent: formatPercent(payload.cache.activeWindowHitRate),
      }),
    );
  }
  if (cacheParts.length > 0) {
    lines.push(`${t(locale, "summary.cache")}: ${cacheParts.join(" · ")}`);
  }

  if (payload.compaction.count > 0) {
    const saved =
      payload.compaction.totalSavedTokens > 0
        ? ` · ${t(locale, "compaction.totalSaved", {
            tokens: formatTokens(payload.compaction.totalSavedTokens),
          })}`
        : "";
    lines.push(
      `${t(locale, "compaction.count", { count: payload.compaction.count })}${saved}`,
    );
  }

  const burn = payload.burnRate;
  if (burn !== null && burn !== undefined) {
    const burnParts: string[] = [];
    if (burn.tokensPerAgentStep !== null) {
      burnParts.push(
        t(locale, "sparkline.perStep", { tokens: formatTokens(burn.tokensPerAgentStep) }),
      );
    }
    if (burn.tokensPerUserTurn !== null) {
      burnParts.push(
        t(locale, "sparkline.perTurn", { tokens: formatTokens(burn.tokensPerUserTurn) }),
      );
    }
    if (burn.estAgentStepsLeft !== null) {
      burnParts.push(t(locale, "sparkline.stepsLeft", { count: burn.estAgentStepsLeft }));
    } else if (burn.estUserTurnsLeft !== null) {
      burnParts.push(t(locale, "sparkline.turnsLeft", { count: burn.estUserTurnsLeft }));
    }
    if (burnParts.length > 0) {
      lines.push(`${t(locale, "summary.burnRate")}: ${burnParts.join(" · ")}`);
    }
  }

  const totals = payload.sessionTotals;
  if (totals !== null && totals !== undefined && totals.plannerSteps > 0) {
    const template = totals.partial ? "session.linePartial" : "session.line";
    lines.push(
      `${t(locale, "summary.session")}: ${t(locale, template, {
        steps: totals.plannerSteps,
        saved: formatTokens(totals.cacheSavedTokens),
      })}`,
    );
  }

  if (payload.topHeavySteps.length > 0) {
    lines.push(`${t(locale, "summary.heavy")}:`);
    payload.topHeavySteps.forEach((step, index) => {
      const stepLabel = t(locale, "heavy.step", { index: step.stepIndex });
      lines.push(
        `${index + 1}. ${stepKindLabel(locale, step.kind)} · "${step.label}" · ${stepLabel} · ${formatTokens(step.tokens)}`,
      );
    });
  }

  return lines.join("\n");
}

/* -------------------------------------------------------------------------- */
/* 10×10 grid                                                                 */
/* -------------------------------------------------------------------------- */

/** Result of laying categories out over the 100-cell grid. */
export type GridAllocation = {
  /** Cell count per category, in the same order as the input. */
  cells: number[];
  /** Cells left free because the window is not full. */
  empty: number;
  /** Cells occupied by categories (`cells` summed). */
  filled: number;
};

/**
 * Lays the breakdown out on a `totalCells`-cell grid.
 *
 * `cells` always sums to `filled`, `filled + empty === totalCells`, and every
 * non-empty category keeps at least one cell so no slice disappears.
 */
export function allocateGridCells(
  categories: readonly Pick<BreakdownCategory, "tokens" | "share">[],
  usedFraction: number | null,
  totalCells = 100,
): GridAllocation {
  const cellCount = Number.isFinite(totalCells) ? Math.max(1, Math.floor(totalCells)) : 100;
  const cells = new Array<number>(categories.length).fill(0);

  const weights = categories.map((category) =>
    category.tokens > 0 ? (category.share > 0 ? category.share : category.tokens) : 0,
  );
  const active: number[] = [];
  weights.forEach((weight, index) => {
    if (weight > 0) active.push(index);
  });

  if (active.length === 0) {
    return { cells, empty: cellCount, filled: 0 };
  }

  const weightSum = active.reduce((acc, index) => acc + weights[index], 0);
  const fraction =
    typeof usedFraction === "number" && Number.isFinite(usedFraction)
      ? Math.min(1, Math.max(0, usedFraction))
      : 1;

  let filled = Math.round(fraction * cellCount);
  // A visible slice needs at least one cell, and a non-empty breakdown is
  // never drawn as fully empty.
  filled = Math.max(filled, active.length);
  filled = Math.min(filled, cellCount);

  const exact = active.map((index) => (weights[index] / weightSum) * filled);
  let assigned = 0;
  active.forEach((index, position) => {
    cells[index] = Math.max(1, Math.floor(exact[position] ?? 0));
    assigned += cells[index];
  });

  const byRemainder = active
    .map((index, position) => ({
      index,
      remainder: (exact[position] ?? 0) - Math.floor(exact[position] ?? 0),
    }))
    .sort((left, right) => right.remainder - left.remainder);

  let surplus = filled - assigned;

  // Overshoot from the one-cell floor: shrink the largest slices first.
  while (surplus < 0) {
    let changed = false;
    for (const entry of byRemainder) {
      if (surplus === 0) break;
      if (cells[entry.index] > 1) {
        cells[entry.index] -= 1;
        surplus += 1;
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Underflow: hand the remaining cells to the largest fractional parts.
  for (const entry of byRemainder) {
    if (surplus <= 0) break;
    cells[entry.index] += 1;
    surplus -= 1;
  }
  while (surplus > 0) {
    cells[byRemainder[0].index] += 1;
    surplus -= 1;
  }

  const occupied = cells.reduce((acc, value) => acc + value, 0);
  return { cells, empty: Math.max(0, cellCount - occupied), filled: occupied };
}

/** `true` when the payload carries no drawable numbers. */
export function hasDrawableBreakdown(
  payload: Pick<ContextTallyPayload, "categories" | "status">,
): boolean {
  return payload.categories.length > 0 && payload.status !== "empty";
}

/** Where a breakdown came from, for tooltips and the settings hint. */
export function breakdownSourceLabel(
  locale: Language | string | null | undefined,
  source: BreakdownSource,
): string {
  if (source === "exact_db") return t(locale, "accuracy.exact");
  if (source === "estimated") return t(locale, "accuracy.estimated");
  return t(locale, "accuracy.none");
}

/* -------------------------------------------------------------------------- */
/* What-If simulator (pure math)                                              */
/* -------------------------------------------------------------------------- */

/** Simulated loading mode of one MCP server. */
export type WhatIfMcpMode = "lazy" | "eager";

/** Where the prompt baseline of the projection comes from. */
export type WhatIfBaselineSource = "measured" | "manual";

/**
 * Everything the user has toggled in the What-If panel.
 *
 * Keys are payload identifiers: plugin/server/skill names and
 * {@link whatIfMetaKey} for rules and meta files. The sets and the map are
 * read-only here so a caller can keep its own mutable copies.
 */
export type WhatIfSimState = {
  disabledPlugins: ReadonlySet<string>;
  disabledMcpServers: ReadonlySet<string>;
  mcpModeOverrides: ReadonlyMap<string, WhatIfMcpMode>;
  disabledSkills: ReadonlySet<string>;
  disabledMetaFiles: ReadonlySet<string>;
  /**
   * `measured` keeps the catalog's own prompt baseline; `manual` substitutes
   * {@link WhatIfSimState.manualBaselineTokens}. Optional so older literals keep
   * their meaning (absent = measured).
   */
  baselineSource?: WhatIfBaselineSource;
  /** User-entered baseline in the manual mode; ignored unless valid. */
  manualBaselineTokens?: number | null;
};

/** Outcome of one simulation pass over the catalog. */
export type WhatIfSavingsResult = {
  /** Tokens the simulated configuration would save (negative = costs more). */
  savedTokens: number;
  /** `baselinePromptTokens - savedTokens`, or `null` when the baseline is unknown. */
  projectedPromptTokens: number | null;
  /** `projectedPromptTokens / effectiveLimitTokens`, or `null`. */
  projectedFraction: number | null;
  /** Number of toggles that actually affect the catalog (drives the Reset button). */
  activeChangesCount: number;
  /** Servers switched off, directly or through a disabled plugin. */
  effectiveDisabledMcpServers: Set<string>;
  /** Skills switched off, directly or through a disabled plugin. */
  effectiveDisabledSkills: Set<string>;
};

/** Empty simulation: everything on, nothing overridden. */
export function createEmptyWhatIfSimState(): {
  disabledPlugins: Set<string>;
  disabledMcpServers: Set<string>;
  mcpModeOverrides: Map<string, WhatIfMcpMode>;
  disabledSkills: Set<string>;
  disabledMetaFiles: Set<string>;
  baselineSource: WhatIfBaselineSource;
  manualBaselineTokens: number | null;
} {
  return {
    disabledPlugins: new Set<string>(),
    disabledMcpServers: new Set<string>(),
    mcpModeOverrides: new Map<string, WhatIfMcpMode>(),
    disabledSkills: new Set<string>(),
    disabledMetaFiles: new Set<string>(),
    baselineSource: "measured",
    manualBaselineTokens: null,
  };
}

/**
 * Returns the manual baseline only when it is a whole, non-negative, safe
 * token count; anything else (negative, fractional, NaN, Infinity, a string)
 * degrades to `null`, which the caller renders as an unavailable projection.
 */
export function validManualBaselineTokens(value: unknown): number | null {
  if (typeof value !== "number") return null;
  if (!Number.isInteger(value)) return null;
  if (value < 0 || value > Number.MAX_SAFE_INTEGER) return null;
  return value;
}

/**
 * Stable key for a rules/meta file.
 *
 * Labels are only unique per scope (a workspace `AGENTS.md` and a global one
 * share the label), so the scope is part of the key.
 */
export function whatIfMetaKey(file: Pick<WhatIfMetaFile, "scope" | "label">): string {
  return `${file.scope}:${file.label}`;
}

/** Treats a missing or non-finite estimate as `0` instead of poisoning the sum. */
function tokensOf(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/**
 * Recomputes the whole simulation from scratch.
 *
 * Disabling a plugin turns off its skills and its MCP servers *without*
 * double-counting: the effective sets are built once, so an item that is both
 * individually disabled and covered by a plugin is still charged once. Mode
 * overrides move a server between its lazy and eager estimates and may just as
 * well increase the prompt (`Lazy → Eager` yields a negative saving).
 */
export function computeWhatIfSavings(
  catalog: WhatIfCatalogPayload,
  sim: WhatIfSimState,
): WhatIfSavingsResult {
  const catalogPluginNames = new Set<string>();
  for (const plugin of catalog.plugins) catalogPluginNames.add(plugin.name);

  const effectiveDisabledSkills = new Set<string>();
  const effectiveDisabledMcpServers = new Set<string>();

  for (const name of sim.disabledSkills) effectiveDisabledSkills.add(name);
  for (const name of sim.disabledMcpServers) effectiveDisabledMcpServers.add(name);

  // A disabled plugin covers its skills and its own MCP servers. Servers are
  // matched twice: by the plugin's declared list and by the server's owner, so
  // a server grouped under a plugin is caught even when the name list and the
  // server entry disagree.
  for (const pluginName of sim.disabledPlugins) {
    if (!catalogPluginNames.has(pluginName)) continue;
    const plugin = catalog.plugins.find((item) => item.name === pluginName);
    if (plugin === undefined) continue;
    for (const skillName of plugin.skillNames) effectiveDisabledSkills.add(skillName);
    for (const serverName of plugin.mcpServerNames) {
      effectiveDisabledMcpServers.add(serverName);
    }
  }
  for (const server of catalog.mcpServers) {
    if (server.pluginName !== null && sim.disabledPlugins.has(server.pluginName)) {
      effectiveDisabledMcpServers.add(server.name);
    }
  }

  let savedTokens = 0;

  for (const server of catalog.mcpServers) {
    const baseline = server.eager
      ? tokensOf(server.eagerTokens)
      : tokensOf(server.lazyTokens);
    if (effectiveDisabledMcpServers.has(server.name)) {
      savedTokens += baseline;
      continue;
    }

    const override = sim.mcpModeOverrides.get(server.name);
    if (override === undefined) continue;
    const target =
      override === "eager" ? tokensOf(server.eagerTokens) : tokensOf(server.lazyTokens);
    savedTokens += baseline - target;
  }

  for (const skill of catalog.skills) {
    if (effectiveDisabledSkills.has(skill.name)) savedTokens += tokensOf(skill.tokens);
  }

  for (const file of catalog.metaFiles) {
    if (sim.disabledMetaFiles.has(whatIfMetaKey(file))) {
      savedTokens += tokensOf(file.tokens);
    }
  }

  let activeChangesCount = 0;
  for (const name of sim.disabledPlugins) {
    if (catalogPluginNames.has(name)) activeChangesCount += 1;
  }
  const catalogServerNames = new Set(catalog.mcpServers.map((server) => server.name));
  for (const name of sim.disabledMcpServers) {
    if (catalogServerNames.has(name)) activeChangesCount += 1;
  }
  const catalogSkillNames = new Set(catalog.skills.map((skill) => skill.name));
  for (const name of sim.disabledSkills) {
    if (catalogSkillNames.has(name)) activeChangesCount += 1;
  }
  const catalogMetaKeys = new Set(catalog.metaFiles.map((file) => whatIfMetaKey(file)));
  for (const key of sim.disabledMetaFiles) {
    if (catalogMetaKeys.has(key)) activeChangesCount += 1;
  }
  for (const server of catalog.mcpServers) {
    const override = sim.mcpModeOverrides.get(server.name);
    if (override === undefined) continue;
    if ((override === "eager") !== server.eager) activeChangesCount += 1;
  }

  const catalogBaselineTokens =
    catalog.baselinePromptTokens !== null &&
    Number.isFinite(catalog.baselinePromptTokens)
      ? catalog.baselinePromptTokens
      : null;
  // The manual base is a user estimate. While it is active an unusable value
  // keeps the projection unavailable instead of silently reverting to the
  // catalog, so the banner never contradicts the input hint.
  const manualBaselineTokens = validManualBaselineTokens(sim.manualBaselineTokens);
  const baselinePromptTokens =
    sim.baselineSource === "manual" ? manualBaselineTokens : catalogBaselineTokens;
  const projectedPromptTokens =
    baselinePromptTokens === null
      ? null
      : Math.max(0, Math.round(baselinePromptTokens - savedTokens));

  const limit = catalog.effectiveLimitTokens;
  const projectedFraction =
    projectedPromptTokens !== null &&
    limit !== null &&
    Number.isFinite(limit) &&
    limit > 0
      ? projectedPromptTokens / limit
      : null;

  return {
    savedTokens,
    projectedPromptTokens,
    projectedFraction,
    activeChangesCount,
    effectiveDisabledMcpServers,
    effectiveDisabledSkills,
  };
}

/* -------------------------------------------------------------------------- */
/* AI handoff prompt                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Prompt sent to the *current* chat asking the model to write its own handoff.
 *
 * Deliberately built from payload metadata only: no message text, no titles, no
 * paths. When the fill level is known a single compact line is appended so the
 * model can judge how much room is left before a checkpoint.
 */
export function buildAiHandoffPrompt(
  payload: Pick<
    ContextTallyPayload,
    "totalPromptTokens" | "effectiveLimitTokens" | "usedFraction" | "conversation"
  > | null,
  locale: Language | string | null | undefined,
): string {
  const blocks = [t(locale, "handoff.aiPrompt")];

  if (
    payload !== null &&
    payload.usedFraction !== null &&
    Number.isFinite(payload.usedFraction) &&
    payload.totalPromptTokens !== null &&
    Number.isFinite(payload.totalPromptTokens)
  ) {
    blocks.push(
      t(locale, "handoff.aiPromptFill", {
        percent: formatPercent(payload.usedFraction),
        tokens: formatTokens(payload.totalPromptTokens),
      }),
    );
  }

  return blocks.join("\n\n");
}
