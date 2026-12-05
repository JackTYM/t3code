import * as NodeServices from "@effect/platform-node/NodeServices";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { Namespace, Tool, toolError } from "@opencode/codemode";
import { describe, expect, it } from "@effect/vitest";
import {
  type OrchestrationV2ThreadShell,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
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
import type { CodeModeApprover } from "./CodeModeService.ts";

const threadId = ThreadId.make("thread:code-mode");

interface Modes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}
const fullAccess: Modes = { runtimeMode: "full-access", interactionMode: "default" };

const acceptAll: CodeModeApprover = { ask: () => Effect.succeed("accepted") };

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
        getThreadShell: () =>
          options.gone === true
            ? Effect.succeed(null)
            : Ref.get(options.modes).pipe(Effect.map(shellOf)),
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
    run: (code: string, approver: CodeModeApprover = acceptAll) =>
      service.run({ threadId, code, approver }).pipe(Effect.map((output) => output.result)),
    runWithMedia: (code: string, approver: CodeModeApprover = acceptAll) =>
      service.run({ threadId, code, approver }),
  };
});

const layer = NodeServices.layer;

describe("CodeModeService", () => {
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
          const ask: CodeModeApprover["ask"] = ({ message }) =>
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
});
