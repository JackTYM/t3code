import { CODE_MODE_MCP_TOOL } from "@t3tools/contracts/codeMode";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { CodeModeService } from "../../../codemode/CodeModeService.ts";
import { HOST_TOOL_CATALOG } from "../../../codemode/hostTools.ts";
import { renderExecuteScriptDescription } from "../../../codemode/modelText.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { CodeModeToolOutput } from "./output.ts";

// Every sentence is context the model pays for on each Code Mode turn; modelText keeps it short.
const EXECUTE_SCRIPT_DESCRIPTION = renderExecuteScriptDescription({ catalog: HOST_TOOL_CATALOG });

// Claude Code defers MCP tools behind ToolSearch, and with its own file and shell tools off the
// model needs this one from the first request.
const ExecuteScriptTool = Tool.make(CODE_MODE_MCP_TOOL, {
  description: EXECUTE_SCRIPT_DESCRIPTION,
  parameters: Schema.Struct({
    code: Schema.optional(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100_000)).annotate({
        description:
          "Script source in the supported JavaScript subset. `return` the data you need. Required unless `resume` is set.",
      }),
    ),
    resume: Schema.optional(
      Schema.String.annotate({
        description: "Id of a script still running from an earlier call: waits for its result.",
      }),
    ),
    stop: Schema.optional(
      Schema.Boolean.annotate({ description: "With `resume`: ends that script instead." }),
    ),
  }),
  success: CodeModeToolOutput,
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
