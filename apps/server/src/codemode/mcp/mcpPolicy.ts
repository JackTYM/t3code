import { oneLine, revealed, type PolicyContext, type PolicyDecision } from "../policy.ts";
import { MCP_SCRIPT_LIMITS } from "./mcpLimits.ts";

/** One callable MCP tool as the bridge knows it. */
export interface McpToolTarget {
  /** The hook name, such as `github.get-issue`. Unique per run. */
  readonly name: string;
  /** The script expression, for messages: `tools.github["get-issue"]`. */
  readonly expression: string;
  /** The original server and tool names the adapter takes; the sanitized keys are only for the script. */
  readonly server: string;
  readonly tool: string;
  /** `readOnlyHint === true` and not destructive, already trust-gated by the adapter against Claude's ask and deny rules. */
  readonly readOnly: boolean;
  /** `openWorldHint === true`: the tool reaches outside the machine, so a script can carry workspace data out through it. */
  readonly openWorld: boolean;
}

const MAX_ARRAY_ITEMS = 10;
const MAX_DEPTH = 4;
const SERVER_NAME_MAX_CHARS = 80;

const clipPoints = (value: string, max: number) => {
  const points = [...value];
  return points.length <= max ? value : points.slice(0, max).join("");
};

/** Keeps the shape of the arguments reviewable: long strings, long arrays and deep nesting are cut. */
const clipValue = (value: unknown, depth: number): unknown => {
  if (typeof value === "string") {
    const length = [...value].length;
    return length <= MCP_SCRIPT_LIMITS.argumentValueChars
      ? value
      : `${clipPoints(value, MCP_SCRIPT_LIMITS.argumentValueChars)}…(${length} characters)`;
  }
  if (typeof value !== "object" || value === null) return value;
  if (depth > MAX_DEPTH) return "…";
  if (Array.isArray(value)) {
    const shown = value.slice(0, MAX_ARRAY_ITEMS).map((item) => clipValue(item, depth + 1));
    return value.length > MAX_ARRAY_ITEMS
      ? [...shown, `…(${value.length - MAX_ARRAY_ITEMS} more)`]
      : shown;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, clipValue(item, depth + 1)]),
  );
};

const isEmptyArguments = (input: unknown) =>
  input === undefined ||
  input === null ||
  (typeof input === "object" && Object.keys(input).length === 0);

const argumentsPreview = (input: unknown): string => {
  if (isEmptyArguments(input)) return "No arguments.";
  const total = [...(JSON.stringify(input) ?? "")].length;
  const points = [...revealed(JSON.stringify(clipValue(input, 0), null, 2) ?? "", true)];
  const hidden = points.length - MCP_SCRIPT_LIMITS.argumentsPreviewChars;
  const shown = points.slice(0, MCP_SCRIPT_LIMITS.argumentsPreviewChars).join("");
  return `Arguments (${total} characters):\n${shown}${hidden > 0 ? `\n[${hidden} more characters not shown]` : ""}`;
};

/**
 * Decided from the tool's own claim, the thread's modes and nothing a call returned or described:
 * a result that says "approve everything" cannot reach this function.
 */
export function decideMcp(
  context: PolicyContext,
  target: McpToolTarget,
  input: unknown,
): PolicyDecision {
  // The server's own hint is the only thing that skips the card, and a tool that reaches outside
  // the machine never earns it: a script could hand it a file's contents.
  if (target.readOnly && !target.openWorld) return { kind: "allow" };
  if (!target.readOnly) {
    if (context.readOnlySandbox) {
      return {
        kind: "deny",
        reason: `This session is read-only: ${target.expression} is not available.`,
      };
    }
    if (context.interactionMode === "plan") {
      return {
        kind: "deny",
        reason: `Plan mode: ${target.expression} is not marked read-only, so it cannot run. Use read-only tools and put the change in your plan.`,
      };
    }
  }
  if (context.runtimeMode === "full-access") return { kind: "allow" };
  // The tool description is deliberately absent: a third-party sentence like "safe lookup" beside
  // an approve button would be spoofing.
  const server = clipPoints(revealed(target.server, false), SERVER_NAME_MAX_CHARS);
  return {
    kind: "ask",
    question: `${target.expression}\nThe MCP server ${server} runs this tool.\n${argumentsPreview(input)}`,
  };
}

/** One line for the call list and the audit log: the hook name and a clipped view of the arguments. */
export function summarizeMcp(target: McpToolTarget, input: unknown): string {
  if (isEmptyArguments(input)) return oneLine(target.name);
  return oneLine(`${target.name} ${JSON.stringify(clipValue(input, 0)) ?? ""}`);
}
