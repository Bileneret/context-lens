# Changelog

**English** · [Русский](CHANGELOG.ru.md)

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.7.1] - 2026-12-03

### Fixed

- **Windows CI rejected a not-yet-created handoff directory.**
  `isInsideRootReal` resolved only paths that already existed; on Windows runners
  the short 8.3 temp path and the long real path for the same directory were
  mixed, so `dataDir/handoff` looked external. The check now resolves through the
  nearest existing ancestor while still expanding symlinks and junctions.

## [0.7.0] - 2026-12-03

**Efficiency advisor, group handoff bundles and an explicit quota boundary.**

### Added

- **Efficiency advisor (`kind:"efficiency"`, app-only).** A new lazy diagnostic
  answers "is this session efficient?" without prices or quotas. It reports tokens per
  planner step (`(input + cacheRead) / plannerSteps`, output excluded), session cache
  share (`cacheRead / (input + cacheRead)`, not the per-step window) and TPS coverage
  (`n / total` valid pairs, with `0` kept as a valid value and the median exposed
  separately as `tpsP50`). Confidence is `exact` only for a complete `exact_db`
  session, otherwise `inferred`; a metric without usable input is `unavailable`, never
  zero. The verdict is `more_efficient`, the single breached goal's code, `mixed` or
  `insufficient_data`; TPS is withheld when the schema changed. The panel is
  localized EN/RU.
- **Efficiency goals.** `settings.json` accepts `efficiencyGoals` with
  `tokensPerStepMax` (1..10 000 000 whole tokens), `cacheShareMin` (0..1) and
  `tpsCoverageMin` (0..1). Every goal defaults to `null`; `null` clears a goal, a
  partial patch keeps omitted fields, and an invalid or out-of-range value is ignored
  instead of failing the whole save. With no goals set the advisor falls back to
  50 000 tokens/step, 30% cache share and 20% TPS coverage.
- **Group handoff bundle (`scope:"group"`).** The handoff tool can bundle the active
  conversation and its direct children (up to 25, with `childrenTotal` before the cap)
  instead of one chat. Each member carries a bounded `summary` (≤ 12 000 chars) and,
  unless `structural` mode or `includeTranscript:false` is used, a role-tagged
  `transcript` (≤ 48 000 chars from the `USER_INPUT` / `PLANNER_RESPONSE` tail); raw
  JSONL never leaves the module. A valid `memberId` narrows the bundle to one member,
  while an unsafe or foreign id returns an error and no data. Oversized bundles are
  written as redacted JSON to `${PLUGIN_DATA}/handoff/<bundleId>.json` (atomic write,
  newest five kept) and the response carries only the path; if storage fails the
  response degrades to a trimmed inline bundle.
- **What-If manual baseline.** The panel can simulate against a user-entered baseline
  instead of the measured prompt: a checkbox enables a whole-token field, an enabled
  empty field falls back to the measured value, and invalid input leaves the projection
  unavailable with a hint. The form lives outside the re-rendered body so typing keeps
  focus and caret position, and Reset now also clears an active manual baseline.
- **Background chat id after handoff.** After "start new chat", the panel reads
  `conversationId` from the `_meta` of the `ui/message` result and shows it on a
  persistent "Background chat: {id}" line. The id is trimmed and rejected if empty,
  over-long or carrying control characters; it is cleared at the next handoff, and the
  copy stays neutral because a background chat is not the foreground conversation.

### Fixed

- **Settings payload dropped `cacheIndex`.** The UI settings snapshot used a
  duplicate `copySettings` that omitted `cacheIndex`; it now imports the storage
  helper, so the saved corpus-index mode reaches the view again (v0.6.1 regression).

### Not included

- **Quota boundary.** **Quotas are not part of core.** No quota snapshot, runway,
  price or money field is added: the diagnostics kind list stays at the 12 pre-quota
  kinds (the 11 pre-advisor kinds plus `efficiency`), `src/server` never reads a quota
  file and imports neither `http`, `https`, `net` nor `fetch`, and no serialized payload
  carries a money key or a `$<number>` string. A regression suite enforces all of this.

## [0.6.1] - 2026-12-01

### Fixed

- **Timeline failed on every chat.** The view sent the panel tab name
  (`kind: "timeline"`) instead of the payload kind (`kind: "trace"`), so the host
  rejected the call and the panel showed "could not read the timeline". The
  tab→kind mapping is now a pure helper with a regression test; Autopsy was not
  affected.
- **Hygiene leaked internal identifiers.** Waste rows printed raw `evidence`
  (`mapped_by_name:2`) and English finding labels (`Tool output`) in the Russian
  UI. Finding labels and evidence are now localized through
  `waste.finding.*` / `waste.evidence.*`; unknown evidence falls back to a
  generic label instead of a machine key.

## [0.6.0] - 2026-12-01

**Corpus history, on-demand diagnostics and a byte-bounded handoff.**

### Added

- **On-demand corpus index (`get_corpus_overview`, app-only).** `corpus-index.json`
  lives in `${PLUGIN_DATA}` and is written only when the Corpus panel is opened —
  never at startup or during polling. Each database is decoded once per
  `(size, mtime, -wal)` fingerprint; the scan is batched (8), capped (512) and
  cancellable, and reports `ready | partial | disabled` with `retryAfterMs`. The new
  `cacheIndex` setting is `auto` (default) or `off`; on Node 20.19 a saved index is
  still readable, and without one the panel is disabled with a badge.
- **Timeline: diagnostic trace and compaction autopsy.** `kind:"trace"` returns
  TTFT (`f11`), stream time (`f12`), model wait (`f11 + f12`) and tool time
  (`f8 − f7` from `step_type = 132`) per turn, with `toolConfidence:"inferred"`,
  overlap counters, coverage and a 200-step cap. `kind:"autopsy"` reports checkpoint
  token deltas and a `type#step_index` diff between the main and full transcript,
  always as `inferred`; no "compaction event" is invented.
- **Cache dynamics and waste.** Per-step hit rate `cacheRead / (input + cacheRead)`,
  OK/WARM/MISS levels, CLIFF/DRIFT events and `ttl.confirmed:false`; waste findings
  for large tool results (≥ 4 000 tokens), tool output and media. Repeat detection
  stays off until S1 verifies argument paths.
- **Unused, skill tax and taxonomy.** Declared-vs-observed tools and servers (a
  `declared_not_observed` verdict only at ≥ 30 calls and ≥ 60% name coverage; skills
  stay `unknown` until S1). Exact skills tokens from the database child are kept
  apart from heuristic index, body-read and rule estimates; plugin `SKILL.md` files
  above 16 KiB are listed. The eight-row taxonomy has its own row ids,
  `unattributed` outside the rows, and fails closed on unknown group types; the five
  `CATEGORY_IDS` and `SCHEMA_VERSION` are unchanged.
- **Handoff v1.** Byte-based limits: inline payload ≤ 1 040 384 B and the whole
  `CallToolResult` ≤ 1 048 576 B; `totalBytes`, `truncated` and line-boundary
  trimming account for JSON escaping and Cyrillic.
- **New warning codes:** `cache_index_unavailable`, `multi_session_disabled`,
  `index_stale`, localized in EN/RU.
- **New panels:** Corpus, Timeline (trace + autopsy), Hygiene (waste + unused +
  skill tax) and Taxonomy; all are lazy and app-only.

### Fixed

- **Trace coverage counted tool windows instead of turns.** `coverage.withF8` could
  exceed `coverage.total` when one turn ran several tools; it now counts turns with a
  tool timing, so coverage is always `≤ total`.

## [0.5.1] - 2026-12-01

### Fixed

- **Tool duration was read from the wrong steps.** `latency.tool` took `f7`/`f8`
  from `step_type = 15` planner turns, where the host writes `f7 === f8`; the metric
  was therefore always `0 ms` and was labelled `exact`. It is now read from
  `step_type = 132` tool steps, where `f8 − f7` is the real duration, and is labelled
  `inferred` (the field semantics are inferred; header coverage 13.3%). A regression
  test pins a nonzero duration and the basis.

## [0.5.0] - 2026-12-01

**Exact read-only foundation.** The numbers for the active conversation now carry their
source, coverage and basis; a database whose schema changed can no longer produce
"exact" rows.

### Added

- **`unattributed` is a separate field.** Token groups with `type = 0` are reported as
  `{ tokens, groups }` instead of being folded into one of the five categories.
  `CATEGORY_IDS` stays at five entries, so the bar, rounding and CSS are unchanged.
- **`categoriesCoverage`** (`Σ typed group tokens / totalPromptTokens`) makes a shortfall
  visible instead of fabricating a system base from the prompt total.
- **`dataMode` (`exact_db` | `transcript_fallback`) and `dbStatus`
  (`ok` | `empty` | `read_failed` | `sqlite_unavailable` | `absent`)** drive the single
  `accuracyBadge`: `Exact (DB)`, `DB read failed`, `Transcript (Node)`, `DB empty`,
  `Transcript (no DB)`, `DB groups missing`.
- **Schema drift guard** (`src/server/schema.ts`): `PRAGMA user_version`, required tables
  and columns, plus a checked protobuf walk (`decodeWireFieldsChecked`). Any mismatch is
  reported as `db_schema_changed` and withholds exact numbers. Types 8 and 10 are no
  longer mapped (they do not exist in the corpus); an unknown non-zero type fails closed
  with `db_groups_unmapped`.
- **Ordinal pairing** of `gen_metadata` and `steps.step_type = 15`
  (`src/server/pairs.ts`), with `genUnpaired`/`stepUnpaired` reported separately — no
  join on `idx`.
- **Latency block**: TTFT (`f11`), model wait (`f11 + f12`), tool time (`f8 − f7`) and
  TPS (`output / f12`, only when `f12 ≥ 1000 ms`), each with `p50`, `n`, `total` and a
  basis. `f7 − f1` is no longer emitted.
- **`usageLimit`** from `chat_start.context_window_metadata` (`f10.1` used, `f10.4`
  limit), basis `inferred`; the field is present with `unavailable` when `f10.1` is
  missing. The database response model (`f19`) now wins over the planner/display name,
  with `modelSource` exposed.
- **Depth-1 subagent tree** from `conversation_summaries.db` plus manifests: roots /
  children counts, `killed` state, missing-manifest flag, and child tokens read from at
  most 25 child databases (`quotaShare` is always `null`).
- **Provenance and quality**: `payload.provenance` (source, basis, group coverage,
  `asOf`) and `payload.quality` (untyped/unmapped groups, unpaired rows, missing
  timestamps/tool durations/manifests). Category badges carry a provenance tooltip.
- **Measured MCP server header**: `payload.serverHeaderTokens` reports the whole
  `mcp_servers` (`type 4`) group; `scripts/measure-server-tokens.mjs` prints it for one
  database.
- **Structured stderr logger** (`logEvent`) and a path classifier (`classifyPath`):
  only enum-shaped fields reach stderr — never paths, env values or message text.
- **Offline corpus check** `scripts/corpus-check.mjs --mode regression` with an
  `id + mtimeMs + size` snapshot.

### Changed

- **Exact database numbers require Node ≥ 22.13.0.** On 22.12.0 `node:sqlite` is still
  behind `--experimental-sqlite`; Node 20.19 runs the transcript fallback and shows a
  `Transcript (Node)` badge. `engines` is now `^20.19.0 || >=22.13.0`.
- **`ttl_pause` is `heuristic`**, not `exact`: the 5-minute provider TTL is not proven
  (S2). The native window and the built-in compaction budget are labelled as
  assumptions in the header tooltips.
- **What-If wording** says “estimated change”, never “savings”; the handoff success
  message says the handoff was sent to a **background** chat (foreground switching is
  not promised).
- `diagnostics.ts` is now a small facade over independent analyzers
  (`analyzers/*`); behaviour is unchanged.

### Corpus regression (snapshot 2026-12-01)

222 conversations / 222 summaries, all with typed groups; group-type database counts
`1/2/7 = 222/222/222`, `3/4/5 = 48/48/48`, `6/9 = 37/37`; 27 databases with untyped
groups; 30 300 generations, 30 293 generation-steps and 30 287 ordinal pairs;
30 267 TTFT samples; 30 293 tool durations; 189 roots / 33 children, 32 manifests.
`user_version = 1` on all 222 databases; 0 wire failures. Absolute numbers drift with
the live corpus — the regression compares the snapshot, not these constants.

## [0.4.0] - 2026-11-30

### Changed

- **Renamed to Context Tally.** Repository, package name, plugin manifest, resource URI
  (`ui://context-tally/app.html`), install paths and documentation now use the new name.
  Historical entries below keep the old name.
- **Neutral MCP tool names:** `show_context_usage`, `refresh_context_usage`,
  `save_view_settings`, `show_context_inline`. `get_context_diagnostics` and
  `build_handoff_summary` are unchanged.
- **Identifiers aligned with the brand:** internal types (`ContextTallyPayload`,
  `TallySettings`, ...), CSS classes (`.tally-*`), env vars (`CONTEXT_TALLY_*`) and the
  MCP server key in `mcp_config.json` (`context-tally`).
- **Published on npm** as [`context-tally`](https://www.npmjs.com/package/context-tally):
  the package ships the same stdio server and the `ui://context-tally/app.html` bundle.

## [0.3.1] - 2026-11-29

### Fixed

- **Audit batch 1** (PR #1 by [@DmytroHnylytskyi](https://github.com/DmytroHnylytskyi),
  branch `fix/audit-batch-1`): the cache-drop detector now scans the entire active window
  and reports `burnRateWindowed` when the burn-rate sparkline is windowed to 40 steps;
  `SKILL.md` frontmatter and JSON files parse correctly with CRLF line endings and a
  UTF-8 BOM; the redactor recognises GitHub token prefixes `gh[opusr]_`; manual window
  limit overrides are capped at `Number.MAX_SAFE_INTEGER`; `formatTokens` rounds
  `999.95K` up to `1M`; and conversation/config identifiers sort independently of the
  ambient locale.
- **Parsers and settings**: subagents are detected from the full title before truncation;
  protobuf annotations are parsed at the top level and 1-2 hex-digit `\x` escapes are
  decoded; a partially valid `settings.json` is salvaged field by field with a
  `settings.json.bak` backup; unknown models take `nativeWindowTokens` from
  `modelWindowOverrides`; MCP cache matching is exclusive so servers are never counted
  twice; JPEG `0xFF` fill bytes are skipped; duplicate `type#step_index` entries in
  `transcript_full.jsonl` resolve in occurrence order; and character counters use Unicode
  code points instead of UTF-16 units.
- **Revisions, degradation and UI**: revision handling follows one `computeRevision`
  contract; database and transcript failures degrade observably through `warningCodes`
  without caching transient DB failures and without fabricating a 100% `system_base` on
  unmapped schemas; `structuredContent` uses the single `classifyToolResult` classifier;
  drawers are guarded against conversation-switch races with `conversationId` and
  sequence invalidation; surface and alert checkboxes use `setCheckedWhenIdle`; the
  footer reports an honest `Static snapshot` status when polling is unavailable and hides
  the cadence in `inline` mode; background polling failures honour exponential backoff;
  and the cache drawer labels windowed burn-rate series.

### Security

- Line-wrapped secret redaction strips only line breaks and adjacent indentation so
  ordinary phrases containing spaces are never corrupted; Handoff now uses the shared
  `redactTextWithCount` engine.
- `sanitizeTitle` strips ANSI escape sequences, control, bidi, and zero-width characters.
- Media URI reads are scoped to the conversation/brain root and reject UNC paths and
  symlink escapes.

### Changed

- Single `APP_VERSION` and `CATEGORY_IDS` sources of truth replace duplicated constants,
  and the dead `scaffold` status is removed.
- `vite.config.ts` removes stale `dist/app.html` before each build and fails fast if
  `dist/index.html` is not emitted; `package-zip.mjs` validates `plugin.json` and
  `mcp_config.json` paths against archive entries before packaging.
- `run-tests.mjs` builds `dist/server.mjs` automatically on a fresh clone.

### Performance

- `loadAppHtml` caches `dist/app.html` by `(path, mtimeMs, size)`.
- `TranscriptCache` uses bounded LRU eviction with incremental `transcript_full.jsonl`
  byte-offset indexing.

## [0.3.0] - 2026-11-28

### Added

- **Fast "Fake Compact" context handoff panel** powered by the new on-demand app-only
  `build_handoff_summary` tool (0 model prompt tokens): Standard and Structural
  (no quotes) modes, bounded transcript/artifact extraction with `SECRET_PATTERNS`
  redaction and a redaction count badge, clipboard copy, native **Start new chat** in
  `aux_pane` via `sendMessage` target `"new"` with an automatic clipboard fallback, and
  an optional **Ask chat for AI summary** prompt with 70-85% fill guidance.
- **Read-only What-If optimizer simulator** powered by `get_context_diagnostics`
  (`kind: "what_if"`): interactive toggles for whole plugins (skills + MCP servers
  without double-counting), individual MCP servers, Lazy vs Eager schema mode, skills,
  and rule/meta files, with instant projected savings, copy name, and open file via
  `toggle-aux-pane`.
- **Configurable threshold alerts and broken-cache detector** persisted in
  `settings.json` (compaction warning %, 200K long-context tier, heavy step delta, and
  broken prompt cache below threshold for 2+ consecutive steps), with `AlertStrip` quick
  actions (Handoff, Cache details, Inspect messages) and a compact header alert badge.
- **One-click Copy diagnostic info** button in the footer powered by
  `get_context_diagnostics` (`kind: "env"`): strictly anonymized environment, breakdown
  source, SQLite table list, and count dump ready for issue reports (zero paths,
  usernames, titles, IDs, or names).

### Changed

- **All v0.1/v0.2 guarantees preserved**: `SCHEMA_VERSION` stays `1` with
  backward-compatible `settings.json` defaults, 0 prompt tokens by default (all new tools
  are `visibility: ["app"]` without entrypoints), strict read-only operation, CSP
  compliance, and a frozen compact `inline` card that hides every v0.3.0 interactive panel
  and alert.

## [0.2.0] - 2026-11-28

### Added

- **Interactive category drill-down inspector** for all five categories (Messages, MCP
  tools, Skills, Meta context, System base), loaded lazily through the new app-only
  `get_context_diagnostics` tool (0 prompt tokens), with honest `Exact` vs `Est.` badges,
  a mismatch disclosure, workspace rule/instruction detection, and click-to-open of
  local config/rule/skill files via `toggle-aux-pane` with a clipboard path fallback.
- **Step delta badge** on the header (`+X` / `-X` with a redacted driver tooltip), a pure
  SVG context growth sparkline (`createElementNS`, compaction and `200K` threshold lines,
  spike markers), and a rolling-median burn-rate forecast (tokens/step, tokens/turn,
  estimated steps/turns left).
- **Clickable prompt-cache diagnostics drawer** that detects sharp hit-rate drops
  (>= 15 percentage points, or < 50% right after a checkpoint) and explains them with
  exact causes (checkpoint compaction, model switch, >= 5-minute TTL pause) versus
  heuristic ones (local config change, system message, prefix shift).
- **Whole-session token totals and cache-read savings** that survive `CHECKPOINT`
  compactions, surfaced in the cache card and the copied `/context` report.

### Changed

- **Compact `inline` card behaviour preserved**: the new diagnostic blocks stay hidden in
  `inline` mode and background polling remains disabled there.

## [0.1.1] - 2026-11-27

### Fixed

- **Compact single-column snapshot layout for the `inline` card**
  (`data-surface="inline"`), fixing the issue where Antigravity's auto-resize up to
  800 px triggered the two-column global dashboard layout with the conversation
  selector, controls and active polling.
- **Disabled background polling in historical `inline` cards** so snapshots stay frozen
  in chat scrollback instead of re-rendering new chat data.
- **Kept cache hit-rate metrics visible** in compact/inline layouts, where the short
  container rule previously hid the whole secondary column.

### Changed

- Clarified EN/RU settings labels and README documentation that the inline card is
  invoked on request via `show_context_lens_inline` rather than auto-attached to every
  reply.

## [0.1.0] - 2026-11-27

First release: a local, read-only MCP App for the Antigravity App that reports context
window usage, category breakdown and prompt-cache hit rates.

### Added

- **MCP App scaffold** — `ui://context-lens/app.html` resource
  (`text/html;profile=mcp-app`) plus the `show_context_lens`, `refresh_context_lens`
  and `save_lens_settings` tools; app-only visibility for zero prompt overhead.
- **Cross-platform data layer** — `os.homedir()`-based path resolution, incremental
  `transcript.jsonl` parser for Gen 1/2/3, `CHECKPOINT` handling with and without
  embedded tokens, `transcript_full.jsonl` lookup for truncated fields, media
  dimensions from magic bytes, and `> 4 MiB` partial-data mode.
- **Dual Cap model registry** — native window and per-model default compaction budget,
  with priority chain `conversation override → DB request budget → DB checkpointer →
  model override → built-in`.
- **Optional read-only SQLite enrichment** — dynamic `import("node:sqlite")`, a minimal
  protobuf-wire decoder for `gen_metadata` and `executor_metadata`, cache keyed on
  `.db`/`.db-wal` `mtime` and `size`, and a seamless transcript fallback.
- **Honest breakdown engine** — five categories (messages, MCP tools, skills, meta
  context, system base) summing to 100%, `exact_db` and estimated modes, proportional
  scaling on overflow, Lazy/Eager MCP estimation, compaction savings, `post_compaction`,
  `empty 0%`, `partial`, Top-5 heavy steps with redacted metadata, and a `revision`
  hash for `unchanged` polling.
- **Responsive widget** — Dual Cap header with scale toggle, segmented bar ↔ 10×10 dot
  grid, compaction and `200K` tier markers, category legend, cache footer, Top-5 panel,
  host theming (Light/Dark) and container-adaptive layout for `aux_pane`, `global` and
  `inline`.
- **Chat controls** — conversation selector with an **Auto (latest)** option, **Pin** /
  **Unpin** (unpinning resumes auto-follow immediately), Copy `/context`, and
  **Attach context summary** via `app.updateModelContext()` gated to `aux_pane`.
- **Polling** — 3 s → 15 s idle backoff with the `unchanged` fast path, pause on hidden
  view or on demand, at most one request in flight, and coalesced manual refreshes.
- **Localisation and accessibility** — complete EN/RU dictionaries with placeholder
  parity, `lang` kept in sync on the document root, `role="progressbar"`, `aria-pressed`
  toggles and keyboard-operable legend.
- **Packaging and distribution** — deterministic zip writer (no third-party tooling)
  with a read-back CRC check, `SHA256SUMS.txt` in `sha256sum -c` format, and a
  cross-platform test runner.
- **Documentation and CI** — README with architecture/security comparison and
  transparent install instructions, this changelog, multi-OS GitHub Actions CI
  (Node 20.19 / 22.12 / 24) and a tag-driven release workflow attaching the zip and
  checksums.

### Security

- Local, read-only data access only; no network calls, no OAuth, no CDP, no Language
  Server RPC, no Python.
- Secret-like values are redacted before leaving the server; the iframe receives
  counts, shares and redacted labels only.
