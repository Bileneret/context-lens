/**
 * Path classification without ever exposing (or trusting) the path itself.
 *
 * `classifyPath` reduces a filesystem path to one of the known roots or
 * `"external"`. It refuses UNC paths, resolves `..` segments, and follows
 * symlinks when the file exists, so a link inside `brain/` that points outside
 * the data directory is classified as external instead of being followed.
 *
 * Nothing here writes to disk or throws.
 */

import { realpathSync } from "node:fs";
import path from "node:path";

/** Root labels shared with {@link import("./log.ts").LogPathRoot}. */
export type PathRoot =
  | "gemini"
  | "brain"
  | "conversations"
  | "annotations"
  | "config"
  | "plugin_data"
  | "external";

/** Roots a caller can offer for classification (all optional). */
export type ClassifyRoots = Partial<
  Record<Exclude<PathRoot, "external">, string | null | undefined>
>;

const ROOT_ORDER: Array<Exclude<PathRoot, "external">> = [
  "plugin_data",
  "brain",
  "conversations",
  "annotations",
  "config",
  "gemini",
];

/** `true` for `\\server\share` and `//server/share` forms. */
function isUnc(candidate: string): boolean {
  return /^(?:\\\\|\/\/)/.test(candidate);
}

/** Resolves symlinks when possible; falls back to the lexical path. */
function realOrSelf(candidate: string): string {
  try {
    return realpathSync.native(candidate);
  } catch {
    try {
      return realpathSync(candidate);
    } catch {
      return candidate;
    }
  }
}

/**
 * Resolves a path whose tail may not exist yet.
 *
 * Windows runners use both short 8.3 names and long names for the same
 * directory. Resolving only an existing root would mix the two forms and make
 * a child look outside its parent. Walking to the nearest existing ancestor
 * keeps both sides in the same form while still expanding symlinks/junctions.
 */
function realOrSelfDeep(candidate: string): string {
  const resolved = path.resolve(candidate);
  const real = realOrSelf(resolved);
  if (real !== resolved) return real;

  const parent = path.dirname(resolved);
  if (parent === resolved) return resolved;
  return path.join(realOrSelfDeep(parent), path.basename(resolved));
}

/** `true` when `candidate` is the root itself or lives below it. */
export function isInsideRoot(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

/**
 * Like {@link isInsideRoot}, but resolves symlinks/junctions first.
 *
 * Use it before writing or deleting inside a directory that may itself be a
 * link: a lexical check would accept `data/handoff` even when it points
 * outside `data`. A path that does not exist yet is resolved through its
 * nearest existing ancestor, so a new bundle file and its root stay comparable
 * even when the filesystem reports short and long Windows names.
 */
export function isInsideRootReal(candidate: string, root: string): boolean {
  return isInsideRoot(realOrSelfDeep(candidate), realOrSelfDeep(root));
}

/**
 * Classifies a path against the known roots.
 *
 * Returns `"external"` for anything that is not an absolute path, is a UNC
 * path, escapes its root through `..`, or resolves (via symlink) outside every
 * offered root. The most specific root wins: `brain/` beats `gemini/`.
 */
export function classifyPath(
  candidate: string | null | undefined,
  roots: ClassifyRoots,
): PathRoot {
  if (typeof candidate !== "string") return "external";
  const trimmed = candidate.trim();
  if (trimmed.length === 0 || isUnc(trimmed) || !path.isAbsolute(trimmed)) {
    return "external";
  }

  const resolved = path.resolve(trimmed);
  const real = realOrSelf(resolved);

  let best: { root: Exclude<PathRoot, "external">; length: number } | null = null;

  for (const name of ROOT_ORDER) {
    const rootValue = roots[name];
    if (typeof rootValue !== "string" || rootValue.trim().length === 0) continue;
    if (!path.isAbsolute(rootValue)) continue;

    const rootResolved = path.resolve(rootValue);
    const rootReal = realOrSelf(rootResolved);

    const matches =
      isInsideRoot(resolved, rootResolved) || isInsideRoot(real, rootReal);
    if (!matches) continue;

    const length = rootResolved.length;
    if (best === null || length > best.length) best = { root: name, length };
  }

  return best?.root ?? "external";
}
