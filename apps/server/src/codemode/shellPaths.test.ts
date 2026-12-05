import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { makeShellPathCheck } from "./shellPaths.ts";

// The server's own state lives outside every workspace unless a test puts it inside one.
const layer = Layer.mergeAll(
  NodeServices.layer,
  ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3code-shell-paths-state-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
);

const makeInside = Effect.fnUntraced(function* (roots: readonly [string, ...Array<string>]) {
  const check = yield* makeShellPathCheck(roots);
  return (input: {
    readonly cwd: string | undefined;
    readonly paths: ReadonlyArray<string>;
    readonly repoWide?: boolean;
  }) => check({ repoWide: false, ...input });
});

const makeRoot = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-shell-paths-" });
  return yield* fileSystem.realPath(directory);
});

describe("makeShellPathCheck", () => {
  it.effect("accepts files and folders inside the workspace, existing or not yet", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* makeRoot;
      yield* fileSystem.makeDirectory(path.join(root, "src"));
      yield* fileSystem.writeFileString(path.join(root, "src/a.ts"), "x");
      const inside = yield* makeInside([root]);
      expect(yield* inside({ cwd: undefined, paths: ["src/a.ts", "src", ".", "src/new.ts"] })).toBe(
        true,
      );
      expect(yield* inside({ cwd: undefined, paths: [] })).toBe(true);
      expect(yield* inside({ cwd: undefined, paths: ["HEAD~3..HEAD", "main:src/a.ts"] })).toBe(
        true,
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.effect("resolves arguments against cwd, which must itself be inside", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* makeRoot;
      yield* fileSystem.makeDirectory(path.join(root, "pkg"));
      const inside = yield* makeInside([root]);
      expect(yield* inside({ cwd: "pkg", paths: ["a.ts"] })).toBe(true);
      expect(yield* inside({ cwd: "pkg", paths: ["../a.ts"] })).toBe(true);
      expect(yield* inside({ cwd: "pkg", paths: ["../../a.ts"] })).toBe(false);
      expect(yield* inside({ cwd: "..", paths: [] })).toBe(false);
      expect(yield* inside({ cwd: "/", paths: [] })).toBe(false);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.effect("accepts a second root and skips blank entries", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const first = yield* makeRoot;
      const second = yield* makeRoot;
      const inside = yield* makeInside([first, second]);
      expect(yield* inside({ cwd: undefined, paths: [path.join(second, "a.ts"), "", "  "] })).toBe(
        true,
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.effect("refuses what leaves the workspace or cannot be resolved", () =>
    Effect.gen(function* () {
      const root = yield* makeRoot;
      const elsewhere = yield* makeRoot;
      const inside = yield* makeInside([root]);
      for (const candidate of [elsewhere, "../x", "a/../../x", "a\0b"]) {
        expect(yield* inside({ cwd: undefined, paths: ["fine.ts", candidate] })).toBe(false);
      }
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.effect.skipIf(!symlinksSupported)("follows links: out is refused, in is accepted", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* makeRoot;
      const elsewhere = yield* makeRoot;
      yield* fileSystem.writeFileString(path.join(elsewhere, "secret.txt"), "s");
      yield* fileSystem.makeDirectory(path.join(root, "real"));
      yield* fileSystem.writeFileString(path.join(root, "real/a.ts"), "x");
      yield* fileSystem.symlink(elsewhere, path.join(root, "out-dir"));
      yield* fileSystem.symlink(path.join(elsewhere, "secret.txt"), path.join(root, "out-file"));
      yield* fileSystem.symlink(path.join(root, "real"), path.join(root, "in-dir"));
      yield* fileSystem.symlink(path.join(elsewhere, "gone"), path.join(root, "dangling"));
      const inside = yield* makeInside([root]);
      expect(yield* inside({ cwd: undefined, paths: ["out-dir"] })).toBe(false);
      expect(yield* inside({ cwd: undefined, paths: ["out-dir/secret.txt"] })).toBe(false);
      expect(yield* inside({ cwd: undefined, paths: ["out-file"] })).toBe(false);
      expect(yield* inside({ cwd: undefined, paths: ["dangling"] })).toBe(false);
      expect(yield* inside({ cwd: "out-dir", paths: [] })).toBe(false);
      expect(yield* inside({ cwd: undefined, paths: ["in-dir/a.ts", "in-dir"] })).toBe(true);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.effect("checks many paths together", () =>
    Effect.gen(function* () {
      const root = yield* makeRoot;
      const inside = yield* makeInside([root]);
      const paths = Array.from({ length: 64 }, (_, index) => `dir${index}/file.ts`);
      expect(yield* inside({ cwd: undefined, paths })).toBe(true);
      expect(yield* inside({ cwd: undefined, paths: [...paths, "/etc/passwd"] })).toBe(false);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  describe("the server's own state", () => {
    // A project opened at the home folder, or a dev worktree whose `.t3` sits inside it.
    const stateInside = Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* makeRoot;
      const state = ServerConfig.ServerConfig.layerTest(process.cwd(), path.join(root, ".t3")).pipe(
        Layer.provide(NodeServices.layer),
      );
      const inside = yield* makeInside([root]).pipe(Effect.provide(state));
      const secrets = path.join(root, ".t3/userdata/secrets");
      yield* fileSystem.makeDirectory(secrets, { recursive: true });
      yield* fileSystem.writeFileString(path.join(secrets, "token"), "s");
      yield* fileSystem.writeFileString(path.join(root, ".t3/userdata/statev2.sqlite"), "db");
      yield* fileSystem.writeFileString(path.join(root, ".t3/userdata/settings.json"), "{}");
      yield* fileSystem.makeDirectory(path.join(root, ".t3/userdata/attachments"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(path.join(root, "README.md"), "x");
      return { root, inside, fileSystem, path };
    });

    it.effect("asks about the secrets, the databases and every folder that holds them", () =>
      Effect.gen(function* () {
        const { inside } = yield* stateInside;
        for (const paths of [
          [".t3/userdata/secrets/token"],
          [".t3/userdata/secrets"],
          [".t3/userdata/statev2.sqlite"],
          [".t3/userdata/statev2.sqlite-wal"],
          [".t3/userdata"],
          [".t3"],
          ["."],
          ["README.md", ".t3/userdata/secrets/token"],
        ]) {
          expect(yield* inside({ cwd: undefined, paths }), paths.join(" ")).toBe(false);
        }
        expect(yield* inside({ cwd: ".t3/userdata/secrets", paths: ["token"] })).toBe(false);
        expect(yield* inside({ cwd: ".t3/userdata/secrets", paths: [] })).toBe(false);
      }).pipe(Effect.provide(layer), Effect.scoped),
    );

    it.effect("lets everything else in the same workspace through", () =>
      Effect.gen(function* () {
        const { inside } = yield* stateInside;
        expect(
          yield* inside({
            cwd: undefined,
            paths: [
              "README.md",
              "src/new.ts",
              ".t3/userdata/settings.json",
              ".t3/userdata/attachments",
            ],
          }),
        ).toBe(true);
        expect(yield* inside({ cwd: undefined, paths: [] })).toBe(true);
      }).pipe(Effect.provide(layer), Effect.scoped),
    );

    it.effect.skipIf(!symlinksSupported)("sees through a link to the secrets", () =>
      Effect.gen(function* () {
        const { root, inside, fileSystem, path } = yield* stateInside;
        yield* fileSystem.symlink(
          path.join(root, ".t3/userdata/secrets"),
          path.join(root, "innocent"),
        );
        expect(yield* inside({ cwd: undefined, paths: ["innocent/token"] })).toBe(false);
        expect(yield* inside({ cwd: undefined, paths: ["innocent"] })).toBe(false);
      }).pipe(Effect.provide(layer), Effect.scoped),
    );
  });

  describe("a git command that reads the whole repository", () => {
    const makeRepo = (directory: string) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.makeDirectory(path.join(directory, ".git"), { recursive: true });
      });

    it.effect("runs when the repository's top is inside the workspace", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* makeRoot;
        yield* makeRepo(root);
        yield* fileSystem.makeDirectory(path.join(root, "pkg"));
        const inside = yield* makeInside([root]);
        expect(yield* inside({ cwd: undefined, paths: [], repoWide: true })).toBe(true);
        expect(yield* inside({ cwd: "pkg", paths: [], repoWide: true })).toBe(true);
      }).pipe(Effect.provide(layer), Effect.scoped),
    );

    it.effect("asks when the workspace is a folder of a larger repository", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const outer = yield* makeRoot;
        yield* makeRepo(outer);
        const workspace = path.join(outer, "packages/ws");
        yield* fileSystem.makeDirectory(path.join(workspace, "src"), { recursive: true });
        const inside = yield* makeInside([workspace]);
        expect(yield* inside({ cwd: undefined, paths: [], repoWide: true })).toBe(false);
        expect(yield* inside({ cwd: "src", paths: [], repoWide: true })).toBe(false);
        expect(yield* inside({ cwd: undefined, paths: [], repoWide: false })).toBe(true);
      }).pipe(Effect.provide(layer), Effect.scoped),
    );

    it.effect("runs for a repository nested in the workspace even when a larger one is above", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const outer = yield* makeRoot;
        yield* makeRepo(outer);
        const workspace = path.join(outer, "ws");
        yield* makeRepo(workspace);
        const inside = yield* makeInside([workspace]);
        expect(yield* inside({ cwd: undefined, paths: [], repoWide: true })).toBe(true);
      }).pipe(Effect.provide(layer), Effect.scoped),
    );
  });
});
