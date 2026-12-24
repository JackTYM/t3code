import { CodeModeScriptResult } from "@t3tools/contracts/codeMode";
import * as Schema from "effect/Schema";
import type * as McpSchema from "effect/ai/McpSchema";

import { IMAGE_MIME_TYPES } from "../../../codemode/media.ts";

/** What the handler returns: image bytes live beside the contract result, never inside it. */
export const CodeModeToolOutput = Schema.Struct({
  result: CodeModeScriptResult,
  attachments: Schema.Array(
    Schema.Struct({ mimeType: Schema.Literals(IMAGE_MIME_TYPES), data: Schema.Uint8Array }),
  ),
});
export type CodeModeToolOutput = typeof CodeModeToolOutput.Type;

/**
 * Block 0 is exactly the JSON the timeline and the model read without images; the pictures follow
 * in attachmentIndex order. Passed as `registerToolkit`'s `content` mapper.
 */
export const codeModeToolContent = (
  output: CodeModeToolOutput,
): McpSchema.CallToolResult["content"] => [
  { type: "text", text: JSON.stringify(output.result) },
  ...output.attachments.map(({ mimeType, data }) => ({ type: "image" as const, data, mimeType })),
];
