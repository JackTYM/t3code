import { toolError, type ToolError } from "@opencode/codemode";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

export const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type ImageMimeType = (typeof IMAGE_MIME_TYPES)[number];

/** Their own object rather than CODE_MODE_LIMITS: these bound what rides beside a script's JSON. */
export const MEDIA_LIMITS = {
  /** Per file, checked on stat before reading. */
  maxImageBytes: 5 * 1024 * 1024,
  /** A picture the provider rejects stays in the thread's history and fails every later turn, so the size it takes is checked up front. */
  maxImageSidePixels: 8_000,
  maxImagePixels: 33_000_000,
  /** Three images at up to 4784 tokens plus 40 KB of JSON stay near Claude Code's 25k-token MCP output budget. */
  maxImagesPerScript: 3,
  /** Raw bytes held for one run; also bounds the base64 JSON-RPC body. */
  maxTotalBytes: 8 * 1024 * 1024,
  /** Replaces the text-only result cap when any image is attached. */
  resultBytesWithImages: 40_000,
} as const;

export interface MediaAttachment {
  readonly mimeType: ImageMimeType;
  readonly data: Uint8Array;
  /** The spelling a script can pass back. */
  readonly path: string;
  readonly width?: number;
  readonly height?: number;
}

export interface MediaCollector {
  /**
   * Keeps an image for the end of the run and returns its 1-based position. `identity` (the real
   * path) makes viewing one file twice use one slot. Fails with the message the script reads when a
   * limit is hit.
   */
  readonly add: (
    image: MediaAttachment & { readonly identity: string },
  ) => Effect.Effect<number, ToolError>;
  /** In admission order. */
  readonly attachments: Effect.Effect<ReadonlyArray<MediaAttachment>>;
}

type Entry = { readonly identity: string; readonly attachment: MediaAttachment };

const mebibytes = (bytes: number) => Math.round((bytes / (1024 * 1024)) * 10) / 10;

export const makeMediaCollector = Effect.fn("codemode.makeMediaCollector")(function* (
  limits: typeof MEDIA_LIMITS = MEDIA_LIMITS,
) {
  const entries = yield* Ref.make<ReadonlyArray<Entry>>([]);

  const add: MediaCollector["add"] = (image) =>
    Ref.modify(
      entries,
      (
        current,
      ): readonly [
        { readonly index: number } | { readonly message: string },
        ReadonlyArray<Entry>,
      ] => {
        const existing = current.findIndex((entry) => entry.identity === image.identity);
        if (existing !== -1) return [{ index: existing + 1 }, current];
        if (current.length >= limits.maxImagesPerScript) {
          return [
            {
              message: `Only ${limits.maxImagesPerScript} images can be shown per script. Return your findings and call execute_script again for more.`,
            },
            current,
          ];
        }
        const total = current.reduce((sum, entry) => sum + entry.attachment.data.byteLength, 0);
        if (total + image.data.byteLength > limits.maxTotalBytes) {
          return [
            {
              message: `These images already total ${mebibytes(total)} MiB; the limit per script is ${mebibytes(limits.maxTotalBytes)} MiB. Shrink the image first.`,
            },
            current,
          ];
        }
        const { identity, ...attachment } = image;
        return [{ index: current.length + 1 }, [...current, { identity, attachment }]];
      },
    ).pipe(
      Effect.flatMap((outcome) =>
        "message" in outcome
          ? Effect.fail(toolError(outcome.message))
          : Effect.succeed(outcome.index),
      ),
    );

  const attachments = Ref.get(entries).pipe(
    Effect.map((current): ReadonlyArray<MediaAttachment> =>
      current.map(({ attachment }) => attachment),
    ),
  );

  return { add, attachments } satisfies MediaCollector;
});

/** The per-picture rows of `CodeModeScriptResult.images`: the label, never the bytes. */
export const summarizeImages = (attachments: ReadonlyArray<MediaAttachment>) =>
  attachments.map((attachment, index) => ({
    n: index + 1,
    path: attachment.path,
    mimeType: attachment.mimeType,
    bytes: attachment.data.byteLength,
    ...(attachment.width === undefined ? {} : { width: attachment.width }),
    ...(attachment.height === undefined ? {} : { height: attachment.height }),
  }));
