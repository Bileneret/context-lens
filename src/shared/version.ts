/**
 * Single source of truth for the plugin/server/UI version.
 *
 * `package.json`, `plugin.json`, the MCP server handshake, the startup log and
 * the view footer all read this constant, so a release bump is one edit plus
 * the two manifests (parity is asserted in `test/ui.test.ts`).
 */
export const APP_VERSION = "0.7.1" as const;
