import { toolError, type ToolError } from "@opencode/codemode";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Semaphore from "effect/Semaphore";

import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { MCP_SCRIPT_LIMITS } from "./mcpLimits.ts";
import { T3_MCP_SERVER_NAME } from "./mcpNames.ts";
import type { McpToolTarget } from "./mcpPolicy.ts";
import { normalizeMcpResult, scriptErrorText, type McpScriptResult } from "./mcpResult.ts";
import {
  buildMcpSurface,
  type McpServerSnapshot,
  type McpServerSummary,
  type McpSurfaceParts,
} from "./mcpToolDefs.ts";

/** What one script run can reach of the user's MCP servers. */
export interface McpScriptSurface {
  /** Spread into `CodeMode.make({ tools })`. Empty when there is nothing to offer. */
  readonly tools: McpSurfaceParts["tools"];
  /** The hook name (`github.create_issue`) to its target; `undefined` for anything not bridged. */
  readonly target: (callName: string) => McpToolTarget | undefined;
  /** For the audit log: names and counts, never arguments or results. */
  readonly servers: ReadonlyArray<McpServerSummary>;
}

export const EMPTY_MCP_SURFACE: McpScriptSurface = {
  tools: {},
  target: () => undefined,
  servers: [],
};

export class CodeModeMcpBridge extends Context.Service<
  CodeModeMcpBridge,
  {
    /**
     * Never fails. A thread that is gone, a stopped session, a provider without MCP control, a CLI
     * too old for `mcpApps`, a slow or failing status read: all give `EMPTY_MCP_SURFACE`.
     */
    readonly attach: (input: { readonly threadId: ThreadId }) => Effect.Effect<McpScriptSurface>;
  }
>()("t3/codemode/mcp/McpToolBridge/CodeModeMcpBridge") {}

/**
 * Only the `detail` the adapter wrote, which already cleaned the CLI's message; `cause` is the raw
 * CLI error and can echo request headers. The text may still come from a server, so invisible
 * characters are shown and its length is capped.
 */
const adapterFailureText = (error: unknown, target: McpToolTarget) => {
  if (Predicate.isTagged(error, "ProviderAdapterSessionStoppedError")) {
    return `The agent session ended, so ${target.expression} did not run.`;
  }
  if (Predicate.hasProperty(error, "detail") && typeof error.detail === "string") {
    return scriptErrorText(error.detail);
  }
  return `${target.expression} failed.`;
};

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;

  const resolve = Effect.fn("CodeModeMcpBridge.resolve")(function* (threadId: ThreadId) {
    const projection = yield* threadManagement.getThreadRecords(threadId, ["providerThreads"]);
    const providerThread =
      projection.providerThreads.find(
        (candidate) => candidate.id === projection.thread.activeProviderThreadId,
      ) ?? projection.providerThreads.at(-1);
    if (providerThread?.providerSessionId == null) return undefined;
    const runtime = Option.getOrUndefined(
      yield* providerSessions.get(providerThread.providerSessionId),
    );
    if (runtime?.mcpServers === undefined || runtime.mcpApps === undefined) return undefined;
    return { providerThread, control: runtime.mcpServers, apps: runtime.mcpApps } as const;
  });

  const empty = (reason: string) =>
    Effect.logWarning("code-mode.mcp.unavailable", { reason }).pipe(Effect.as(EMPTY_MCP_SURFACE));

  const attach = Effect.fn("CodeModeMcpBridge.attach")(function* (input: {
    readonly threadId: ThreadId;
  }) {
    const resolved = yield* resolve(input.threadId).pipe(Effect.orElseSucceed(() => undefined));
    if (resolved === undefined) return yield* empty("no-live-session");
    const { providerThread, control, apps } = resolved;

    const list = control.list({ providerThread }).pipe(
      Effect.map((listed) => (listed.status === "available" ? listed.servers : [])),
      Effect.orElseSucceed(() => []),
    );
    // Servers connect after the session starts, so a `pending` one gets one bounded wait.
    const readStatuses = Effect.gen(function* () {
      let servers = yield* list;
      for (
        let waited = 0;
        waited < MCP_SCRIPT_LIMITS.pendingWaitMs && servers.some((s) => s.state === "pending");
        waited += MCP_SCRIPT_LIMITS.pendingPollMs
      ) {
        yield* Effect.sleep(MCP_SCRIPT_LIMITS.pendingPollMs);
        servers = yield* list;
      }
      return servers;
    }).pipe(
      Effect.timeoutOrElse({
        duration: MCP_SCRIPT_LIMITS.pendingWaitMs + MCP_SCRIPT_LIMITS.discoveryBudgetMs,
        orElse: () => Effect.succeed([]),
      }),
    );

    const statuses = (yield* readStatuses).filter(
      (status) =>
        status.name !== T3_MCP_SERVER_NAME &&
        status.state !== "disabled" &&
        // A claude.ai connector the person never connected is not a server of theirs.
        !(status.state === "needs-auth" && status.scope === "claudeai"),
    );

    // One server that cannot list (prefix overlap, an old CLI) must not hide the others.
    // The budget is per server, so a slow one costs only itself.
    const listOne = (name: string) =>
      apps.listTools({ providerThread, server: name }).pipe(
        Effect.timeout(MCP_SCRIPT_LIMITS.discoveryBudgetMs),
        Effect.match({
          onSuccess: (tools): McpServerSnapshot => ({ name, state: "connected", tools }),
          onFailure: (): McpServerSnapshot => ({ name, state: "unavailable", tools: [] }),
        }),
        Effect.tap((snapshot) =>
          snapshot.state === "unavailable"
            ? Effect.logWarning("code-mode.mcp.unavailable", { reason: "list-tools-failed" })
            : Effect.void,
        ),
      );

    const snapshots = yield* Effect.forEach(
      statuses,
      (status) =>
        status.state === "connected"
          ? listOne(status.name)
          : Effect.succeed({ name: status.name, state: status.state, tools: [] }),
      { concurrency: 4 },
    );

    const gates = new Map<string, Semaphore.Semaphore>();
    for (const snapshot of snapshots) {
      if (snapshot.state === "connected") {
        gates.set(snapshot.name, Semaphore.makeUnsafe(MCP_SCRIPT_LIMITS.callsInFlightPerServer));
      }
    }

    const run = (
      target: McpToolTarget,
      args: Record<string, unknown>,
    ): Effect.Effect<McpScriptResult, ToolError> => {
      const call = apps
        .callTool({
          providerThread,
          server: target.server,
          tool: target.tool,
          arguments: args,
        })
        .pipe(
          Effect.mapError((error) => toolError(adapterFailureText(error, target))),
          Effect.timeoutOrElse({
            duration: MCP_SCRIPT_LIMITS.callTimeoutMs,
            orElse: () =>
              Effect.fail(
                toolError(
                  `${target.expression} did not answer within ${MCP_SCRIPT_LIMITS.callTimeoutMs / 1000} s. It may still be running on the server.`,
                ),
              ),
          }),
          Effect.flatMap((result: ProviderAdapter.ProviderAdapterMcpCallToolResult) => {
            const outcome = normalizeMcpResult(result, MCP_SCRIPT_LIMITS.resultMaxBytes);
            return outcome.ok
              ? Effect.succeed(outcome.value)
              : Effect.fail(toolError(outcome.message));
          }),
        );
      // The permit is held only while the call runs: approval happens earlier, in `tool.before`.
      const gate = gates.get(target.server);
      return gate === undefined ? call : gate.withPermits(1)(call);
    };

    const parts = buildMcpSurface({ servers: snapshots, run });
    return {
      tools: parts.tools,
      target: (callName) => parts.targets.get(callName),
      servers: parts.summaries,
    } satisfies McpScriptSurface;
  });

  return CodeModeMcpBridge.of({ attach });
});

export const layer = Layer.effect(CodeModeMcpBridge, make);
