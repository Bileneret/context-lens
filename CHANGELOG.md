# Changelog

**English** · [Русский](CHANGELOG.ru.md)

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
