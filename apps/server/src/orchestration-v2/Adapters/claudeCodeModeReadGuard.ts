// @effect-diagnostics nodeBuiltinImport:off - hooks are plain async callbacks outside any Effect.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

const deny = (permissionDecisionReason: string) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse" as const,
    permissionDecision: "deny" as const,
    permissionDecisionReason,
  },
});

const isWithin = (candidate: string, root: string) => {
  const relative = NodePath.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
};

// Read expands these itself, so the lexical placement below would not be where it opens.
const EXPANDED_BY_READ = /^~|\$|%[^%]+%/;

/** Links resolved on the deepest ancestor that exists, so a missing file can still be placed. */
const realPathOfPlannedFile = async (absolutePath: string): Promise<string> => {
  let candidate = absolutePath;
  for (;;) {
    try {
      const real = await NodeFSP.realpath(candidate);
      return NodePath.join(real, NodePath.relative(candidate, absolutePath));
    } catch {
      const parent = NodePath.dirname(candidate);
      if (parent === candidate) return absolutePath;
      candidate = parent;
    }
  }
};

const realPathOfRoot = (root: string) => NodeFSP.realpath(root).catch(() => root);

/**
 * PreToolUse guard for the one built-in Code Mode leaves on. Hooks run in every permission mode,
 * `bypassPermissions` included where `canUseTool` does not, so this is also Read's containment
 * wall: only a .pdf, and only inside `roots`. An allow returns `{}` so the normal permission flow
 * still applies and nothing is force-approved.
 */
export const makeCodeModeReadGuard =
  (options: { readonly roots: ReadonlyArray<string> }): HookCallback =>
  async (input) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Read") return {};
    const toolInput: unknown = input.tool_input;
    const filePath =
      typeof toolInput === "object" && toolInput !== null && "file_path" in toolInput
        ? toolInput.file_path
        : undefined;
    if (typeof filePath !== "string" || filePath.trim() === "") {
      return deny("Read needs a file_path.");
    }

    if (EXPANDED_BY_READ.test(filePath)) {
      return deny(
        `${filePath} is outside the workspace. Spell it as a plain relative or absolute path.`,
      );
    }

    const extension = NodePath.extname(filePath).toLowerCase();
    if (extension !== ".pdf") {
      return deny(
        IMAGE_EXTENSIONS.has(extension)
          ? "Use tools.view(path) inside execute_script to look at an image."
          : "Read is off in this thread except for PDFs. Use tools.read(path) inside execute_script.",
      );
    }

    const absolutePath = NodePath.resolve(input.cwd, filePath);
    const target = await realPathOfPlannedFile(absolutePath);
    const realRoots = await Promise.all(options.roots.map(realPathOfRoot));
    return realRoots.some((root) => isWithin(target, root))
      ? {}
      : deny(`${filePath} is outside the workspace.`);
  };
