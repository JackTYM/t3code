import { describe, expect, it } from "vite-plus/test";

import { formatCodeModeOutput } from "./codeModeOutput.ts";

const call = (n: number, overrides: Record<string, unknown> = {}) => ({
  n,
  tool: "read",
  access: "read",
  summary: "src/a.ts",
  decision: "allowed",
  status: "ok",
  ms: 3,
  ...overrides,
});

const json = (result: Record<string, unknown>) => JSON.stringify(result, null, 2);

describe("formatCodeModeOutput", () => {
  it("lists what each inner call was decided and how it ended", () => {
    const text = formatCodeModeOutput(
      json({
        ok: true,
        value: { files: 2 },
        calls: [
          call(1),
          call(2, {
            tool: "bash",
            access: "shell",
            summary: "git status",
            decision: "approved",
            ms: 400,
          }),
          call(3, {
            tool: "write",
            access: "write",
            summary: "../outside.txt",
            decision: "denied",
            status: "skipped",
            message: "outside the workspace",
          }),
        ],
        durationMs: 1200,
      }),
    );
    expect(text).toBe(
      [
        "Succeeded in 1.2s",
        'Result: {"files":2}',
        "Calls (3)",
        "  1.  read   src/a.ts        allowed   ok",
        "  2.  bash   git status      approved  ok  400ms",
        "  3.  write  ../outside.txt  denied    skipped  outside the workspace",
      ].join("\n"),
    );
  });

  it("shows where a failed script stopped and keeps its logs", () => {
    expect(
      formatCodeModeOutput(
        json({
          ok: false,
          error: {
            kind: "ExecutionFailure",
            message: "x is not defined",
            location: { line: 4, column: 2 },
          },
          logs: ["before"],
          calls: [],
          durationMs: 5,
        }),
      ),
    ).toBe("Failed: x is not defined at line 4\nLogs: before");
  });

  it("names a timeout without echoing the library's message", () => {
    expect(
      formatCodeModeOutput(
        json({
          ok: false,
          error: { kind: "TimeoutExceeded", message: "Script exceeded 900000ms" },
          calls: [call(1, { status: "interrupted" })],
          durationMs: 900_000,
        }),
      )?.split("\n")[0],
    ).toBe("Timed out");
  });

  it("counts calls the result did not list", () => {
    const text = formatCodeModeOutput(
      json({ ok: true, calls: [call(1)], callsOmitted: 37, durationMs: 9 }),
    );
    expect(text).toContain("Calls (38)");
    expect(text).toContain("(+37 more calls not listed)");
  });

  it.each([
    "not json",
    "[1, 2]",
    '{"thread": "t"}',
    '{"ok": true, "calls": [{"n": 1}], "durationMs": 1}',
    '{"ok": true, "calls":',
  ])("returns null for %j", (text) => {
    expect(formatCodeModeOutput(text)).toBeNull();
  });

  it("still reads the result when Claude Code adds image notes after the JSON", () => {
    const result = JSON.stringify({ ok: true, value: 1, calls: [], durationMs: 5 });
    expect(formatCodeModeOutput(`${result}\n[Image source: /tmp/a.png]`)).toBe(
      ["Succeeded in 5ms", "Result: 1"].join("\n"),
    );
  });
});
