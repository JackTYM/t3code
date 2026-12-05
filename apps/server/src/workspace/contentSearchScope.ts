/**
 * Narrows a content search before its match cap, so a folder with a few hits is not hidden behind
 * the workspace's first 500. A superset contract: the search may return paths outside the scope
 * (wildcarded folder names, fff's `*` crossing `/`), so callers still check each path.
 */
export interface ContentSearchScope {
  /** Root-relative POSIX folder. Absent means the whole root; never "." or "..". */
  readonly directory?: string;
  /** Glob relative to `directory` (or to the root), already normalized by the caller. */
  readonly glob?: string;
}

// Anything else is left to the caller's exact filter: fff reads it as syntax or splits on it.
const PUSHABLE_GLOB = /^[A-Za-z0-9_.\-/*?,{}]+$/;
// fff splits a query on whitespace and reads brackets and parentheses as syntax, so every other
// character in a folder name becomes a wildcard instead of being escaped.
const UNSAFE_SEGMENT_CHARACTERS = /[^A-Za-z0-9_.-]+/g;

export const wildcardDirectory = (directory: string): string =>
  directory
    .split("/")
    .map((segment) => segment.replace(UNSAFE_SEGMENT_CHARACTERS, "*"))
    .join("/");

const pushableGlob = (scope: ContentSearchScope) =>
  scope.glob !== undefined && PUSHABLE_GLOB.test(scope.glob) ? scope.glob : undefined;

const scopedDirectory = (scope: ContentSearchScope) =>
  scope.directory === undefined || scope.directory === "" ? undefined : scope.directory;

/** The constraint token fff reads at the start of a grep query, or undefined for no narrowing. */
export const fffScopeConstraint = (scope: ContentSearchScope | undefined): string | undefined => {
  if (scope === undefined) return undefined;
  const directory = scopedDirectory(scope);
  const glob = pushableGlob(scope);
  if (directory === undefined && glob === undefined) return undefined;
  return `${directory === undefined ? "" : `${wildcardDirectory(directory)}/`}${glob ?? "**"}`;
};

/** `git grep` pathspecs for the same scope while the content index is warming; [] narrows nothing. */
export const gitScopePathspecs = (scope: ContentSearchScope | undefined): ReadonlyArray<string> => {
  if (scope === undefined) return [];
  const directory = scopedDirectory(scope);
  // Git re-reads a folder literally, so its glob is dropped there and the caller's filter applies it.
  if (directory !== undefined) return [`:(literal)${directory}`];
  const glob = pushableGlob(scope);
  return glob === undefined || glob.includes("{") ? [] : [`:(glob)${glob}`];
};
