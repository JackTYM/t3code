import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vite-plus/test";

import {
  CLAUDE_CODE_MODE_DISALLOWED_TOOLS,
  CLAUDE_CODE_MODE_INSTRUCTIONS,
} from "./claudeCodeMode.ts";

describe("Claude Code Mode", () => {
  it("only turns off tools the SDK knows, so a rename cannot leave a built-in on", () => {
    const known: ReadonlyArray<string> = ClaudeSdk.BUILTIN_TOOL_NAMES;
    for (const name of CLAUDE_CODE_MODE_DISALLOWED_TOOLS) {
      expect(known, name).toContain(name);
    }
  });

  it("keeps the tools a script cannot replace", () => {
    expect(CLAUDE_CODE_MODE_DISALLOWED_TOOLS).not.toContain("WebFetch");
    expect(CLAUDE_CODE_MODE_DISALLOWED_TOOLS).not.toContain("WebSearch");
  });

  it("names the one tool the model should call and the namespace it sees", () => {
    expect(CLAUDE_CODE_MODE_INSTRUCTIONS).toContain("mcp__t3-code__execute_script");
    for (const name of ["read", "glob", "grep", "bash", "write", "edit"]) {
      expect(CLAUDE_CODE_MODE_INSTRUCTIONS).toContain(`tools.${name}`);
    }
  });
});
