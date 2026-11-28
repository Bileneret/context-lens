# Changelog

**English** · [Русский](CHANGELOG.ru.md)

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
