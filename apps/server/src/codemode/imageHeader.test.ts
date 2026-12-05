import { describe, expect, it } from "vite-plus/test";

import { readImageHeader } from "./imageHeader.ts";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const u32be = (value: number) => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
];
const u16be = (value: number) => [(value >>> 8) & 0xff, value & 0xff];
const u16le = (value: number) => [value & 0xff, (value >>> 8) & 0xff];
const u24le = (value: number) => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff];
const ascii = (text: string) => Array.from(text, (character) => character.charCodeAt(0));

const png = (width: number, height: number) =>
  Uint8Array.from([
    ...PNG_SIGNATURE,
    ...u32be(13),
    ...ascii("IHDR"),
    ...u32be(width),
    ...u32be(height),
    8,
    6,
    0,
    0,
    0,
  ]);

const gif = (width: number, height: number) =>
  Uint8Array.from([...ascii("GIF89a"), ...u16le(width), ...u16le(height), 0, 0, 0]);

const jpeg = (width: number, height: number, sof = 0xc0) =>
  Uint8Array.from([
    0xff,
    0xd8,
    // APP0 with a 16 byte body, so the reader has a segment to skip.
    0xff,
    0xe0,
    ...u16be(16),
    ...ascii("JFIF\0"),
    1,
    1,
    0,
    0,
    1,
    0,
    1,
    0,
    0,
    // A DHT segment must not be mistaken for a frame header.
    0xff,
    0xc4,
    ...u16be(4),
    0,
    0,
    0xff,
    sof,
    ...u16be(11),
    8,
    ...u16be(height),
    ...u16be(width),
    1,
    1,
    0x11,
    0,
  ]);

const riff = (fourCc: string, body: ReadonlyArray<number>) =>
  Uint8Array.from([
    ...ascii("RIFF"),
    ...u32be(0),
    ...ascii("WEBP"),
    ...ascii(fourCc),
    ...u32be(body.length),
    ...body,
  ]);

const webpLossy = (width: number, height: number) =>
  riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...u16le(width), ...u16le(height)]);

const webpLossless = (width: number, height: number) => {
  const packed = (width - 1) | ((height - 1) << 14);
  return riff("VP8L", [
    0x2f,
    packed & 0xff,
    (packed >>> 8) & 0xff,
    (packed >>> 16) & 0xff,
    (packed >>> 24) & 0xff,
  ]);
};

const webpExtended = (width: number, height: number) =>
  riff("VP8X", [0, 0, 0, 0, ...u24le(width - 1), ...u24le(height - 1)]);

describe("readImageHeader", () => {
  it("reads the type and size of each supported format", () => {
    expect(readImageHeader(png(640, 480))).toEqual({
      mimeType: "image/png",
      width: 640,
      height: 480,
    });
    expect(readImageHeader(gif(32, 16))).toEqual({ mimeType: "image/gif", width: 32, height: 16 });
    expect(readImageHeader(jpeg(1920, 1080))).toEqual({
      mimeType: "image/jpeg",
      width: 1920,
      height: 1080,
    });
    expect(readImageHeader(jpeg(300, 200, 0xc2))).toEqual({
      mimeType: "image/jpeg",
      width: 300,
      height: 200,
    });
    expect(readImageHeader(webpLossy(800, 600))).toEqual({
      mimeType: "image/webp",
      width: 800,
      height: 600,
    });
    expect(readImageHeader(webpLossless(1234, 567))).toEqual({
      mimeType: "image/webp",
      width: 1234,
      height: 567,
    });
    expect(readImageHeader(webpExtended(4000, 3000))).toEqual({
      mimeType: "image/webp",
      width: 4000,
      height: 3000,
    });
  });

  it("keeps the type and drops the size when the header is cut short", () => {
    expect(readImageHeader(png(10, 10).subarray(0, 14))).toEqual({ mimeType: "image/png" });
    expect(readImageHeader(gif(10, 10).subarray(0, 8))).toEqual({ mimeType: "image/gif" });
    expect(readImageHeader(jpeg(10, 10).subarray(0, 20))).toEqual({ mimeType: "image/jpeg" });
    expect(readImageHeader(Uint8Array.from([0xff, 0xd8, 0xff]))).toEqual({
      mimeType: "image/jpeg",
    });
    expect(readImageHeader(webpLossy(10, 10).subarray(0, 20))).toEqual({ mimeType: "image/webp" });
    expect(readImageHeader(webpLossless(10, 10).subarray(0, 22))).toEqual({
      mimeType: "image/webp",
    });
  });

  it("does not report a zero size", () => {
    expect(readImageHeader(png(0, 0))).toEqual({ mimeType: "image/png" });
  });

  it("refuses everything that is not one of the four formats, whatever the file is named", () => {
    const encode = (text: string) => new TextEncoder().encode(text);
    expect(readImageHeader(encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBe(
      undefined,
    );
    expect(readImageHeader(encode("%PDF-1.7\n"))).toBe(undefined);
    expect(readImageHeader(encode("SQLite format 3\0"))).toBe(undefined);
    expect(readImageHeader(encode("not really a png"))).toBe(undefined);
    expect(readImageHeader(new Uint8Array())).toBe(undefined);
  });
});
