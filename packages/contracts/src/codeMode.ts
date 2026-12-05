import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt } from "./baseSchemas.ts";

/** The names a script sees as `tools.<name>`. The host builds exactly these, the policy decides on exactly these. */
const CODE_MODE_TOOL_NAMES = ["read", "glob", "grep", "bash", "write", "edit", "view"] as const;
export const CodeModeToolName = Schema.Literals(CODE_MODE_TOOL_NAMES);
export type CodeModeToolName = typeof CodeModeToolName.Type;

/** The MCP tool the model calls. */
export const CODE_MODE_MCP_TOOL = "execute_script";

export const CodeModeCall = Schema.Struct({
  /** 1-based, in the order the interpreter admitted the calls. */
  n: PositiveInt,
  /** `mcp` is a call to one of the user's own MCP servers; `target` says which. */
  tool: Schema.Union([CodeModeToolName, Schema.Literal("mcp")]),
  access: Schema.Literals(["read", "write", "shell", "external"]),
  /** Present for `mcp`: the `server.tool` hook name, never arguments. */
  target: Schema.optionalKey(Schema.String),
  /** One line, at most 120 chars: `src/a.ts`, `git status`, `pattern in path`. Never file contents. */
  summary: Schema.String,
  /** What the policy or the user said before it ran. */
  decision: Schema.Literals(["allowed", "approved", "denied", "declined"]),
  /** What happened after. `skipped` means denied or declined, so it never ran. */
  status: Schema.Literals(["ok", "error", "skipped", "interrupted"]),
  /** Why it was denied, declined or failed. At most 300 chars. */
  message: Schema.optionalKey(Schema.String),
  ms: NonNegativeInt,
});
export type CodeModeCall = typeof CodeModeCall.Type;

/** A picture the script looked at with `tools.view`; the pixels travel as image blocks, never in this JSON. */
export const CodeModeImage = Schema.Struct({
  n: PositiveInt,
  path: Schema.String,
  mimeType: Schema.Literals(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  bytes: NonNegativeInt,
  width: Schema.optionalKey(PositiveInt),
  height: Schema.optionalKey(PositiveInt),
});
export type CodeModeImage = typeof CodeModeImage.Type;

export const CodeModeDiagnostic = Schema.Struct({
  /** The library's diagnostic kind, such as `ExecutionFailure` or `TimeoutExceeded`. */
  kind: Schema.String,
  message: Schema.String,
  location: Schema.optionalKey(Schema.Struct({ line: Schema.Number, column: Schema.Number })),
  suggestions: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type CodeModeDiagnostic = typeof CodeModeDiagnostic.Type;

/** What `execute_script` returns. A failed script is still a successful tool call: `ok: false` carries the diagnostic. */
export const CodeModeScriptResult = Schema.Struct({
  ok: Schema.Boolean,
  /** Present when `ok`. */
  value: Schema.optionalKey(Schema.Json),
  /** Present when not `ok`. */
  error: Schema.optionalKey(CodeModeDiagnostic),
  warnings: Schema.optionalKey(Schema.Array(CodeModeDiagnostic)),
  /** Console output, kept on failure too. */
  logs: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The value or logs were cut at the output cap. */
  truncated: Schema.optionalKey(Schema.Boolean),
  calls: Schema.Array(CodeModeCall),
  callsOmitted: Schema.optionalKey(NonNegativeInt),
  images: Schema.optionalKey(Schema.Array(CodeModeImage)),
  durationMs: NonNegativeInt,
});
export type CodeModeScriptResult = typeof CodeModeScriptResult.Type;
