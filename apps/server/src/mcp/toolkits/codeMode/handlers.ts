import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as McpSchema from "effect/ai/McpSchema";

import { runTokenOfRequestState } from "../../../codemode/approvalState.ts";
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
      // A client that was asked calls again with the run's token in the state it echoes back.
      const requestState = Option.getOrUndefined(
        yield* Effect.serviceOption(McpSchema.McpRequestContext),
      )?.requestState;
      const token = runTokenOfRequestState(requestState);
      return yield* codeMode
        .run({
          threadId: scope.thread.threadId,
          sessionId: scope.thread.providerSessionId,
          code: input.code,
          ...(token === undefined ? {} : { continuation: { token } }),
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
