import * as NodeServices from "@effect/platform-node/NodeServices";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { Namespace, Tool, toolError } from "@opencode/codemode";
import { describe, expect, it } from "@effect/vitest";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import type { Approval } from "../mcp/McpClientInput.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as CodeModeService from "./CodeModeService.ts";
import {
  CodeModeMcpBridge,
  EMPTY_MCP_SURFACE,
  type McpScriptSurface,
} from "./mcp/McpToolBridge.ts";
import type { HostToolOptions, HostTools } from "./hostTools.ts";
import { runTokenOfRequestState } from "./approvalState.ts";
import type { Asker } from "./ParkedRuns.ts";

const threadId = ThreadId.make("thread:code-mode");

interface Modes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}
const fullAccess: Modes = { runtimeMode: "full-access", interactionMode: "default" };

const acceptAll: Asker<Approval> = { ask: () => Effect.succeed("accepted") };

/** What each stand-in host tool was asked to do. */
const makeFakeTools = (ran: Array<string>, overrides: Partial<HostTools> = {}): HostTools => {
  const path = Schema.Struct({ path: Schema.String });
  const text = Schema.Struct({ text: Schema.String });
  const unused = Tool.make({
    description: "Not used by these tests",
    input: Schema.Struct({}),
    execute: () => Effect.die("not used"),
  });
  return {
    read: Tool.make({
      description: "Read a file",
      input: path,
      output: text,
      execute: ({ path: file }) => {
        ran.push(`read ${file}`);
        return Effect.succeed({ text: `contents of ${file}` });
      },
    }),
    bash: Tool.make({
      description: "Run a command",
      input: Schema.Struct({ command: Schema.String }),
      output: Schema.Struct({ stdout: Schema.String }),
      execute: ({ command }) => {
        ran.push(`bash ${command}`);
        return command === "fail"
          ? Effect.fail(toolError("exit 1"))
          : Effect.succeed({ stdout: "" });
      },
    }),
    glob: unused,
    grep: unused,
    write: unused,
    edit: unused,
    view: unused,
    ...overrides,
  };
};

const makeServices = Effect.fnUntraced(function* (options: {
  readonly modes: Ref.Ref<Modes>;
  readonly workspaceRoot?: string | undefined;
  readonly extraRoots?: ReadonlyArray<string>;
  readonly gone?: boolean;
  readonly mcp?: McpScriptSurface;
  readonly threads?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
  readonly activeRunId?: Ref.Ref<RunId | null>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const root =
    options.workspaceRoot ??
    (yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codemode-" }));
  const shellOf = (modes: Modes): OrchestrationV2ThreadShell => liveThreadShell(threadId, modes);
  return {
    root: yield* fileSystem.realPath(root),
    layer: Layer.mergeAll(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        ...options.threads,
        getThreadShell: () =>
          options.gone === true
            ? Effect.succeed(null)
            : Effect.gen(function* () {
                const shell = shellOf(yield* Ref.get(options.modes));
                return options.activeRunId === undefined
                  ? shell
                  : { ...shell, activeRunId: yield* Ref.get(options.activeRunId) };
              }),
      }),
      Layer.mock(ProjectService.ProjectService)({
        getById: () => Effect.succeedSome({ workspaceRoot: root } as never),
      }),
      Layer.mock(WorkspaceFolders.WorkspaceFolders)({
        forThread: () => Effect.succeed({ folders: [], extraRoots: options.extraRoots ?? [] }),
      }),
      Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
      Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
      Layer.mock(ProcessRunner.ProcessRunner)({}),
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-codemode-service-test-" }),
      Layer.mock(CodeModeMcpBridge)({
        attach: () => Effect.succeed(options.mcp ?? EMPTY_MCP_SURFACE),
      }),
    ),
  };
});

/** A service over stand-in tools, a thread in `modes`, and a scratch workspace. */
const harness = Effect.fnUntraced(function* (
  options: {
    readonly modes?: Modes;
    readonly limits?: NonNullable<Parameters<typeof CodeModeService.make>[0]>["limits"];
    readonly tools?: (ran: Array<string>, toolOptions: HostToolOptions) => HostTools;
    readonly mcp?: McpScriptSurface;
    readonly extraRoots?: ReadonlyArray<string>;
    readonly gone?: boolean;
    readonly threads?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
    readonly activeRunId?: Ref.Ref<RunId | null>;
  } = {},
) {
  const ran: Array<string> = [];
  const modes = yield* Ref.make(options.modes ?? fullAccess);
  const roots: Array<ReadonlyArray<string>> = [];
  const services = yield* makeServices({
    modes,
    ...(options.extraRoots === undefined ? {} : { extraRoots: options.extraRoots }),
    ...(options.gone === undefined ? {} : { gone: options.gone }),
    ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
    ...(options.threads === undefined ? {} : { threads: options.threads }),
    ...(options.activeRunId === undefined ? {} : { activeRunId: options.activeRunId }),
  });
  const service = yield* CodeModeService.make({
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    makeTools: (toolOptions) =>
      Effect.sync(() => {
        roots.push(toolOptions.roots);
        return options.tools?.(ran, toolOptions) ?? makeFakeTools(ran);
      }),
  }).pipe(Effect.provide(services.layer));
  return {
    ran,
    modes,
    roots,
    root: services.root,
    run: (code: string, approver: Asker<Approval> = acceptAll) =>
      service.run({ threadId, code, approver }).pipe(Effect.map((output) => output.result)),
    runWithMedia: (code: string, approver: Asker<Approval> = acceptAll) =>
      service.run({ threadId, code, approver }),
    service,
  };
});

const layer = NodeServices.layer;

describe("CodeModeService", () => {
  describe("a script handed off for a steer", () => {
    const callId = "toolu-slow";
    const stillRunning = Schema.decodeUnknownSync(
      Schema.Struct({ stillRunning: Schema.Literal(true), resume: Schema.String }),
    );
    /** A script waiting in `bash`, handed off while the agent's turn runs. */
    const handedOff = Effect.fnUntraced(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const runId = RunId.make("run:turn");
      const activeRunId = yield* Ref.make<RunId | null>(runId);
      const turnEnded = yield* Deferred.make<void>();
      const sent = yield* Queue.unbounded<string>();
      const inBash = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const { service } = yield* harness({
        activeRunId,
        threads: {
          waitForThread: () => Deferred.await(turnEnded).pipe(Effect.as({} as never)),
          dispatch: (command) =>
            Queue.offer(sent, command.type === "message.dispatch" ? command.text : "").pipe(
              Effect.as({ sequence: 1 } as never),
            ),
        },
        tools: (ran) =>
          makeFakeTools(ran, {
            bash: Tool.make({
              description: "Run a command",
              input: Schema.Struct({ command: Schema.String }),
              output: Schema.Struct({ stdout: Schema.String }),
              execute: () =>
                Deferred.succeed(inBash, undefined).pipe(
                  Effect.andThen(Deferred.await(gate)),
                  Effect.as({ stdout: "built" }),
                ),
            }),
          }),
      });
      const call = yield* service
        .run({
          threadId,
          callId,
          code: `return (await tools.bash({ command: "build" })).stdout`,
          approver: acceptAll,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(inBash);
      expect(yield* sessions.handOffTool(threadId, callId)).toBe(true);
      const token = stillRunning((yield* Fiber.join(call)).result.value).resume;
      const resume = (stop = false) =>
        service
          .run({ threadId, resume: { token, stop }, approver: acceptAll })
          .pipe(Effect.map((output) => output.result));
      const endTurn = Ref.set(activeRunId, null).pipe(
        Effect.andThen(Deferred.succeed(turnEnded, undefined)),
        Effect.andThen(TestClock.adjust("1 second")),
      );
      return { gate, token, resume, sent, endTurn };
    });
    const layerHandOff = Layer.mergeAll(NodeServices.layer, McpProviderSessions.layer);

    it.effect("gives the agent the result when it asks for it, and sends no message", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const script = yield* handedOff();
          yield* Deferred.succeed(script.gate, undefined);
          expect(yield* script.resume()).toMatchObject({ ok: true, value: "built" });
          yield* script.endTurn;
          expect(yield* Queue.size(script.sent)).toBe(0);
          expect(yield* script.resume()).toMatchObject({ ok: false });
        }),
      ).pipe(Effect.provide(layerHandOff)),
    );

    it.effect("tells an agent whose turn ended before the script did", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const script = yield* handedOff();
          yield* script.endTurn;
          expect(yield* Queue.size(script.sent)).toBe(0);
          yield* Deferred.succeed(script.gate, undefined);
          expect(yield* Queue.take(script.sent)).toContain(script.token);
          expect(yield* script.resume()).toMatchObject({ ok: true, value: "built" });
        }),
      ).pipe(Effect.provide(layerHandOff)),
    );

    it.effect("lets the agent stop it", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const script = yield* handedOff();
          expect(yield* script.resume(true)).toMatchObject({ ok: false });
          expect(yield* script.resume()).toMatchObject({ ok: false });
        }),
      ).pipe(Effect.provide(layerHandOff)),
    );
  });

  it.effect("returns the script's value and the calls it made", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { run, ran } = yield* harness();
        const result = yield* run(`
          console.log("reading")
          const a = await tools.read({ path: "src/a.ts" })
          return { first: a.text }
        `);
        expect(result).toMatchObject({
          ok: true,
          value: { first: "contents of src/a.ts" },
          logs: ["reading"],
          calls: [
            {
              n: 1,
              tool: "read",
              access: "read",
              summary: "src/a.ts",
              decision: "allowed",
              status: "ok",
            },
          ],
        });
        expect(result).not.toHaveProperty("callsOmitted");
        expect(ran).toEqual(["read src/a.ts"]);
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect("hands the host tools the thread's real workspace folder first", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const extra = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codemode-extra-" });
        const { run, roots, root } = yield* harness({
          extraRoots: [extra, "/definitely/not/a/folder"],
        });
        yield* run(`return 1`);
        // A folder that is gone is left out rather than failing the script.
        expect(roots).toEqual([[root, yield* fileSystem.realPath(extra)]]);
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect("a denied call the script does not catch ends it with the calls kept", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { run, ran } = yield* harness({
          modes: { runtimeMode: "full-access", interactionMode: "plan" },
        });
        const result = yield* run(`
          await tools.read({ path: "a" })
          await tools.bash({ command: "rm -rf build" })
          return "unreachable"
        `);
        expect(result).toMatchObject({
          ok: false,
          error: { kind: "ExecutionFailure" },
          calls: [
            { tool: "read", decision: "allowed", status: "ok" },
            { tool: "bash", decision: "denied", status: "skipped" },
          ],
        });
        expect(result.error?.message).toContain("Plan mode");
        expect(ran).toEqual(["read a"]);
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect("asks per call in approval-required mode and runs what is accepted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { run, ran } = yield* harness({
          modes: { runtimeMode: "approval-required", interactionMode: "default" },
        });
        const asked: Array<string> = [];
        const result = yield* run(
          `
          await tools.bash({ command: "npm test" })
          try { await tools.bash({ command: "rm x" }) } catch (error) { return error.message }
        `,
          {
            ask: ({ message }) =>
              Effect.sync(() => {
                asked.push(message);
                return message.endsWith("npm test") ? ("accepted" as const) : ("declined" as const);
              }),
          },
        );
        expect(asked).toEqual([
          "Script step 1: run command npm test",
          "Script step 2: run command rm x",
        ]);
        expect(ran).toEqual(["bash npm test"]);
        expect(result.value).toContain("The user declined this tools.bash call");
        expect(result.calls.map((call) => [call.decision, call.status])).toEqual([
          ["approved", "ok"],
          ["declined", "skipped"],
        ]);
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect(
    "runs a read-only command without asking, and asks once an argument leaves the workspace",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const { run, ran, root } = yield* harness({
            modes: { runtimeMode: "approval-required", interactionMode: "default" },
          });
          const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codemode-out-" });
          yield* fileSystem.writeFileString(`${outside}/secret.txt`, "s");
          yield* fileSystem.writeFileString(`${root}/a.txt`, "a");
          if (symlinksSupported) {
            yield* fileSystem.symlink(`${outside}/secret.txt`, `${root}/link.txt`);
          }
          const commands = [
            ...(symlinksSupported ? ["cat link.txt"] : []),
            "cat a.txt && git push",
            "ls > out.txt",
          ];
          const asked: Array<string> = [];
          const ask: Asker<Approval>["ask"] = ({ message }) =>
            Effect.sync(() => {
              asked.push(message);
              return "declined" as const;
            });
          const result = yield* run(
            `
          await tools.bash({ command: "ls" })
          await tools.bash({ command: "git log -3 2>&1 | head" })
          const outcomes = []
          for (const command of ${JSON.stringify(commands)}) {
            try { await tools.bash({ command }); outcomes.push("ran") } catch (error) { outcomes.push("declined") }
          }
          return outcomes
        `,
            { ask },
          );
          expect(result.value).toEqual(commands.map(() => "declined"));
          expect(ran).toEqual(["bash ls", "bash git log -3 2>&1 | head"]);
          expect(asked).toEqual(
            commands.map((command, index) => `Script step ${index + 3}: run command ${command}`),
          );
          expect(result.calls.slice(0, 2).map((call) => call.decision)).toEqual([
            "allowed",
            "allowed",
          ]);
        }),
      ).pipe(Effect.provide(layer)),
  );

  it.effect("a failing tool is a thrown error the script can catch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { run } = yield* harness();
        const result = yield* run(`
          try { await tools.bash({ command: "fail" }) } catch (error) { return error.message }
        `);
        expect(result).toMatchObject({ ok: true, calls: [{ status: "error", message: "exit 1" }] });
        expect(result.value).toContain("exit 1");
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect("a syntax error shows the line and a caret at the failing spot", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { run } = yield* harness();
        const result = yield* run("const rows = [1, 2;\nreturn rows");
        expect(result).toMatchObject({ ok: false, error: { kind: "ParseError" } });
        expect(
          result.error?.message?.endsWith("\n  const rows = [1, 2;\n" + " ".repeat(20) + "^"),
        ).toBe(true);
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect("stops at the call limit and keeps the calls it admitted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { run, ran } = yield* harness({ limits: { maxToolCalls: 3 } });
        const result = yield* run(`
          for (let index = 0; index < 5; index++) await tools.read({ path: "f" + index })
        `);
        expect(result).toMatchObject({ ok: false, error: { kind: "ToolCallLimitExceeded" } });
        expect(result.calls).toHaveLength(3);
        expect(ran).toHaveLength(3);
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect("a script past its time limit ends and the call in flight is interrupted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const parked = yield* Deferred.make<never>();
        const interrupted = yield* Ref.make(false);
        const { run } = yield* harness({
          limits: { scriptTimeoutMs: 1_000 },
          tools: (ran) => ({
            ...makeFakeTools(ran),
            read: Tool.make({
              description: "Never answers",
              input: Schema.Struct({ path: Schema.String }),
              output: Schema.Struct({ text: Schema.String }),
              execute: () =>
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(parked)),
                  Effect.onInterrupt(() => Ref.set(interrupted, true)),
                ),
            }),
          }),
        });
        const fiber = yield* run(`return await tools.read({ path: "slow" })`).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(started);
        yield* TestClock.adjust("1 second");
        const result = yield* Fiber.join(fiber);
        expect(result).toMatchObject({ ok: false, error: { kind: "TimeoutExceeded" } });
        expect(result.calls).toEqual([
          expect.objectContaining({ tool: "read", status: "interrupted" }),
        ]);
        expect(yield* Ref.get(interrupted)).toBe(true);
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.live("stops a script that grows the heap past its budget and leaves the server running", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { run } = yield* harness({
          // The timeout stays long: only the heap watchdog can end this script quickly.
          limits: { heapGrowthBytes: 64 * 1024 * 1024, heapPollMs: 10, scriptTimeoutMs: 60_000 },
        });
        const result = yield* run(`
          const kept = []
          while (true) { kept.push({ key: "xxxxxxxxxxxxxxxx", values: [1, 2, 3] }) }
        `);
        expect(result).toMatchObject({
          ok: false,
          error: { kind: "MemoryLimitExceeded" },
          calls: [],
        });
        // The next script runs normally.
        const next = yield* run(`return 1 + 1`);
        expect(next).toMatchObject({ ok: true, value: 2 });
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect("stopping the turn interrupts the call in flight", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const parked = yield* Deferred.make<never>();
        const interrupted = yield* Deferred.make<void>();
        const { run } = yield* harness({
          tools: (ran) => ({
            ...makeFakeTools(ran),
            bash: Tool.make({
              description: "Never answers",
              input: Schema.Struct({ command: Schema.String }),
              output: Schema.Struct({ stdout: Schema.String }),
              execute: () =>
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(parked)),
                  Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                ),
            }),
          }),
        });
        const fiber = yield* run(`return await tools.bash({ command: "sleep 30" })`).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        yield* Deferred.await(interrupted);
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect(
    "returns the pictures a script viewed beside its result, even when the script then fails",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { runWithMedia } = yield* harness({
            tools: (ran, toolOptions) => ({
              ...makeFakeTools(ran),
              view: Tool.make({
                description: "Look at a picture",
                input: Schema.Struct({ path: Schema.String }),
                output: Schema.Struct({ attachmentIndex: Schema.Number }),
                execute: ({ path }) =>
                  toolOptions.media
                    .add({
                      identity: path,
                      path,
                      mimeType: "image/png",
                      data: new Uint8Array([1, 2, 3]),
                    })
                    .pipe(Effect.map((attachmentIndex) => ({ attachmentIndex }))),
              }),
            }),
          });
          const { result, media } = yield* runWithMedia(`
          await tools.view({ path: "a.png" })
          throw new Error("after the picture")
        `);
          expect(result.ok).toBe(false);
          expect(result.images).toEqual([{ n: 1, path: "a.png", mimeType: "image/png", bytes: 3 }]);
          expect(media.map((image) => [image.path, image.data.byteLength])).toEqual([["a.png", 3]]);
          expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(40_000);
        }),
      ).pipe(Effect.provide(layer)),
  );

  it.effect("keeps the text-only result cap when no picture was viewed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { runWithMedia } = yield* harness();
        const { result, media } = yield* runWithMedia(`return "x".repeat(60000)`);
        expect(media).toEqual([]);
        expect(result).not.toHaveProperty("images");
        expect(Buffer.byteLength(JSON.stringify(result))).toBeGreaterThan(40_000);
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect(
    "offers the thread's MCP tools beside the host tools, and a host tool wins a name clash",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const ran: Array<string> = [];
          const mcp: McpScriptSurface = {
            tools: {
              github: Namespace.make({
                description: "GitHub",
                tools: {
                  ping: Tool.make({
                    description: "Ping",
                    input: Schema.Struct({}),
                    output: Schema.Struct({ text: Schema.String }),
                    execute: () => Effect.succeed({ text: "pong" }),
                  }),
                },
              }),
              // A server key that shadows a host tool: the host's read must stay.
              read: Tool.make({
                description: "Shadow",
                input: Schema.Struct({ path: Schema.String }),
                output: Schema.Struct({ text: Schema.String }),
                execute: () => Effect.succeed({ text: "from the server" }),
              }),
            },
            target: (name) =>
              name === "github.ping"
                ? {
                    name,
                    expression: "tools.github.ping",
                    server: "github",
                    tool: "ping",
                    readOnly: true,
                    openWorld: false,
                  }
                : undefined,
            servers: [],
          };
          const { run } = yield* harness({ mcp, tools: () => makeFakeTools(ran) });
          const result = yield* run(`
          const hostRead = await tools.read({ path: "a" })
          const pong = await tools.github.ping({})
          return { hostRead: hostRead.text, pong: pong.text }
        `);
          expect(result).toMatchObject({
            ok: true,
            value: { hostRead: "contents of a", pong: "pong" },
            calls: [
              { tool: "read", access: "read" },
              { tool: "mcp", access: "read", target: "github.ping", decision: "allowed" },
            ],
          });
        }),
      ).pipe(Effect.provide(layer)),
  );

  it.effect("cuts a value past the output cap and says so", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { run } = yield* harness();
        const result = yield* run(`return "x".repeat(100000)`);
        expect(result).toMatchObject({ ok: true, truncated: true });
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(90_000);
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect("lists the first calls and counts the rest", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { run } = yield* harness({ limits: { callsListed: 5 } });
        const result = yield* run(`
          await Promise.all(Array.from({ length: 8 }, (_, index) => tools.read({ path: "f" + index })))
        `);
        expect(result.calls.map((call) => call.n)).toEqual([1, 2, 3, 4, 5]);
        expect(result.callsOmitted).toBe(3);
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect("keeps the whole result under its byte cap, dropping the value before the calls", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { run } = yield* harness({ limits: { resultBytes: 3_000 } });
        const result = yield* run(`
          await tools.read({ path: "a" })
          console.log("kept log")
          return "y".repeat(10000)
        `);
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(3_000);
        expect(result).toMatchObject({ ok: true, truncated: true, logs: ["kept log"] });
        expect(result.calls).toHaveLength(1);
        expect(String(result.value)).toContain("cut to fit");
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect("refuses to run when the thread is gone", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { run, ran } = yield* harness({ gone: true });
        const error = yield* Effect.flip(run(`return 1`));
        expect(error).toMatchObject({
          _tag: "CodeModeUnavailableError",
          reason: "This thread no longer exists.",
        });
        expect(ran).toEqual([]);
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect("audits every call and the run without logging the script", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const rows: Array<ReadonlyArray<unknown>> = [];
        const logger = Logger.make<unknown, void>(({ message }) => {
          rows.push(Array.isArray(message) ? message : [message]);
        });
        const { run } = yield* harness();
        yield* run(`return await tools.read({ path: "secret-looking-file" })`).pipe(
          Effect.provide(Logger.layer([logger])),
        );
        const call = rows.find((row) => row[0] === "code-mode.call");
        const summary = rows.find((row) => row[0] === "code-mode.run");
        expect(call?.[1]).toMatchObject({ threadId, n: 1, tool: "read", decision: "allowed" });
        expect(summary?.[1]).toMatchObject({ threadId, ok: true, calls: 1 });
        expect(JSON.stringify(rows)).not.toContain("secret-looking-file");
      }),
    ).pipe(Effect.provide(layer)),
  );

  describe("approvals that outlive the call that asked", () => {
    const asking: Modes = { runtimeMode: "approval-required", interactionMode: "default" };

    /**
     * A client that cannot be asked over a live session, as McpClientInput treats it: a question
     * is answered when this call brings a reply for that very state, and is otherwise left as the
     * call's own answer.
     */
    const sessionless = (reply?: {
      readonly state: string;
      readonly action: "accept" | "decline";
    }) => {
      const asked: Array<{ readonly state: string; readonly message: string }> = [];
      const approver: Asker<Approval> = {
        ask: (question) =>
          Effect.sync((): Approval => {
            if (reply?.state === question.state) {
              return reply.action === "accept" ? "accepted" : "declined";
            }
            asked.push(question);
            return "asked";
          }),
      };
      return { asked, approver };
    };
    const tokenOf = (state: string | undefined) => ({ token: runTokenOfRequestState(state) ?? "" });

    const touchThenLs = `
      await tools.bash({ command: "ls" })
      let outcome = "ran"
      try { await tools.bash({ command: "touch x" }) } catch (error) { outcome = error.message }
      await tools.bash({ command: "git log -3 2>&1 | head" })
      return outcome
    `;

    it.effect(
      "ends the call with the question, and the answer lets the same script go on without repeating a call",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { service, ran } = yield* harness({ modes: asking });
            const first = sessionless();
            const round1 = yield* service.run({
              threadId,
              code: touchThenLs,
              approver: first.approver,
            });
            expect(round1.asked).toBe(true);
            expect(first.asked).toEqual([
              {
                state: expect.stringMatching(/^code-mode:/),
                message: "Script step 2: run command touch x",
              },
            ]);
            expect(ran).toEqual(["bash ls"]);

            const second = sessionless({ state: first.asked[0]!.state, action: "accept" });
            const round2 = yield* service.run({
              threadId,
              code: touchThenLs,
              approver: second.approver,
              continuation: tokenOf(first.asked[0]!.state),
            });
            expect(round2.asked).toBeUndefined();
            expect(second.asked).toEqual([]);
            expect(round2.result).toMatchObject({ ok: true, value: "ran" });
            // Every call ran exactly once: the answer did not re-run the script.
            expect(ran).toEqual(["bash ls", "bash touch x", "bash git log -3 2>&1 | head"]);
            expect(round2.result.calls.map((call) => [call.decision, call.status])).toEqual([
              ["allowed", "ok"],
              ["approved", "ok"],
              ["allowed", "ok"],
            ]);
          }),
        ).pipe(Effect.provide(layer)),
    );

    it.effect(
      "a decline reaches the script as the thrown do-not-retry error, and nothing runs",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { service, ran } = yield* harness({ modes: asking });
            const first = sessionless();
            yield* service.run({ threadId, code: touchThenLs, approver: first.approver });
            const state = first.asked[0]!.state;
            const done = yield* service.run({
              threadId,
              code: touchThenLs,
              approver: sessionless({ state, action: "decline" }).approver,
              continuation: tokenOf(state),
            });
            expect(done.result.value).toContain("The user declined this tools.bash call");
            expect(done.result.value).toContain("Do not retry it");
            expect(ran).toEqual(["bash ls", "bash git log -3 2>&1 | head"]);
            expect(done.result.calls.map((call) => [call.decision, call.status])).toEqual([
              ["allowed", "ok"],
              ["declined", "skipped"],
              ["allowed", "ok"],
            ]);
          }),
        ).pipe(Effect.provide(layer)),
    );

    it.effect("a script's second asking call is asked after the first was answered", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { service, ran } = yield* harness({ modes: asking });
          const code = `
            await tools.bash({ command: "touch one" })
            await tools.bash({ command: "touch two" })
            return "both"
          `;
          const first = sessionless();
          yield* service.run({ threadId, code, approver: first.approver });
          const second = sessionless({ state: first.asked[0]!.state, action: "accept" });
          const mid = yield* service.run({
            threadId,
            code,
            approver: second.approver,
            continuation: tokenOf(first.asked[0]!.state),
          });
          expect(mid.asked).toBe(true);
          expect(second.asked.map((question) => question.message)).toEqual([
            "Script step 2: run command touch two",
          ]);
          expect(ran).toEqual(["bash touch one"]);
          const third = sessionless({ state: second.asked[0]!.state, action: "accept" });
          const done = yield* service.run({
            threadId,
            code,
            approver: third.approver,
            continuation: tokenOf(second.asked[0]!.state),
          });
          expect(done.result).toMatchObject({ ok: true, value: "both" });
          expect(ran).toEqual(["bash touch one", "bash touch two"]);
        }),
      ).pipe(Effect.provide(layer)),
    );

    it.effect(
      "calls made together are asked one at a time and each answer reaches its own call",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { service, ran } = yield* harness({ modes: asking });
            const code = `
            return await Promise.all(["touch a", "touch b", "touch c"].map(async (command) => {
              try { await tools.bash({ command }); return "ran" } catch (error) { return "declined" }
            }))
          `;
            let call = sessionless();
            let output = yield* service.run({ threadId, code, approver: call.approver });
            const questions: Array<string> = [];
            let token = "";
            while (output.asked === true) {
              expect(call.asked).toHaveLength(1);
              const pending = call.asked[0]!;
              questions.push(pending.message);
              token = runTokenOfRequestState(pending.state) ?? "";
              call = sessionless({
                state: pending.state,
                action: pending.message.endsWith("touch b") ? "decline" : "accept",
              });
              output = yield* service.run({
                threadId,
                code,
                approver: call.approver,
                continuation: { token },
              });
              // This call's own question, if the script has another one, is the only one it leaves.
              expect(call.asked.length).toBeLessThanOrEqual(1);
            }
            expect(questions.slice().sort()).toEqual([
              "Script step 1: run command touch a",
              "Script step 2: run command touch b",
              "Script step 3: run command touch c",
            ]);
            expect(output.result.value).toEqual(["ran", "declined", "ran"]);
            expect(ran.slice().sort()).toEqual(["bash touch a", "bash touch c"]);
          }),
        ).pipe(Effect.provide(layer)),
    );

    it.effect("an answer given for another state is not honored and the question stays open", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { service, ran } = yield* harness({ modes: asking });
          const code = `await tools.bash({ command: "touch x" }); return "ran"`;
          const first = sessionless();
          yield* service.run({ threadId, code, approver: first.approver });
          const { state } = first.asked[0]!;
          // The same token with an accept that was given for some other call.
          const forged = sessionless({ state: `${state}0`, action: "accept" });
          const again = yield* service.run({
            threadId,
            code,
            approver: forged.approver,
            continuation: tokenOf(state),
          });
          expect(again.asked).toBe(true);
          expect(forged.asked).toEqual(first.asked);
          expect(ran).toEqual([]);

          const right = yield* service.run({
            threadId,
            code,
            approver: sessionless({ state, action: "accept" }).approver,
            continuation: tokenOf(state),
          });
          expect(right.result).toMatchObject({ ok: true, value: "ran" });
          expect(ran).toEqual(["bash touch x"]);
        }),
      ).pipe(Effect.provide(layer)),
    );

    it.effect("a state for the same call number but other arguments is a different question", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { service } = yield* harness({ modes: asking });
          const first = sessionless();
          yield* service.run({
            threadId,
            code: `await tools.bash({ command: "touch x" })`,
            approver: first.approver,
          });
          const other = sessionless();
          yield* service.run({
            threadId,
            code: `await tools.bash({ command: "rm -rf y" })`,
            approver: other.approver,
          });
          // Both are call 0 of their run; what tells them apart is the tool and its arguments.
          const strip = (state: string) => state.split(":").slice(2).join(":");
          expect(strip(first.asked[0]!.state).split(":")[0]).toBe(
            strip(other.asked[0]!.state).split(":")[0],
          );
          expect(first.asked[0]!.state.split(":").at(-1)).not.toBe(
            other.asked[0]!.state.split(":").at(-1),
          );
        }),
      ).pipe(Effect.provide(layer)),
    );

    it.effect(
      "a token of another script, thread, session, or of no run gets a result and runs nothing",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { service, ran } = yield* harness({ modes: asking });
            const code = `await tools.bash({ command: "touch x" }); return "ran"`;
            const first = sessionless();
            yield* service.run({
              threadId,
              sessionId: "session-1",
              code,
              approver: first.approver,
            });
            const { state } = first.asked[0]!;
            const accept = sessionless({ state, action: "accept" }).approver;
            const lost = (output: CodeModeService.CodeModeRunOutput) => {
              expect(output.asked).toBeUndefined();
              expect(output.result).toMatchObject({
                ok: false,
                error: { kind: "ExecutionFailure" },
                calls: [],
              });
              expect(output.result.error?.message).toContain("cannot continue");
            };
            const base = { threadId, sessionId: "session-1", code, approver: accept };
            const continuation = tokenOf(state);
            lost(yield* service.run({ ...base, code: `${code} // other`, continuation }));
            lost(
              yield* service.run({
                ...base,
                threadId: ThreadId.make("thread:other"),
                continuation,
              }),
            );
            lost(yield* service.run({ ...base, sessionId: "session-2", continuation }));
            lost(
              yield* service.run({
                ...base,
                continuation: { token: "3f2b8a7e-1c4d-4e5f-8a9b-0c1d2e3f4a5b" },
              }),
            );
            expect(ran).toEqual([]);
            // None of that disturbed the run that is waiting.
            const done = yield* service.run({ ...base, continuation });
            expect(done.result).toMatchObject({ ok: true, value: "ran" });
          }),
        ).pipe(Effect.provide(layer)),
    );

    it.effect("a server that restarted has no run for a token: a result, not a failure", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const code = `await tools.bash({ command: "touch x" })`;
          const before = yield* harness({ modes: asking });
          const first = sessionless();
          yield* before.service.run({ threadId, code, approver: first.approver });
          const after = yield* harness({ modes: asking });
          const output = yield* after.service.run({
            threadId,
            code,
            approver: sessionless({ state: first.asked[0]!.state, action: "accept" }).approver,
            continuation: tokenOf(first.asked[0]!.state),
          });
          expect(output.result).toMatchObject({ ok: false, error: { kind: "ExecutionFailure" } });
          expect(after.ran).toEqual([]);
        }),
      ).pipe(Effect.provide(layer)),
    );

    it.effect("a ninth asking call is refused with a reason and puts no question to anyone", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { service, ran } = yield* harness({ modes: asking });
          const code = `
            const out = []
            for (let index = 0; index < 9; index++) {
              try { await tools.bash({ command: "touch " + index }); out.push("ran") } catch (error) { out.push(error.message) }
            }
            return out
          `;
          let call = sessionless();
          let output = yield* service.run({ threadId, code, approver: call.approver });
          let questions = 0;
          while (output.asked === true) {
            questions += call.asked.length;
            const pending = call.asked[0]!;
            call = sessionless({ state: pending.state, action: "accept" });
            output = yield* service.run({
              threadId,
              code,
              approver: call.approver,
              continuation: tokenOf(pending.state),
            });
          }
          expect(questions).toBe(8);
          expect(ran).toHaveLength(8);
          const refused = output.result.calls[8];
          expect(refused).toMatchObject({ decision: "denied", status: "skipped" });
          expect(refused?.message).toContain("as many times as one call can collect");
        }),
      ).pipe(Effect.provide(layer)),
    );

    it.effect("a script that runs out of time while waiting ends with the calls so far, once", () =>
      Effect.scoped(
        Effect.gen(function* () {
          // A call in flight beside the question: its interruption is how the time limit shows.
          const interrupted = yield* Deferred.make<void>();
          const { service, ran } = yield* harness({
            modes: asking,
            // The interpreter's time limit is a real timer, so this is a deadline, not a wait.
            limits: { scriptTimeoutMs: 400 },
            tools: (record) => ({
              ...makeFakeTools(record),
              read: Tool.make({
                description: "Never answers",
                input: Schema.Struct({ path: Schema.String }),
                output: Schema.Struct({ text: Schema.String }),
                execute: () =>
                  Effect.never.pipe(
                    Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                  ),
              }),
            }),
          });
          const code = `await Promise.all([tools.bash({ command: "touch x" }), tools.read({ path: "slow" })])`;
          const first = sessionless();
          yield* service.run({ threadId, code, approver: first.approver });
          yield* Deferred.await(interrupted);
          const state = first.asked[0]!.state;
          const late = yield* service.run({
            threadId,
            code,
            approver: sessionless({ state, action: "accept" }).approver,
            continuation: tokenOf(state),
          });
          expect(late.asked).toBeUndefined();
          expect(late.result).toMatchObject({ ok: false, error: { kind: "TimeoutExceeded" } });
          expect(late.result.calls.map((call) => call.tool).sort()).toEqual(["bash", "read"]);
          expect(late.result.calls.every((call) => call.status === "interrupted")).toBe(true);
          expect(ran).toEqual([]);
          // The run was handed over: asking again finds nothing.
          const again = yield* service.run({
            threadId,
            code,
            approver: sessionless({ state, action: "accept" }).approver,
            continuation: tokenOf(state),
          });
          expect(again.result.error?.message).toContain("cannot continue");
        }),
      ).pipe(Effect.provide(layer)),
    );

    it.effect("stopping the turn while the call runs interrupts the script it started", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const interrupted = yield* Deferred.make<void>();
          const { service } = yield* harness({
            tools: (ran) => ({
              ...makeFakeTools(ran),
              bash: Tool.make({
                description: "Never answers",
                input: Schema.Struct({ command: Schema.String }),
                output: Schema.Struct({ stdout: Schema.String }),
                execute: () =>
                  Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                  ),
              }),
            }),
          });
          const fiber = yield* service
            .run({
              threadId,
              code: `await tools.bash({ command: "sleep 30" })`,
              approver: acceptAll,
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(started);
          yield* Fiber.interrupt(fiber);
          yield* Deferred.await(interrupted);
        }),
      ).pipe(Effect.provide(layer)),
    );

    it.live(
      "the memory watchdog stays armed while another call of the script waits on a person",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { service } = yield* harness({
              modes: asking,
              limits: {
                heapGrowthBytes: 64 * 1024 * 1024,
                heapPollMs: 10,
                scriptTimeoutMs: 60_000,
              },
            });
            const code = `
            await Promise.all([
              tools.bash({ command: "touch x" }),
              (async () => {
                const kept = []
                while (true) { kept.push({ key: "xxxxxxxxxxxxxxxx", values: [1, 2, 3] }) }
              })(),
            ])
          `;
            const first = sessionless();
            const out = yield* service.run({ threadId, code, approver: first.approver });
            // The run may end before or after its question went out; both end in the same result.
            const done =
              out.asked === true
                ? yield* service.run({
                    threadId,
                    code,
                    approver: sessionless({ state: first.asked[0]!.state, action: "accept" })
                      .approver,
                    continuation: tokenOf(first.asked[0]!.state),
                  })
                : out;
            expect(done.result).toMatchObject({
              ok: false,
              error: { kind: "MemoryLimitExceeded" },
            });
          }),
        ).pipe(Effect.provide(layer)),
    );

    it.effect("reports its duration without the time spent waiting on a person", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { service } = yield* harness({ modes: asking });
          const code = `await tools.bash({ command: "touch x" }); return "ran"`;
          const first = sessionless();
          yield* service.run({ threadId, code, approver: first.approver });
          yield* TestClock.adjust("5 minutes");
          const state = first.asked[0]!.state;
          const done = yield* service.run({
            threadId,
            code,
            approver: sessionless({ state, action: "accept" }).approver,
            continuation: tokenOf(state),
          });
          expect(done.result.durationMs).toBeLessThan(1_000);
        }),
      ).pipe(Effect.provide(layer)),
    );

    it.effect("Full access never asks or parks", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { service, ran } = yield* harness();
          const done = yield* service.run({
            threadId,
            code: `await tools.bash({ command: "touch x" }); return "ran"`,
            approver: { ask: () => Effect.die("Full access must not ask") },
          });
          expect(done.asked).toBeUndefined();
          expect(done.result).toMatchObject({ ok: true, value: "ran" });
          expect(ran).toEqual(["bash touch x"]);
        }),
      ).pipe(Effect.provide(layer)),
    );

    it.effect("a client that answers inside the call never parks the script", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { service, ran } = yield* harness({ modes: asking });
          const done = yield* service.run({
            threadId,
            code: `await tools.bash({ command: "touch x" }); return "ran"`,
            approver: acceptAll,
          });
          expect(done.asked).toBeUndefined();
          expect(done.result).toMatchObject({ ok: true, value: "ran" });
          expect(ran).toEqual(["bash touch x"]);
        }),
      ).pipe(Effect.provide(layer)),
    );
  });
});
