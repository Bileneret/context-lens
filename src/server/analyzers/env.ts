/**
 * Strictly anonymized environment dump for issue reports.
 *
 * Moved verbatim out of `diagnostics.ts` (F-0.5.0.9). Only versions, enums,
 * booleans, numeric counts and sanitized table names are copied; the
 * preformatted `text` is built from the same redacted fields.
 */

import { sanitizeTitle } from "../../shared/redact.ts";
import type {
  BreakdownSource,
  ContextTallyPayload,
  ContextTallyStatus,
  DiagnosticInfoPayload,
  EffectiveLimitSource,
  SurfaceSettings,
  TranscriptGeneration,
} from "../../shared/types.ts";
import { DEFAULT_ALERT_SETTINGS, SCHEMA_VERSION } from "../../shared/types.ts";
import type { ConfigScanResult } from "../config_reader.ts";
import type { DbInspection } from "../db_reader.ts";

/** Inputs of {@link buildDiagnosticInfo}. */
export type DiagnosticInfoInput = {
  pluginVersion: string;
  /** Snapshot of the same conversation; only aggregate fields are read (never titles/ids/paths). */
  payload: ContextTallyPayload | null;
  dbInfo: DbInspection;
  config: ConfigScanResult;
  /** Number of conversations discovered on disk (payload.conversations is capped at 15). */
  conversationCount: number;
  generatedAt?: string;
};

/** `on` / `off` for the Markdown dump. */
function onOff(value: boolean): string {
  return value ? "on" : "off";
}

/** `yes` / `no` for the Markdown dump. */
function yesNo(value: boolean): string {
  return value ? "yes" : "no";
}

/**
 * Strictly anonymized environment dump for issue reports.
 *
 * Only versions, OS/arch, enum values, booleans, numeric counts and sanitized
 * table names are copied into the payload. Conversation titles and IDs, file
 * paths, server/skill/plugin names and message text never enter the result,
 * and the preformatted `text` is built from the same redacted fields rather
 * than from the raw inputs.
 */
export function buildDiagnosticInfo(
  input: DiagnosticInfoInput,
): DiagnosticInfoPayload {
  const { payload, dbInfo, config } = input;

  const pluginVersion = sanitizeTitle(input.pluginVersion, 40) || "unknown";
  const nodeVersion = process.version;
  const platform = process.platform;
  const arch = process.arch;

  const status: ContextTallyStatus = payload?.status ?? "empty";
  const breakdownSource: BreakdownSource = payload?.breakdownSource ?? "none";
  const generation: TranscriptGeneration = payload?.generation ?? "unknown";
  const effectiveLimitSource: EffectiveLimitSource =
    payload?.effectiveLimitSource ?? "unknown";

  const surfaces: SurfaceSettings = {
    ...(payload?.settings?.surfaces ?? {
      auxPane: false,
      global: false,
      inline: false,
    }),
  };

  const alertsEnabled =
    payload?.settings?.alerts?.enabled ?? DEFAULT_ALERT_SETTINGS.enabled;

  const { sqliteAvailable, dbPresent, walPresent } = dbInfo;
  const dbTables = dbInfo.tables
    .map((table) => sanitizeTitle(table, 40))
    .filter(Boolean)
    .slice(0, 40);

  const counts = {
    conversations: Math.max(0, Math.round(input.conversationCount)),
    plugins: (config.plugins ?? []).length,
    mcpServers: config.mcpServers.length,
    eagerMcpServers: config.mcpServers.filter((server) => server.eager).length,
    skills: config.skills.length,
    metaFiles: config.metaFiles.length,
  };

  const text = [
    "### Context Tally diagnostic info",
    "",
    `- Plugin: ${pluginVersion} (schema ${SCHEMA_VERSION})`,
    `- Node: ${nodeVersion} · ${platform} ${arch}`,
    `- Status: ${status}`,
    `- Breakdown: ${breakdownSource} · generation: ${generation}`,
    `- Limit source: ${effectiveLimitSource}`,
    `- SQLite: ${sqliteAvailable ? "available" : "unavailable"} · db: ${yesNo(
      dbPresent,
    )} · wal: ${yesNo(walPresent)}`,
    `- DB tables: ${dbTables.length > 0 ? dbTables.join(", ") : "none"}`,
    `- Surfaces: auxPane ${onOff(surfaces.auxPane)} · global ${onOff(
      surfaces.global,
    )} · inline ${onOff(surfaces.inline)}`,
    `- Alerts: ${onOff(alertsEnabled)}`,
    `- Counts: conversations ${counts.conversations} · plugins ${
      counts.plugins
    } · MCP servers ${counts.mcpServers} (eager ${
      counts.eagerMcpServers
    }) · skills ${counts.skills} · meta files ${counts.metaFiles}`,
    "",
    "No paths, titles, conversation IDs, server names or message text are included.",
  ].join("\n");

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "env",
    pluginVersion,
    nodeVersion,
    platform,
    arch,
    status,
    breakdownSource,
    generation,
    effectiveLimitSource,
    sqliteAvailable,
    dbPresent,
    walPresent,
    dbTables,
    surfaces,
    alertsEnabled,
    counts,
    text,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
  };
}
