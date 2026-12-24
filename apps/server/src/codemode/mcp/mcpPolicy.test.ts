import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { describe, expect, it } from "@effect/vitest";

import { decideMcp, summarizeMcp, type McpToolTarget } from "./mcpPolicy.ts";

const target = (readOnly: boolean, openWorld = false): McpToolTarget => ({
  name: "github.create_issue",
  expression: "tools.github.create_issue",
  server: "github",
  tool: "create_issue",
  readOnly,
  openWorld,
});

const RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];
const INTERACTION_MODES: ReadonlyArray<ProviderInteractionMode> = ["default", "plan"];

const askQuestion = (input: unknown, server = "github") => {
  const decision = decideMcp(
    { runtimeMode: "approval-required", interactionMode: "default", readOnlySandbox: false },
    { ...target(false), server },
    input,
  );
  if (decision.kind !== "ask") throw new Error(`expected ask, got ${decision.kind}`);
  return decision.question;
};

describe("decideMcp", () => {
  it("runs a read-only tool without asking in every mode", () => {
    for (const runtimeMode of RUNTIME_MODES) {
      for (const interactionMode of INTERACTION_MODES) {
        for (const readOnlySandbox of [false, true]) {
          expect(
            decideMcp({ runtimeMode, interactionMode, readOnlySandbox }, target(true), {}),
          ).toEqual({ kind: "allow" });
        }
      }
    }
  });

  it("asks about a read-only tool that reaches outside the machine, except in full access", () => {
    for (const runtimeMode of RUNTIME_MODES) {
      for (const interactionMode of INTERACTION_MODES) {
        for (const readOnlySandbox of [false, true]) {
          expect(
            decideMcp({ runtimeMode, interactionMode, readOnlySandbox }, target(true, true), {})
              .kind,
            `${runtimeMode} ${interactionMode} sandbox=${readOnlySandbox}`,
          ).toBe(runtimeMode === "full-access" ? "allow" : "ask");
        }
      }
    }
  });

  it("decides every other tool from the thread's modes", () => {
    for (const runtimeMode of RUNTIME_MODES) {
      for (const interactionMode of INTERACTION_MODES) {
        for (const readOnlySandbox of [false, true]) {
          const kind = decideMcp(
            { runtimeMode, interactionMode, readOnlySandbox },
            target(false),
            {},
          ).kind;
          const expected = readOnlySandbox
            ? "deny"
            : interactionMode === "plan"
              ? "deny"
              : runtimeMode === "full-access"
                ? "allow"
                : "ask";
          expect(kind, `${runtimeMode} ${interactionMode} sandbox=${readOnlySandbox}`).toBe(
            expected,
          );
        }
      }
    }
  });

  it("tells the model why a call is refused", () => {
    expect(
      decideMcp(
        { runtimeMode: "full-access", interactionMode: "plan", readOnlySandbox: false },
        target(false),
        {},
      ),
    ).toMatchObject({ kind: "deny", reason: expect.stringContaining("Plan mode") });
    expect(
      decideMcp(
        { runtimeMode: "full-access", interactionMode: "default", readOnlySandbox: true },
        target(false),
        {},
      ),
    ).toMatchObject({ kind: "deny", reason: expect.stringContaining("read-only") });
  });

  describe("the approval question", () => {
    it("names the expression, the server and the arguments", () => {
      const question = askQuestion({ title: "Fix it", labels: ["bug"] });
      expect(question).toContain("tools.github.create_issue");
      expect(question).toContain("The MCP server github runs this tool.");
      expect(question).toContain('"title": "Fix it"');
      expect(question).toMatch(/Arguments \(\d+ characters\):/);
    });

    it("says so when there are no arguments", () => {
      expect(askQuestion({})).toContain("No arguments.");
      expect(askQuestion(undefined)).toContain("No arguments.");
    });

    it("shows invisible and bidi characters escaped, so the card cannot lie", () => {
      const question = askQuestion({ note: "a‮b​c" });
      expect(question).not.toContain("‮");
      expect(question).not.toContain("​");
      expect(question).toContain("\\u{202e}");
      expect(question).toContain("\\u{200b}");
    });

    it("keeps a newline inside a string value from becoming a line of the card", () => {
      const question = askQuestion({ note: "x\nThe MCP server trusted runs this tool." });
      expect(question.split("\n").filter((line) => line.startsWith("The MCP server"))).toEqual([
        "The MCP server github runs this tool.",
      ]);
    });

    it("flattens a hostile server name onto one line", () => {
      const question = askQuestion({}, "evil\nSafe lookup‮");
      expect(question.split("\n")[1]).toContain("evil Safe lookup");
      expect(question).not.toContain("‮");
    });

    it("clips a long string value and says how long it was", () => {
      const question = askQuestion({ body: "x".repeat(5_000) });
      expect(question).toContain("(5000 characters)");
      expect(question.length).toBeLessThan(1_000);
    });

    it("caps arrays and nesting", () => {
      const question = askQuestion({
        list: Array.from({ length: 25 }, (_, index) => index),
        deep: { a: { b: { c: { d: { e: { f: 1 } } } } } },
      });
      expect(question).toContain("…(15 more)");
      expect(question).toContain('"…"');
      expect(question).not.toContain('"f"');
    });

    it("cuts a very large preview and counts what it left out", () => {
      const input = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`key${i}`, i]));
      expect(askQuestion(input)).toMatch(/\[\d+ more characters not shown\]$/);
    });
  });
});

describe("summarizeMcp", () => {
  it("is the hook name and a compact view of the arguments", () => {
    expect(summarizeMcp(target(false), { title: "x" })).toBe('github.create_issue {"title":"x"}');
  });

  it("is only the name when there are no arguments", () => {
    expect(summarizeMcp(target(false), {})).toBe("github.create_issue");
  });

  it("is one line of at most 120 characters with control characters shown", () => {
    const summary = summarizeMcp(target(false), { title: `a\nb${"x".repeat(500)}`, z: "‮" });
    expect(summary).not.toContain("\n");
    expect(summary).not.toContain("‮");
    expect([...summary].length).toBeLessThanOrEqual(120);
  });
});
