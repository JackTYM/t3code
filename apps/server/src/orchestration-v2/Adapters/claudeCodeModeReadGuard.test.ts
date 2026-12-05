// @effect-diagnostics nodeBuiltinImport:off - fixtures for a guard that itself uses node:fs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { HookInput } from "@anthropic-ai/claude-agent-sdk";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { makeCodeModeReadGuard } from "./claudeCodeModeReadGuard.ts";

let sandbox: string;
let workspace: string;
let outside: string;

beforeAll(() => {
  sandbox = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-read-guard-")),
  );
  workspace = NodePath.join(sandbox, "ws");
  outside = NodePath.join(sandbox, "outside");
  NodeFS.mkdirSync(workspace);
  NodeFS.mkdirSync(outside);
  NodeFS.writeFileSync(NodePath.join(workspace, "doc.pdf"), "%PDF-1.7");
  NodeFS.writeFileSync(NodePath.join(outside, "secret.pdf"), "%PDF-1.7");
});

afterAll(() => {
  NodeFS.rmSync(sandbox, { recursive: true, force: true });
});

const run = (
  toolInput: unknown,
  overrides: { readonly tool?: string; readonly event?: string } = {},
) => {
  const guard = makeCodeModeReadGuard({ roots: [workspace] });
  const input = {
    session_id: "session",
    transcript_path: "",
    cwd: workspace,
    hook_event_name: overrides.event ?? "PreToolUse",
    tool_name: overrides.tool ?? "Read",
    tool_input: toolInput,
    tool_use_id: "tool-use",
  } as HookInput;
  return guard(input, "tool-use", { signal: new AbortController().signal });
};

const denial = (output: Awaited<ReturnType<typeof run>>) =>
  "hookSpecificOutput" in output && output.hookSpecificOutput?.hookEventName === "PreToolUse"
    ? output.hookSpecificOutput
    : undefined;

describe("Code Mode Read guard", () => {
  it("lets a PDF inside the workspace through, whatever its case, or one that does not exist yet", async () => {
    expect(await run({ file_path: NodePath.join(workspace, "doc.pdf") })).toEqual({});
    expect(await run({ file_path: "doc.pdf" })).toEqual({});
    expect(await run({ file_path: NodePath.join(workspace, "DOC.PDF") })).toEqual({});
    expect(await run({ file_path: NodePath.join(workspace, "new/missing.pdf") })).toEqual({});
  });

  it("points an image at tools.view and any other file at tools.read", async () => {
    for (const name of ["a.png", "a.JPG", "a.jpeg", "a.gif", "a.webp"]) {
      const output = denial(await run({ file_path: NodePath.join(workspace, name) }));
      expect(output?.permissionDecision).toBe("deny");
      expect(output?.permissionDecisionReason).toBe(
        "Use tools.view(path) inside execute_script to look at an image.",
      );
    }
    for (const name of ["a.ts", "Makefile", "notes.pdf.txt"]) {
      const output = denial(await run({ file_path: NodePath.join(workspace, name) }));
      expect(output?.permissionDecision).toBe("deny");
      expect(output?.permissionDecisionReason).toBe(
        "Read is off in this thread except for PDFs. Use tools.read(path) inside execute_script.",
      );
    }
  });

  it("denies a PDF outside the workspace, by absolute path or by walking out", async () => {
    for (const file_path of [NodePath.join(outside, "secret.pdf"), "../outside/secret.pdf"]) {
      const output = denial(await run({ file_path }));
      expect(output?.permissionDecision).toBe("deny");
      expect(output?.permissionDecisionReason).toContain("is outside the workspace");
    }
  });

  it("denies a path Read would expand to somewhere else, and keeps a name that starts with dots", async () => {
    for (const file_path of ["~/x.pdf", "~", "~root/x.pdf", "$HOME/x.pdf", "%USERPROFILE%/x.pdf"]) {
      const output = denial(await run({ file_path }));
      expect(output?.permissionDecision, file_path).toBe("deny");
      expect(output?.permissionDecisionReason).toContain("is outside the workspace");
    }
    expect(await run({ file_path: "..foo.pdf" })).toEqual({});
  });

  it.skipIf(!symlinksSupported)(
    "denies a PDF that a link inside the workspace leads out with",
    async () => {
      NodeFS.symlinkSync(
        NodePath.join(outside, "secret.pdf"),
        NodePath.join(workspace, "escape.pdf"),
      );
      NodeFS.symlinkSync(outside, NodePath.join(workspace, "linked"));
      for (const file_path of ["escape.pdf", "linked/secret.pdf", "linked/not-yet.pdf"]) {
        const output = denial(await run({ file_path }));
        expect(output?.permissionDecision).toBe("deny");
        expect(output?.permissionDecisionReason).toContain("is outside the workspace");
      }
    },
  );

  it("denies a call without a usable file_path", async () => {
    for (const toolInput of [{}, { file_path: 3 }, { file_path: "  " }, null, "doc.pdf"]) {
      const output = denial(await run(toolInput));
      expect(output?.permissionDecision).toBe("deny");
      expect(output?.permissionDecisionReason).toBe("Read needs a file_path.");
    }
  });

  it("has no opinion on other tools or other hook events", async () => {
    expect(await run({ file_path: "a.ts" }, { tool: "Bash" })).toEqual({});
    expect(await run({ file_path: "a.ts" }, { event: "PostToolUse" })).toEqual({});
  });
});
