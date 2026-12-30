import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Tool } from "@opencode/codemode";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { CodeModeScriptResult } from "@t3tools/contracts/codeMode";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as ServerConfig from "../../../config.ts";
import { CodeModeMcpBridge, EMPTY_MCP_SURFACE } from "../../../codemode/mcp/McpToolBridge.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as WorkspaceEntries from "../../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../../workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "../../../workspace/WorkspaceFolders.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import {
  type CodeModeRunInput,
  CodeModeService,
  CodeModeUnavailableError,
  make as makeCodeModeService,
} from "../../../codemode/CodeModeService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as CodeModeHandlers from "./handlers.ts";
import { CodeModeToolkit } from "./tools.ts";
import type { HostTools } from "../../../codemode/hostTools.ts";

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

const clientWith = (elicitation: boolean, requestMetadata?: Record<string, unknown>) => {
  const asked: Array<string> = [];
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(McpSchema.McpServerClient, {
        clientId: 1,
        clientCapabilities: elicitation ? { elicitation: {} } : {},
        clientInfo: { name: "mcp-test", version: "1.0.0" },
        protocolVersion: "2025-06-18",
        requestMetadata,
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
  threads: typeof McpToolAccessTestkit.liveThreadsLayer = McpToolAccessTestkit.liveThreadsLayer,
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
      const seen: Array<{ threadId: ThreadId; code: string | undefined }> = [];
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

  it.effect(
    "takes a script or the id of a running one, and names the tool call it came with",
    () => {
      const seen: Array<Pick<CodeModeRunInput, "code" | "resume" | "callId">> = [];
      return Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const call = (args: Record<string, unknown>) =>
          server
            .callTool({ name: "execute_script", arguments: args })
            .pipe(
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                invocation(["code-mode"]),
              ),
              clientWith(false, { "claudecode/toolUseId": "toolu-1" }).provide,
            );
        yield* call({ code: "return 1" });
        yield* call({ resume: "run-1" });
        yield* call({ resume: "run-1", stop: true });
        expect(seen).toEqual([
          { code: "return 1", resume: undefined, callId: "toolu-1" },
          { code: undefined, resume: { token: "run-1", stop: false }, callId: "toolu-1" },
          { code: undefined, resume: { token: "run-1", stop: true }, callId: "toolu-1" },
        ]);
        for (const args of [{}, { code: "return 1", resume: "run-1" }]) {
          expect(failureOf(yield* call(args))).toMatchObject({ code: "invalid_request" });
        }
        expect(seen).toHaveLength(3);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerFor(({ code, resume, callId }) =>
            Effect.sync(() => {
              seen.push({ code, resume, callId });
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

  describe("a script that waits for approval, over the real two-call protocol", () => {
    const supervised = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.succeed(
          McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "approval-required" }),
        ),
    });
    const unused = Tool.make({
      description: "Not used by these tests",
      input: Schema.Struct({}),
      execute: () => Effect.die("not used"),
    });
    const hostTools = (ran: Array<string>): HostTools => ({
      read: unused,
      glob: unused,
      grep: unused,
      write: unused,
      edit: unused,
      view: unused,
      bash: Tool.make({
        description: "Run a command",
        input: Schema.Struct({ command: Schema.String }),
        output: Schema.Struct({ stdout: Schema.String }),
        execute: ({ command }) => Effect.sync(() => (ran.push(command), { stdout: "" })),
      }),
    });
    // The real service over stand-in tools: nothing here is stubbed between the handler and the run.
    const dependencies = (ran: Array<string>) =>
      Layer.mergeAll(
        supervised,
        McpProviderSessions.layer,
        Layer.effect(
          CodeModeService,
          makeCodeModeService({ makeTools: () => Effect.succeed(hostTools(ran)) }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              supervised,
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedSome({ workspaceRoot: process.cwd() } as never),
              }),
              Layer.mock(WorkspaceFolders.WorkspaceFolders)({
                forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
              }),
              Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
              Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
              Layer.mock(ProcessRunner.ProcessRunner)({}),
              Layer.mock(CodeModeMcpBridge)({ attach: () => Effect.succeed(EMPTY_MCP_SURFACE) }),
              ServerConfig.ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-mcp-code-mode-test-",
              }),
            ),
          ),
          Layer.provide(NodeServices.layer),
        ),
      );

    const code = `
      try { await tools.bash({ command: "touch x" }); return "ran" } catch (error) { return error.message }
    `;

    /**
     * The handlers over those dependencies, built once so every call reaches the same service.
     * `call` is one tools/call from a sessionless client; `reply` is what it brings back after
     * being asked.
     */
    const clientOver = (ran: Array<string>) =>
      Effect.gen(function* () {
        const context = yield* Layer.build(dependencies(ran));
        const toolkit = yield* CodeModeToolkit.pipe(
          Effect.provide(McpToolAccess.HandlersLayer.layer(CodeModeHandlers.layer)),
          Effect.provideContext(context),
        );
        const sessions = Context.get(context, McpProviderSessions.McpProviderSessions);
        const call = (
          scope: McpInvocationContext.McpInvocationScope,
          reply?: {
            readonly state: string;
            readonly action: "accept" | "decline";
            readonly requestState: string;
          },
          script = code,
        ) =>
          Effect.gen(function* () {
            const request = Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined);
            const output = yield* toolkit.handle("execute_script", { code: script }).pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.map((chunk) => chunk.at(-1)),
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpClientInput.McpClientInput, { request, sessions }),
              Effect.provideService(
                McpSchema.McpRequestContext,
                McpSchema.McpRequestContext.of({
                  clientId: 1,
                  protocolVersion: "2026-07-28",
                  clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
                  ...(reply === undefined
                    ? {}
                    : {
                        inputResponses: { [reply.state]: { action: reply.action } },
                        requestState: reply.requestState,
                      }),
                }),
              ),
              Effect.provideContext(context),
            );
            const outcome = output?.result;
            if (outcome === undefined || !("result" in outcome)) {
              return yield* Effect.die(new Error("execute_script ended without a result"));
            }
            return { result: outcome.result, input: Ref.getUnsafe(request) };
          });
        // What the person does in the app: the adapter shows the card and passes the answer on.
        const personAnswers = (message: string, approved: boolean) =>
          sessions.answerApprovalRequests(threadId, message, approved);
        yield* sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));
        return { call, personAnswers };
      });

    const asked = (input: McpSchema.InputRequired | undefined) => {
      const [state, ...more] = Object.keys(input?.inputRequests ?? {});
      expect(more).toEqual([]);
      const request = input?.inputRequests?.[state ?? ""];
      const message =
        request?.method === "elicitation/create" && "message" in request.params
          ? String(request.params.message)
          : "";
      return { state: state ?? "", message, requestState: input?.requestState ?? "" };
    };

    it.effect("an accepted card lets the same script go on, and the call runs once", () => {
      const ran: Array<string> = [];
      return Effect.gen(function* () {
        const { call, personAnswers } = yield* clientOver(ran);
        const scope = invocation(["code-mode"]);
        const first = yield* call(scope);
        expect(first.input).toBeDefined();
        const question = asked(first.input);
        expect(question.message).toBe("Script step 1: run command touch x");
        expect(question.state).toMatch(/^code-mode:[0-9a-f-]{36}:0:[0-9a-f]{16}$/);
        expect(question.requestState).toMatch(
          /^code-mode:[0-9a-f-]{36}:0:[0-9a-f]{16} request=[0-9a-f-]{36}$/,
        );
        expect(ran).toEqual([]);

        yield* personAnswers(question.message, true);
        const second = yield* call(scope, { ...question, action: "accept" });
        expect(second.input).toBeUndefined();
        expect(second.result).toMatchObject({
          ok: true,
          value: "ran",
          calls: [{ tool: "bash", decision: "approved", status: "ok" }],
        });
        expect(ran).toEqual(["touch x"]);
      }).pipe(Effect.scoped);
    });

    it.effect("a call that comes back without its answer shows the same card, not another", () => {
      const ran: Array<string> = [];
      return Effect.gen(function* () {
        const { call, personAnswers } = yield* clientOver(ran);
        const scope = invocation(["code-mode"]);
        const question = asked((yield* call(scope)).input);
        // An answer for some other question: nothing here answers the one that waits.
        const retry = yield* call(scope, { ...question, state: "another-state", action: "accept" });
        expect(asked(retry.input).requestState).toBe(question.requestState);
        expect(ran).toEqual([]);

        yield* personAnswers(question.message, true);
        const done = yield* call(scope, { ...question, action: "accept" });
        expect(done.result).toMatchObject({ ok: true, value: "ran" });
        expect(ran).toEqual(["touch x"]);
      }).pipe(Effect.scoped);
    });

    it.effect("a decline reaches the script as the thrown error, and nothing runs", () => {
      const ran: Array<string> = [];
      return Effect.gen(function* () {
        const { call, personAnswers } = yield* clientOver(ran);
        const scope = invocation(["code-mode"]);
        const question = asked((yield* call(scope)).input);
        yield* personAnswers(question.message, false);
        const second = yield* call(scope, { ...question, action: "decline" });
        expect(second.result).toMatchObject({
          ok: true,
          calls: [{ decision: "declined", status: "skipped" }],
        });
        expect(JSON.stringify(second.result)).toContain("The user declined this tools.bash call");
        expect(ran).toEqual([]);
      }).pipe(Effect.scoped);
    });

    it.effect("an accept the person never gave in the app does not run the call", () => {
      const ran: Array<string> = [];
      return Effect.gen(function* () {
        const { call } = yield* clientOver(ran);
        const scope = invocation(["code-mode"]);
        const question = asked((yield* call(scope)).input);
        // The client says the person accepted; the app has no answer from them.
        const second = yield* call(scope, { ...question, action: "accept" });
        expect(JSON.stringify(second.result)).toContain("could not be confirmed");
        expect(ran).toEqual([]);
      }).pipe(Effect.scoped);
    });

    it.effect("a requestState replayed after the run ended finds no run and runs nothing", () => {
      const ran: Array<string> = [];
      return Effect.gen(function* () {
        const { call, personAnswers } = yield* clientOver(ran);
        const scope = invocation(["code-mode"]);
        const question = asked((yield* call(scope)).input);
        yield* personAnswers(question.message, true);
        yield* call(scope, { ...question, action: "accept" });
        expect(ran).toEqual(["touch x"]);

        yield* personAnswers(question.message, true);
        const replay = yield* call(scope, { ...question, action: "accept" });
        expect(JSON.stringify(replay.result)).toContain("cannot continue");
        expect(ran).toEqual(["touch x"]);
      }).pipe(Effect.scoped);
    });

    it.effect("another thread or provider session cannot answer a run that is not its own", () => {
      const ran: Array<string> = [];
      return Effect.gen(function* () {
        const { call, personAnswers } = yield* clientOver(ran);
        const owner = invocation(["code-mode"]);
        const question = asked((yield* call(owner)).input);
        yield* personAnswers(question.message, true);
        const reply = { ...question, action: "accept" as const };
        const otherSession = invocation(["code-mode"], {
          thread: { ...owner.thread!, providerSessionId: "another-provider-session" },
        });
        const otherThread = invocation(["code-mode"], {
          thread: { ...owner.thread!, threadId: ThreadId.make("thread-code-mode-other") },
        });
        for (const stranger of [otherSession, otherThread]) {
          const attempt = yield* call(stranger, reply);
          expect(JSON.stringify(attempt.result)).toContain("cannot continue");
        }
        // The same script under another code is not the run either.
        const otherCode = yield* call(owner, reply, `${code} // changed`);
        expect(JSON.stringify(otherCode.result)).toContain("cannot continue");
        expect(ran).toEqual([]);

        // None of that touched the run that waits for its owner.
        const done = yield* call(owner, reply);
        expect(done.result).toMatchObject({ ok: true, value: "ran" });
        expect(ran).toEqual(["touch x"]);
      }).pipe(Effect.scoped);
    });
  });
});
