import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type CodeModeScriptResult,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import {
  type CodeModeRunInput,
  CodeModeService,
  CodeModeUnavailableError,
} from "../../../codemode/CodeModeService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

const environmentId = EnvironmentId.make("environment-code-mode-test");
const threadId = ThreadId.make("thread-code-mode-test");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
  overrides: Partial<McpInvocationContext.McpInvocationScope> = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-code-mode-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-code-mode-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
  ...overrides,
});

const clientWith = (elicitation: boolean) => {
  const asked: Array<string> = [];
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(McpSchema.McpServerClient, {
        clientId: 1,
        clientCapabilities: elicitation ? { elicitation: {} } : {},
        clientInfo: { name: "mcp-test", version: "1.0.0" },
        protocolVersion: "2025-06-18",
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "mcp-test", version: "1.0.0" },
        },
        getClient: Effect.succeed({
          elicit: (request: { readonly message: string }) =>
            Effect.sync(() => {
              asked.push(request.message);
              return { action: "accept" as const, content: {} };
            }),
        }),
      } as never),
    );
  return { asked, provide };
};

const scriptResult = (value: number): CodeModeScriptResult => ({
  ok: true,
  value,
  calls: [],
  durationMs: 3,
});

/** The result is block 0 of the content: a tool with image blocks has no structuredContent. */
const resultOf = (result: McpSchema.CallToolResult): unknown => {
  const first = result.content[0];
  return first?.type === "text" ? JSON.parse(first.text) : undefined;
};

const layerProjectsMock = Layer.mock(ProjectService.ProjectService)({
  getById: () => Effect.succeedNone,
});

const layerFor = (
  run: (input: CodeModeRunInput) => ReturnType<CodeModeService["Service"]["run"]>,
  threads: Layer.Layer<ThreadManagementService.ThreadManagementService> = McpToolAccessTestkit.liveThreadsLayer,
) =>
  McpHttpServer.layerCodeModeTools.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(threads),
    Layer.provideMerge(Layer.succeed(CodeModeService, CodeModeService.of({ run }))),
    Layer.provide(layerProjectsMock),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-code-mode-test-" })),
    Layer.provide(NodeServices.layer),
  );

const failureOf = (result: McpSchema.CallToolResult) =>
  JSON.parse(
    result.content.flatMap((entry) => (entry.type === "text" ? [entry.text] : [])).join("\n"),
  ) as { readonly code: string; readonly message: string };

const callScript = (
  scope: McpInvocationContext.McpInvocationScope,
  code = "return 1",
  client = clientWith(false),
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name: "execute_script", arguments: { code } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        client.provide,
      );
  });

describe("execute_script", () => {
  it.effect("is listed only for a thread whose session was issued Code Mode", () =>
    Effect.gen(function* () {
      const listed = (scope: McpInvocationContext.McpInvocationScope) =>
        Effect.sync(() => McpInvocationContext.listedWithCodeMode()).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );
      expect(yield* listed(invocation(["code-mode"]))).toBe(true);
      expect(yield* listed(invocation(["preview", "device"]))).toBe(false);
      expect(yield* listed(invocation(["code-mode"], { thread: undefined }))).toBe(false);
    }),
  );

  it.effect(
    "passes the calling thread and the script to the service and returns its result",
    () => {
      const seen: Array<{ threadId: ThreadId; code: string }> = [];
      return Effect.gen(function* () {
        const result = yield* callScript(invocation(["code-mode"]), "return 42");
        expect(result.isError).toBe(false);
        expect(resultOf(result)).toEqual(scriptResult(7));
        expect(seen).toEqual([{ threadId, code: "return 42" }]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerFor((input) =>
            Effect.sync(() => {
              seen.push({ threadId: input.threadId, code: input.code });
              return { result: scriptResult(7), media: [] };
            }),
          ),
        ),
      );
    },
  );

  it.effect("cannot be called by a session that was not issued Code Mode", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(callScript(invocation(["preview"])));
      expect(error).toMatchObject({
        _tag: "InvalidParams",
        message: "Tool 'execute_script' not found",
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(layerFor(() => Effect.die("must not run without the capability"))),
    ),
  );

  it.effect("refuses a read-only client", () =>
    Effect.gen(function* () {
      const readOnly = yield* callScript(
        invocation(["code-mode"], {
          client: { sessionId: "client-1", label: "test", access: "read-only" },
        }),
      );
      expect(readOnly.isError).toBe(true);
      expect(failureOf(readOnly)).toMatchObject({ code: "capability_denied" });
      expect(failureOf(readOnly).message).toContain("read-only access");
    }).pipe(
      Effect.scoped,
      Effect.provide(layerFor(() => Effect.die("must not run for a read-only client"))),
    ),
  );

  it.effect("refuses a thread that has no live run", () =>
    Effect.gen(function* () {
      const result = yield* callScript(invocation(["code-mode"]));
      expect(result.isError).toBe(true);
      expect(failureOf(result)).toMatchObject({
        code: "parent_not_active",
        message: "The calling provider no longer owns an active thread run.",
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerFor(
          () => Effect.die("must not run for a thread that is not running"),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { activeRunId: null })),
          }),
        ),
      ),
    ),
  );

  it.effect("reports a thread or workspace that is gone as the tool's failure", () =>
    Effect.gen(function* () {
      const result = yield* callScript(invocation(["code-mode"]));
      expect(result.isError).toBe(true);
      expect(failureOf(result)).toMatchObject({
        code: "orchestration_error",
        message: "This thread has no workspace folder.",
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerFor(() =>
          Effect.fail(
            new CodeModeUnavailableError({ reason: "This thread has no workspace folder." }),
          ),
        ),
      ),
    ),
  );

  describe("approvals", () => {
    // The interpreter asks from fibers of its own, so the stand-in service asks with none of this
    // request's context.
    const askWithoutRequestContext = (input: CodeModeRunInput) =>
      input.approver
        .ask({ state: "code-mode:run:1", message: "Script step 1: run command ls" })
        .pipe(
          Effect.updateContext((_: Context.Context<never>) => Context.empty()),
          Effect.map((answer) => ({
            result: {
              ok: true,
              value: answer,
              calls: [],
              durationMs: 0,
            } satisfies CodeModeScriptResult,
            media: [],
          })),
        );

    it.effect("asks the person over the request's own MCP session", () => {
      const client = clientWith(true);
      return Effect.gen(function* () {
        const result = yield* callScript(invocation(["code-mode"]), "return 1", client);
        expect(resultOf(result)).toMatchObject({ ok: true, value: "accepted" });
        expect(client.asked).toEqual(["Script step 1: run command ls"]);
      }).pipe(Effect.scoped, Effect.provide(layerFor(askWithoutRequestContext)));
    });

    it.effect("answers unavailable when the client cannot be asked", () => {
      const client = clientWith(false);
      return Effect.gen(function* () {
        const result = yield* callScript(invocation(["code-mode"]), "return 1", client);
        expect(resultOf(result)).toMatchObject({ ok: true, value: "unavailable" });
        expect(client.asked).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layerFor(askWithoutRequestContext)));
    });
  });
});
