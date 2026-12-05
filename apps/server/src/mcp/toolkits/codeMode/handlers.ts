import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { CodeModeService } from "../../../codemode/CodeModeService.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { CodeModeToolkit } from "./tools.ts";

const capabilityOff = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Code Mode is off for this thread. It turns on in Settings -> Labs and applies when the agent session next starts.",
});

const handlers = {
  execute_script: McpToolAccess.actsAsCaller(
    Effect.fn("CodeModeHandlers.executeScript")(function* (input: { readonly code: string }) {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("code-mode").pipe(
        Effect.mapError(() => capabilityOff),
      );
      const codeMode = yield* CodeModeService;
      // The interpreter runs its approval hooks in fibers of its own, so the request's context
      // (the MCP session an approval is asked over) is handed to the approver explicitly.
      const request = yield* Effect.context<never>();
      return yield* codeMode
        .run({
          threadId: scope.thread.threadId,
          code: input.code,
          approver: {
            ask: ({ state, message }) =>
              McpClientInput.askApproval({ key: state, state, message }).pipe(
                Effect.provideContext(request),
              ),
          },
        })
        .pipe(
          Effect.map(({ result, media }) => ({
            result,
            attachments: media.map(({ mimeType, data }) => ({ mimeType, data })),
          })),
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.reason }),
          ),
        );
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof CodeModeToolkit.tools>;

export const layer = McpToolAccess.toLayer(CodeModeToolkit, handlers);
