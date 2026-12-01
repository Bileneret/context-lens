/**
 * Persistent settings in `${PLUGIN_DATA}/settings.json`.
 *
 * Reads are deliberately forgiving: a missing directory, a missing file, or
 * malformed JSON fall back to {@link DEFAULT_TALLY_SETTINGS} instead of failing
 * the MCP server. A syntactically valid file is salvaged field by field, so one
 * corrupt entry never discards the rest. Before overwriting a file that had to
 * be salvaged, `saveSettings` keeps a best-effort `settings.json.bak` copy of
 * the original bytes. Writes are atomic (temp file + rename in the same
 * directory).
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_ALERT_SETTINGS,
  DEFAULT_TALLY_SETTINGS,
  type AlertSettings,
  type CacheIndexMode,
  type Language,
  type TallySettings,
  type TallySettingsPatch,
  type SurfaceSettings,
} from "../shared/types.ts";

/** File name inside `${PLUGIN_DATA}`. */
export const SETTINGS_FILE_NAME = "settings.json";

/** Corpus index file name inside `${PLUGIN_DATA}` (F-0.6.0.1). */
export const INDEX_CACHE_FILE_NAME = "corpus-index.json";

/** Temporary probe file used to test that `${PLUGIN_DATA}` is writable. */
export const INDEX_PROBE_FILE_NAME = ".index-probe";

/** `settings.json` path for a given data directory. */
export function settingsPath(dataDir: string): string {
  return path.join(dataDir, SETTINGS_FILE_NAME);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

/** Independent copy of the defaults (never hand out the frozen singleton). */
function cloneDefaults(): TallySettings {
  return {
    language: DEFAULT_TALLY_SETTINGS.language,
    surfaces: { ...DEFAULT_TALLY_SETTINGS.surfaces },
    windowLimitOverrides: { ...DEFAULT_TALLY_SETTINGS.windowLimitOverrides },
    modelWindowOverrides: { ...DEFAULT_TALLY_SETTINGS.modelWindowOverrides },
    eagerMcpServers: [...DEFAULT_TALLY_SETTINGS.eagerMcpServers],
    pinnedConversationId: DEFAULT_TALLY_SETTINGS.pinnedConversationId,
    alerts: cloneAlerts(DEFAULT_ALERT_SETTINGS),
    cacheIndex: "auto",
  };
}

function cloneSettings(settings: TallySettings): TallySettings {
  return {
    language: settings.language,
    surfaces: { ...settings.surfaces },
    windowLimitOverrides: { ...settings.windowLimitOverrides },
    modelWindowOverrides: { ...settings.modelWindowOverrides },
    eagerMcpServers: [...settings.eagerMcpServers],
    pinnedConversationId: settings.pinnedConversationId,
    alerts: cloneAlerts(settings.alerts ?? DEFAULT_ALERT_SETTINGS),
    cacheIndex: settings.cacheIndex === "off" ? "off" : "auto",
  };
}

type LoadedSettings = {
  settings: TallySettings;
  /** Original file contents (BOM included), or `null` when nothing was read. */
  rawText: string | null;
  /** `true` when any field had to be repaired or the JSON was unreadable. */
  hadCorruption: boolean;
};

/**
 * Reads `settings.json` and salvages it field by field.
 *
 * Unreadable JSON (or a non-object root) yields defaults with `hadCorruption`.
 * For a readable object, every top-level field is validated independently: a
 * bad value resets only that field, so one corrupt entry never discards valid
 * neighbours. `rawText` preserves the on-disk string for a backup.
 */
function loadSettingsWithStatus(dataDir: string | null): LoadedSettings {
  if (!dataDir) {
    return { settings: cloneDefaults(), rawText: null, hadCorruption: false };
  }

  let rawText: string;
  try {
    rawText = readFileSync(settingsPath(dataDir), "utf8");
  } catch {
    return { settings: cloneDefaults(), rawText: null, hadCorruption: false };
  }

  // A UTF-8 BOM (Windows editors) makes JSON.parse throw. Strip it only for
  // parsing; `rawText` above keeps the original bytes for the `.bak` copy.
  let text = rawText;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { settings: cloneDefaults(), rawText, hadCorruption: true };
  }

  if (!isPlainObject(parsed)) {
    return { settings: cloneDefaults(), rawText, hadCorruption: true };
  }

  let hadCorruption = false;

  let language: Language = "en";
  if (parsed.language !== undefined) {
    if (parsed.language === "en" || parsed.language === "ru") {
      language = parsed.language;
    } else {
      hadCorruption = true;
    }
  }

  const surfaces: SurfaceSettings = {
    auxPane: DEFAULT_TALLY_SETTINGS.surfaces.auxPane,
    global: DEFAULT_TALLY_SETTINGS.surfaces.global,
    inline: DEFAULT_TALLY_SETTINGS.surfaces.inline,
  };
  if (parsed.surfaces !== undefined) {
    if (isPlainObject(parsed.surfaces)) {
      for (const key of ["auxPane", "global", "inline"] as const) {
        const value = parsed.surfaces[key];
        if (value === undefined) continue;
        if (typeof value === "boolean") surfaces[key] = value;
        else hadCorruption = true;
      }
    } else {
      hadCorruption = true;
    }
  }

  let windowLimitOverrides: Record<string, number> = {};
  if (parsed.windowLimitOverrides !== undefined) {
    if (isPlainObject(parsed.windowLimitOverrides)) {
      windowLimitOverrides = normalizeLimits(parsed.windowLimitOverrides);
    } else {
      hadCorruption = true;
    }
  }

  let modelWindowOverrides: Record<string, number> = {};
  if (parsed.modelWindowOverrides !== undefined) {
    if (isPlainObject(parsed.modelWindowOverrides)) {
      modelWindowOverrides = normalizeLimits(parsed.modelWindowOverrides);
    } else {
      hadCorruption = true;
    }
  }

  let eagerMcpServers: string[] = [];
  if (parsed.eagerMcpServers !== undefined) {
    if (Array.isArray(parsed.eagerMcpServers)) {
      eagerMcpServers = normalizeEager(parsed.eagerMcpServers);
    } else {
      hadCorruption = true;
    }
  }

  let pinnedConversationId: string | null = null;
  if (parsed.pinnedConversationId !== undefined && parsed.pinnedConversationId !== null) {
    if (typeof parsed.pinnedConversationId === "string") {
      pinnedConversationId = normalizePinned(parsed.pinnedConversationId);
    } else {
      hadCorruption = true;
    }
  }

  let alerts: AlertSettings = cloneAlerts(DEFAULT_ALERT_SETTINGS);
  if (parsed.alerts !== undefined) {
    if (isPlainObject(parsed.alerts)) {
      alerts = normalizeAlerts(parsed.alerts);
    } else {
      hadCorruption = true;
    }
  }

  let cacheIndex: CacheIndexMode = "auto";
  if (parsed.cacheIndex !== undefined) {
    if (parsed.cacheIndex === "auto" || parsed.cacheIndex === "off") {
      cacheIndex = parsed.cacheIndex;
    } else {
      hadCorruption = true;
    }
  }

  return {
    settings: {
      language,
      surfaces,
      windowLimitOverrides,
      modelWindowOverrides,
      eagerMcpServers,
      pinnedConversationId,
      alerts,
      cacheIndex,
    },
    rawText,
    hadCorruption,
  };
}

/**
 * Loads settings, salvaging every readable field and falling back to defaults
 * per field on corruption.
 *
 * @param dataDir `${PLUGIN_DATA}` or `null` when the host did not pass it.
 */
export function loadSettings(dataDir: string | null): TallySettings {
  return loadSettingsWithStatus(dataDir).settings;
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

function mergeSettings(current: TallySettings, patch: TallySettingsPatch): TallySettings {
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

  const cacheIndex: CacheIndexMode =
    patch.cacheIndex === "auto" || patch.cacheIndex === "off"
      ? patch.cacheIndex
      : (current.cacheIndex ?? "auto");

  return {
    language,
    surfaces,
    windowLimitOverrides,
    modelWindowOverrides,
    eagerMcpServers,
    pinnedConversationId,
    alerts: mergeAlerts(current.alerts ?? DEFAULT_ALERT_SETTINGS, patch.alerts),
    cacheIndex,
  };
}

/** Creates `dataDir` if needed and replaces `settings.json` atomically. */
function writeSettings(dataDir: string, settings: TallySettings): void {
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
 * The current file is loaded with per-field salvage first. If that load saw
 * corruption, the original text is copied to `settings.json.bak` (best effort,
 * never fatal) and only then is the file rewritten.
 *
 * A `null` (or `0`) limit override removes that key. `eagerMcpServers` is
 * trimmed and de-duplicated.
 *
 * @param dataDir `${PLUGIN_DATA}`; `null` means "validate and return only".
 */
export function saveSettings(
  dataDir: string | null,
  patch: TallySettingsPatch,
): TallySettings {
  const loaded = loadSettingsWithStatus(dataDir);
  const merged = mergeSettings(loaded.settings, patch);
  if (dataDir) {
    // Keep the broken original before overwriting it. A failed backup must
    // never break saving, so this stays best-effort.
    if (loaded.hadCorruption && loaded.rawText !== null) {
      try {
        mkdirSync(dataDir, { recursive: true });
        writeFileSync(`${settingsPath(dataDir)}.bak`, loaded.rawText, "utf8");
      } catch {
        // Best-effort: a failed backup must never break saving.
      }
    }
    writeSettings(dataDir, merged);
  }
  return merged;
}

/** Deep copy helper for callers that want to hand settings across boundaries. */
export function copySettings(settings: TallySettings): TallySettings {
  return cloneSettings(settings);
}

/* -------------------------------------------------------------------------- */
/* Plugin data files (v0.6.0)                                                 */
/* -------------------------------------------------------------------------- */

/** `<dataDir>/<name>`, always inside `${PLUGIN_DATA}`. */
export function pluginDataPath(dataDir: string, name: string): string {
  return path.join(dataDir, name);
}

/**
 * Reads one text file from `${PLUGIN_DATA}`.
 *
 * Never throws: a missing directory, a missing file or an unreadable one all
 * resolve to `null`, so a corrupted index degrades to a rebuild.
 */
export function readPluginDataFile(dataDir: string | null, name: string): string | null {
  if (dataDir === null) return null;
  try {
    return readFileSync(pluginDataPath(dataDir, name), "utf8");
  } catch {
    return null;
  }
}

/**
 * Atomically replaces one text file inside `${PLUGIN_DATA}`.
 *
 * Temp file + rename in the same directory, exactly like `settings.json`.
 * Returns `false` instead of throwing: an unwritable plugin directory is a
 * degraded state (`cache_index_unavailable`), not a failed tool call.
 */
export function writePluginDataFile(
  dataDir: string | null,
  name: string,
  contents: string,
): boolean {
  if (dataDir === null) return false;

  try {
    mkdirSync(dataDir, { recursive: true });
    const target = pluginDataPath(dataDir, name);
    const temporary = path.join(
      dataDir,
      `.${name}.${process.pid}.${Date.now()}.tmp`,
    );
    writeFileSync(temporary, contents, "utf8");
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
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes one file from `${PLUGIN_DATA}` (best effort).
 *
 * Used by the write probe and by explicit index invalidation.
 */
export function removePluginDataFile(dataDir: string | null, name: string): boolean {
  if (dataDir === null) return false;
  try {
    unlinkSync(pluginDataPath(dataDir, name));
    return true;
  } catch {
    return false;
  }
}

/**
 * Proves that `${PLUGIN_DATA}` is writable before the index is trusted.
 *
 * Runs on demand only (the first Corpus open), never at startup: it creates
 * the directory, writes and deletes a tiny probe file. Any failure resolves to
 * `false` so the caller can fall back to a memory-only scan with a badge.
 */
export function probePluginDataWritable(dataDir: string | null): boolean {
  if (dataDir === null) return false;
  try {
    mkdirSync(dataDir, { recursive: true });
    const probe = pluginDataPath(dataDir, INDEX_PROBE_FILE_NAME);
    writeFileSync(probe, String(Date.now()), "utf8");
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}
