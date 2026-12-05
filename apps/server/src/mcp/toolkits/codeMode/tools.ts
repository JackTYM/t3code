import {
  CODE_MODE_MCP_TOOL,
  CodeModeScriptResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { CodeModeService } from "../../../codemode/CodeModeService.ts";
import { HOST_TOOL_CATALOG } from "../../../codemode/hostTools.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// Every sentence is context the model pays for on each Code Mode turn, so the language limits
// stay to what the interpreter's own documentation guarantees.
const EXECUTE_SCRIPT_DESCRIPTION = [
  "Runs a JavaScript program in a sandbox. It is the only way to read, search, edit or run commands in this workspace. The program has no network, timers, imports, process or filesystem of its own; everything real is an async function on `tools`. It is plain JavaScript (no TypeScript syntax), top-level `await` works, and the program ends at a `return` or at its final expression. Return only the data you need, and keep it small.",
  "Calls start when made, so batch independent ones with `Promise.all`. A failed call throws: wrap it in `try/catch` to carry on. `tools.read`, `tools.glob` and `tools.grep` run silently inside the workspace. `tools.write`, `tools.edit` and `tools.bash` may ask the user first, once per call, and a declined call throws and stays declined. The result lists every call made and what happened to it.",
  HOST_TOOL_CATALOG.map(({ description, signature }) => `// ${description}\n${signature}`).join(
    "\n",
  ),
].join("\n\n");

// Claude Code defers MCP tools behind ToolSearch, and with its own file and shell tools off the
// model needs this one from the first request.
const ExecuteScriptTool = Tool.make(CODE_MODE_MCP_TOOL, {
  description: EXECUTE_SCRIPT_DESCRIPTION,
  parameters: Schema.Struct({
    code: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100_000)).annotate({
      description: "Script source in the supported JavaScript subset. `return` the data you need.",
    }),
  }),
  success: CodeModeScriptResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    CodeModeService,
  ],
})
  .annotate(Tool.Title, "Run a script")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true })
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.listedWithCodeMode);

export const CodeModeToolkit = Toolkit.make(ExecuteScriptTool);
