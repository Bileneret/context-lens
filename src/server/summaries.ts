/**
 * Read-only access to `conversation_summaries.db`.
 *
 * The database lives in the root of `antigravityDir` and has one row per
 * conversation, keyed by `conversation_id` (not `id`). Only the projection the
 * panel needs is read: `raw_summary` and `preview` carry conversation text and
 * are never touched.
 *
 * The list path uses this reader on Node >= 22.13.0 (exact SQLite); Node 20 and
 * a missing/empty database fall back to `discovery.ts` (F-0.5.0.2).
 */

import { statSync } from "node:fs";
import path from "node:path";
import { sanitizeTitle } from "../shared/redact.ts";
import type { DbStat } from "./db_reader.ts";

/** `<antigravityDir>/conversation_summaries.db`. */
export function conversationSummariesPath(antigravityDir: string): string {
  return path.join(antigravityDir, "conversation_summaries.db");
}

/** One row of the summaries projection (no text beyond the sanitized title). */
export type SummaryRow = {
  id: string;
  title: string;
  stepCount: number | null;
  /** Epoch milliseconds of `last_modified_time`, or `null`. */
  lastModifiedMs: number | null;
  /** Parent conversation id; `null` for a root conversation. */
  parentId: string | null;
  nestingDepth: number | null;
  killed: boolean;
};

/** Outcome of one summaries read. */
export type SummariesStatus =
  | "ok"
  | "empty"
  | "absent"
  | "sqlite_unavailable"
  | "read_failed";

export type SummariesResult = {
  status: SummariesStatus;
  rows: SummaryRow[];
  stat: DbStat | null;
};

/** Structural subset of `node:sqlite` (same shape as `db_reader`). */
type SqliteStatementLike = {
  all?: (...params: unknown[]) => unknown[];
};
type SqliteDatabaseLike = {
  prepare: (sql: string) => SqliteStatementLike;
  close: () => void;
};
export type SummariesSqliteModuleLike = {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean },
  ) => SqliteDatabaseLike;
};

export type SummariesOptions = {
  /** Skip `node:sqlite` entirely (Node 20 fallback tests). */
  disableSqlite?: boolean;
  /** Replace the dynamic import (tests). */
  loadSqlite?: () => Promise<SummariesSqliteModuleLike | null>;
};

export const SUMMARIES_COLUMNS =
  "conversation_id, title, step_count, last_modified_time, parent_conversation_id, nesting_depth, killed";

const MAX_TITLE = 80;

/**
 * Parses the SQLite `datetime` form Antigravity writes, e.g.
 * `2026-09-11 09:32:19.4108408+00:00`.
 *
 * `Date.parse` rejects the seven-digit fraction, so the fraction is truncated
 * to milliseconds and the space separator is replaced. Unparseable values
 * degrade to `null` instead of an invented date.
 */
export function parseSummaryTime(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    // Heuristic: values below 1e12 are seconds (year 33658 in ms is far away).
    const ms = value < 1e12 ? value * 1000 : value;
    return Number.isFinite(ms) ? Math.trunc(ms) : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/.exec(
    trimmed,
  );
  const candidate =
    match === null
      ? trimmed
      : `${match[1]}T${match[2]}.${(match[3] ?? "").slice(0, 3).padEnd(3, "0")}${
          match[4] ?? "Z"
        }`;

  const parsed = Date.parse(candidate);
  return Number.isFinite(parsed) ? parsed : null;
}

/** `true` for the `killed` flag, which SQLite may return as 0/1 or text. */
function truthy(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value === "1" || value.toLowerCase() === "true";
  return false;
}

function integerOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return Number.parseInt(value, 10);
  }
  return null;
}

function mapRow(row: unknown): SummaryRow | null {
  if (row === null || typeof row !== "object") return null;
  const value = row as Record<string, unknown>;
  const id = value.conversation_id;
  if (typeof id !== "string" || id.trim().length === 0) return null;

  const rawTitle = typeof value.title === "string" ? value.title : "";
  const parent = value.parent_conversation_id;
  const parentId =
    typeof parent === "string" && parent.trim().length > 0 ? parent.trim() : null;

  return {
    id: id.trim(),
    title: rawTitle.length > 0 ? sanitizeTitle(rawTitle, MAX_TITLE) : "",
    stepCount: integerOrNull(value.step_count),
    lastModifiedMs: parseSummaryTime(value.last_modified_time),
    parentId,
    nestingDepth: integerOrNull(value.nesting_depth),
    killed: truthy(value.killed),
  };
}

type CacheEntry = {
  key: string;
  status: SummariesStatus;
  rows: SummaryRow[];
};

const MAX_CACHE_ENTRIES = 4;
const summariesCache = new Map<string, CacheEntry>();

/** Clears the summaries cache (tests / explicit refresh). */
export function clearSummariesCache(): void {
  summariesCache.clear();
}

let defaultLoader: (() => Promise<SummariesSqliteModuleLike | null>) | null = null;

async function loadNodeSqlite(): Promise<SummariesSqliteModuleLike | null> {
  if (defaultLoader === null) {
    defaultLoader = async () => {
      const specifier = "node:sqlite";
      try {
        const module = (await import(specifier)) as unknown as SummariesSqliteModuleLike;
        return typeof module?.DatabaseSync === "function" ? module : null;
      } catch {
        return null;
      }
    };
  }
  return defaultLoader();
}

async function loadSqliteSafe(
  loader: () => Promise<SummariesSqliteModuleLike | null>,
): Promise<SummariesSqliteModuleLike | null> {
  try {
    return await loader();
  } catch {
    return null;
  }
}

function statFile(file: string): DbStat | null {
  try {
    const stats = statSync(file);
    if (!stats.isFile()) return null;
    return {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      walMtimeMs: null,
      walSize: null,
    };
  } catch {
    return null;
  }
}

function statKey(stat: DbStat): string {
  return `${Math.trunc(stat.mtimeMs)}:${stat.size}`;
}

function readRows(
  sqlite: SummariesSqliteModuleLike,
  dbPath: string,
): { status: SummariesStatus; rows: SummaryRow[] } {
  let database: SqliteDatabaseLike | null = null;
  try {
    database = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const statement = database.prepare(
      `SELECT ${SUMMARIES_COLUMNS} FROM conversation_summaries`,
    );
    if (typeof statement.all !== "function") {
      return { status: "read_failed", rows: [] };
    }
    const raw = statement.all();
    if (!Array.isArray(raw)) return { status: "read_failed", rows: [] };

    const rows: SummaryRow[] = [];
    for (const entry of raw) {
      const mapped = mapRow(entry);
      if (mapped !== null) rows.push(mapped);
    }
    return { status: rows.length > 0 ? "ok" : "empty", rows };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return { status: "empty", rows: [] };
    return { status: "read_failed", rows: [] };
  } finally {
    try {
      database?.close();
    } catch {
      // Closing a half-open database is best-effort.
    }
  }
}

/**
 * Reads the summaries projection. Never throws; every failure is a status.
 */
export async function readConversationSummaries(
  dbPath: string,
  options: SummariesOptions = {},
): Promise<SummariesResult> {
  const stat = statFile(dbPath);
  if (stat === null) return { status: "absent", rows: [], stat: null };

  const useCache =
    options.disableSqlite !== true && options.loadSqlite === undefined;
  const key = statKey(stat);
  if (useCache) {
    const cached = summariesCache.get(dbPath);
    if (cached && cached.key === key) {
      return { status: cached.status, rows: cached.rows.map((row) => ({ ...row })), stat };
    }
  }

  const sqlite =
    options.disableSqlite === true
      ? null
      : await loadSqliteSafe(options.loadSqlite ?? loadNodeSqlite);
  if (sqlite === null) {
    return { status: "sqlite_unavailable", rows: [], stat };
  }

  const result = readRows(sqlite, dbPath);
  if (useCache && result.status !== "read_failed") {
    if (summariesCache.size >= MAX_CACHE_ENTRIES && !summariesCache.has(dbPath)) {
      const oldest = summariesCache.keys().next().value;
      if (typeof oldest === "string") summariesCache.delete(oldest);
    }
    summariesCache.set(dbPath, { key, status: result.status, rows: result.rows });
  } else if (result.status === "read_failed") {
    summariesCache.delete(dbPath);
  }

  return {
    status: result.status,
    rows: result.rows.map((row) => ({ ...row })),
    stat,
  };
}
