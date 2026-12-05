import { describe, expect, it } from "vite-plus/test";

import { fffScopeConstraint, gitScopePathspecs, wildcardDirectory } from "./contentSearchScope.ts";

describe("fffScopeConstraint", () => {
  it.each([
    [undefined, undefined],
    [{}, undefined],
    [{ directory: "" }, undefined],
    [{ directory: "src" }, "src/**"],
    [{ directory: "src/my dir" }, "src/my*dir/**"],
    [{ directory: "br[ack]et" }, "br*ack*et/**"],
    [{ directory: "paren (x)/uni é" }, "paren*x*/uni*/**"],
    [{ directory: "-dash/{b}" }, "-dash/*b*/**"],
    [{ directory: "src", glob: "**/*.ts" }, "src/**/*.ts"],
    [{ glob: "**/*.test.ts" }, "**/*.test.ts"],
    [{ directory: "a", glob: "b/*.ts" }, "a/b/*.ts"],
    [{ glob: "**/*.{ts,tsx}" }, "**/*.{ts,tsx}"],
    [{ directory: "src", glob: "has space" }, "src/**"],
    [{ directory: "src", glob: "[ab]*.ts" }, "src/**"],
    [{ directory: "src", glob: "!x.ts" }, "src/**"],
    [{ glob: "x y" }, undefined],
  ] as const)("%j -> %s", (scope, expected) => {
    expect(fffScopeConstraint(scope)).toBe(expected);
  });
});

describe("gitScopePathspecs", () => {
  it.each([
    [undefined, []],
    [{}, []],
    [{ directory: "src" }, [":(literal)src"]],
    [{ directory: "my dir" }, [":(literal)my dir"]],
    [{ directory: "src", glob: "**/*.ts" }, [":(literal)src"]],
    [{ glob: "**/*.ts" }, [":(glob)**/*.ts"]],
    [{ glob: "src/*.ts" }, [":(glob)src/*.ts"]],
    [{ glob: "**/*.{ts,tsx}" }, []],
    [{ glob: "[ab].ts" }, []],
    [{ glob: "has space" }, []],
  ] as const)("%j -> %j", (scope, expected) => {
    expect(gitScopePathspecs(scope)).toEqual(expected);
  });
});

describe("wildcardDirectory", () => {
  it("turns every run of characters fff would read as syntax into one wildcard per segment", () => {
    expect(wildcardDirectory("a b/c  d/e.f-g_h")).toBe("a*b/c*d/e.f-g_h");
    expect(wildcardDirectory("日本/x")).toBe("*/x");
  });
});
