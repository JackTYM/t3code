import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { MEDIA_LIMITS, makeMediaCollector, summarizeImages } from "./media.ts";

const image = (identity: string, size = 10) => ({
  identity,
  path: `${identity}.png`,
  mimeType: "image/png" as const,
  data: new Uint8Array(size),
});

const refusal = <A>(effect: Effect.Effect<A, { readonly message: string }>) =>
  effect.pipe(
    Effect.asVoid,
    Effect.flip,
    Effect.map((error) => error.message),
  );

describe("MediaCollector", () => {
  it.effect("numbers distinct images from 1 and keeps them in admission order", () =>
    Effect.gen(function* () {
      const media = yield* makeMediaCollector();
      expect(yield* media.add(image("a"))).toBe(1);
      expect(yield* media.add(image("b"))).toBe(2);
      expect((yield* media.attachments).map((attachment) => attachment.path)).toEqual([
        "a.png",
        "b.png",
      ]);
    }),
  );

  it.effect("gives the same file one slot, however often it is viewed", () =>
    Effect.gen(function* () {
      const media = yield* makeMediaCollector();
      expect(yield* media.add(image("a"))).toBe(1);
      expect(yield* media.add(image("b"))).toBe(2);
      expect(yield* media.add(image("a"))).toBe(1);
      expect(yield* media.attachments).toHaveLength(2);
    }),
  );

  it.effect("refuses the image past the per-script count, and a repeat still succeeds", () =>
    Effect.gen(function* () {
      const media = yield* makeMediaCollector();
      yield* Effect.forEach(["a", "b", "c"], (name) => media.add(image(name)));
      expect(yield* refusal(media.add(image("d")))).toBe(
        "Only 3 images can be shown per script. Return your findings and call execute_script again for more.",
      );
      expect(yield* media.add(image("b"))).toBe(2);
      expect(yield* media.attachments).toHaveLength(MEDIA_LIMITS.maxImagesPerScript);
    }),
  );

  it.effect("refuses an image that would push the run past the byte total", () =>
    Effect.gen(function* () {
      const mebibyte = 1024 * 1024;
      const media = yield* makeMediaCollector();
      yield* media.add(image("a", 5 * mebibyte));
      expect(yield* refusal(media.add(image("b", 4 * mebibyte)))).toBe(
        "These images already total 5 MiB; the limit per script is 8 MiB. Shrink the image first.",
      );
      expect(yield* media.add(image("c", 3 * mebibyte))).toBe(2);
    }),
  );
});

describe("summarizeImages", () => {
  it("labels each picture from 1 without its bytes and omits an unknown size", () => {
    const summary = summarizeImages([
      { mimeType: "image/png", data: new Uint8Array(5), path: "a.png", width: 4, height: 3 },
      { mimeType: "image/webp", data: new Uint8Array(7), path: "b.webp" },
    ]);
    expect(summary).toEqual([
      { n: 1, path: "a.png", mimeType: "image/png", bytes: 5, width: 4, height: 3 },
      { n: 2, path: "b.webp", mimeType: "image/webp", bytes: 7 },
    ]);
  });
});
