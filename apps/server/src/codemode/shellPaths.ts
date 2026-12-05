import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { resolveWithinRoots } from "./containment.ts";

const PATH_CHECK_CONCURRENCY = 8;

/**
 * The on-disk half of the read-only shell check: each argument is resolved through links like any
 * tool path, and `tools.read` refuses the server's own state, so a command that could print it
 * (by naming it or walking a folder that holds it) is not read-only either. A failure answers false.
 */
export const makeShellPathCheck = Effect.fn("codemode.makeShellPathCheck")(function* (
  roots: readonly [string, ...ReadonlyArray<string>],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const resolve = (requested: string) =>
    resolveWithinRoots(roots, requested).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const realPathOf = (value: string) =>
    fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => path.resolve(value)));

  // A folder that contains the state directory can print what is in it with one recursive command.
  const reachesServerState = Effect.fnUntraced(function* (realPath: string) {
    if (yield* isServerInternalPath(realPath)) return true;
    const [stateDir, secretsDir] = yield* Effect.all([
      realPathOf(config.stateDir),
      realPathOf(config.secretsDir),
    ]);
    return isWithinRoot(path, stateDir, realPath) || isWithinRoot(path, secretsDir, realPath);
  });

  // Git keeps the repository above the working folder; the nearest `.git` marks its top.
  const repositoryInside = Effect.fnUntraced(function* (from: string) {
    let directory = from;
    for (;;) {
      if (
        yield* fileSystem
          .exists(path.join(directory, ".git"))
          .pipe(Effect.orElseSucceed(() => false))
      ) {
        yield* resolve(directory);
        return true;
      }
      const parent = path.dirname(directory);
      // No repository above: git has nothing to read, so nothing reaches outside.
      if (parent === directory) return true;
      directory = parent;
    }
  });

  return (input: {
    readonly cwd: string | undefined;
    readonly paths: ReadonlyArray<string>;
    readonly repoWide: boolean;
  }) =>
    Effect.gen(function* () {
      const base = yield* resolve(input.cwd ?? ".");
      const found = yield* Effect.forEach(
        input.paths.filter((candidate) => candidate.trim() !== ""),
        (candidate) => resolve(path.resolve(base.absolutePath, candidate)),
        { concurrency: PATH_CHECK_CONCURRENCY },
      );
      const reached = yield* Effect.forEach(found, (item) => reachesServerState(item.realPath), {
        concurrency: PATH_CHECK_CONCURRENCY,
      });
      // A command run from inside the state directory reads it without naming a path.
      if (reached.includes(true) || (yield* isServerInternalPath(base.realPath))) return false;
      if (input.repoWide) return yield* repositoryInside(base.realPath);
      return true;
    }).pipe(Effect.orElseSucceed(() => false));
});
