import { describe, expect, it } from "vite-plus/test";

import { claudeMcpCallErrorDetail } from "./claudeMcpCallError.ts";
import { ClaudeAgentSdkQueryRunnerError } from "./ClaudeAdapterV2.ts";

const FALLBACK = "Claude MCP tool call failed.";
const failed = (cause: unknown) =>
  claudeMcpCallErrorDetail(new ClaudeAgentSdkQueryRunnerError({ method: "callMcpTool", cause }));

describe("claudeMcpCallErrorDetail", () => {
  it("passes on a JSON-RPC error as the server's own sentence", () => {
    expect(failed(new Error("MCP error -32602: Invalid arguments for tool get_issue"))).toBe(
      "The MCP server answered: Invalid arguments for tool get_issue",
    );
  });

  it("keeps a multi-line server message, which says which argument to fix", () => {
    expect(
      failed(
        new Error(
          "MCP error -32602: Input validation error:\n  - owner: Required\n  - repo: Required",
        ),
      ),
    ).toBe(
      "The MCP server answered: Input validation error:\n  - owner: Required\n  - repo: Required",
    );
  });

  it("drops a header line the CLI echoed after the server's sentence", () => {
    expect(
      failed(new Error("Request failed. MCP error -32000: Not found\nAuthorization: secret")),
    ).toBe("The MCP server answered: Not found");
  });

  it("labels a tool error, whose text carries no prefix, as the call's failure", () => {
    expect(failed(new Error("Error: No booted simulator found"))).toBe(
      "The MCP call failed: Error: No booted simulator found",
    );
  });

  it("labels a CLI sentence the same way, since it cannot be told from a tool error", () => {
    expect(failed(new Error("MCP server not connected: ios-simulator"))).toBe(
      "The MCP call failed: MCP server not connected: ios-simulator",
    );
    expect(failed(new Error("Unknown error"))).toBe("The MCP call failed: Unknown error");
  });

  it("removes header lines and bearer tokens wherever they appear", () => {
    expect(
      failed(new Error("ok line\nAuthorization: Bearer abc.def.ghi-secret\nCookie: s=1")),
    ).toBe("The MCP call failed: ok line");
    const inline = failed(new Error("failed using Bearer sk-1234567890abcdef"));
    expect(inline).toBe("The MCP call failed: failed using Bearer [redacted]");
    expect(inline).not.toContain("sk-1234567890abcdef");
  });

  it("cuts long text at 1000 characters", () => {
    const detail = failed(new Error("x".repeat(5_000)));
    const text = detail.slice("The MCP call failed: ".length);
    expect([...text]).toHaveLength(1_001);
    expect(text.endsWith("…")).toBe(true);
  });

  it("cuts by code point so a surrogate pair is never split", () => {
    const text = failed(new Error("😀".repeat(1_500))).slice("The MCP call failed: ".length);
    expect([...text].slice(0, 1_000).every((point) => point === "😀")).toBe(true);
    expect(text.endsWith("😀…")).toBe(true);
  });

  it("falls back to a fixed sentence when nothing usable is left", () => {
    expect(failed(new Error("Authorization: secret"))).toBe(FALLBACK);
    expect(failed(new Error(""))).toBe(FALLBACK);
    expect(failed(undefined)).toBe(FALLBACK);
    expect(claudeMcpCallErrorDetail(undefined)).toBe(FALLBACK);
    expect(claudeMcpCallErrorDetail("")).toBe(FALLBACK);
  });

  it("reads a bare error or string the same as one inside the runner error", () => {
    expect(claudeMcpCallErrorDetail(new Error("MCP error -32601: Method not found"))).toBe(
      "The MCP server answered: Method not found",
    );
    expect(failed("Error: boom")).toBe("The MCP call failed: Error: boom");
    expect(claudeMcpCallErrorDetail("Error: boom")).toBe("The MCP call failed: Error: boom");
  });
});
