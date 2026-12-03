/**
 * Structured, redaction-safe logging for the MCP server.
 *
 * stdout is the JSON-RPC channel, so every diagnostic line goes to **stderr**
 * as one JSON object. The accepted fields are a closed set: free-form strings
 * (paths, titles, env values, error messages) cannot be logged at all, which is
 * what keeps secrets out of the log by construction.
 *
 * The line format is versioned (`v: 1`) so later versions can add fields
 * without breaking a reader that already parses today's output.
 */

/** Machine-readable events emitted by the server. */
export type LogEvent =
  | "startup"
  | "app_html_missing"
  | "app_html_loaded"
  | "snapshot_built"
  | "db_read"
  | "db_rows_read"
  | "summaries_read"
  | "schema_changed"
  | "path_rejected"
  | "settings_recovered"
  | "diagnostics_served"
  | "index_cache"
  | "cache_budget"
  | "mini_window";

/** Root labels a path may be reduced to (never the path itself). */
export type LogPathRoot =
  | "gemini"
  | "brain"
  | "conversations"
  | "annotations"
  | "config"
  | "plugin_data"
  | "external";

/** The only fields a log line may carry. */
export type LogFields = {
  /** Short machine code (warning code, sub-reason). */
  code?: string;
  /** Non-negative integer count. */
  count?: number;
  /** Non-negative duration in milliseconds. */
  durationMs?: number;
  /** Root label of a path; the path itself is never logged. */
  root?: LogPathRoot;
  /** Mode/phase label (`exact_db`, `transcript_fallback`, …). */
  mode?: string;
  /** Names (never values) of present environment variables. */
  envNames?: readonly string[];
};

const CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,40}$/;
const MODE_PATTERN = /^[A-Za-z0-9_.:-]{1,40}$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,80}$/;
const MAX_ENV_NAMES = 50;

function cleanLabel(value: unknown, pattern: RegExp): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return pattern.test(trimmed) ? trimmed : undefined;
}

function cleanCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value < 0) return undefined;
  return Math.floor(value);
}

function cleanEnvNames(value: readonly unknown[] | undefined): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const names: string[] = [];
  for (const entry of value) {
    const name = cleanLabel(entry, ENV_NAME_PATTERN);
    if (name === undefined || names.includes(name)) continue;
    names.push(name);
    if (names.length >= MAX_ENV_NAMES) break;
  }
  return names.length > 0 ? names.sort() : undefined;
}

/**
 * Builds the stderr line for one event.
 *
 * Pure and total: an invalid field is dropped instead of failing the caller, so
 * logging can never take the server down.
 */
export function formatLogEntry(event: LogEvent, fields: LogFields = {}): string {
  const entry: Record<string, unknown> = { v: 1, event };

  const code = cleanLabel(fields.code, CODE_PATTERN);
  if (code !== undefined) entry.code = code;

  const count = cleanCount(fields.count);
  if (count !== undefined) entry.count = count;

  const durationMs = cleanCount(fields.durationMs);
  if (durationMs !== undefined) entry.durationMs = durationMs;

  if (fields.root !== undefined) entry.root = fields.root;

  const mode = cleanLabel(fields.mode, MODE_PATTERN);
  if (mode !== undefined) entry.mode = mode;

  const envNames = cleanEnvNames(fields.envNames);
  if (envNames !== undefined) entry.envNames = envNames;

  return `${JSON.stringify(entry)}\n`;
}

/** Writes one structured line to stderr. Never throws. */
export function logEvent(event: LogEvent, fields: LogFields = {}): void {
  try {
    process.stderr.write(formatLogEntry(event, fields));
  } catch {
    // A closed stderr must not break the tool call that is being served.
  }
}

/** Environment prefixes whose *names* are worth reporting at startup. */
export const DIAGNOSTIC_ENV_PREFIXES = [
  "ANTIGRAVITY_",
  "PLUGIN_",
  "CONTEXT_TALLY_",
] as const;

/** Names (never values) of the diagnostic environment variables that are set. */
export function diagnosticEnvNames(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return Object.keys(env)
    .filter(
      (name) =>
        DIAGNOSTIC_ENV_PREFIXES.some((prefix) => name.startsWith(prefix)) &&
        (env[name] ?? "").length > 0,
    )
    .sort();
}
