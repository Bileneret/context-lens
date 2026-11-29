/**
 * Persistent settings in `${PLUGIN_DATA}/settings.json`.
 *
 * Reads are deliberately forgiving: a missing directory, a missing file, or
 * malformed JSON fall back to {@link DEFAULT_LENS_SETTINGS} instead of failing
 * the MCP server. Writes are atomic (temp file + rename in the same directory).
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  DEFAULT_ALERT_SETTINGS,
  DEFAULT_LENS_SETTINGS,
  type AlertSettings,
  type LensSettings,
  type LensSettingsPatch,
  type SurfaceSettings,
} from "../shared/types.ts";

/** File name inside `${PLUGIN_DATA}`. */
export const SETTINGS_FILE_NAME = "settings.json";

/** Shape accepted from disk; every field is optional so partial edits survive. */
const RawSettingsSchema = z.object({
  language: z.enum(["en", "ru"]).optional(),
  surfaces: z
    .object({
      auxPane: z.boolean().optional(),
      global: z.boolean().optional(),
      inline: z.boolean().optional(),
    })
    .optional(),
  windowLimitOverrides: z.record(z.string(), z.unknown()).optional(),
  modelWindowOverrides: z.record(z.string(), z.unknown()).optional(),
  eagerMcpServers: z.array(z.unknown()).optional(),
  pinnedConversationId: z.string().nullable().optional(),
  // Inner fields stay `unknown` so one corrupt alert cannot invalidate the
  // whole file; `normalizeAlerts` validates and clamps each field on its own.
  alerts: z
    .object({
      enabled: z.unknown().optional(),
      compactionWarnPercent: z.unknown().optional(),
      tier200kWarn: z.unknown().optional(),
      heavyStepTokens: z.unknown().optional(),
      brokenCacheHitPercent: z.unknown().optional(),
    })
    .optional()
    .catch(undefined),
});

type RawSettings = z.infer<typeof RawSettingsSchema>;

/** `settings.json` path for a given data directory. */
export function settingsPath(dataDir: string): string {
  return path.join(dataDir, SETTINGS_FILE_NAME);
}

function validLimit(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const limit = Math.floor(value);
  // Astronomical values (1e25, 300-digit runs) would pin usedFraction near 0.
  if (limit > Number.MAX_SAFE_INTEGER) return null;
  return limit >= 1 ? limit : null;
}

function normalizeLimits(
  value: Record<string, unknown> | undefined,
): Record<string, number> {
  const result: Record<string, number> = {};
  if (!value) return result;
  for (const [key, raw] of Object.entries(value)) {
    const trimmed = key.trim();
    if (trimmed.length === 0) continue;
    const limit = validLimit(raw);
    if (limit !== null) result[trimmed] = limit;
  }
  return result;
}

function normalizeEager(value: readonly unknown[] | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value ?? []) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function normalizePinned(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 200) return null;
  return trimmed;
}

function clampAlertNumber(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function alertBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/**
 * Normalizes an arbitrary `alerts` value from disk.
 *
 * Total by construction: every missing or corrupt field falls back to
 * {@link DEFAULT_ALERT_SETTINGS}, so a bad alert never sinks the whole file.
 * Always returns a fresh, mutable object (never the frozen singleton).
 */
export function normalizeAlerts(raw: unknown): AlertSettings {
  const value =
    typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    enabled: alertBoolean(value.enabled, DEFAULT_ALERT_SETTINGS.enabled),
    compactionWarnPercent: clampAlertNumber(
      value.compactionWarnPercent,
      50,
      98,
      DEFAULT_ALERT_SETTINGS.compactionWarnPercent,
    ),
    tier200kWarn: alertBoolean(value.tier200kWarn, DEFAULT_ALERT_SETTINGS.tier200kWarn),
    heavyStepTokens: clampAlertNumber(
      value.heavyStepTokens,
      0,
      10_000_000,
      DEFAULT_ALERT_SETTINGS.heavyStepTokens,
    ),
    brokenCacheHitPercent: clampAlertNumber(
      value.brokenCacheHitPercent,
      0,
      95,
      DEFAULT_ALERT_SETTINGS.brokenCacheHitPercent,
    ),
  };
}

function cloneAlerts(alerts: AlertSettings): AlertSettings {
  return {
    enabled: alerts.enabled,
    compactionWarnPercent: alerts.compactionWarnPercent,
    tier200kWarn: alerts.tier200kWarn,
    heavyStepTokens: alerts.heavyStepTokens,
    brokenCacheHitPercent: alerts.brokenCacheHitPercent,
  };
}

function toSettings(raw: RawSettings): LensSettings {
  return {
    language: raw.language ?? "en",
    surfaces: {
      auxPane: raw.surfaces?.auxPane ?? true,
      global: raw.surfaces?.global ?? true,
      inline: raw.surfaces?.inline ?? false,
    },
    windowLimitOverrides: normalizeLimits(raw.windowLimitOverrides),
    modelWindowOverrides: normalizeLimits(raw.modelWindowOverrides),
    eagerMcpServers: normalizeEager(raw.eagerMcpServers),
    pinnedConversationId: normalizePinned(raw.pinnedConversationId),
    alerts: normalizeAlerts(raw.alerts),
  };
}

/** Independent copy of the defaults (never hand out the frozen singleton). */
function cloneDefaults(): LensSettings {
  return {
    language: DEFAULT_LENS_SETTINGS.language,
    surfaces: { ...DEFAULT_LENS_SETTINGS.surfaces },
    windowLimitOverrides: { ...DEFAULT_LENS_SETTINGS.windowLimitOverrides },
    modelWindowOverrides: { ...DEFAULT_LENS_SETTINGS.modelWindowOverrides },
    eagerMcpServers: [...DEFAULT_LENS_SETTINGS.eagerMcpServers],
    pinnedConversationId: DEFAULT_LENS_SETTINGS.pinnedConversationId,
    alerts: cloneAlerts(DEFAULT_ALERT_SETTINGS),
  };
}

function cloneSettings(settings: LensSettings): LensSettings {
  return {
    language: settings.language,
    surfaces: { ...settings.surfaces },
    windowLimitOverrides: { ...settings.windowLimitOverrides },
    modelWindowOverrides: { ...settings.modelWindowOverrides },
    eagerMcpServers: [...settings.eagerMcpServers],
    pinnedConversationId: settings.pinnedConversationId,
    alerts: cloneAlerts(settings.alerts ?? DEFAULT_ALERT_SETTINGS),
  };
}

/**
 * Loads settings, falling back to defaults on every failure mode.
 *
 * @param dataDir `${PLUGIN_DATA}` or `null` when the host did not pass it.
 */
export function loadSettings(dataDir: string | null): LensSettings {
  if (!dataDir) return cloneDefaults();

  let text: string;
  try {
    text = readFileSync(settingsPath(dataDir), "utf8");
  } catch {
    return cloneDefaults();
  }

  // A UTF-8 BOM (Windows editors) makes JSON.parse throw, and the next
  // saveSettings would then persist the defaults over the real file.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return cloneDefaults();
  }

  const result = RawSettingsSchema.safeParse(parsed);
  if (!result.success) return cloneDefaults();

  return toSettings(result.data);
}

/**
 * Applies a limit override patch on top of `current`.
 *
 * `null` and non-positive numbers delete the key; other invalid values are
 * ignored so a bad client cannot silently drop a valid override.
 */
function applyLimitPatch(
  current: Record<string, number>,
  patch: Record<string, number | null> | undefined,
): Record<string, number> {
  const next = { ...current };
  if (!patch) return next;

  for (const [key, raw] of Object.entries(patch)) {
    const trimmed = key.trim();
    if (trimmed.length === 0) continue;

    if (raw === null) {
      delete next[trimmed];
      continue;
    }
    if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
    if (raw <= 0) {
      delete next[trimmed];
      continue;
    }

    const limit = validLimit(raw);
    if (limit !== null) next[trimmed] = limit;
  }

  return next;
}

/**
 * Applies a partial alert patch on top of `current`.
 *
 * Fields absent from the patch, or carrying an invalid value, keep their
 * current values — the same "ignore the bad value" rule as `surfaces`.
 */
function mergeAlerts(
  current: AlertSettings,
  patch: Partial<AlertSettings> | undefined,
): AlertSettings {
  if (!patch) return cloneAlerts(current);
  return {
    enabled: alertBoolean(patch.enabled, current.enabled),
    compactionWarnPercent: clampAlertNumber(
      patch.compactionWarnPercent,
      50,
      98,
      current.compactionWarnPercent,
    ),
    tier200kWarn: alertBoolean(patch.tier200kWarn, current.tier200kWarn),
    heavyStepTokens: clampAlertNumber(
      patch.heavyStepTokens,
      0,
      10_000_000,
      current.heavyStepTokens,
    ),
    brokenCacheHitPercent: clampAlertNumber(
      patch.brokenCacheHitPercent,
      0,
      95,
      current.brokenCacheHitPercent,
    ),
  };
}

function mergeSettings(current: LensSettings, patch: LensSettingsPatch): LensSettings {
  const language =
    patch.language === "en" || patch.language === "ru" ? patch.language : current.language;

  const surfaces: SurfaceSettings = {
    auxPane:
      typeof patch.surfaces?.auxPane === "boolean"
        ? patch.surfaces.auxPane
        : current.surfaces.auxPane,
    global:
      typeof patch.surfaces?.global === "boolean"
        ? patch.surfaces.global
        : current.surfaces.global,
    inline:
      typeof patch.surfaces?.inline === "boolean"
        ? patch.surfaces.inline
        : current.surfaces.inline,
  };

  const windowLimitOverrides = applyLimitPatch(
    current.windowLimitOverrides,
    patch.windowLimitOverrides,
  );
  const modelWindowOverrides = applyLimitPatch(
    current.modelWindowOverrides,
    patch.modelWindowOverrides,
  );
  const eagerMcpServers =
    patch.eagerMcpServers === undefined
      ? [...current.eagerMcpServers]
      : normalizeEager(patch.eagerMcpServers);
  const pinnedConversationId =
    patch.pinnedConversationId === undefined
      ? current.pinnedConversationId
      : normalizePinned(patch.pinnedConversationId);

  return {
    language,
    surfaces,
    windowLimitOverrides,
    modelWindowOverrides,
    eagerMcpServers,
    pinnedConversationId,
    alerts: mergeAlerts(current.alerts ?? DEFAULT_ALERT_SETTINGS, patch.alerts),
  };
}

/** Creates `dataDir` if needed and replaces `settings.json` atomically. */
function writeSettings(dataDir: string, settings: LensSettings): void {
  mkdirSync(dataDir, { recursive: true });

  const target = settingsPath(dataDir);
  const temporary = path.join(
    dataDir,
    `.${SETTINGS_FILE_NAME}.${process.pid}.${Date.now()}.tmp`,
  );
  const payload = `${JSON.stringify(settings, null, 2)}\n`;

  writeFileSync(temporary, payload, "utf8");
  try {
    renameSync(temporary, target);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // Best-effort cleanup; the original error matters more.
    }
    throw error;
  }
}

/**
 * Merges `patch` into the settings on disk, validates it, and persists it.
 *
 * A `null` (or `0`) limit override removes that key. `eagerMcpServers` is
 * trimmed and de-duplicated.
 *
 * @param dataDir `${PLUGIN_DATA}`; `null` means "validate and return only".
 */
export function saveSettings(
  dataDir: string | null,
  patch: LensSettingsPatch,
): LensSettings {
  const merged = mergeSettings(loadSettings(dataDir), patch);
  if (dataDir) writeSettings(dataDir, merged);
  return merged;
}

/** Deep copy helper for callers that want to hand settings across boundaries. */
export function copySettings(settings: LensSettings): LensSettings {
  return cloneSettings(settings);
}
