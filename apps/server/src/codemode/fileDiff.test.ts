// @effect-diagnostics nodeBuiltinImport:off - the marker literal is read from the source files.
import * as NodeFS from "node:fs";

import { describe, expect, it } from "@effect/vitest";

import { boundFileChangeForStorage } from "../orchestration-v2/WireProjection.ts";
import { buildFileDiff } from "./fileDiff.ts";

const MARKER = "\n… output truncated for transport";
const lines = (count: number, make: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => `${make(index)}\n`).join("");

describe("buildFileDiff", () => {
  it("diffs an update with git-style headers and one hunk", () => {
    const diff = buildFileDiff({
      fileName: "src/a.ts",
      before: "a\nb\nc\nd\n",
      after: "a\nb\nC\nd\n",
    });
    expect(diff).toBe("--- src/a.ts\n+++ src/a.ts\n@@ -1,4 +1,4 @@\n a\n b\n-c\n+C\n d\n");
  });

  it("diffs a created file against /dev/null", () => {
    expect(buildFileDiff({ fileName: "new.ts", before: undefined, after: "x\ny\n" })).toBe(
      "--- /dev/null\n+++ new.ts\n@@ -0,0 +1,2 @@\n+x\n+y\n",
    );
  });

  it("quotes names git would quote", () => {
    const diff = buildFileDiff({ fileName: 'src/a"b\tc.ts', before: "a\n", after: "b\n" });
    expect(diff?.split("\n").slice(0, 2)).toEqual([
      '--- "src/a\\"b\\tc.ts"',
      '+++ "src/a\\"b\\tc.ts"',
    ]);
  });

  it("has nothing to show for identical text", () => {
    expect(buildFileDiff({ fileName: "a.ts", before: "same\n", after: "same\n" })).toBeUndefined();
  });

  it("gives up on two wholly different huge files instead of diffing them", () => {
    const before = lines(20_000, (index) => `old ${index}`);
    const after = lines(20_000, (index) => `new ${index}`);
    expect(buildFileDiff({ fileName: "big.txt", before, after })).toBeUndefined();
  });

  it("cuts a long diff at a line boundary inside the stored cap", () => {
    const diff = buildFileDiff({
      fileName: "big.txt",
      before: undefined,
      after: lines(5_000, (index) => `line number ${index}`),
    })!;
    expect(diff.endsWith(MARKER)).toBe(true);
    expect(Buffer.byteLength(diff, "utf8")).toBeLessThanOrEqual(32_768);
    const body = diff.slice(0, -MARKER.length);
    expect(body.split("\n").at(-1)).toMatch(/^\+line number \d+$/);
    expect(body).toContain("+line number 0\n");
  });

  it("never splits a multi-byte character at the cut", () => {
    const diff = buildFileDiff({
      fileName: "wide.txt",
      before: undefined,
      after: `${"\u{1F600}".repeat(20_000)}\n`,
    })!;
    expect(diff.endsWith(MARKER)).toBe(true);
    expect(diff).not.toContain("�");
    expect(Buffer.byteLength(diff, "utf8")).toBeLessThanOrEqual(32_768);
  });

  it("is left unchanged by the storage bound", () => {
    const diff = buildFileDiff({
      fileName: "big.txt",
      before: undefined,
      after: lines(5_000, (index) => `line number ${index}`),
    })!;
    const stored = boundFileChangeForStorage({
      type: "file_change",
      fileName: "big.txt",
      diffStr: diff,
    } as Parameters<typeof boundFileChangeForStorage>[0]);
    expect(stored).toMatchObject({ diffStr: diff });
  });

  it("uses the truncation text the clients recognise", () => {
    const wire = NodeFS.readFileSync(
      new URL("../orchestration-v2/WireProjection.ts", import.meta.url),
      "utf8",
    );
    const web = NodeFS.readFileSync(
      new URL("../../../web/src/lib/toolCallDiff.ts", import.meta.url),
      "utf8",
    );
    const literal = JSON.stringify(MARKER);
    expect(wire).toContain(`const TRUNCATION_MARKER = ${literal};`);
    expect(web).toContain(`const suffix = ${literal};`);
  });
});
