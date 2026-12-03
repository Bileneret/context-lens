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

import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { isInsideRootReal } from "../shared/pathsafe.ts";
import {
  MINI_MAX_HEIGHT,
  MINI_MAX_WIDTH,
  MINI_MIN_HEIGHT,
  MINI_MIN_WIDTH,
  isMiniOnTopMode,
  sanitizeMiniPrefs,
  type MiniOnTopMode,
  type MiniPrefs,
} from "../shared/mini.ts";
import {
  DEFAULT_ALERT_SETTINGS,
  DEFAULT_EFFICIENCY_GOALS,
  DEFAULT_TALLY_SETTINGS,
  type AlertSettings,
  type CacheIndexMode,
  type EfficiencyGoals,
  type Language,
  type TallySettings,
  type TallySettingsPatch,
  type SurfaceSettings,
} from "../shared/types.ts";

/** Inclusive bounds of `tokensPerStepMax` (F-0.7.0.4). */
export const TOKENS_PER_STEP_MAX_MIN = 1;
export const TOKENS_PER_STEP_MAX_MAX = 10_000_000;

/** Inclusive bounds of the two ratio goals (`cacheShareMin`, `tpsCoverageMin`). */
export const RATIO_GOAL_MIN = 0;
export const RATIO_GOAL_MAX = 1;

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

function cloneGoals(goals: EfficiencyGoals): EfficiencyGoals {
  return {
    tokensPerStepMax: goals.tokensPerStepMax,
    cacheShareMin: goals.cacheShareMin,
    tpsCoverageMin: goals.tpsCoverageMin,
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
    efficiencyGoals: cloneGoals(DEFAULT_EFFICIENCY_GOALS),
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
    efficiencyGoals: cloneGoals(settings.efficiencyGoals ?? DEFAULT_EFFICIENCY_GOALS),
  };
}

type LoadedSettings = {
  settings: TallySettings;
  /** Original file contents (BOM included), or `null` when nothing was read. */
  rawText: string | null;
  /** `true` when any field had to be repaired or the JSON was unreadable. */
  hadCorruption: boolean;
};

/** Validation rule for one efficiency goal. */
type GoalRule = {
  min: number;
  max: number;
  /** Whole numbers only (`tokensPerStepMax` is a token count). */
  integer: boolean;
};

/** Range (and integer-ness) of every goal, matching the UI and CHANGELOG. */
const GOAL_LIMITS: Record<keyof EfficiencyGoals, GoalRule> = {
  tokensPerStepMax: {
    min: TOKENS_PER_STEP_MAX_MIN,
    max: TOKENS_PER_STEP_MAX_MAX,
    integer: true,
  },
  cacheShareMin: { min: RATIO_GOAL_MIN, max: RATIO_GOAL_MAX, integer: false },
  tpsCoverageMin: { min: RATIO_GOAL_MIN, max: RATIO_GOAL_MAX, integer: false },
};

/**
 * Validates one goal value.
 *
 * `null` is a legitimate "goal unset"; `undefined` means "unusable value"
 * (`NaN`, a string, a boolean, a fraction where a whole token count is
 * required, or a number outside `min..max`).
 */
function validGoalValue(
  value: unknown,
  rule: GoalRule,
): number | null | undefined {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (rule.integer && !Number.isInteger(value)) return undefined;
  if (value < rule.min || value > rule.max) return undefined;
  return value;
}

/**
 * Salvages the optional `efficiencyGoals` object from disk.
 *
 * Absence of the field is *not* corruption (that is how files written before
 * v0.7.0 look). A present but unusable object sets `corrupted` and resets only
 * the bad fields to `null`, mirroring the per-field salvage of the rest of the
 * file.
 */
function normalizeEfficiencyGoals(raw: unknown): {
  goals: EfficiencyGoals;
  corrupted: boolean;
} {
  if (!isPlainObject(raw)) {
    return { goals: cloneGoals(DEFAULT_EFFICIENCY_GOALS), corrupted: true };
  }

  let corrupted = false;
  const read = (key: keyof EfficiencyGoals): number | null => {
    const value = raw[key];
    if (value === undefined) return null;
    const valid = validGoalValue(value, GOAL_LIMITS[key]);
    if (valid === undefined) {
      corrupted = true;
      return null;
    }
    return valid;
  };

  return {
    goals: {
      tokensPerStepMax: read("tokensPerStepMax"),
      cacheShareMin: read("cacheShareMin"),
      tpsCoverageMin: read("tpsCoverageMin"),
    },
    corrupted,
  };
}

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

  const target = settingsPath(dataDir);
  // A symlinked settings file that points outside the plugin data directory is
  // never read: otherwise a later `.bak` copy would preserve its content.
  if (!isInsideRootReal(target, dataDir)) {
    return { settings: cloneDefaults(), rawText: null, hadCorruption: true };
  }

  let rawText: string;
  try {
    rawText = readFileSync(target, "utf8");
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

  // Absent `efficiencyGoals` is the normal shape of a pre-v0.7.0 file, so it
  // gets defaults without flagging corruption. A present but unusable object
  // or field resets only that part and sets `hadCorruption`.
  let efficiencyGoals: EfficiencyGoals = cloneGoals(DEFAULT_EFFICIENCY_GOALS);
  if (parsed.efficiencyGoals !== undefined) {
    const normalized = normalizeEfficiencyGoals(parsed.efficiencyGoals);
    efficiencyGoals = normalized.goals;
    if (normalized.corrupted) hadCorruption = true;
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
      efficiencyGoals,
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

/**
 * Applies a partial efficiency-goal patch on top of `current`.
 *
 * `undefined` keeps the saved value, `null` clears the goal, and an unusable
 * value (`NaN`, a string, out of range) is ignored so a bad client cannot wipe
 * a valid threshold. Matches the "ignore the bad value" rule of `surfaces`.
 */
function mergeEfficiencyGoals(
  current: EfficiencyGoals,
  patch: Partial<EfficiencyGoals> | undefined,
): EfficiencyGoals {
  const next = cloneGoals(current);
  if (patch === undefined || !isPlainObject(patch)) return next;
  const source: Record<string, unknown> = patch;

  const merge = (key: keyof EfficiencyGoals): number | null => {
    const raw = source[key];
    if (raw === undefined) return next[key];
    const valid = validGoalValue(raw, GOAL_LIMITS[key]);
    return valid === undefined ? next[key] : valid;
  };

  return {
    tokensPerStepMax: merge("tokensPerStepMax"),
    cacheShareMin: merge("cacheShareMin"),
    tpsCoverageMin: merge("tpsCoverageMin"),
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
    efficiencyGoals: mergeEfficiencyGoals(
      current.efficiencyGoals ?? DEFAULT_EFFICIENCY_GOALS,
      patch.efficiencyGoals,
    ),
  };
}

/** Creates `dataDir` if needed and replaces `settings.json` atomically. */
function writeSettings(dataDir: string, settings: TallySettings): void {
  const target = settingsPath(dataDir);
  // A settings target is a fixed name under `dataDir`; the guard is here so
  // every writeFileSync in this module is preceded by the same check.
  if (!isInsideRootReal(target, dataDir)) {
    throw new Error("Unsafe settings path");
  }
  mkdirSync(dataDir, { recursive: true });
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
        const backup = `${settingsPath(dataDir)}.bak`;
        if (!isInsideRootReal(backup, dataDir)) throw new Error("Unsafe backup path");
        mkdirSync(dataDir, { recursive: true });
        writeFileSync(backup, loaded.rawText, "utf8");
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
 * `true` when `name` is one boring file name.
 *
 * Plugin data files live directly under `${PLUGIN_DATA}`, so a separator, a
 * `.`/`..` segment or an absolute path is never legitimate. The real-path check
 * below catches a symlinked file that points outside the directory.
 */
function isSafePluginDataName(name: string): boolean {
  if (typeof name !== "string" || name.length === 0) return false;
  if (name === "." || name === "..") return false;
  if (name.includes("\0")) return false;
  if (name.includes("/") || name.includes("\\")) return false;
  return !path.isAbsolute(name);
}

/** Validates the name and the resolved target against `dataDir`. */
function isSafePluginDataTarget(dataDir: string, name: string): boolean {
  return (
    isSafePluginDataName(name) &&
    isInsideRootReal(pluginDataPath(dataDir, name), dataDir)
  );
}

/**
 * Reads one text file from `${PLUGIN_DATA}`.
 *
 * Never throws: a missing directory, a missing file or an unreadable one all
 * resolve to `null`, so a corrupted index degrades to a rebuild.
 */
export function readPluginDataFile(dataDir: string | null, name: string): string | null {
  if (dataDir === null || !isSafePluginDataTarget(dataDir, name)) return null;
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
  if (dataDir === null || !isSafePluginDataTarget(dataDir, name)) return false;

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
  if (dataDir === null || !isSafePluginDataTarget(dataDir, name)) return false;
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
  if (dataDir === null || !isSafePluginDataTarget(dataDir, INDEX_PROBE_FILE_NAME)) {
    return false;
  }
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

/* -------------------------------------------------------------------------- */
/* Handoff bundles (v0.7.0, F-0.7.0.2)                                        */
/* -------------------------------------------------------------------------- */

/** Subdirectory of `${PLUGIN_DATA}` that holds oversized handoff bundles. */
export const HANDOFF_DIR_NAME = "handoff";

/** How many stored handoff bundles survive rotation. */
export const HANDOFF_KEEP_FILES = 5;

/** Bundle ids become file names, so only boring characters are accepted. */
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Process-monotonic suffix for temp names written in the same millisecond. */
let bundleTempCounter = 0;

/** `true` for a bundle id that is safe to use as one path segment. */
export function isSafeBundleId(bundleId: unknown): bundleId is string {
  return typeof bundleId === "string" && bundleId.length > 0 && bundleId.length <= 200 && BUNDLE_ID_PATTERN.test(bundleId);
}

/** `${dataDir}/handoff`. */
export function handoffBundleDir(dataDir: string): string {
  return path.join(dataDir, HANDOFF_DIR_NAME);
}

/** `${dataDir}/handoff/<bundleId>.json`. */
export function handoffBundlePath(dataDir: string, bundleId: string): string {
  return path.join(handoffBundleDir(dataDir), `${bundleId}.json`);
}

/**
 * Deletes all but the newest {@link HANDOFF_KEEP_FILES} `*.json` bundles.
 *
 * Sorted by `mtimeMs` descending, then by name descending as a deterministic
 * tie-breaker (six files written in the same millisecond still leave five).
 * `protectedName` always sorts first, so a just-written bundle survives even
 * when the filesystem reports an older or identical timestamp for it; deleting
 * a file and then returning its path would break the caller's contract.
 * Temporary files are never touched. Best effort: never throws.
 */
function rotateHandoffBundles(directory: string, protectedName?: string): void {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }

  const entries: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith(".json")) continue;
    try {
      const stats = statSync(path.join(directory, name));
      if (!stats.isFile()) continue;
      entries.push({ name, mtimeMs: stats.mtimeMs });
    } catch {
      // A file may vanish between readdir and stat; ignore it.
    }
  }

  entries.sort((left, right) => {
    if (left.name === right.name) return 0;
    if (protectedName !== undefined) {
      if (left.name === protectedName) return -1;
      if (right.name === protectedName) return 1;
    }
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
    if (left.name < right.name) return 1;
    if (left.name > right.name) return -1;
    return 0;
  });

  for (const stale of entries.slice(HANDOFF_KEEP_FILES)) {
    const stalePath = path.join(directory, stale.name);
    // `readdirSync` yields single segments, but a file can still be a symlink
    // or junction out of the directory; never unlink through one.
    if (!isInsideRootReal(stalePath, directory)) continue;
    try {
      unlinkSync(stalePath);
    } catch {
      // Rotation is best effort.
    }
  }
}

/**
 * Atomically writes one redacted handoff bundle to `${PLUGIN_DATA}/handoff/`.
 *
 * Returns the absolute stored path, or `null` when the bundle cannot be
 * written (`dataDir=null`, unsafe id, read-only disk). The caller degrades to
 * an inline payload instead of failing the tool call.
 *
 * The temp name carries pid, epoch ms, a process counter and four random hex
 * characters, so two requests in the same millisecond cannot collide. The
 * target is checked against the root before the rename.
 */
export function writeHandoffBundle(
  dataDir: string | null,
  bundleId: string,
  contents: string,
): string | null {
  if (dataDir === null || !isSafeBundleId(bundleId)) return null;

  const directory = handoffBundleDir(dataDir);
  const target = handoffBundlePath(dataDir, bundleId);

  // `isInsideRootReal` resolves a missing tail through its nearest existing
  // ancestor, so the check works before `handoff/` exists. It is repeated after
  // `mkdirSync` in case the directory was swapped for a link in between.
  if (!isInsideRootReal(directory, dataDir) || !isInsideRootReal(target, directory)) {
    return null;
  }
  try {
    mkdirSync(directory, { recursive: true });
  } catch {
    return null;
  }
  if (!isInsideRootReal(directory, dataDir) || !isInsideRootReal(target, directory)) {
    return null;
  }

  try {
    bundleTempCounter += 1;
    const temporary = path.join(
      directory,
      `.${bundleId}.${process.pid}.${Date.now()}.${bundleTempCounter}.${randomBytes(2).toString("hex")}.tmp`,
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
  } catch {
    return null;
  }

  rotateHandoffBundles(directory, path.basename(target));
  return target;
}

/* -------------------------------------------------------------------------- */
/* Isolated mini-window Chromium profile                                      */
/* -------------------------------------------------------------------------- */

/** Subdirectory of `${PLUGIN_DATA}` that holds isolated mini-window profiles. */
export const MINI_PROFILE_DIR_NAME = "mini-profile";

const MINI_BROWSER_PATTERN = /^[a-z0-9_-]{1,32}$/i;

export type MiniProfileResult =
  | { ok: true; profileDir: string; wrotePrefs: boolean }
  | { ok: false; code: string };

/**
 * Prepares an isolated Chromium user-data directory under `${PLUGIN_DATA}/mini-profile/<browser>`
 * with background-throttling and sleeping-tab features disabled.
 *
 * Every path is verified with {@link isInsideRootReal} so symlinks/junctions
 * cannot escape `${PLUGIN_DATA}`. Malformed existing `Preferences` files are
 * left untouched so concurrent browser flushes are never clobbered.
 */
export function prepareMiniProfileDir(
  dataDir: string | null | undefined,
  browser: string,
): MiniProfileResult {
  if (typeof dataDir !== "string" || dataDir.trim().length === 0) {
    return { ok: false, code: "no_data_dir" };
  }
  const trimmedBrowser = typeof browser === "string" ? browser.trim() : "";
  if (!MINI_BROWSER_PATTERN.test(trimmedBrowser)) {
    return { ok: false, code: "invalid_browser" };
  }
  const safeBrowser = trimmedBrowser.toLowerCase();
  const miniRoot = path.join(dataDir, MINI_PROFILE_DIR_NAME);
  const profileDir = path.join(miniRoot, safeBrowser);
  const defaultDir = path.join(profileDir, "Default");
  const firstRunFile = path.join(profileDir, "First Run");
  const prefsFile = path.join(defaultDir, "Preferences");

  if (
    !isInsideRootReal(miniRoot, dataDir) ||
    !isInsideRootReal(profileDir, dataDir) ||
    !isInsideRootReal(defaultDir, dataDir)
  ) {
    return { ok: false, code: "path_rejected" };
  }

  try {
    mkdirSync(defaultDir, { recursive: true });
  } catch {
    return { ok: false, code: "mkdir_failed" };
  }

  if (
    !isInsideRootReal(miniRoot, dataDir) ||
    !isInsideRootReal(profileDir, dataDir) ||
    !isInsideRootReal(defaultDir, dataDir) ||
    !isInsideRootReal(firstRunFile, dataDir) ||
    !isInsideRootReal(prefsFile, dataDir)
  ) {
    return { ok: false, code: "path_rejected" };
  }

  try {
    try {
      writeFileSync(firstRunFile, "", { flag: "wx" });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "EEXIST") throw error;
    }

    let existing: Record<string, unknown> = {};
    let hadFile = false;
    try {
      const raw = readFileSync(prefsFile, "utf8");
      hadFile = true;
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainObject(parsed)) {
        return { ok: true, profileDir, wrotePrefs: false };
      }
      existing = parsed;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        return { ok: true, profileDir, wrotePrefs: false };
      }
    }

    const curBg = isPlainObject(existing.background_mode) ? existing.background_mode : {};
    const curSleep = isPlainObject(existing.sleeping_tabs) ? existing.sleeping_tabs : {};
    const curEff = isPlainObject(existing.efficiency_mode) ? existing.efficiency_mode : {};
    const curBrowser = isPlainObject(existing.browser) ? existing.browser : {};
    const curProfile = isPlainObject(existing.profile) ? existing.profile : {};
    const placementKeys = [
      "app_window_placement",
      "window_placement",
      "window_placement_popup",
    ] as const;
    const hasWindowPlacement = placementKeys.some(
      (key) => key in curBrowser || key in existing,
    );

    const needsWrite =
      !hadFile ||
      hasWindowPlacement ||
      curBg.enabled !== false ||
      curSleep.enabled !== false ||
      curEff.enabled !== 0 ||
      curBrowser.has_seen_welcome_page !== true ||
      curProfile.exit_type !== "Normal" ||
      curProfile.exited_cleanly !== true;

    if (needsWrite) {
      const cleanExisting: Record<string, unknown> = { ...existing };
      const cleanBrowser: Record<string, unknown> = { ...curBrowser, has_seen_welcome_page: true };
      for (const key of placementKeys) {
        delete cleanExisting[key];
        delete cleanBrowser[key];
      }
      const merged = {
        ...cleanExisting,
        background_mode: { ...curBg, enabled: false },
        sleeping_tabs: { ...curSleep, enabled: false },
        efficiency_mode: { ...curEff, enabled: 0 },
        browser: cleanBrowser,
        profile: { ...curProfile, exit_type: "Normal", exited_cleanly: true },
      };
      bundleTempCounter += 1;
      const tmpFile = path.join(
        defaultDir,
        `.Preferences.${process.pid}.${Date.now()}.${bundleTempCounter}.${randomBytes(2).toString("hex")}.tmp`,
      );
      writeFileSync(tmpFile, JSON.stringify(merged), "utf8");
      try {
        renameSync(tmpFile, prefsFile);
      } catch (renameErr) {
        try {
          unlinkSync(tmpFile);
        } catch {
          // Best-effort cleanup.
        }
        throw renameErr;
      }
    }

    return { ok: true, profileDir, wrotePrefs: needsWrite };
  } catch {
    return { ok: false, code: "profile_write_failed" };
  }
}

/* -------------------------------------------------------------------------- */
/* Persisted mini-window state (cross-OS, inside ${PLUGIN_DATA})              */
/* -------------------------------------------------------------------------- */

export const MINI_WINDOW_BOUNDS_FILE_NAME = "mini-window.json";

export type MiniWindowBounds = {
  width: number;
  height: number;
};

export type MiniWindowState = {
  bounds: MiniWindowBounds | null;
  prefs: MiniPrefs | null;
  onTopMode: MiniOnTopMode | null;
  hideBorder: boolean | null;
};

function clampMiniWindowBounds(width: number, height: number): MiniWindowBounds {
  return {
    width: Math.min(MINI_MAX_WIDTH, Math.max(MINI_MIN_WIDTH, Math.round(width))),
    height: Math.min(MINI_MAX_HEIGHT, Math.max(MINI_MIN_HEIGHT, Math.round(height))),
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseMiniWindowState(parsed: unknown): MiniWindowState | null {
  if (!isPlainObject(parsed)) return null;
  const state: MiniWindowState = {
    bounds: null,
    prefs: null,
    onTopMode: null,
    hideBorder: null,
  };

  // Legacy `v: 1` stored `{ v, width, height }` at the root.
  if (isFiniteNumber(parsed.width) && isFiniteNumber(parsed.height)) {
    state.bounds = clampMiniWindowBounds(parsed.width, parsed.height);
  } else if (isPlainObject(parsed.bounds)) {
    const bounds = parsed.bounds;
    if (isFiniteNumber(bounds.width) && isFiniteNumber(bounds.height)) {
      state.bounds = clampMiniWindowBounds(bounds.width, bounds.height);
    }
  }

  const prefs = sanitizeMiniPrefs(parsed.prefs);
  if (prefs !== null) state.prefs = prefs;
  if (isMiniOnTopMode(parsed.onTopMode)) state.onTopMode = parsed.onTopMode;
  if (typeof parsed.hideBorder === "boolean") state.hideBorder = parsed.hideBorder;
  return state;
}

/**
 * Loads persisted mini-window bounds, section preferences, on-top mode and
 * border preference from `${PLUGIN_DATA}/mini-window.json`.
 * Returns `null` when the file is absent, malformed or outside `dataDir`.
 */
export function loadMiniWindowState(
  dataDir: string | null | undefined,
): MiniWindowState | null {
  if (typeof dataDir !== "string" || dataDir.trim().length === 0) return null;
  const target = path.join(dataDir, MINI_WINDOW_BOUNDS_FILE_NAME);
  if (!isInsideRootReal(target, dataDir)) return null;
  try {
    const raw = readFileSync(target, "utf8");
    return parseMiniWindowState(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Atomically persists a partial mini-window state merge inside
 * `${PLUGIN_DATA}/mini-window.json` (schema `v: 2`). All paths are verified
 * with {@link isInsideRootReal}.
 */
export function saveMiniWindowState(
  dataDir: string | null | undefined,
  patch: Partial<MiniWindowState>,
): MiniWindowState | null {
  if (typeof dataDir !== "string" || dataDir.trim().length === 0) return null;
  const target = path.join(dataDir, MINI_WINDOW_BOUNDS_FILE_NAME);
  if (!isInsideRootReal(target, dataDir)) return null;

  const existing = loadMiniWindowState(dataDir);
  if (
    patch.bounds !== undefined &&
    patch.bounds !== null &&
    (!isFiniteNumber(patch.bounds.width) || !isFiniteNumber(patch.bounds.height))
  ) {
    return null;
  }
  if (patch.prefs !== undefined && patch.prefs !== null && sanitizeMiniPrefs(patch.prefs) === null) {
    return null;
  }
  if (patch.onTopMode !== undefined && patch.onTopMode !== null && !isMiniOnTopMode(patch.onTopMode)) {
    return null;
  }
  const next: MiniWindowState = {
    bounds:
      patch.bounds !== undefined
        ? patch.bounds === null
          ? null
          : clampMiniWindowBounds(patch.bounds.width, patch.bounds.height)
        : (existing?.bounds ?? null),
    prefs:
      patch.prefs !== undefined
        ? patch.prefs === null
          ? null
          : sanitizeMiniPrefs(patch.prefs)
        : (existing?.prefs ?? null),
    onTopMode:
      patch.onTopMode !== undefined
        ? patch.onTopMode === null
          ? null
          : isMiniOnTopMode(patch.onTopMode)
            ? patch.onTopMode
            : null
        : (existing?.onTopMode ?? null),
    hideBorder:
      patch.hideBorder !== undefined
        ? patch.hideBorder
        : (existing?.hideBorder ?? null),
  };

  const record: Record<string, unknown> = { v: 2 };
  if (next.bounds !== null) {
    record.width = next.bounds.width;
    record.height = next.bounds.height;
  }
  if (next.prefs !== null) record.prefs = next.prefs;
  if (next.onTopMode !== null) record.onTopMode = next.onTopMode;
  if (next.hideBorder !== null) record.hideBorder = next.hideBorder;

  try {
    mkdirSync(dataDir, { recursive: true });
    if (!isInsideRootReal(target, dataDir)) return null;
    bundleTempCounter += 1;
    const tmpFile = path.join(
      dataDir,
      `.mini-window.${process.pid}.${Date.now()}.${bundleTempCounter}.${randomBytes(2).toString("hex")}.tmp`,
    );
    if (!isInsideRootReal(tmpFile, dataDir)) return null;
    writeFileSync(tmpFile, JSON.stringify(record), "utf8");
    try {
      renameSync(tmpFile, target);
    } catch (renameErr) {
      try {
        unlinkSync(tmpFile);
      } catch {
        // Best-effort cleanup.
      }
      throw renameErr;
    }
    return next;
  } catch {
    return null;
  }
}

/** Backwards-compatible bounds reader; returns `null` when no bounds exist. */
export function loadMiniWindowBounds(
  dataDir: string | null | undefined,
): MiniWindowBounds | null {
  return loadMiniWindowState(dataDir)?.bounds ?? null;
}

/** Backwards-compatible bounds writer preserving the v2 state file. */
export function saveMiniWindowBounds(
  dataDir: string | null | undefined,
  bounds: MiniWindowBounds,
): boolean {
  if (!isFiniteNumber(bounds.width) || !isFiniteNumber(bounds.height)) return false;
  return saveMiniWindowState(dataDir, { bounds }) !== null;
}
