# Threat model

Context Tally is a local, read-only MCP App. It reads the Antigravity state on
the same machine and returns counts, token groups and redacted labels to the
host. This document states what it protects, what it deliberately does not, and
how each claim is verified.

## 1. Scope

In scope: the stdio server (`src/server`), the shared helpers (`src/shared`), the
UI bundle (`src/ui`, inside the host iframe) and the launcher (`bin`).

Out of scope: the Antigravity host itself, the operating system account, and any
other process that can already read the user profile.

## 2. Assets

| Asset | Where it lives | Why it matters |
|---|---|---|
| Conversation text, tool arguments, media | `~/.gemini/antigravity/brain/<id>/.system_generated/logs/*.jsonl` | User content; never leaves as text |
| Token/metadata databases | `~/.gemini/antigravity/conversations/<id>.db` | Exact token counts, model names |
| Annotations | `~/.gemini/antigravity/annotations/*.pbtxt` | Titles and step metadata |
| Summaries | `~/.gemini/antigravity/conversation_summaries.db` | Conversation graph |
| Plugin data | `${PLUGIN_DATA}`: `settings.json`, `settings.json.bak`, `corpus-index.json`, `handoff/*.json` | Settings and user-requested bundles |
| Secrets in the profile | OAuth credentials, browser state | Must never be opened |

## 3. Trust boundaries

1. **Filesystem → server.** Every path is derived from `os.homedir()` or the
   documented `CONTEXT_TALLY_GEMINI_DIR` override; conversation ids are validated
   (`^[a-zA-Z0-9_-]+$`, length ≤ 200) before being joined into a path.
2. **Server → host stdout.** stdout is the JSON-RPC channel. Only MCP messages
   may be written there; all diagnostics go to stderr.
3. **Server → stderr.** A closed field set (`LogFields`) admits codes, counts,
   durations, root labels, mode labels and environment variable *names* — never
   paths, ids, titles, message text or environment values.
4. **Host → UI iframe.** The iframe receives payloads with counts, shares and
   redacted labels. It has no network capability of its own.
5. **Server → `${PLUGIN_DATA}`.** The only writes in the product: settings,
   settings backup, corpus index, write probe and handoff bundles.

## 4. Data flows

| Flow | Direction | Content |
|---|---|---|
| Transcript read | gemini → server | JSONL parsed into counters; raw text stays in the module |
| Database read | gemini → server | Read-only SQLite (`readOnly: true`), protobuf decode |
| Snapshot | server → stdout | `ContextTallyPayload` (counts, groups, redacted labels) |
| Diagnostics | server → stderr | `v: 1` JSON with the allowlisted fields only |
| Handoff | server → stdout → host | Markdown summary with `SECRET_PATTERNS` redaction |
| Settings/index/bundles | server → `${PLUGIN_DATA}` | Atomic temp-file + rename writes |

## 5. Controls and their verification

| Control | Implementation | Verified by |
|---|---|---|
| No outbound network | `node:http` confined strictly to `src/server/mini-server.ts` (`127.0.0.1:0` loopback only, 256-bit session token, strict Host/Origin check); `fetch` confined strictly to `src/ui/mini-bridge.ts` with literal `/api/*` relative paths only; no `https`/`net`/`dns`/`tls`/`dgram`/`WebSocket` anywhere | `test/privacy.test.ts` AST scan + `test/mini-server.test.ts` |
| Confined child processes | `node:child_process` confined strictly to `src/server/mini-window.ts` (`shell: false`, validated loopback URLs only; Win32 helper targets only Chromium windows matching `Context Tally Mini`; macOS launches built-in `/usr/bin/osascript -l JavaScript` `NSPanel` + `WKWebView`) | `test/privacy.test.ts` AST scan + `test/mini-window.test.ts` |
| Isolated mini profile & state | `prepareMiniProfileDir` (`${PLUGIN_DATA}/mini-profile/<browser>`) and `loadMiniWindowState`/`saveMiniWindowState` (`${PLUGIN_DATA}/mini-window.json`, schema `v: 2`) live in `src/server/storage.ts`, guarded by `isInsideRootReal` | `test/mini-window.test.ts` |
| stdout is JSON-RPC only | no `console.*`, no `process.stdout.write` in `src/server`/`bin` | AST scan |
| stderr is structured | `process.stderr.write` only in `src/server/log.ts`, `v: 1` lines | AST scan + smoke stderr check |
| Path-safe writes | `isInsideRootReal` (symlink/junction aware) before every write, name must be one segment | `test/privacy.test.ts` traversal/symlink cases |
| Read-only data access | SQLite opened `readOnly`; no writes to `~/.gemini` | `test/db_reader.test.ts`, smoke |
| Secret redaction | `SECRET_PATTERNS` + `redactTextWithCount` before text leaves the server | `test/core.test.ts`, `test/handoff.test.ts` |
| Titles sanitized | `sanitizeTitle` removes ANSI, control, bidi and zero-width characters | `test/core.test.ts` |
| Hostile input bounded | 4 MiB active read, 200-step cap, 512-database cap, byte-bounded caches | `test/transcript.test.ts`, `test/cache_budget.test.ts` |

## 6. Explicitly forbidden files

The server never opens these, even indirectly:

- `~/.gemini/oauth_creds.json`
- `~/.gemini/antigravity/daemon/hub_*.json`
- VS Code / Chromium profile state: `state.vscdb`, `Cookies`, `Local State`

Only the paths assembled by `src/server/paths.ts` are read.

## 7. Redaction: what it does and does not promise

Covered:

- token-like strings (GitHub, cloud and private-key prefixes) are replaced before
  text reaches the payload, logs or a handoff bundle;
- titles are sanitized and truncated;
- stderr cannot carry free-form strings at all.

Not covered (accepted):

- the user's own prose in a **requested** handoff bundle is intentionally kept;
  the bundle is written under `${PLUGIN_DATA}` or shown to the host at the user's
  request;
- counts and model names are not secret and are reported as-is;
- an attacker who can already read the user profile is outside the model.

## 8. Residual risks

| Risk | Mitigation |
|---|---|
| A malicious conversation id or plugin-data name escapes its root | id regex, single-segment names, `isInsideRootReal` |
| A symlinked file inside `${PLUGIN_DATA}` points outside | real-path check before write/delete |
| Stderr leaks a path through a future helper | closed `LogFields` type + AST scan + smoke stderr assertions |
| Corrupt `settings.json` loses user settings | per-field salvage and `settings.json.bak` before overwrite |
| Dependency compromise | `npm audit --audit-level=high` in CI |
| Loopback token is visible in the Chromium `--app=` argv and the `osascript` environment | The model treats other processes of the same user as trusted; the token is per-process, compared in constant time, and scrubbed from the page URL after load. It is not written to disk. |
| `/favicon.ico` and `/mini-worker.js` are served without the session token | Both are static responses with no user data; a local page can fingerprint the ephemeral port but cannot read state or call tools. |

## 9. Review checklist for new code

1. Does it read a new path? Add it to `paths.ts` and classify it.
2. Does it write? Route it through `storage.ts` and check `isInsideRootReal`.
3. Does it log? Use `logEvent` with allowlisted fields.
4. Does it fetch or spawn? It must not; only the documented mini-window files are allowlisted (`mini-server.ts` → `createServer`, `mini-window.ts` → `spawn`/`execFile`), and the AST scan rejects any other value import.
5. Does it put text into a payload? Redact first and keep only labels.
