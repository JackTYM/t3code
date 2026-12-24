import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { CodeModeScriptResult } from "@t3tools/contracts/codeMode";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { type CodeModeRunInput, CodeModeService } from "../../../codemode/CodeModeService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import { CodeModeToolOutput, codeModeToolContent } from "./output.ts";

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-code-mode-media-test"),
  requestNamespace: "provider-session-code-mode-media-test",
  thread: {
    threadId: ThreadId.make("thread-code-mode-media-test"),
    providerSessionId: "provider-session-code-mode-media-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["code-mode"]),
  issuedAt: 1,
};

const client = {
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.succeed({}),
} as never;

const result: CodeModeScriptResult = { ok: true, value: "done", calls: [], durationMs: 3 };
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const webp = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 9, 8, 7]);

const encodeCall = Schema.encodeSync(McpSchema.CallToolResult);

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

const assertPicturesFollowTheJson = (call: McpSchema.CallToolResult) => {
  expect(call.isError).toBe(false);
  expect(call.structuredContent).toBeUndefined();
  expect(call.content.map((block) => block.type)).toEqual(["text", "image", "image"]);
  const [text, first, second] = call.content;
  expect(text?.type === "text" ? JSON.parse(text.text) : undefined).toEqual(result);
  // The wire form is what Claude Code decodes: base64 in `data`, the type beside it.
  const wire = encodeCall(call);
  expect(wire.content[1]).toMatchObject({
    type: "image",
    mimeType: "image/png",
    data: base64(png),
  });
  expect(wire.content[2]).toMatchObject({
    type: "image",
    mimeType: "image/webp",
    data: base64(webp),
  });
  expect(first?.type === "image" ? first.mimeType : undefined).toBe("image/png");
  expect(second?.type === "image" ? second.mimeType : undefined).toBe("image/webp");
};

describe("execute_script with pictures", () => {
  const layerFor = (
    run: (input: CodeModeRunInput) => ReturnType<CodeModeService["Service"]["run"]>,
  ) =>
    McpHttpServer.layerCodeModeTools.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
      Layer.provideMerge(Layer.succeed(CodeModeService, CodeModeService.of({ run }))),
      Layer.provide(
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
      ),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-code-mode-media-" })),
      Layer.provide(NodeServices.layer),
    );

  it.effect("returns the script's JSON, then each viewed image, and no structured content", () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = yield* server
        .callTool({ name: "execute_script", arguments: { code: "return 1" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      assertPicturesFollowTheJson(call);

      // A mapped tool advertises no outputSchema: the image blocks are not described by one.
      const listed = server.tools.find(({ tool }) => tool.name === "execute_script");
      expect(listed?.tool.outputSchema).toBeUndefined();
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerFor(() =>
          Effect.succeed({
            result,
            media: [
              { mimeType: "image/png", data: png, path: "a.png" },
              { mimeType: "image/webp", data: webp, path: "b.webp" },
            ],
          }),
        ),
      ),
    ),
  );

  it.effect("returns one text block when no image was viewed", () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = yield* server
        .callTool({ name: "execute_script", arguments: { code: "return 1" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(call.isError).toBe(false);
      expect(call.content).toEqual([{ type: "text", text: JSON.stringify(result) }]);
    }).pipe(Effect.scoped, Effect.provide(layerFor(() => Effect.succeed({ result, media: [] })))),
  );
});

// The mapper is the library's own extension point; this pins what it does to a tool's result
// independently of how the T3 registration helper forwards its options.
describe("registerToolkit with codeModeToolContent", () => {
  const PictureTool = Tool.make("pictures", {
    description: "Returns a result and two images.",
    parameters: Tool.EmptyParams,
    success: CodeModeToolOutput,
  });
  const toolkit = Toolkit.make(PictureTool);

  const layer = Layer.effectDiscard(
    // oxlint-disable-next-line t3code/no-raw-mcp-registration -- pins the library mapper in isolation, no /mcp involved
    McpServer.registerToolkit(toolkit, { content: { pictures: codeModeToolContent } }),
  ).pipe(
    Layer.provide(
      toolkit.toLayer({
        pictures: () =>
          Effect.succeed({
            result,
            attachments: [
              { mimeType: "image/png" as const, data: png },
              { mimeType: "image/webp" as const, data: webp },
            ],
          }),
      }),
    ),
    Layer.provideMerge(McpServer.McpServer.layer),
  );

  it.effect("sends the decoded bytes as image blocks and drops structured output", () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = yield* server
        .callTool({ name: "pictures", arguments: {} })
        .pipe(Effect.provideService(McpSchema.McpServerClient, client));
      assertPicturesFollowTheJson(call);
      expect(server.tools.find(({ tool }) => tool.name === "pictures")?.tool.outputSchema).toBe(
        undefined,
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
