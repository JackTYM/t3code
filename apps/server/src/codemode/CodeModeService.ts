import * as NodeV8 from "node:v8";

import { CodeMode } from "@opencode/codemode";
import type { CodeModeCall, CodeModeScriptResult } from "@t3tools/contracts/codeMode";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import type { Approval } from "../mcp/McpClientInput.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { threadWorkspaceRoot } from "../project/threadWorkspaceRoot.ts";
import type * as ServerConfig from "../config.ts";
import type * as ProcessRunner from "../processRunner.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { makeFileChangeRecorder } from "./FileChangeRecorder.ts";
import { makeHostTools } from "./hostTools.ts";
import { CODE_MODE_LIMITS, type CodeModeLimits } from "./limits.ts";
import { CodeModeMcpBridge } from "./mcp/McpToolBridge.ts";
import {
  makeMediaCollector,
  MEDIA_LIMITS,
  summarizeImages,
  type MediaAttachment,
} from "./media.ts";
import { codeDigestOf } from "./approvalState.ts";
import {
  makeRunHost,
  type Asker,
  type Parking,
  type RunAnswer,
  type RunReply,
} from "./ParkedRuns.ts";
import { clipText, makePermissionBridge } from "./PermissionBridge.ts";
import { makeShellPathCheck } from "./shellPaths.ts";
import { pointAtSource } from "./syntaxHint.ts";

/** How the bridge asks a person. The run host builds it over the request's approver; tests pass a fake. */
export type CodeModeApprover = Asker<RunAnswer>;

interface CodeModeRequest {
  readonly threadId: ThreadId;
  /** The caller's provider session; a run belongs to the session it started in. */
  readonly sessionId?: string;
  /** The provider's id of the tool call, so a steer can end this call and leave its script running. */
  readonly callId?: string | undefined;
  /** From the request's `requestState`: continues the parked run of that token instead of starting one. */
  readonly continuation?: { readonly token: string };
  /**
   * Asks over THIS request. A client that cannot be asked over a live session is asked by ending
   * the call with the question ("asked"); the run then waits for the call that brings the answer.
   */
  readonly approver: Asker<Approval>;
}

/** Runs `code`, or picks up the script an earlier call left running. */
export type CodeModeRunInput = CodeModeRequest &
  (
    | { readonly code: string; readonly resume?: undefined }
    | {
        readonly code?: undefined;
        readonly resume: { readonly token: string; readonly stop: boolean };
      }
  );

/** The script's result, and the pictures it viewed: those travel as image blocks beside the JSON. */
export interface CodeModeRunOutput {
  readonly result: CodeModeScriptResult;
  readonly media: ReadonlyArray<MediaAttachment>;
  /** The question left in the request is this call's answer; `result` is a placeholder nobody reads. */
  readonly asked?: true;
}

/** The thread, its workspace, or the run is gone: nothing was executed. Mapped to OrchestratorMcpFailure by the handler. */
export class CodeModeUnavailableError extends Schema.TaggedError<CodeModeUnavailableError>()(
  "CodeModeUnavailableError",
  { reason: Schema.String },
) {}

export class CodeModeService extends Context.Service<
  CodeModeService,
  {
    /** Runs one script. A script that fails, is denied, or times out is a RESULT (`ok: false`), not an error. */
    readonly run: (
      input: CodeModeRunInput,
    ) => Effect.Effect<CodeModeRunOutput, CodeModeUnavailableError>;
  }
>()("t3/codemode/CodeModeService") {}

type Requirements =
  | ThreadManagementService.ThreadManagementService
  | CodeModeMcpBridge
  | ProjectService.ProjectService
  | WorkspaceFolders.WorkspaceFolders
  | WorkspaceFileSystem.WorkspaceFileSystem
  | WorkspaceEntries.WorkspaceEntries
  | ProcessRunner.ProcessRunner
  | ServerConfig.ServerConfig
  | FileSystem.FileSystem
  | Path.Path;

const SHORT_MESSAGE_CHARS = 80;
// A few bytes for the quotes, the marker and the `truncated` flag the cut adds.
const CUT_SLACK_BYTES = 128;

const unavailable = (reason: string) => new CodeModeUnavailableError({ reason });

const LOST_RUN_MESSAGE =
  "This script was waiting for your approval and cannot continue: the server restarted, the wait ended, or it was already answered. Calls it made before that point already ran; check their effects before running it again.";

const LOST_HANDOFF_MESSAGE =
  "This script run is not available: its result was already returned, it was stopped, or the server restarted. Calls it made already ran; check their effects before running it again.";

const HANDED_OFF_NOTE =
  "The user sent a message, so this call returned early. The script is still running and has no result yet. Deal with the message first. Then call this tool with only `resume` set to this id to wait for the result; add `stop: true` to end the script instead. Do not start the same script again.";

const handedOff = (token: string): CodeModeRunOutput => ({
  result: {
    ok: true,
    value: { stillRunning: true, resume: token, note: HANDED_OFF_NOTE },
    calls: [],
    durationMs: 0,
  },
  media: [],
});

/** A script that did not run (or no longer runs) to an end, told to the model as a result. */
const failed = (message: string): CodeModeRunOutput => ({
  result: { ok: false, error: { kind: "ExecutionFailure", message }, calls: [], durationMs: 0 },
  media: [],
});

const ASKED: CodeModeRunOutput = { ...failed("Waiting for approval."), asked: true };

class CodeModeHeapExceededError extends Schema.TaggedError<CodeModeHeapExceededError>()(
  "CodeModeHeapExceededError",
  { budgetBytes: Schema.Number },
) {}

/**
 * Fails once the heap has grown `budgetBytes` past where it stood at the start. The interpreter
 * runs in time slices on this thread, so a runaway allocation still lets this poll fire. The
 * baseline never moves, not even while a call waits on a person: the rest of the script keeps
 * running then (a `Promise.all` branch), and each wait would otherwise forgive what came before it.
 */
const exceedsHeapBudget = Effect.fn("CodeModeService.exceedsHeapBudget")(function* (
  budgetBytes: number,
  pollMs: number,
) {
  const baseline = NodeV8.getHeapStatistics().used_heap_size;
  while (NodeV8.getHeapStatistics().used_heap_size - baseline <= budgetBytes) {
    yield* Effect.sleep(pollMs);
  }
  return yield* new CodeModeHeapExceededError({ budgetBytes });
});

const byteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

const truncateUtf8 = (text: string, maxBytes: number) => {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  // A cut inside a multi-byte character decodes to U+FFFD; drop it.
  return bytes.subarray(0, Math.max(0, maxBytes)).toString("utf8").replace(/�+$/u, "");
};

/**
 * Keeps the whole serialized result under `cap`, cheapest loss first: long call messages, then
 * the value, then the logs. The call list itself was already capped by the caller.
 */
const fitResult = (result: CodeModeScriptResult, cap: number): CodeModeScriptResult => {
  if (byteLength(result) <= cap) return result;

  const briefCalls: ReadonlyArray<CodeModeCall> = result.calls.map((call) =>
    call.message === undefined
      ? call
      : { ...call, message: clipText(call.message, SHORT_MESSAGE_CHARS) },
  );
  const brief = { ...result, calls: briefCalls };
  if (byteLength(brief) <= cap) return brief;

  let fitted: CodeModeScriptResult = brief;
  if (brief.value !== undefined) {
    const { value, ...rest } = brief;
    const text = JSON.stringify(value);
    let room = cap - byteLength(rest) - CUT_SLACK_BYTES;
    do {
      fitted = {
        ...rest,
        value: `${truncateUtf8(text, Math.max(0, room))}...[cut to fit the result limit]`,
        truncated: true,
      };
      room = Math.floor(room * 0.8);
    } while (byteLength(fitted) > cap && room > 0);
    if (byteLength(fitted) <= cap) return fitted;
  }

  if (fitted.logs !== undefined) {
    const { logs, ...rest } = fitted;
    let room = cap - byteLength({ ...rest, logs: [] }) - CUT_SLACK_BYTES;
    const kept: Array<string> = [];
    for (const line of logs) {
      room -= Buffer.byteLength(JSON.stringify(line)) + 1;
      if (room < 0) break;
      kept.push(line);
    }
    return { ...rest, logs: kept, truncated: true };
  }
  return fitted;
};

export const make = Effect.fn("CodeModeService.make")(function* (
  options: {
    /** Tests shrink the timeout and call count; production passes nothing. */
    readonly limits?: { -readonly [Key in keyof CodeModeLimits]?: number };
    /** Tests stand in for the host tools; production uses `makeHostTools`. */
    readonly makeTools?: typeof makeHostTools;
  } = {},
) {
  const limits = { ...CODE_MODE_LIMITS, ...options.limits };
  const makeTools = options.makeTools ?? makeHostTools;
  const context = yield* Effect.context<Requirements>();
  const host = yield* makeRunHost<CodeModeRunOutput>();
  // Stopping a turn removes the card a parked script waits on; without this it would hold its slot
  // until the wait limit.
  const sessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  if (Option.isSome(sessions)) {
    yield* sessions.value.onTurnStopped(host.releaseThread);
    yield* sessions.value.onToolHandOff(host.handOff);
  }
  const scope = yield* Effect.scope;

  // The agent usually collects a handed-off script itself. If its turn ends first, nothing would
  // wake it, so it is told once the thread is idle. A message during the turn would be a steer.
  const tellWhenIdle = Effect.fn("CodeModeService.tellWhenIdle")(function* (
    threadId: ThreadId,
    token: string,
  ) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    while (true) {
      const shell = yield* threads.getThreadShell(threadId);
      const waiting = yield* host.uncollected(token);
      if (waiting === undefined || shell === null) return;
      if (shell.deletedAt !== null || shell.archivedAt !== null) return;
      if (shell.activeRunId !== null) {
        yield* threads.waitForThread({
          projectId: shell.projectId,
          threadId,
          runId: shell.activeRunId,
          timeoutMs: limits.scriptTimeoutMs,
        });
        // The wait also returns while a run stays active on a question to the person.
        yield* Effect.sleep("1 second");
        continue;
      }
      const key = `${token}:${waiting.state}:${waiting.asks}`;
      const finished = waiting.state === "finished";
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:code-mode-script:${key}`),
        threadId,
        messageId: MessageId.make(`message:code-mode-script:${key}`),
        text: `The script you left running ${finished ? "ended" : "needs the user's approval to go on"}. Call execute_script with only resume "${token}" to ${finished ? "read its result" : "ask for it"}.`,
        notification: {
          source: { kind: "background_task" },
          outcome: finished ? "completed" : "unknown",
          summary: finished ? "Script finished" : "Script needs approval",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      return;
    }
  });
  const onUncollected = (threadId: ThreadId, token: string) =>
    tellWhenIdle(threadId, token).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("code-mode.script-notice", { threadId, cause: Cause.pretty(cause) }),
      ),
      Effect.provideContext(context),
      Effect.forkIn(scope),
      Effect.asVoid,
    );

  // The cwd first (relative paths resolve against it), then the task-folder worktrees. Real paths,
  // because containment compares against what the filesystem resolves.
  const workspace = Effect.fn("CodeModeService.workspace")(function* (threadId: ThreadId) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const folders = yield* WorkspaceFolders.WorkspaceFolders;
    const fileSystem = yield* FileSystem.FileSystem;
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(() => unavailable("The thread could not be read.")));
    if (shell === null || shell.deletedAt !== null) {
      return yield* unavailable("This thread no longer exists.");
    }
    const cwd = yield* threadWorkspaceRoot(threadId);
    if (cwd === undefined) return yield* unavailable("This thread has no workspace folder.");
    const realCwd = yield* fileSystem
      .realPath(cwd)
      .pipe(Effect.mapError(() => unavailable("The thread's workspace folder is missing.")));
    const extra = yield* folders
      .forThread({ projectId: shell.projectId, worktreePath: shell.worktreePath })
      .pipe(
        Effect.map((found) => found.extraRoots),
        Effect.orElseSucceed(() => []),
      );
    const realExtra = yield* Effect.forEach(extra, (root) =>
      fileSystem.realPath(root).pipe(Effect.option),
    );
    const roots: [string, ...Array<string>] = [
      realCwd,
      ...new Set(
        realExtra.flatMap((root) => Option.toArray(root)).filter((root) => root !== realCwd),
      ),
    ];
    return { roots, shell };
  });

  // The run's own fiber: it outlives the request that started it when a question ends that request.
  const execute = Effect.fn("CodeModeService.execute")(function* (
    input: {
      readonly threadId: ThreadId;
      readonly code: string;
      readonly roots: readonly [string, ...Array<string>];
      readonly shell: OrchestrationV2ThreadShell;
    },
    run: {
      readonly token: string;
      readonly approver: CodeModeApprover;
      readonly parking: Parking;
    },
  ) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const { roots, shell } = input;
    const media = yield* makeMediaCollector();
    const onFileChange = yield* makeFileChangeRecorder({
      threadId: input.threadId,
      runId: shell.activeRunId,
    });
    const hostTools = yield* makeTools({ roots, media, onFileChange });
    const mcp = yield* (yield* CodeModeMcpBridge).attach({ threadId: input.threadId });
    // A host tool wins a name clash, so a server can never stand in for `read` or `bash`.
    const tools = { ...mcp.tools, ...hostTools };

    // A failed read keeps the last modes seen: they are what the person last chose.
    const lastModes = yield* Ref.make({
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
    });
    const currentModes = threads.getThreadShell(input.threadId).pipe(
      Effect.flatMap((latest) =>
        latest === null
          ? Ref.get(lastModes)
          : Ref.updateAndGet(lastModes, () => ({
              runtimeMode: latest.runtimeMode,
              interactionMode: latest.interactionMode,
            })),
      ),
      Effect.catch(() => Ref.get(lastModes)),
    );

    // The adapter keeps this tool off in a read-only sandbox.
    const bridge = yield* makePermissionBridge({
      approver: run.approver,
      currentModes,
      readOnlySandbox: false,
      pathsInside: yield* makeShellPathCheck(roots),
      mcp,
    });
    const runtime = CodeMode.make({
      tools,
      limits: {
        timeoutMs: limits.scriptTimeoutMs,
        maxToolCalls: limits.maxToolCalls,
        maxOutputBytes: limits.maxOutputBytes,
      },
      // Flat keys: a nested `hooks.tool.before` is silently ignored by the library.
      hooks: { "tool.before": bridge.before, "tool.after": bridge.after },
    });

    const startedAt = yield* Clock.currentTimeMillis;
    // The time spent waiting on a person is theirs, not the script's.
    const elapsed = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      return Math.max(0, now - startedAt - (yield* Ref.get(run.parking.parkedMs)));
    });

    // An interrupted run (the person stopped the turn) is audited too.
    const audit = Effect.fnUntraced(function* (exit: Exit.Exit<CodeMode.Result | undefined>) {
      const calls = yield* bridge.calls;
      for (const call of calls) {
        yield* Effect.logInfo("code-mode.call", {
          threadId: input.threadId,
          n: call.n,
          tool: call.tool,
          ...(call.target === undefined ? {} : { target: call.target }),
          access: call.access,
          decision: call.decision,
          status: call.status,
          ms: call.ms,
        });
      }
      yield* Effect.logInfo("code-mode.run", {
        threadId: input.threadId,
        ok: Exit.isSuccess(exit) && exit.value?.ok === true,
        calls: calls.length,
        mcpServers: mcp.servers.length,
        durationMs: yield* elapsed,
      });
    });

    // The run's id is the token the client echoes, so a call's key names the run it belongs to.
    const interpreted = runtime
      .program(input.code, undefined, { runId: run.token })
      .run()
      .pipe(
        Effect.map((ended): CodeMode.Result =>
          ended.ok === "suspended"
            ? {
                ok: false,
                error: {
                  kind: "ExecutionFailure",
                  message: "The program suspended, which isn't supported here.",
                },
                toolCalls: [],
              }
            : ended,
        ),
      );

    // `undefined` is a run the watchdog stopped.
    const outcome = yield* Effect.raceFirst(
      interpreted,
      exceedsHeapBudget(limits.heapGrowthBytes, limits.heapPollMs),
    ).pipe(
      Effect.catchTags({ CodeModeHeapExceededError: () => Effect.undefined }),
      Effect.onExit(audit),
    );
    const durationMs = yield* elapsed;
    const allCalls = yield* bridge.calls;
    const listed = allCalls.slice(0, limits.callsListed);

    const attachments = yield* media.attachments;
    // Pictures share the budget of a tool result with the JSON, so the JSON gets less.
    const resultCap =
      attachments.length === 0
        ? limits.resultBytes
        : Math.min(limits.resultBytes, MEDIA_LIMITS.resultBytesWithImages);

    const shared = {
      ...(attachments.length === 0 ? {} : { images: summarizeImages(attachments) }),
      ...(outcome?.logs === undefined ? {} : { logs: outcome.logs }),
      ...(outcome?.truncated === undefined ? {} : { truncated: outcome.truncated }),
      calls: listed,
      ...(allCalls.length > listed.length ? { callsOmitted: allCalls.length - listed.length } : {}),
      durationMs,
    };
    if (outcome === undefined) {
      return {
        result: fitResult(
          {
            ok: false,
            error: {
              kind: "MemoryLimitExceeded",
              message: `The script used more than ${Math.round(limits.heapGrowthBytes / 1024 / 1024)} MB of memory and was stopped. Process the data in smaller pieces.`,
            },
            ...shared,
          },
          resultCap,
        ),
        media: attachments,
      } satisfies CodeModeRunOutput;
    }
    const result: CodeModeScriptResult = outcome.ok
      ? {
          ok: true,
          value: outcome.value,
          ...(outcome.warnings === undefined ? {} : { warnings: outcome.warnings }),
          ...shared,
        }
      : { ok: false, error: pointAtSource(input.code, outcome.error), ...shared };
    return { result: fitResult(result, resultCap), media: attachments } satisfies CodeModeRunOutput;
  });

  const run = Effect.fn("CodeModeService.run")(function* (input: CodeModeRunInput) {
    const sessionId = input.sessionId ?? "";
    const { callId, code, resume, threadId } = input;
    if (
      input.continuation === undefined &&
      resume?.stop === true &&
      (yield* host.stop(threadId, resume.token))
    ) {
      return failed("The script was stopped. Calls it made before that point already ran.");
    }
    const token = input.continuation?.token ?? resume?.token;
    let reply: RunReply<CodeModeRunOutput>;
    if (token === undefined && code !== undefined) {
      const { roots, shell } = yield* workspace(threadId);
      reply = yield* host
        .start({
          threadId,
          sessionId,
          codeDigest: codeDigestOf(code),
          callId,
          approver: input.approver,
          body: (parked) =>
            execute({ threadId, code, roots, shell }, parked).pipe(Effect.provideContext(context)),
          onDefect: () => failed("The script runner stopped unexpectedly."),
          onUncollected: (uncollected) => onUncollected(threadId, uncollected),
        })
        .pipe(Effect.mapError((error) => unavailable(error.reason)));
    } else {
      reply = yield* host
        .continue({
          token: token ?? "",
          threadId,
          callId,
          approver: input.approver,
          ...(code === undefined ? {} : { echo: { sessionId, codeDigest: codeDigestOf(code) } }),
        })
        .pipe(
          Effect.catchTags({
            ScriptRunLostError: () =>
              Effect.succeed<RunReply<CodeModeRunOutput>>({
                _tag: "Finished",
                value: failed(code === undefined ? LOST_HANDOFF_MESSAGE : LOST_RUN_MESSAGE),
              }),
          }),
        );
    }
    if (reply._tag === "Asked") return ASKED;
    return reply._tag === "HandedOff" ? handedOff(reply.token) : reply.value;
  }, Effect.provideContext(context));

  return CodeModeService.of({ run });
});

export const layer = Layer.effect(CodeModeService, make());
