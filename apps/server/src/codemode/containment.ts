import { toolError, type ToolError } from "@opencode/codemode";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

export interface ResolvedPath {
  /** Which root it is in. */
  readonly root: string;
  /** Posix, relative to `root`, what WorkspaceFileSystem takes; "." for the root itself. */
  readonly relativePath: string;
  readonly absolutePath: string;
  /** Symlinks resolved, so two spellings of one file share an identity. */
  readonly realPath: string;
}

/** Relative to `roots[0]` when inside it, else absolute: the spelling a script can pass back. */
export const displayPath = (
  path: Path.Path,
  roots: readonly [string, ...ReadonlyArray<string>],
  absolutePath: string,
): string => {
  const [primary] = roots;
  if (!isWithinRoot(path, absolutePath, primary)) return absolutePath;
  return path.relative(primary, absolutePath).replaceAll(path.sep, "/") || ".";
};

const outside = (requested: string) =>
  toolError(
    `${requested} is outside the workspace, which the file tools cannot leave. Use tools.bash (an absolute path, or its cwd option) for files elsewhere.`,
  );

/**
 * Containment is a wall in every permission mode: lexical first, then the deepest existing
 * ancestor is resolved through links and checked again, so a link in the middle of a path cannot
 * lead out.
 */
export const resolveWithinRoots = Effect.fn("codemode.resolveWithinRoots")(function* (
  roots: ReadonlyArray<string>,
  requested: string,
): Effect.fn.Return<ResolvedPath, ToolError, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (requested.trim() === "") return yield* toolError("path must not be empty.");
  if (requested.includes("\0")) return yield* toolError("path must not contain NUL bytes.");
  // `~` would be expanded to the home directory by the file services, which is never a root.
  if (requested.startsWith("~")) return yield* outside(requested);

  const absolutePath = path.resolve(roots[0] ?? "", requested);
  const root = roots.find((candidate) => isWithinRoot(path, absolutePath, candidate));
  if (root === undefined) return yield* outside(requested);

  const realRoots = yield* Effect.forEach(roots, (candidate) =>
    fileSystem.realPath(candidate).pipe(Effect.orElseSucceed(() => candidate)),
  );

  // Walk up to the deepest ancestor that exists, resolve it, and append the missing tail.
  let candidate = absolutePath;
  let realTarget: string | undefined;
  while (realTarget === undefined) {
    const resolved = yield* fileSystem.realPath(candidate).pipe(Effect.option);
    if (resolved._tag === "Some") {
      realTarget = path.join(resolved.value, path.relative(candidate, absolutePath));
      break;
    }
    // An entry that exists but cannot resolve is a dangling link, not an absent path.
    const isLink = yield* fileSystem.readLink(candidate).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (isLink) return yield* toolError(`${requested} is a dangling symbolic link.`);
    const parent = path.dirname(candidate);
    if (parent === candidate) return yield* outside(requested);
    candidate = parent;
  }

  if (!realRoots.some((realRoot) => isWithinRoot(path, realTarget, realRoot))) {
    return yield* outside(requested);
  }

  return {
    root,
    relativePath: path.relative(root, absolutePath).replaceAll(path.sep, "/") || ".",
    absolutePath,
    realPath: realTarget,
  };
});
