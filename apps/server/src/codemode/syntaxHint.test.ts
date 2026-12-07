import { describe, expect, it } from "@effect/vitest";

import { pointAtSource } from "./syntaxHint.ts";

const parseError = (line: number, column: number) => ({
  kind: "ParseError",
  message: "SyntaxError: Unexpected token.\n    at <program>:" + line + ":" + column,
  location: { line, column },
});

describe("pointAtSource", () => {
  it("shows the failing line with a caret under the column", () => {
    const error = pointAtSource("const a = 1;\nconst b = ];\nb", parseError(2, 11));
    expect(error.message.split("\n").slice(-2)).toEqual(["  const b = ];", "            ^"]);
  });

  it("cuts a long line to the text around the failure", () => {
    const code = `${"a".repeat(200)}]${"b".repeat(200)}`;
    const error = pointAtSource(code, parseError(1, 201));
    const [shown, caret] = error.message.split("\n").slice(-2);
    expect(shown).toBe(`  …${"a".repeat(60)}]${"b".repeat(59)}…`);
    expect(caret?.indexOf("^")).toBe(shown?.indexOf("]"));
  });

  it("leaves other errors and errors without a location alone", () => {
    const timeout = { kind: "TimeoutExceeded", message: "too slow" };
    expect(pointAtSource("x", timeout)).toBe(timeout);
    const bare = { kind: "ParseError", message: "empty" };
    expect(pointAtSource("", bare)).toBe(bare);
  });
});
