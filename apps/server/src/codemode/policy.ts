import type { CodeModeToolName } from "@t3tools/contracts/codeMode";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";

import { CODE_MODE_LIMITS as LIMITS } from "./limits.ts";
import { analyzeShellCommand } from "./readOnlyShell.ts";

export type ToolAccess = "read" | "write" | "shell";

export const accessOf = (tool: CodeModeToolName): ToolAccess => {
  switch (tool) {
    case "read":
    case "glob":
    case "grep":
    case "view":
      return "read";
    case "write":
    case "edit":
      return "write";
    case "bash":
      return "shell";
  }
};

export interface PolicyContext {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** The sandbox cannot write at all. */
  readonly readOnlySandbox: boolean;
}

export type PolicyDecision =
  | { readonly kind: "allow" }
  /** A picture, or a command proven read-only by its shape; allowed once its paths are checked on disk. */
  | {
      readonly kind: "allow-if-inside";
      readonly paths: ReadonlyArray<string>;
      /** See `analyzeShellCommand`: the repository the command reads must itself be inside the workspace. */
      readonly repoWide: boolean;
      readonly cwd?: string;
      readonly question: string;
    }
  | { readonly kind: "ask"; readonly question: string }
  | { readonly kind: "deny"; readonly reason: string };

export type SettledDecision = Exclude<PolicyDecision, { readonly kind: "allow-if-inside" }>;

/** A failed path check asks instead of denying: the shape was fine, only the arguments were doubtful. */
export const settleInside = (
  decision: Extract<PolicyDecision, { readonly kind: "allow-if-inside" }>,
  inside: boolean,
): SettledDecision => (inside ? { kind: "allow" } : { kind: "ask", question: decision.question });

const SUMMARY_MAX_CHARS = 120;
const CONTENT_PREVIEW_CHARS = 600;

const record = (input: unknown): Readonly<Record<string, unknown>> =>
  typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const isLineBreakingCharacter = (character: string): boolean => {
  const code = character.codePointAt(0) ?? 0;
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
};

// Bidi controls reorder what the person reads and zero-width characters hide text, so a path or a
// command can look like something it is not.
const isInvisibleFormatCharacter = (character: string): boolean => {
  const code = character.codePointAt(0) ?? 0;
  return (
    code === 0xad ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2064) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
};

const escapeCharacter = (character: string): string =>
  `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`;

/** Shows every character the person could otherwise not see; newlines and tabs stay when `keepLayout`. */
export const revealed = (value: string, keepLayout: boolean): string =>
  [...value.replace(/\r\n/g, "\n")]
    .map((character) => {
      if (keepLayout && (character === "\n" || character === "\t")) return character;
      if (isInvisibleFormatCharacter(character)) return escapeCharacter(character);
      if (isLineBreakingCharacter(character)) return keepLayout ? escapeCharacter(character) : " ";
      return character;
    })
    .join("");

export const oneLine = (value: string): string => {
  // Control characters (newlines, tabs, escapes) would break the single-line card and log row.
  const flat = revealed(value, false).replace(/ {2,}/g, " ").trim();
  // Counted by code point so a surrogate pair is never cut in half.
  const points = [...flat];
  return points.length <= SUMMARY_MAX_CHARS
    ? flat
    : `${points.slice(0, SUMMARY_MAX_CHARS - 1).join("")}…`;
};

/** The library's own tool lookup, as `tool.before` names it; namespaced tools never use this name. */
export const isSearchCall = (name: string): boolean => name === "search";

export const summarizeSearch = (input: unknown): string => {
  const fields = record(input);
  const query = text(fields.query).trim() || "(browse)";
  const namespace = text(fields.namespace).trim();
  return oneLine(namespace === "" ? query : `${query} in ${namespace}`);
};

export const summarizeCall = (tool: CodeModeToolName, input: unknown): string => {
  const fields = record(input);
  switch (tool) {
    case "read":
    case "write":
    case "edit":
    case "view":
      return oneLine(text(fields.path));
    case "glob": {
      const scope = text(fields.path);
      return oneLine(scope === "" ? text(fields.pattern) : `${text(fields.pattern)} in ${scope}`);
    }
    case "grep": {
      const scope = text(fields.path);
      return oneLine(scope === "" ? text(fields.pattern) : `${text(fields.pattern)} in ${scope}`);
    }
    case "bash":
      return oneLine(text(fields.command));
  }
};

/** What the person sees when asked: the whole command, and for a file the start of what goes in. */
const approvalQuestion = (tool: CodeModeToolName, input: unknown): string => {
  const fields = record(input);
  const preview = (label: string, value: string) => {
    const points = [...value];
    const shown = revealed(points.slice(0, CONTENT_PREVIEW_CHARS).join(""), true);
    const hidden = points.length - CONTENT_PREVIEW_CHARS;
    return `${label} (${points.length} characters):\n${shown}${hidden > 0 ? `\n[${hidden} more characters not shown]` : ""}`;
  };
  switch (tool) {
    case "bash":
      return revealed(text(fields.command), true);
    case "write": {
      const path = revealed(text(fields.path), false).trim();
      return typeof fields.contents === "string"
        ? `${path}\n${preview("Contents", fields.contents)}`
        : path;
    }
    case "edit": {
      const path = revealed(text(fields.path), false).trim();
      if (typeof fields.oldString !== "string" || typeof fields.newString !== "string") return path;
      return `${path}${fields.replaceAll === true ? " (every occurrence)" : ""}\n${preview("Replace", fields.oldString)}\n${preview("With", fields.newString)}`;
    }
    case "read":
    case "glob":
    case "grep":
      return summarizeCall(tool, input);
    case "view":
      return `${revealed(text(fields.path), false).trim()} (outside the workspace)`;
  }
};

const PROTECTED_DIRECTORIES = [".claude", ".codex", ".cursor", ".husky", ".vscode", ".idea"];
const PROTECTED_FILES = new Set([
  ".mcp.json",
  "package.json",
  ".npmrc",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".profile",
  ".zshrc",
  ".zshenv",
  ".zprofile",
  ".zlogin",
]);

/**
 * Files that run commands later: agent settings and hooks, git hooks, editor tasks, CI workflows,
 * package scripts, shell startup files. A silent write to one is a shell command nobody approved.
 * Compared lexically and case-insensitively, since macOS and Windows folders are.
 */
const isProtectedPath = (requested: string): boolean => {
  const segments: Array<string> = [];
  for (const segment of requested.replaceAll("\\", "/").toLowerCase().split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  const name = segments.at(-1);
  if (name === undefined) return false;
  return (
    PROTECTED_FILES.has(name) ||
    segments.some(
      (segment, index) =>
        PROTECTED_DIRECTORIES.includes(segment) ||
        (segment === ".github" && segments[index + 1] === "workflows"),
    )
  );
};

export const decide = (
  context: PolicyContext,
  call: { readonly tool: CodeModeToolName; readonly input: unknown },
): PolicyDecision => {
  const access = accessOf(call.tool);
  // The other reads are walled in. A picture may be anywhere (screenshots land in temp folders), and
  // the tool can only return image bytes, so one outside the workspace asks like a command would.
  if (call.tool === "view" && context.runtimeMode !== "full-access") {
    return {
      kind: "allow-if-inside",
      paths: [text(record(call.input).path)],
      repoWide: false,
      question: approvalQuestion("view", call.input),
    };
  }
  // Containment is a wall in every mode, so reading never asks.
  if (access === "read") return { kind: "allow" };

  if (context.readOnlySandbox) {
    return {
      kind: "deny",
      reason: `This session is read-only: tools.${call.tool} is not available.`,
    };
  }
  if (context.interactionMode === "plan") {
    return {
      kind: "deny",
      reason: `Plan mode: tools.${call.tool} cannot write or run commands. Read with tools.read/glob/grep and put the change in your plan.`,
    };
  }
  if (context.runtimeMode === "full-access") return { kind: "allow" };
  // `auto` mirrors Claude's acceptEdits: edits pass, and shell asks unless it is provably read-only, because
  // the classifier is out of reach. A protected file still asks, because writing it is how a later command gets planted.
  if (
    access === "write" &&
    context.runtimeMode !== "approval-required" &&
    !isProtectedPath(text(record(call.input).path))
  ) {
    return { kind: "allow" };
  }
  if (call.tool === "bash") {
    const command = text(record(call.input).command);
    if (command.length > LIMITS.bashReviewableMaxChars) {
      return {
        kind: "deny",
        reason: `The command is longer than ${LIMITS.bashReviewableMaxChars} characters, too long for the user to review. Split it, or put it in a script file with tools.write and run that.`,
      };
    }
    const question = approvalQuestion("bash", call.input);
    const verdict = analyzeShellCommand(command);
    if (verdict.readOnly) {
      const cwd = text(record(call.input).cwd);
      return {
        kind: "allow-if-inside",
        paths: verdict.paths,
        repoWide: verdict.repoWide,
        ...(cwd === "" ? {} : { cwd }),
        question,
      };
    }
    return { kind: "ask", question };
  }
  return { kind: "ask", question: approvalQuestion(call.tool, call.input) };
};
