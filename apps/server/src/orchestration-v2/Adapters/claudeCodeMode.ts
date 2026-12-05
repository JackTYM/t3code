import { CODE_MODE_MCP_TOOL } from "@t3tools/contracts";

/** `execute_script` as Claude names it: kept off where Code Mode must not run. */
export const CLAUDE_CODE_MODE_TOOL = `mcp__t3-code__${CODE_MODE_MCP_TOOL}`;

/**
 * The built-ins that read, write or run commands. They execute inside the Claude binary, so the
 * permission bridge behind `execute_script` cannot stand in for them; they have to be off. WebFetch
 * and WebSearch stay, because a script has no network of its own.
 */
export const CLAUDE_CODE_MODE_DISALLOWED_TOOLS: ReadonlyArray<string> = [
  "Bash",
  "PowerShell",
  "Monitor",
  "Read",
  "Write",
  "Edit",
  "NotebookEdit",
  "Glob",
  "Grep",
];

export const CLAUDE_CODE_MODE_INSTRUCTIONS = `
### Code Mode

The Read, Write, Edit, Glob, Grep and Bash tools are turned off in this thread. Do all file and shell work with \`mcp__t3-code__${CODE_MODE_MCP_TOOL}\`, which runs a short script. Inside it, \`tools.read\`, \`tools.glob\`, \`tools.grep\`, \`tools.bash\`, \`tools.write\` and \`tools.edit\` are async functions; \`await\` them and \`return\` only the data you need.

Prefer \`tools.read\`, \`tools.glob\` and \`tools.grep\`, which never ask the user, over \`tools.bash\`. Batch independent calls with \`Promise.all\`. Writes and commands may ask the user per call. A declined or denied call throws, and it stays declined: do not retry it, continue without it or ask the user.
`;
