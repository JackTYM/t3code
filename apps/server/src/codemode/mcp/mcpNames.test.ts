import { toolExpression } from "@opencode/codemode";
import { describe, expect, it } from "@effect/vitest";

import { keyServers, keyTools } from "./mcpNames.ts";

const named = (...names: Array<string>) => names.map((name) => ({ name }));
const keys = (...names: Array<string>) => keyServers(named(...names)).map((entry) => entry.key);

describe("keyServers", () => {
  it("uses the names Claude shows after mcp__", () => {
    expect(keys("claude.ai Gmail", "plugin:neon-plugin:neon")).toEqual([
      "claude_ai_Gmail",
      "plugin_neon-plugin_neon",
    ]);
  });

  it("gives the second of two servers that sanitize alike a _mcp suffix, in name order", () => {
    expect(keyServers(named("a_b", "a.b")).map(({ key, server }) => [key, server.name])).toEqual([
      ["a_b", "a.b"],
      ["a_b_mcp", "a_b"],
    ]);
    expect(keys("a_b", "a.b", "a b")).toEqual(["a_b", "a_b_mcp", "a_b_mcp2"]);
  });

  it("never lets a server shadow a host tool, search, or mcp_servers", () => {
    expect(keys("read", "search", "mcp_servers", "bash")).toEqual([
      "bash_mcp",
      "mcp_servers_mcp",
      "read_mcp",
      "search_mcp",
    ]);
  });

  it("drops a name with nothing left to name it by", () => {
    expect(keys("", "ok")).toEqual(["ok"]);
  });

  it("maps the same set the same way whatever order it arrives in", () => {
    const forward = keyServers(named("x.y", "x_y", "z")).map((entry) => [
      entry.key,
      entry.server.name,
    ]);
    const backward = keyServers(named("z", "x_y", "x.y")).map((entry) => [
      entry.key,
      entry.server.name,
    ]);
    expect(backward).toEqual(forward);
  });

  it("never produces a key a dot could split into a nested namespace", () => {
    for (const key of keys("a.b", "a.b.c", "../x", "é.é", "a\nb", "__proto__")) {
      expect(key).toMatch(/^[A-Za-z0-9_-]+$/);
    }
  });
});

describe("keyTools", () => {
  it("leaves a dashed name as it is", () => {
    expect(keyTools(named("resolve-library-id")).keyed.map((entry) => entry.key)).toEqual([
      "resolve-library-id",
    ]);
  });

  it("drops both tools of a shared key and counts them", () => {
    const result = keyTools(named("refresh.weather", "refresh_weather", "other"));
    expect(result.keyed.map((entry) => entry.key)).toEqual(["other"]);
    expect(result.ambiguous).toBe(2);
  });

  it("renders a dashed key with brackets", () => {
    expect(toolExpression("context7.resolve-library-id")).toBe(
      'tools.context7["resolve-library-id"]',
    );
  });
});
