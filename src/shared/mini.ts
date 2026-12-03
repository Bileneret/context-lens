/**
 * Shared mini-window constraints, state types and defaults.
 *
 * Server launchers, storage and the UI bridge all read these values so the
 * window size limits, on-top modes and persisted section preferences cannot
 * drift between platforms.
 */

export const MINI_MIN_WIDTH = 260;
export const MINI_MAX_WIDTH = 900;
export const MINI_MIN_HEIGHT = 160;
export const MINI_MAX_HEIGHT = 900;

export const DEFAULT_MINI_WIDTH = 360;
export const DEFAULT_MINI_HEIGHT = 420;

export type MiniOnTopMode = "smart" | "always" | "off";
export type MiniBarStyle = "bar" | "grid";

export type MiniPrefs = {
  showBar: boolean;
  barStyle: MiniBarStyle;
  showGrowth: boolean;
  showCategories: boolean;
  showBadges: boolean;
  showScaleSwitch: boolean;
  showCache: boolean;
  showCacheDetails: boolean;
  showHeavySteps: boolean;
  showAlerts: boolean;
  showControls: boolean;
  showToolsPanel: boolean;
  showFullSettings: boolean;
};

export const DEFAULT_MINI_PREFS: Readonly<MiniPrefs> = Object.freeze({
  showBar: true,
  barStyle: "bar",
  showGrowth: false,
  showCategories: true,
  showBadges: true,
  showScaleSwitch: true,
  showCache: true,
  showCacheDetails: false,
  showHeavySteps: false,
  showAlerts: true,
  showControls: true,
  showToolsPanel: false,
  showFullSettings: false,
});

export const MINI_BOOLEAN_PREF_KEYS = [
  "showBar",
  "showGrowth",
  "showCategories",
  "showBadges",
  "showScaleSwitch",
  "showCache",
  "showCacheDetails",
  "showHeavySteps",
  "showAlerts",
  "showControls",
  "showToolsPanel",
  "showFullSettings",
] as const;

export type MiniBooleanPrefKey = (typeof MINI_BOOLEAN_PREF_KEYS)[number];

const MINI_PREF_KEYS: ReadonlySet<string> = new Set([
  ...MINI_BOOLEAN_PREF_KEYS,
  "barStyle",
]);

export function isMiniOnTopMode(value: unknown): value is MiniOnTopMode {
  return value === "smart" || value === "always" || value === "off";
}

/**
 * Validates a full mini-preference payload. Unknown keys and non-boolean
 * section flags are rejected so persisted state cannot smuggle prototypes or
 * silently reset a section to `false`.
 */
export function sanitizeMiniPrefs(value: unknown): MiniPrefs | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!MINI_PREF_KEYS.has(key)) return null;
  }
  const prefs: MiniPrefs = { ...DEFAULT_MINI_PREFS };
  for (const key of MINI_BOOLEAN_PREF_KEYS) {
    if (key in source) {
      if (typeof source[key] !== "boolean") return null;
      prefs[key] = source[key];
    }
  }
  if ("barStyle" in source) {
    if (source.barStyle !== "bar" && source.barStyle !== "grid") return null;
    prefs.barStyle = source.barStyle;
  }
  return prefs;
}

export function clampMiniDimensions(
  width = DEFAULT_MINI_WIDTH,
  height = DEFAULT_MINI_HEIGHT,
): { width: number; height: number } {
  const safeW = Number.isFinite(Number(width))
    ? Math.min(MINI_MAX_WIDTH, Math.max(MINI_MIN_WIDTH, Math.floor(Number(width))))
    : DEFAULT_MINI_WIDTH;
  const safeH = Number.isFinite(Number(height))
    ? Math.min(MINI_MAX_HEIGHT, Math.max(MINI_MIN_HEIGHT, Math.floor(Number(height))))
    : DEFAULT_MINI_HEIGHT;
  return { width: safeW, height: safeH };
}
