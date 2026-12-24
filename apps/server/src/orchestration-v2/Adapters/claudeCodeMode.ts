import { CODE_MODE_MCP_TOOL } from "@t3tools/contracts/codeMode";

import { renderCodeModeInstructions } from "../../codemode/modelText.ts";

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
