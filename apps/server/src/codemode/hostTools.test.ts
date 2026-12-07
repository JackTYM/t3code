import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CodeMode, type Tool, type ToolError } from "@opencode/codemode";
import { it, describe, expect } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import type { FileChangeSink } from "./FileChangeRecorder.ts";
import { HOST_TOOL_CATALOG, makeHostTools } from "./hostTools.ts";
import { makeMediaCollector } from "./media.ts";

const layerKnownWorkspaces = Layer.mock(KnownWorkspaces.KnownWorkspaces)({
  assertContains: () => Effect.void,
});

const layerEntries = WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer));

const layerTest = Layer.mergeAll(
  WorkspaceFileSystem.layer.pipe(
    Layer.provide(layerKnownWorkspaces),
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(layerEntries),
  ),
  layerEntries,
  ProcessRunner.layer,
).pipe(
  Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-codemode-host-test-" }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const makeRoot = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-host-tools-" });
  return yield* fileSystem.realPath(directory);
});

const writeFile = Effect.fn("writeFile")(function* (
  root: string,
  relativePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(root, relativePath);
  yield* fileSystem.makeDirectory(path.dirname(absolutePath), { recursive: true });
  yield* fileSystem.writeFileString(absolutePath, contents);
});

const readFile = Effect.fn("readFile")(function* (root: string, relativePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(root, relativePath));
});

const setup = Effect.gen(function* () {
  const root = yield* makeRoot;
  const tools = yield* makeHostTools({ roots: [root], media: yield* makeMediaCollector() });
  return { root, tools };
});

type AnyTool = Tool.Tool<never>;
// Results are read field by field in the assertions below; the tools' own schemas type them for real callers.
const call = (tool: AnyTool, input: unknown) =>
  (
    tool.execute as (
      input: unknown,
      context: { readonly key: string },
    ) => Effect.Effect<any, ToolError>
  )(input, { key: "test" });
const failure = (tool: AnyTool, input: unknown) =>
  call(tool, input).pipe(
    // The success value is `any`; drop it so flipping does not move `any` into the error channel.
    Effect.asVoid,
    Effect.flip,
    Effect.map((error) => error.message),
  );

it.layer(layerTest, { excludeTestServices: true })("host tools", (it) => {
  describe("read", () => {
    it.effect("returns a window of lines with the numbers around it", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "a.txt", "one\ntwo\nthree\nfour\nfive\n");
        expect(yield* call(tools.read, { path: "a.txt" })).toEqual({
          path: "a.txt",
          text: "one\ntwo\nthree\nfour\nfive",
          startLine: 1,
          endLine: 5,
          totalLines: 5,
          truncated: false,
        });
        expect(yield* call(tools.read, { path: "a.txt", offset: 2, limit: 2 })).toEqual({
          path: "a.txt",
          text: "two\nthree",
          startLine: 2,
          endLine: 3,
          totalLines: 5,
          truncated: true,
          nextOffset: 4,
        });
      }),
    );

    it.effect("cuts long lines and caps the window at 128 KiB, pointing at the next offset", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "long.txt", `${"x".repeat(5_000)}\nshort\n`);
        const longLine = yield* call(tools.read, { path: "long.txt" });
        expect(longLine.text).toBe(`${"x".repeat(2_000)}…[cut]\nshort`);

        const lines = Array.from({ length: 1_500 }, () => "y".repeat(199)).join("\n");
        yield* writeFile(root, "wide.txt", lines);
        const wide = yield* call(tools.read, { path: "wide.txt" });
        expect(wide.truncated).toBe(true);
        expect(Buffer.byteLength(wide.text)).toBeLessThanOrEqual(131_072);
        expect(wide.nextOffset).toBe(wide.endLine + 1);
        const rest = yield* call(tools.read, { path: "wide.txt", offset: wide.nextOffset });
        expect(rest.startLine).toBe(wide.endLine + 1);
      }),
    );

    it.effect("reads the first MiB of a larger file and says so", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "big.txt", "line\n".repeat(300_000));
        const result = yield* call(tools.read, { path: "big.txt", limit: 10 });
        expect(result.truncated).toBe(true);
        expect(result.note).toContain("first 1048576 bytes");
      }),
    );

    it.effect("fails for an empty file offset, missing, binary and directory targets", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "dir/inner.txt", "x");
        yield* writeFile(root, "short.txt", "a\nb\n");
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.writeFile(path.join(root, "image.png"), new Uint8Array([137, 80, 0, 71]));
        expect(yield* failure(tools.read, { path: "nope.txt" })).toBe("No such file: nope.txt");
        expect(yield* failure(tools.read, { path: "image.png" })).toBe(
          'image.png is binary. Use tools.bash("file ...") or skip it.',
        );
        expect(yield* failure(tools.read, { path: "dir" })).toContain("not a regular file");
        expect(yield* failure(tools.read, { path: "short.txt", offset: 9 })).toContain(
          "past the end",
        );
        expect(yield* failure(tools.read, { path: "../elsewhere.txt" })).toContain(
          "outside the workspace",
        );
      }),
    );

    it.effect("reads an empty file", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "empty.txt", "");
        expect(yield* call(tools.read, { path: "empty.txt" })).toMatchObject({
          text: "",
          totalLines: 0,
          truncated: false,
        });
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "refuses a file reached through a link out of the workspace",
      () =>
        Effect.gen(function* () {
          const { root, tools } = yield* setup;
          const outside = yield* makeRoot;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* writeFile(outside, "secret.txt", "classified");
          yield* fileSystem.symlink(outside, path.join(root, "_files"));
          yield* fileSystem.symlink(
            path.join(outside, "secret.txt"),
            path.join(root, "secret.txt"),
          );
          expect(yield* failure(tools.read, { path: "_files/secret.txt" })).toContain(
            "outside the workspace",
          );
          expect(yield* failure(tools.read, { path: "secret.txt" })).toContain(
            "outside the workspace",
          );
        }),
    );

    it.effect("does not expand a folder named `~` into the home directory", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "~/note.txt", "tilde folder");
        // The model-facing path is refused outright; only the service-bound spelling matters.
        expect(yield* failure(tools.read, { path: "~/note.txt" })).toContain(
          "outside the workspace",
        );
        expect(yield* call(tools.read, { path: "./~/note.txt" })).toMatchObject({
          text: "tilde folder",
        });
      }),
    );
  });

  describe("glob", () => {
    const seed = Effect.fn("seedGlob")(function* (root: string) {
      for (const file of [
        "a.ts",
        "src/b.ts",
        "src/deep/c.ts",
        "src/deep/d.md",
        "README.md",
        "node_modules/x/f.ts",
      ]) {
        yield* writeFile(root, file, `// ${file}\n`);
      }
      yield* writeFile(root, ".gitignore", "node_modules/\n");
    });

    it.effect("matches by glob and reads a pattern without a slash as any depth", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* seed(root);
        const all = yield* call(tools.glob, { pattern: "**/*.ts" });
        expect(all.matches.toSorted()).toEqual(["a.ts", "src/b.ts", "src/deep/c.ts"]);
        expect(all.truncated).toBe(false);
        const bare = yield* call(tools.glob, { pattern: "*.md" });
        expect(bare.matches.toSorted()).toEqual(["README.md", "src/deep/d.md"]);
      }),
    );

    it.effect("keeps a single-level pattern single-level and respects .gitignore", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* seed(root);
        const shallow = yield* call(tools.glob, { pattern: "src/*.ts" });
        expect(shallow.matches).toEqual(["src/b.ts"]);
        const everything = yield* call(tools.glob, { pattern: "**/*" });
        expect(everything.matches.some((match: string) => match.includes("node_modules"))).toBe(
          false,
        );
      }),
    );

    it.effect("scopes to a path and returns names relative to the workspace", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* seed(root);
        const scoped = yield* call(tools.glob, { pattern: "*.ts", path: "src/deep" });
        expect(scoped.matches).toEqual(["src/deep/c.ts"]);
      }),
    );

    it.effect("reports truncation at the limit", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        for (let index = 0; index < 8; index += 1) yield* writeFile(root, `f${index}.ts`, "x");
        const result = yield* call(tools.glob, { pattern: "*.ts", limit: 3 });
        expect(result.matches).toHaveLength(3);
        expect(result.truncated).toBe(true);
      }),
    );

    it.effect("keeps a single-level pattern exact when many deeper files are candidates", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* Effect.forEach(
          Array.from({ length: 300 }, (_, index) => index),
          (index) => writeFile(root, `src/deep/f${index}.ts`, "x"),
          { concurrency: 16 },
        );
        for (let index = 0; index < 5; index += 1)
          yield* writeFile(root, `src/top${index}.ts`, "x");
        const result = yield* call(tools.glob, { pattern: "src/*.ts" });
        expect(result.matches.toSorted()).toEqual(
          Array.from({ length: 5 }, (_, index) => `src/top${index}.ts`),
        );
        expect(result.truncated).toBe(false);
        expect(result).not.toHaveProperty("note");
      }),
    );

    it.effect("says so when the index's page of candidates was full", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* Effect.forEach(
          Array.from({ length: 600 }, (_, index) => index),
          (index) => writeFile(root, `many/deep/f${index}.ts`, "x"),
          { concurrency: 16 },
        );
        const limited = yield* call(tools.glob, { pattern: "*.ts", limit: 200 });
        expect(limited.matches).toHaveLength(200);
        expect(limited.truncated).toBe(true);
        expect(limited).not.toHaveProperty("note");
        const shallow = yield* call(tools.glob, { pattern: "many/*.ts" });
        expect(shallow.matches).toEqual([]);
        expect(shallow.truncated).toBe(true);
        expect(shallow.note).toContain("more files may match");
      }),
    );

    it.effect("scopes to a folder whose name holds a space", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "my dir/a.ts", "x");
        yield* writeFile(root, "my dir2/b.ts", "x");
        yield* writeFile(root, "uni é/c file.ts", "x");
        expect((yield* call(tools.glob, { pattern: "*.ts", path: "my dir" })).matches).toEqual([
          "my dir/a.ts",
        ]);
        expect((yield* call(tools.glob, { pattern: "*.ts", path: "uni é" })).matches).toEqual([
          "uni é/c file.ts",
        ]);
        expect((yield* call(tools.glob, { pattern: "c file.ts" })).matches).toEqual([
          "uni é/c file.ts",
        ]);
      }),
    );

    it.effect("refuses a path outside the workspace", () =>
      Effect.gen(function* () {
        const { tools } = yield* setup;
        expect(yield* failure(tools.glob, { pattern: "*", path: "../" })).toContain(
          "outside the workspace",
        );
        expect(yield* failure(tools.glob, { pattern: " " })).toContain("empty");
      }),
    );
  });

  describe("grep", () => {
    const seed = Effect.fn("seedGrep")(function* (root: string) {
      yield* writeFile(root, "a.ts", "one\nTODO first\nthree\nfour\nTODO second\nsix\n");
      yield* writeFile(root, "src/b.ts", "nothing\ntodo lowercase\n");
      yield* writeFile(root, "src/deep/c.md", "# TODO in docs\n");
    });

    it.effect("returns matches with path, line and text", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* seed(root);
        const result = yield* call(tools.grep, { pattern: "TODO" });
        expect(result.matches).toEqual(
          expect.arrayContaining([
            { path: "a.ts", line: 2, text: "TODO first" },
            { path: "a.ts", line: 5, text: "TODO second" },
            { path: "src/deep/c.md", line: 1, text: "# TODO in docs" },
          ]),
        );
        expect(result.truncated).toBe(false);
      }),
    );

    it.effect("is literal by default and regex on request", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "r.txt", "a.b\naxb\n");
        const literal = yield* call(tools.grep, { pattern: "a.b" });
        expect(literal.matches.map((match: { line: number }) => match.line)).toEqual([1]);
        const regex = yield* call(tools.grep, { pattern: "a.b", regex: true });
        expect(regex.matches.map((match: { line: number }) => match.line)).toEqual([1, 2]);
      }),
    );

    it.effect("lists files and counts per file", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* seed(root);
        const files = yield* call(tools.grep, { pattern: "TODO", outputMode: "files" });
        expect(files.files.toSorted()).toEqual(["a.ts", "src/deep/c.md"]);
        expect(files.matches).toBeUndefined();
        const counts = yield* call(tools.grep, { pattern: "TODO", outputMode: "count" });
        expect(counts.counts).toEqual({ "a.ts": 2, "src/deep/c.md": 1 });
      }),
    );

    it.effect("filters by glob and scopes by path", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* seed(root);
        const markdown = yield* call(tools.grep, {
          pattern: "TODO",
          glob: "*.md",
          outputMode: "files",
        });
        expect(markdown.files).toEqual(["src/deep/c.md"]);
        const scoped = yield* call(tools.grep, {
          pattern: "todo",
          ignoreCase: true,
          path: "src",
          outputMode: "files",
        });
        expect(scoped.files.toSorted()).toEqual(["src/b.ts", "src/deep/c.md"]);
      }),
    );

    // 600 files outside the scope all match, so a search that capped first would never reach the scope.
    const seedBulk = (root: string) =>
      Effect.forEach(
        Array.from({ length: 600 }, (_, index) => index),
        (index) => writeFile(root, `bulk/f${index}.txt`, "hit\n"),
        { concurrency: 16 },
      );

    it.effect("finds a narrow scope's hits however many files match elsewhere", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* seedBulk(root);
        yield* writeFile(root, "src/only.ts", "a\nhit here\n");
        const folder = yield* call(tools.grep, {
          pattern: "hit",
          path: "src",
          outputMode: "files",
        });
        expect(folder).toEqual({ files: ["src/only.ts"], truncated: false });
        const file = yield* call(tools.grep, { pattern: "hit", path: "src/only.ts" });
        expect(file).toEqual({
          matches: [{ path: "src/only.ts", line: 2, text: "hit here" }],
          truncated: false,
        });
        const glob = yield* call(tools.grep, { pattern: "hit", glob: "*.ts", outputMode: "files" });
        expect(glob).toEqual({ files: ["src/only.ts"], truncated: false });
        const both = yield* call(tools.grep, {
          pattern: "hit",
          path: "src",
          glob: "*.ts",
          outputMode: "count",
        });
        expect(both).toEqual({ counts: { "src/only.ts": 1 }, truncated: false });
      }),
    );

    it.effect(
      "scopes to folders whose names hold spaces and brackets, and not to their siblings",
      () =>
        Effect.gen(function* () {
          const { root, tools } = yield* setup;
          yield* seedBulk(root);
          for (const folder of ["my dir", "my dir2", "br[ack]et", "paren (x)", "uni é"]) {
            yield* writeFile(root, `${folder}/f.ts`, "hit\n");
          }
          for (const folder of ["my dir", "br[ack]et", "paren (x)", "uni é"]) {
            const found = yield* call(tools.grep, {
              pattern: "hit",
              path: folder,
              outputMode: "files",
            });
            expect(found.files).toEqual([`${folder}/f.ts`]);
          }
          expect(
            (yield* call(tools.grep, { pattern: "hit", path: "my dir2", outputMode: "files" }))
              .files,
          ).toEqual(["my dir2/f.ts"]);
        }),
    );

    it.effect("searches a root-level file whose name holds a space or brackets on its own", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* seedBulk(root);
        const names = ["README (copy).md", "my file.ts", "a[1].ts"];
        for (const name of names) yield* writeFile(root, name, "hit\n");
        for (const name of names) {
          const found = yield* call(tools.grep, { pattern: "hit", path: name });
          expect(
            found.matches?.map((match: { path: string }) => match.path),
            name,
          ).toEqual([name]);
        }
      }),
    );

    it.effect("reports a count that reached the per-file cap as a floor", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "many.ts", "hit\n".repeat(150));
        yield* writeFile(root, "few.ts", "hit\n".repeat(3));
        const counts = yield* call(tools.grep, { pattern: "hit", outputMode: "count" });
        expect(counts.counts).toEqual({ "few.ts": 3, "many.ts": 100 });
        expect(counts.truncated).toBe(true);
        expect(counts.note).toContain("at least that many");
        const small = yield* call(tools.grep, {
          pattern: "hit",
          path: "few.ts",
          outputMode: "count",
        });
        expect(small).toEqual({ counts: { "few.ts": 3 }, truncated: false });
      }),
    );

    it.effect(
      "says it stopped early only when its own cap, not the caller's limit, explains the cut",
      () =>
        Effect.gen(function* () {
          const { root, tools } = yield* setup;
          yield* seedBulk(root);
          const capped = { pattern: "hit", path: "bulk" };
          const defaultLimit = yield* call(tools.grep, capped);
          expect(defaultLimit.matches).toHaveLength(100);
          expect(defaultLimit.truncated).toBe(true);
          expect(defaultLimit).not.toHaveProperty("note");
          const atTheCap = yield* call(tools.grep, { ...capped, limit: 500 });
          expect(atTheCap.matches).toHaveLength(500);
          expect(atTheCap.truncated).toBe(true);
          expect(atTheCap.note).toContain("stopped early");
          const unscoped = yield* call(tools.grep, { pattern: "hit", outputMode: "files" });
          expect(unscoped.truncated).toBe(true);
          expect(unscoped).not.toHaveProperty("note");
          const counts = yield* call(tools.grep, { ...capped, outputMode: "count" });
          expect(counts.truncated).toBe(true);
          expect(counts.note).toContain("stopped early");
        }),
    );

    it.effect(
      "answers the same before and after the content index is ready, inside a git repository",
      () =>
        Effect.gen(function* () {
          const { root, tools } = yield* setup;
          yield* seedBulk(root);
          yield* writeFile(root, "src/only.ts", "hit here\n");
          yield* writeFile(root, "my dir/f.ts", "hit\n");
          yield* call(tools.bash, { command: "git init -q" });
          const searches = [
            { pattern: "hit", path: "src", outputMode: "files" },
            { pattern: "hit", path: "src/only.ts", outputMode: "files" },
            { pattern: "hit", path: "my dir", outputMode: "files" },
            { pattern: "hit", glob: "*.ts", outputMode: "files" },
            { pattern: "hit", path: "src", glob: "*.ts", outputMode: "files" },
          ];
          const first = yield* Effect.forEach(searches, (search) => call(tools.grep, search));
          const second = yield* Effect.forEach(searches, (search) => call(tools.grep, search));
          expect(second).toEqual(first);
          expect(first.map((result) => result.files.toSorted())).toEqual([
            ["src/only.ts"],
            ["src/only.ts"],
            ["my dir/f.ts"],
            ["my dir/f.ts", "src/only.ts"],
            ["src/only.ts"],
          ]);
        }),
    );

    it.effect("adds context lines around each match", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* seed(root);
        const result = yield* call(tools.grep, {
          pattern: "TODO second",
          contextLines: 2,
          path: "a.ts",
        });
        expect(result.matches).toEqual([
          {
            path: "a.ts",
            line: 5,
            text: "TODO second",
            before: ["three", "four"],
            after: ["six"],
          },
        ]);
      }),
    );

    it.effect("caps the matches at the limit and says so", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "many.txt", "hit\n".repeat(20));
        const result = yield* call(tools.grep, { pattern: "hit", limit: 5 });
        expect(result.matches).toHaveLength(5);
        expect(result.truncated).toBe(true);
      }),
    );

    it.effect("rejects an empty or oversized pattern and an outside path", () =>
      Effect.gen(function* () {
        const { tools } = yield* setup;
        expect(yield* failure(tools.grep, { pattern: "" })).toContain("empty");
        expect(yield* failure(tools.grep, { pattern: "x".repeat(300) })).toContain("too long");
        expect(yield* failure(tools.grep, { pattern: "x", path: "/" })).toContain(
          "outside the workspace",
        );
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "drops a hit that is only reachable through a link out",
      () =>
        Effect.gen(function* () {
          const { root, tools } = yield* setup;
          const outside = yield* makeRoot;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* writeFile(outside, "secret.txt", "classified TODO\n");
          yield* writeFile(root, "inside.txt", "inside TODO\n");
          yield* fileSystem.symlink(outside, path.join(root, "_files"));
          const result = yield* call(tools.grep, { pattern: "TODO", outputMode: "files" });
          expect(result.files).toEqual(["inside.txt"]);
        }),
    );
  });

  describe("write", () => {
    it.effect("creates a file and reports created, then overwrites it", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        expect(yield* call(tools.write, { path: "deep/new.txt", contents: "héllo" })).toEqual({
          path: "deep/new.txt",
          bytes: 6,
          created: true,
        });
        expect(yield* readFile(root, "deep/new.txt")).toBe("héllo");
        expect(yield* call(tools.write, { path: "deep/new.txt", contents: "x" })).toEqual({
          path: "deep/new.txt",
          bytes: 1,
          created: false,
        });
      }),
    );

    it.effect("keeps the UTF-8 byte order mark of the file it replaces", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "bom.txt", "\uFEFFold");
        yield* call(tools.write, { path: "bom.txt", contents: "new" });
        // readFileString strips a byte order mark, so look at the bytes.
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const bytes = yield* fileSystem.readFile(path.join(root, "bom.txt"));
        expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
        expect(new TextDecoder().decode(bytes)).toBe("new");
      }),
    );

    it.effect("refuses .git, directories, outside paths and oversized contents", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, ".git/HEAD", "ref: refs/heads/main\n");
        expect(yield* failure(tools.write, { path: ".git/config", contents: "x" })).toContain(
          "protected",
        );
        expect(yield* readFile(root, ".git/HEAD")).toBe("ref: refs/heads/main\n");
        expect(yield* failure(tools.write, { path: ".", contents: "x" })).toContain("directory");
        expect(yield* failure(tools.write, { path: "../out.txt", contents: "x" })).toContain(
          "outside the workspace",
        );
        expect(
          yield* failure(tools.write, { path: "huge.txt", contents: "x".repeat(2_097_153) }),
        ).toContain("at most");
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "refuses to write through a link out of the workspace",
      () =>
        Effect.gen(function* () {
          const { root, tools } = yield* setup;
          const outside = yield* makeRoot;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fileSystem.symlink(outside, path.join(root, "_files"));
          expect(yield* failure(tools.write, { path: "_files/new.txt", contents: "x" })).toContain(
            "outside the workspace",
          );
          expect(yield* fileSystem.exists(path.join(outside, "new.txt"))).toBe(false);
        }),
    );
  });

  describe("edit", () => {
    it.effect("replaces a unique occurrence", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "a.txt", "alpha\nbeta\ngamma\n");
        expect(
          yield* call(tools.edit, { path: "a.txt", oldString: "beta", newString: "BETA" }),
        ).toEqual({ path: "a.txt", replacements: 1 });
        expect(yield* readFile(root, "a.txt")).toBe("alpha\nBETA\ngamma\n");
      }),
    );

    it.effect("treats `$` in newString literally", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "a.txt", "price\n");
        yield* call(tools.edit, { path: "a.txt", oldString: "price", newString: "$& and $1" });
        expect(yield* readFile(root, "a.txt")).toBe("$& and $1\n");
      }),
    );

    it.effect("fails when oldString is missing", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "a.txt", "alpha\n");
        expect(
          yield* failure(tools.edit, { path: "a.txt", oldString: "zeta", newString: "x" }),
        ).toBe("oldString was not found in a.txt");
      }),
    );

    it.effect("fails on an ambiguous match with the line numbers, and replaceAll resolves it", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "a.txt", "x\nfoo\nx\nfoo\nx\n");
        expect(
          yield* failure(tools.edit, { path: "a.txt", oldString: "foo", newString: "bar" }),
        ).toBe(
          "oldString appears 2 times (lines 2, 4). Add surrounding context to make it unique, or pass replaceAll: true.",
        );
        expect(yield* readFile(root, "a.txt")).toBe("x\nfoo\nx\nfoo\nx\n");
        expect(
          yield* call(tools.edit, {
            path: "a.txt",
            oldString: "foo",
            newString: "bar",
            replaceAll: true,
          }),
        ).toEqual({ path: "a.txt", replacements: 2 });
        expect(yield* readFile(root, "a.txt")).toBe("x\nbar\nx\nbar\nx\n");
      }),
    );

    it.effect("fails on identical or empty strings, directories, missing and oversized files", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "a.txt", "alpha\n");
        yield* writeFile(root, "big.txt", "line\n".repeat(300_000));
        expect(
          yield* failure(tools.edit, { path: "a.txt", oldString: "alpha", newString: "alpha" }),
        ).toContain("identical");
        expect(
          yield* failure(tools.edit, { path: "a.txt", oldString: "", newString: "x" }),
        ).toContain("must not be empty");
        expect(
          yield* failure(tools.edit, { path: "missing.txt", oldString: "a", newString: "b" }),
        ).toBe("No such file: missing.txt");
        expect(
          yield* failure(tools.edit, { path: "big.txt", oldString: "line", newString: "x" }),
        ).toContain("too large to edit");
      }),
    );

    it.effect("applies two concurrent edits to one file", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "a.txt", "a\nb\nc\nd\n");
        yield* Effect.forEach(
          ["a", "b", "c", "d"],
          (letter) =>
            call(tools.edit, {
              path: "a.txt",
              oldString: `${letter}\n`,
              newString: `${letter.toUpperCase()}\n`,
            }),
          { concurrency: "unbounded" },
        );
        expect(yield* readFile(root, "a.txt")).toBe("A\nB\nC\nD\n");
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "serializes edits that reach one file through a directory link",
      () =>
        Effect.gen(function* () {
          const { root, tools } = yield* setup;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* writeFile(root, "dir/a.txt", "a\nb\n");
          yield* fileSystem.symlink(path.join(root, "dir"), path.join(root, "alias"));
          yield* Effect.all(
            [
              call(tools.edit, { path: "dir/a.txt", oldString: "a\n", newString: "A\n" }),
              call(tools.edit, { path: "alias/a.txt", oldString: "b\n", newString: "B\n" }),
            ],
            { concurrency: "unbounded" },
          );
          expect(yield* readFile(root, "dir/a.txt")).toBe("A\nB\n");
        }),
    );
  });

  describe("file change sink", () => {
    // `call` supplies the context the library would: its key is what ids the timeline row.
    const withSink = Effect.gen(function* () {
      const root = yield* makeRoot;
      const changes: Array<Parameters<FileChangeSink>[0]> = [];
      const tools = yield* makeHostTools({
        roots: [root],
        media: yield* makeMediaCollector(),
        onFileChange: (change) => Effect.sync(() => void changes.push(change)),
      });
      return { root, tools, changes };
    });

    it.effect("tells the sink about a created file, with a diff against nothing", () =>
      Effect.gen(function* () {
        const { tools, changes } = yield* withSink;
        yield* call(tools.write, { path: "new.txt", contents: "hello\n" });
        expect(changes).toHaveLength(1);
        expect(changes[0]).toMatchObject({
          fileName: "new.txt",
          diff: "--- /dev/null\n+++ new.txt\n@@ -0,0 +1,1 @@\n+hello\n",
        });
      }),
    );

    it.effect("tells the sink about an overwrite and an edit with their diffs", () =>
      Effect.gen(function* () {
        const { root, tools, changes } = yield* withSink;
        yield* writeFile(root, "a.txt", "one\ntwo\n");
        yield* call(tools.write, { path: "a.txt", contents: "one\nTWO\n" });
        yield* call(tools.edit, { path: "a.txt", oldString: "one", newString: "1" });
        expect(changes.map((change) => change.fileName)).toEqual(["a.txt", "a.txt"]);
        expect(changes[0]?.diff).toContain("-two\n+TWO");
        expect(changes[1]?.diff).toContain("-one\n+1");
      }),
    );

    it.effect("tells the sink nothing when the call fails", () =>
      Effect.gen(function* () {
        const { root, tools, changes } = yield* withSink;
        yield* writeFile(root, "a.txt", "one\n");
        yield* failure(tools.edit, { path: "a.txt", oldString: "missing", newString: "x" });
        yield* failure(tools.write, { path: "../outside.txt", contents: "x" });
        expect(changes).toEqual([]);
      }),
    );

    it.effect("tells the sink nothing about an overwrite that changes nothing", () =>
      Effect.gen(function* () {
        const { root, tools, changes } = yield* withSink;
        yield* writeFile(root, "a.txt", "same\n");
        yield* call(tools.write, { path: "a.txt", contents: "same\n" });
        expect(changes).toEqual([]);
      }),
    );

    it.effect(
      "finishes recording a write that is interrupted while its row is being recorded",
      () =>
        Effect.gen(function* () {
          const root = yield* makeRoot;
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const recorded: Array<string> = [];
          const tools = yield* makeHostTools({
            roots: [root],
            media: yield* makeMediaCollector(),
            onFileChange: (change) =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.sync(() => void recorded.push(change.fileName))),
              ),
          });
          const writing = yield* Effect.forkChild(
            call(tools.write, { path: "kept.txt", contents: "x\n" }),
          );
          yield* Deferred.await(started);
          const stopping = yield* Effect.forkChild(Fiber.interrupt(writing));
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(stopping);
          expect(recorded).toEqual(["kept.txt"]);
          expect(yield* readFile(root, "kept.txt")).toBe("x\n");
        }),
    );
  });

  describe("bash", () => {
    it.effect("runs in the workspace by default and in an inside cwd on request", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "sub/marker.txt", "x");
        const here = yield* call(tools.bash, { command: "ls" });
        expect(here).toMatchObject({ exitCode: 0, timedOut: false });
        expect(here.stdout).toContain("sub");
        const inner = yield* call(tools.bash, { command: "ls", cwd: "sub" });
        expect(inner.stdout).toBe("marker.txt\n");
      }),
    );

    it.effect("runs in a cwd outside the workspace, since a command can cd there anyway", () =>
      Effect.gen(function* () {
        const { tools } = yield* setup;
        const elsewhere = yield* makeRoot;
        yield* writeFile(elsewhere, "elsewhere.txt", "x");
        const result = yield* call(tools.bash, { command: "ls", cwd: elsewhere });
        expect(result).toMatchObject({ exitCode: 0 });
        expect(result.stdout).toBe("elsewhere.txt\n");
      }),
    );

    it.effect("says what is wrong with an unusable cwd or command", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "file.txt", "x");
        expect(yield* failure(tools.bash, { command: "ls", cwd: "missing" })).toContain(
          "does not exist",
        );
        expect(yield* failure(tools.bash, { command: "ls", cwd: "file.txt" })).toContain(
          "not a directory",
        );
        expect(yield* failure(tools.bash, { command: "ls", cwd: "~/x" })).toContain(
          "absolute path",
        );
        expect(yield* failure(tools.bash, { command: "  " })).toContain("empty");
      }),
    );

    it.effect("passes the configured environment to the command", () =>
      Effect.gen(function* () {
        const root = yield* makeRoot;
        const tools = yield* makeHostTools({
          roots: [root],
          media: yield* makeMediaCollector(),
          environment: { CODEMODE_PROBE: "from-options" },
        });
        const result = yield* call(tools.bash, { command: "echo $CODEMODE_PROBE" });
        expect(result.stdout).toBe("from-options\n");
      }),
    );
  });

  describe("task-folder roots", () => {
    it.effect("reads across roots and shows the second root's files by absolute path", () =>
      Effect.gen(function* () {
        const first = yield* makeRoot;
        const second = yield* makeRoot;
        const path = yield* Path.Path;
        yield* writeFile(first, "a.txt", "first");
        yield* writeFile(second, "b.txt", "second");
        const tools = yield* makeHostTools({
          roots: [first, second],
          media: yield* makeMediaCollector(),
        });
        const absolute = path.join(second, "b.txt");
        expect(yield* call(tools.read, { path: absolute })).toMatchObject({
          path: absolute,
          text: "second",
        });
        const grepped = yield* call(tools.grep, { pattern: "second", outputMode: "files" });
        expect(grepped.files).toEqual([absolute]);
      }),
    );
  });

  describe("through the interpreter", () => {
    it.effect("validates and runs every tool end to end", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        yield* writeFile(root, "src/a.ts", "export const a = 1;\n");
        const runtime = CodeMode.make({ tools });
        const result = yield* runtime.execute(`
          const written = await tools.write({ path: "src/b.ts", contents: "export const b = 2;\\n" });
          const edited = await tools.edit({ path: "src/a.ts", oldString: "= 1", newString: "= 10" });
          const [read, globbed, grepped, ran] = await Promise.all([
            tools.read({ path: "src/a.ts" }),
            tools.glob({ pattern: "src/**/*.ts" }),
            tools.grep({ pattern: "export", outputMode: "count" }),
            tools.bash({ command: "echo hi" }),
          ]);
          let caught = null;
          try { await tools.read({ path: "missing.ts" }); } catch (e) { caught = String(e.message ?? e); }
          return { written, edited, read: read.text, globbed: globbed.matches.sort(), grepped: grepped.counts, ran: ran.stdout, caught };
        `);
        expect(result).toMatchObject({ ok: true });
        expect((result as { value: unknown }).value).toEqual({
          written: { path: "src/b.ts", bytes: 20, created: true },
          edited: { path: "src/a.ts", replacements: 1 },
          read: "export const a = 10;",
          globbed: ["src/a.ts", "src/b.ts"],
          grepped: { "src/a.ts": 1, "src/b.ts": 1 },
          ran: "hi\n",
          caught: expect.stringContaining("No such file: missing.ts"),
        });
      }),
    );
    it.effect("accepts `content` for `contents` on write, and hooks only see `contents`", () =>
      Effect.gen(function* () {
        const { root, tools } = yield* setup;
        const seen: Array<unknown> = [];
        const runtime = CodeMode.make({
          tools,
          hooks: {
            "tool.before": (invocation) => Effect.sync(() => void seen.push(invocation.input)),
          },
        });
        const result = yield* runtime.execute(`
          const aliased = await tools.write({ path: "a.txt", content: "hi" });
          const plain = await tools.write({ path: "b.txt", contents: "plain" });
          const both = await tools.write({ path: "c.txt", contents: "x", content: "y" });
          const caught = [];
          for (const input of [{ path: "d.txt" }, { path: "e.txt", content: 1 }]) {
            try { await tools.write(input); } catch (e) { caught.push(String(e.message ?? e)); }
          }
          return { aliased, plain, both, caught };
        `);
        expect(result).toMatchObject({ ok: true });
        const value = (result as { value: unknown }).value as { caught: Array<string> };
        expect(value).toMatchObject({
          aliased: { path: "a.txt", bytes: 2, created: true },
          plain: { path: "b.txt", bytes: 5, created: true },
          both: { path: "c.txt", bytes: 1, created: true },
        });
        expect(value.caught).toHaveLength(2);
        expect(value.caught[0]).toContain("Missing key");
        expect(value.caught[1]).toContain("Expected string");
        expect(yield* readFile(root, "a.txt")).toBe("hi");
        expect(yield* readFile(root, "b.txt")).toBe("plain");
        expect(yield* readFile(root, "c.txt")).toBe("x");
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        expect(yield* fileSystem.exists(path.join(root, "d.txt"))).toBe(false);
        expect(yield* fileSystem.exists(path.join(root, "e.txt"))).toBe(false);
        expect(seen[0]).toEqual({ path: "a.txt", contents: "hi" });
      }),
    );
  });
});

describe("HOST_TOOL_CATALOG", () => {
  it("documents `contents` for write, not the `content` alias", () => {
    const write = HOST_TOOL_CATALOG.find((entry) => entry.path === "write")?.signature ?? "";
    expect(write).toContain("contents: string");
    expect(write).not.toMatch(/\bcontent\??:/);
  });

  it("shows the model one signature per tool", () => {
    expect(HOST_TOOL_CATALOG.map((entry) => entry.path)).toEqual([
      "bash",
      "edit",
      "glob",
      "grep",
      "read",
      "view",
      "write",
    ]);
    expect(HOST_TOOL_CATALOG.map((entry) => entry.signature)).toMatchInlineSnapshot(`
      [
        "tools.bash({
        command: string,
        cwd?: string,
        /** @integer @minimum 1000 @maximum 600000 */
        timeoutMs?: number,
      }): Promise<{
        exitCode: number | null,
        stdout: string,
        stderr: string,
        timedOut: boolean,
        truncated: boolean,
        durationMs: number,
      }>",
        "tools.edit({
        path: string,
        oldString: string,
        newString: string,
        replaceAll?: boolean,
      }): Promise<{
        path: string,
        replacements: number,
      }>",
        "tools.glob({
        pattern: string,
        path?: string,
        /** @integer @minimum 1 @maximum 500 */
        limit?: number,
      }): Promise<{
        matches: Array<string>,
        truncated: boolean,
        note?: string,
      }>",
        "tools.grep({
        pattern: string,
        path?: string,
        glob?: string,
        regex?: boolean,
        ignoreCase?: boolean,
        wholeWord?: boolean,
        /** @integer @minimum 0 @maximum 5 */
        contextLines?: number,
        outputMode?: "content" | "files" | "count",
        /** @integer @minimum 1 @maximum 500 */
        limit?: number,
      }): Promise<{
        matches?: Array<{
            path: string,
            line: number,
            text: string,
            before?: Array<string>,
            after?: Array<string>,
          }>,
        files?: Array<string>,
        counts?: {
          [key: string]: number,
        },
        truncated: boolean,
        regexFallbackError?: string,
        note?: string,
      }>",
        "tools.read({
        path: string,
        /** @integer @minimum 1 */
        offset?: number,
        /** @integer @minimum 1 @maximum 2000 */
        limit?: number,
      }): Promise<{
        path: string,
        text: string,
        startLine: number,
        endLine: number,
        totalLines: number,
        truncated: boolean,
        nextOffset?: number,
        note?: string,
      }>",
        "tools.view({
        path: string,
      }): Promise<{
        path: string,
        mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp",
        bytes: number,
        width?: number,
        height?: number,
        /** @integer */
        attachmentIndex: number,
        note: string,
      }>",
        "tools.write({
        path: string,
        contents: string,
      }): Promise<{
        path: string,
        bytes: number,
        created: boolean,
      }>",
      ]
    `);
  });
});
