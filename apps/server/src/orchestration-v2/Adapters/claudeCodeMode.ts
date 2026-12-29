import { CODE_MODE_MCP_TOOL, CodeModeImage } from "@t3tools/contracts/codeMode";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { renderCodeModeInstructions } from "../../codemode/modelText.ts";
import { field, text } from "../unknownField.ts";

/** `execute_script` as Claude names it: kept off where Code Mode must not run. */
export const CLAUDE_CODE_MODE_TOOL = `mcp__t3-code__${CODE_MODE_MCP_TOOL}`;

/**
 * The built-ins that run inside the Claude binary, where the permission bridge cannot reach them.
 * WebFetch and WebSearch stay (a script has no network). Read stays for PDFs, whose document
 * blocks a script cannot produce; `claudeCodeModeReadGuard.ts` refuses everything else.
 */
export const CLAUDE_CODE_MODE_DISALLOWED_TOOLS: ReadonlyArray<string> = [
  "Bash",
  "PowerShell",
  "Monitor",
  "Write",
  "Edit",
  "NotebookEdit",
  "Glob",
  "Grep",
];

export const CLAUDE_CODE_MODE_INSTRUCTIONS = renderCodeModeInstructions({
  toolName: CLAUDE_CODE_MODE_TOOL,
});

const decodeViewedImages = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ images: Schema.Array(CodeModeImage) })),
);

/** The pictures a finished script looked at with tools.view, from the JSON that leads its result. */
export function codeModeViewedImages(output: unknown): ReadonlyArray<CodeModeImage> {
  const content = Array.isArray(output) ? output : field(output, "content");
  const json = Array.isArray(content) ? text(field(content[0], "text")) : undefined;
  return Option.match(decodeViewedImages(json), {
    onNone: () => [],
    onSome: ({ images }) => images,
  });
}
