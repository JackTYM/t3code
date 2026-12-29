import { Tool, toolError } from "@opencode/codemode";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { displayPath } from "./containment.ts";
import { readImageHeader } from "./imageHeader.ts";
import { IMAGE_MIME_TYPES, MEDIA_LIMITS, type MediaCollector } from "./media.ts";

const MAX_MIB = MEDIA_LIMITS.maxImageBytes / 1024 / 1024;

/** Model-visible contract; hostToolSpecs adds it as `view`, so the catalog and the tool cannot drift. */
export const VIEW_TOOL_SPEC = {
  description: `Look at a png, jpeg, gif or webp anywhere on disk (at most ${MAX_MIB} MiB, ${MEDIA_LIMITS.maxImagesPerScript} per script). The picture is attached after this tool's JSON result; the call returns only its details. Text, SVG included, is read with tools.read.`,
  input: Schema.Struct({ path: Schema.String }),
  output: Schema.Struct({
    path: Schema.String,
    mimeType: Schema.Literals(IMAGE_MIME_TYPES),
    bytes: Schema.Number,
    width: Schema.optionalKey(Schema.Number),
    height: Schema.optionalKey(Schema.Number),
    /** 1-based. */
    attachmentIndex: Schema.Int,
    note: Schema.String,
  }),
} as const;

export const makeViewTool = Effect.fn("codemode.makeViewTool")(function* (options: {
  readonly roots: readonly [string, ...ReadonlyArray<string>];
  readonly media: MediaCollector;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { roots, media } = options;
  // Two parallel views must not each hold a full image before the limits are checked.
  const gate = yield* Semaphore.make(1);

  const view = Effect.fn("codemode.view")(function* (input: { readonly path: string }) {
    if (input.path.trim() === "") return yield* toolError("path must not be empty.");
    if (input.path.includes("\0")) return yield* toolError("path must not contain NUL bytes.");
    if (input.path.startsWith("~")) {
      return yield* toolError(`${input.path}: spell out the home folder as an absolute path.`);
    }
    // Not walled in like the other file tools: policy.ts asks before a path outside the workspace.
    const absolutePath = path.resolve(roots[0], input.path);
    const realPath = yield* fileSystem
      .realPath(absolutePath)
      .pipe(Effect.orElseSucceed(() => absolutePath));
    const shown = displayPath(path, roots, absolutePath);

    // A directory, pipe or device is refused here, before anything is read.
    const info = yield* fileSystem
      .stat(realPath)
      .pipe(
        Effect.mapError((error) =>
          toolError(
            error.reason._tag === "NotFound"
              ? `No such file: ${shown}`
              : `${shown} cannot be read: ${error.reason._tag}.`,
          ),
        ),
      );
    if (info.type !== "File") return yield* toolError(`${shown} is not a regular file.`);
    const tooLarge = (size: number) =>
      toolError(
        `${shown} is ${Math.round((size / 1024 / 1024) * 10) / 10} MiB; images over ${MAX_MIB} MiB cannot be shown. Make a smaller copy with tools.bash and view that.`,
      );
    if (Number(info.size) > MEDIA_LIMITS.maxImageBytes) return yield* tooLarge(Number(info.size));

    const bytes = yield* fileSystem
      .readFile(realPath)
      .pipe(
        Effect.mapError((error) => toolError(`${shown} cannot be read: ${error.reason._tag}.`)),
      );
    // The file may have grown between the stat and the read.
    if (bytes.byteLength > MEDIA_LIMITS.maxImageBytes) return yield* tooLarge(bytes.byteLength);

    // Sniffing gates what this tool can return, so a secret or database file can never come back
    // through it even though it skips the protected-path check of the text reader.
    const header = readImageHeader(bytes);
    if (header === undefined) {
      return yield* toolError(
        `${shown} is not a png, jpeg, gif or webp image. Read text (SVG too) with tools.read.`,
      );
    }

    const { width, height } = header;
    if (width === undefined || height === undefined) {
      return yield* toolError(
        `${shown} has a damaged image header and cannot be shown. Read text (SVG too) with tools.read.`,
      );
    }
    if (
      Math.max(width, height) > MEDIA_LIMITS.maxImageSidePixels ||
      width * height > MEDIA_LIMITS.maxImagePixels
    ) {
      return yield* toolError(
        `${shown} is ${width}x${height} pixels, more than the model can be shown (${MEDIA_LIMITS.maxImageSidePixels} px on a side, ${MEDIA_LIMITS.maxImagePixels / 1_000_000} megapixels). Make a smaller copy with tools.bash and view that.`,
      );
    }

    const attachmentIndex = yield* media.add({
      identity: realPath,
      path: shown,
      data: bytes,
      ...header,
    });
    return {
      path: shown,
      mimeType: header.mimeType,
      bytes: bytes.byteLength,
      width,
      height,
      attachmentIndex,
      note: `Attached as image ${attachmentIndex} after this result's JSON.`,
    };
  });

  return Tool.make({
    ...VIEW_TOOL_SPEC,
    execute: (input: { readonly path: string }) => gate.withPermits(1)(view(input)),
  });
});
