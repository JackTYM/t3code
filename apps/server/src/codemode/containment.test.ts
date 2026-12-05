import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { displayPath, resolveWithinRoots } from "./containment.ts";

// Roots are real paths, as the service hands them over; temp dirs may sit behind a symlink (macOS /var).
const makeRoot = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-containment-" });
  return yield* fileSystem.realPath(directory);
});

const failureOf = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  );

describe("resolveWithinRoots", () => {
  it.effect("resolves relative paths against the first root", () =>
    Effect.gen(function* () {
      const root = yield* makeRoot;
      const resolved = yield* resolveWithinRoots([root], "src/a.ts");
      const path = yield* Path.Path;
      expect(resolved).toEqual({
        root,
        relativePath: "src/a.ts",
        absolutePath: path.join(root, "src/a.ts"),
        realPath: path.join(root, "src/a.ts"),
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resolves a not-yet-existing file under an existing directory", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* makeRoot;
      yield* fileSystem.makeDirectory(path.join(root, "src"));
      const resolved = yield* resolveWithinRoots([root], "src/new/deep/file.ts");
      expect(resolved.relativePath).toBe("src/new/deep/file.ts");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("names the root itself as `.`", () =>
    Effect.gen(function* () {
      const root = yield* makeRoot;
      expect((yield* resolveWithinRoots([root], ".")).relativePath).toBe(".");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects `..` traversal out of the root", () =>
    Effect.gen(function* () {
      const root = yield* makeRoot;
      for (const requested of ["../x", "a/../../x", "src/../.."]) {
        expect(yield* failureOf(resolveWithinRoots([root], requested))).toContain(
          "outside the workspace",
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows `..` that stays inside the root", () =>
    Effect.gen(function* () {
      const root = yield* makeRoot;
      expect((yield* resolveWithinRoots([root], "a/../b.ts")).relativePath).toBe("b.ts");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("accepts an absolute path inside any root and reports which one", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const first = yield* makeRoot;
      const second = yield* makeRoot;
      const resolved = yield* resolveWithinRoots([first, second], path.join(second, "pkg/b.ts"));
      expect(resolved.root).toBe(second);
      expect(resolved.relativePath).toBe("pkg/b.ts");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects an absolute path outside every root", () =>
    Effect.gen(function* () {
      const first = yield* makeRoot;
      const elsewhere = yield* makeRoot;
      expect(yield* failureOf(resolveWithinRoots([first], elsewhere))).toContain(
        "outside the workspace",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects empty paths, NUL bytes and `~`", () =>
    Effect.gen(function* () {
      const root = yield* makeRoot;
      expect(yield* failureOf(resolveWithinRoots([root], "  "))).toContain("empty");
      expect(yield* failureOf(resolveWithinRoots([root], "a\0b"))).toContain("NUL");
      expect(yield* failureOf(resolveWithinRoots([root], "~/secrets"))).toContain(
        "outside the workspace",
      );
      expect(yield* failureOf(resolveWithinRoots([root], "~"))).toContain("outside the workspace");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "rejects a symlink in the middle of the path that leads out",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* makeRoot;
        const outside = yield* makeRoot;
        yield* fileSystem.symlink(outside, path.join(root, "link"));
        expect(yield* failureOf(resolveWithinRoots([root], "link/secret.txt"))).toContain(
          "outside the workspace",
        );
        // A file that does not exist yet beyond the link is refused too.
        expect(yield* failureOf(resolveWithinRoots([root], "link/new/file.txt"))).toContain(
          "outside the workspace",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!symlinksSupported)("rejects a final-component symlink that leads out", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* makeRoot;
      const outside = yield* makeRoot;
      yield* fileSystem.writeFileString(path.join(outside, "secret.txt"), "x");
      yield* fileSystem.symlink(
        path.join(outside, "secret.txt"),
        path.join(root, "secret-link.txt"),
      );
      expect(yield* failureOf(resolveWithinRoots([root], "secret-link.txt"))).toContain(
        "outside the workspace",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!symlinksSupported)("allows a symlink that stays inside the root", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* makeRoot;
      yield* fileSystem.makeDirectory(path.join(root, "real"));
      yield* fileSystem.symlink(path.join(root, "real"), path.join(root, "alias"));
      expect((yield* resolveWithinRoots([root], "alias/a.ts")).relativePath).toBe("alias/a.ts");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!symlinksSupported)("rejects a dangling symlink", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* makeRoot;
      yield* fileSystem.symlink(path.join(root, "nowhere"), path.join(root, "dangling"));
      expect(yield* failureOf(resolveWithinRoots([root], "dangling"))).toContain("dangling");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("displayPath", () => {
  it.effect("is relative to the first root, absolute elsewhere", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const first = yield* makeRoot;
      const second = yield* makeRoot;
      expect(displayPath(path, [first, second], path.join(first, "a/b.ts"))).toBe("a/b.ts");
      expect(displayPath(path, [first, second], first)).toBe(".");
      expect(displayPath(path, [first, second], path.join(second, "c.ts"))).toBe(
        path.join(second, "c.ts"),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
