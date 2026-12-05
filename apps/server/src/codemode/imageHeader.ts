import { imageMimeTypeFromBytes } from "@t3tools/shared/image";

import { IMAGE_MIME_TYPES, type ImageMimeType } from "./media.ts";

export interface ImageHeader {
  readonly mimeType: ImageMimeType;
  readonly width?: number;
  readonly height?: number;
}

const isImageMimeType = (value: string | null): value is ImageMimeType =>
  IMAGE_MIME_TYPES.some((candidate) => candidate === value);

type Size = { readonly width: number; readonly height: number };

const byteAt = (bytes: Uint8Array, index: number) => bytes[index] ?? 0;
const u16be = (bytes: Uint8Array, index: number) =>
  (byteAt(bytes, index) << 8) | byteAt(bytes, index + 1);
const u16le = (bytes: Uint8Array, index: number) =>
  byteAt(bytes, index) | (byteAt(bytes, index + 1) << 8);
const u24le = (bytes: Uint8Array, index: number) =>
  u16le(bytes, index) | (byteAt(bytes, index + 2) << 16);
const u32be = (bytes: Uint8Array, index: number) =>
  ((byteAt(bytes, index) << 24) >>> 0) +
  ((byteAt(bytes, index + 1) << 16) | u16be(bytes, index + 2));

const fourCc = (bytes: Uint8Array, index: number) =>
  String.fromCharCode(...Array.from(bytes.subarray(index, index + 4)));

const sizeOrUndefined = (width: number, height: number): Size | undefined =>
  width > 0 && height > 0 ? { width, height } : undefined;

const pngSize = (bytes: Uint8Array) =>
  bytes.length < 24 ? undefined : sizeOrUndefined(u32be(bytes, 16), u32be(bytes, 20));

const gifSize = (bytes: Uint8Array) =>
  bytes.length < 10 ? undefined : sizeOrUndefined(u16le(bytes, 6), u16le(bytes, 8));

// Frame headers that carry no size: DHT, JPG, DAC.
const JPEG_NOT_A_FRAME = new Set([0xc4, 0xc8, 0xcc]);

const jpegSize = (bytes: Uint8Array): Size | undefined => {
  let index = 2;
  while (index + 4 <= bytes.length) {
    if (byteAt(bytes, index) !== 0xff) return undefined;
    const marker = byteAt(bytes, index + 1);
    if (marker === 0xff) {
      index += 1;
      continue;
    }
    // Markers with no length: TEM, RSTn, SOI.
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      index += 2;
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && !JPEG_NOT_A_FRAME.has(marker)) {
      return index + 9 > bytes.length
        ? undefined
        : sizeOrUndefined(u16be(bytes, index + 7), u16be(bytes, index + 5));
    }
    const length = u16be(bytes, index + 2);
    if (length < 2) return undefined;
    index += 2 + length;
  }
  return undefined;
};

const webpSize = (bytes: Uint8Array): Size | undefined => {
  switch (fourCc(bytes, 12)) {
    case "VP8 ":
      return bytes.length < 30
        ? undefined
        : sizeOrUndefined(u16le(bytes, 26) & 0x3fff, u16le(bytes, 28) & 0x3fff);
    case "VP8L": {
      if (bytes.length < 25 || byteAt(bytes, 20) !== 0x2f) return undefined;
      const b = (offset: number) => byteAt(bytes, 21 + offset);
      return sizeOrUndefined(
        1 + (b(0) | ((b(1) & 0x3f) << 8)),
        1 + ((b(1) >> 6) | (b(2) << 2) | ((b(3) & 0x0f) << 10)),
      );
    }
    case "VP8X":
      return bytes.length < 30
        ? undefined
        : sizeOrUndefined(1 + u24le(bytes, 24), 1 + u24le(bytes, 27));
    default:
      return undefined;
  }
};

const sizeOf = (bytes: Uint8Array, mimeType: ImageMimeType) => {
  switch (mimeType) {
    case "image/png":
      return pngSize(bytes);
    case "image/gif":
      return gifSize(bytes);
    case "image/jpeg":
      return jpegSize(bytes);
    case "image/webp":
      return webpSize(bytes);
  }
};

/**
 * The type from the file's own bytes (the extension is never trusted) and, when the header is
 * well formed, its pixel size. `undefined` means not a png, jpeg, gif or webp.
 */
export const readImageHeader = (bytes: Uint8Array): ImageHeader | undefined => {
  const mimeType = imageMimeTypeFromBytes(bytes);
  if (!isImageMimeType(mimeType)) return undefined;
  return { mimeType, ...sizeOf(bytes, mimeType) };
};
