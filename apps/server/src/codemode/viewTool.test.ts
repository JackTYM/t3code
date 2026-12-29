import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import { CodeMode, type Tool, type ToolError } from "@opencode/codemode";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { MEDIA_LIMITS, makeMediaCollector } from "./media.ts";
import { makeViewTool } from "./viewTool.ts";

const MEBIBYTE = 1024 * 1024;

/** A real PNG header followed by filler, `size` bytes long. */
const pngBytes = (width: number, height: number, size = 64) => {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};

const makeRoot = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-view-tool-" });
  return yield* fileSystem.realPath(directory);
});

const writeBytes = Effect.fn("writeBytes")(function* (
  root: string,
  relativePath: string,
  bytes: Uint8Array | string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(root, relativePath);
  yield* fileSystem.makeDirectory(path.dirname(absolutePath), { recursive: true });
  if (typeof bytes === "string") yield* fileSystem.writeFileString(absolutePath, bytes);
  else yield* fileSystem.writeFile(absolutePath, bytes);
});

const setup = Effect.gen(function* () {
  const root = yield* makeRoot;
  const media = yield* makeMediaCollector();
  const view = yield* makeViewTool({ roots: [root], media });
  return { root, media, view };
});

// The tool's own schemas type real callers; the assertions read fields of the result directly.
const call = (tool: Tool.Tool<never>, input: unknown) =>
  (
    tool.execute as (
      input: unknown,
      context: { readonly key: string },
    ) => Effect.Effect<any, ToolError>
  )(input, { key: "test" });
const failure = (tool: Tool.Tool<never>, input: unknown) =>
  call(tool, input).pipe(
    Effect.asVoid,
    Effect.flip,
    Effect.map((error) => error.message),
  );

describe("view", () => {
  it.effect(
    "returns the details of the image and keeps the identical bytes for the end of the run",
    () =>
      Effect.gen(function* () {
        const { root, media, view } = yield* setup;
        const bytes = pngBytes(640, 480, 200);
        yield* writeBytes(root, "shots/a.png", bytes);
        expect(yield* call(view, { path: "shots/a.png" })).toEqual({
          path: "shots/a.png",
          mimeType: "image/png",
          bytes: 200,
          width: 640,
          height: 480,
          attachmentIndex: 1,
          note: "Attached as image 1 after this result's JSON.",
        });
        const [attachment] = yield* media.attachments;
        expect(attachment?.mimeType).toBe("image/png");
        expect(attachment?.path).toBe("shots/a.png");
        expect(Array.from(attachment?.data ?? [])).toEqual(Array.from(bytes));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("trusts the bytes, not the extension, and gives one file one slot", () =>
    Effect.gen(function* () {
      const { root, view } = yield* setup;
      yield* writeBytes(root, "picture.dat", pngBytes(2, 2));
      const first = yield* call(view, { path: "picture.dat" });
      const again = yield* call(view, { path: "./picture.dat" });
      expect(first.mimeType).toBe("image/png");
      expect(again.attachmentIndex).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!symlinksSupported)("follows a link that stays inside the workspace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, media, view } = yield* setup;
      yield* writeBytes(root, "real/a.png", pngBytes(5, 6));
      yield* fileSystem.symlink(path.join(root, "real/a.png"), path.join(root, "link.png"));
      expect((yield* call(view, { path: "link.png" })).width).toBe(5);
      expect(yield* media.attachments).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("opens a picture outside the workspace by its absolute path", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, media, view } = yield* setup;
      const outside = yield* makeRoot;
      yield* writeBytes(outside, "x.png", pngBytes(3, 4));
      yield* writeBytes(outside, "secret.txt", "token");
      const absolute = path.join(outside, "x.png");
      expect((yield* call(view, { path: absolute })).path).toBe(absolute);
      expect((yield* call(view, { path: path.relative(root, absolute) })).attachmentIndex).toBe(1);
      expect(yield* failure(view, { path: path.join(outside, "secret.txt") })).toContain(
        "is not a png, jpeg, gif or webp image",
      );
      expect(yield* failure(view, { path: "~/x.png" })).toContain("spell out the home folder");
      expect(yield* media.attachments).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("names a missing file and a directory without reading anything", () =>
    Effect.gen(function* () {
      const { root, media, view } = yield* setup;
      yield* writeBytes(root, "folder/b.png", pngBytes(1, 1));
      expect(yield* failure(view, { path: "nope.png" })).toBe("No such file: nope.png");
      expect(yield* failure(view, { path: "folder" })).toBe("folder is not a regular file.");
      expect(yield* media.attachments).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses an oversized file on its size alone, before reading it", () =>
    Effect.gen(function* () {
      const realFileSystem = yield* FileSystem.FileSystem;
      const root = yield* makeRoot;
      const media = yield* makeMediaCollector();
      const view = yield* makeViewTool({ roots: [root], media }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...realFileSystem,
          readFile: () => Effect.die("an oversized file must not be read"),
        }),
      );
      yield* writeBytes(root, "big.png", pngBytes(9000, 9000, MEDIA_LIMITS.maxImageBytes + 1));
      expect(yield* failure(view, { path: "big.png" })).toBe(
        "big.png is 5 MiB; images over 5 MiB cannot be shown. Make a smaller copy with tools.bash and view that.",
      );
      expect(yield* media.attachments).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses files that only look like images, SVG included", () =>
    Effect.gen(function* () {
      const { root, media, view } = yield* setup;
      yield* writeBytes(root, "notes.png", "this is text");
      yield* writeBytes(root, "logo.svg", '<svg xmlns="http://www.w3.org/2000/svg"/>');
      yield* writeBytes(root, "doc.pdf", "%PDF-1.7\n");
      for (const requested of ["notes.png", "logo.svg", "doc.pdf"]) {
        expect(yield* failure(view, { path: requested })).toBe(
          `${requested} is not a png, jpeg, gif or webp image. Read text (SVG too) with tools.read.`,
        );
      }
      expect(yield* media.attachments).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses an image whose header is damaged or claims more pixels than can be shown",
    () =>
      Effect.gen(function* () {
        const { root, media, view } = yield* setup;
        yield* writeBytes(root, "junk.png", pngBytes(0, 0));
        yield* writeBytes(root, "wide.png", pngBytes(9_000, 10));
        yield* writeBytes(root, "huge.png", pngBytes(7_000, 6_000));
        expect(yield* failure(view, { path: "junk.png" })).toContain("damaged image header");
        expect(yield* failure(view, { path: "wide.png" })).toContain("9000x10 pixels");
        expect(yield* failure(view, { path: "huge.png" })).toContain("7000x6000 pixels");
        expect(yield* media.attachments).toEqual([]);
        yield* writeBytes(root, "edge.png", pngBytes(8_000, 4_000));
        expect((yield* call(view, { path: "edge.png" })).width).toBe(8_000);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("holds at most the byte total however many views run at once", () =>
    Effect.gen(function* () {
      const { root, media, view } = yield* setup;
      yield* Effect.forEach([1, 2, 3, 4, 5], (index) =>
        writeBytes(root, `${index}.png`, pngBytes(index, index, 4 * MEBIBYTE)),
      );
      const outcomes = yield* Effect.forEach(
        [1, 2, 3, 4, 5],
        (index) => call(view, { path: `${index}.png` }).pipe(Effect.result),
        { concurrency: "unbounded" },
      );
      // 4 MiB each against an 8 MiB total: the byte total stops the third before the count would.
      expect(outcomes.filter((outcome) => outcome._tag === "Success")).toHaveLength(2);
      const held = yield* media.attachments;
      expect(held.reduce((sum, entry) => sum + entry.data.byteLength, 0)).toBeLessThanOrEqual(
        MEDIA_LIMITS.maxTotalBytes,
      );
      const failures = outcomes.flatMap((outcome) =>
        outcome._tag === "Failure" ? [outcome.failure.message] : [],
      );
      expect(failures).toHaveLength(3);
      expect(failures.every((message) => message.includes("per script"))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("stops at three images per script", () =>
    Effect.gen(function* () {
      const { root, media, view } = yield* setup;
      yield* Effect.forEach([1, 2, 3, 4, 5], (index) =>
        writeBytes(root, `${index}.png`, pngBytes(index, index)),
      );
      const outcomes = yield* Effect.forEach(
        [1, 2, 3, 4, 5],
        (index) => call(view, { path: `${index}.png` }).pipe(Effect.result),
        { concurrency: "unbounded" },
      );
      expect(outcomes.filter((outcome) => outcome._tag === "Success")).toHaveLength(3);
      expect(outcomes.filter((outcome) => outcome._tag === "Failure")).toHaveLength(2);
      expect(yield* media.attachments).toHaveLength(3);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the bytes out of what the script sees", () =>
    Effect.gen(function* () {
      const { root, media, view } = yield* setup;
      const bytes = pngBytes(32, 16, 1024).fill(0x41, 24);
      yield* writeBytes(root, "a.png", bytes);
      const result = yield* CodeMode.make({ tools: { view } }).execute(
        `const a = await tools.view({ path: "a.png" }); return a;`,
      );
      expect(result).toMatchObject({
        ok: true,
        value: { path: "a.png", attachmentIndex: 1, width: 32, height: 16, bytes: 1024 },
      });
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain("AAAA");
      expect(serialized).not.toContain(Buffer.from(bytes).toString("base64").slice(0, 40));
      expect(Array.from((yield* media.attachments)[0]?.data ?? [])).toEqual(Array.from(bytes));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
