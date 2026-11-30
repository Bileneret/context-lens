/**
 * Formatting helpers shared by the analyzers.
 *
 * `safeFileUri` never throws and only accepts absolute paths, so a broken link
 * can never reach the view. Sorting helpers keep equal-size rows stable.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DrilldownItem } from "../../shared/types.ts";
import { compareStrings } from "./shared.ts";

/**
 * Converts a local path into a `file:///` URI the host can open.
 *
 * Only absolute paths qualify: a relative path would resolve against the
 * server's working directory and point at an unrelated file. Any failure
 * (surrogates, huge strings, unusual drive mappings) degrades to `undefined`
 * instead of surfacing a broken link in the UI.
 */
export function safeFileUri(filePath: string | null | undefined): string | undefined {
  if (typeof filePath !== "string") return undefined;
  const trimmed = filePath.trim();
  if (trimmed.length === 0 || !path.isAbsolute(trimmed)) return undefined;

  try {
    return pathToFileURL(path.resolve(trimmed)).href;
  } catch {
    return undefined;
  }
}

/** Tokens descending, then label ascending, so equal sizes stay stable. */
export function byTokensDescThenLabel(left: DrilldownItem, right: DrilldownItem): number {
  if (right.tokens !== left.tokens) return right.tokens - left.tokens;
  return compareStrings(left.label, right.label);
}
