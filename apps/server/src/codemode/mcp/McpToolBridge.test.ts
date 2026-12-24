import { CodeMode } from "@opencode/codemode";
import { describe, expect, it } from "@effect/vitest";
import { ProviderSessionId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { McpServerStatus } from "@t3tools/contracts/mcpServers";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as McpToolBridge from "./McpToolBridge.ts";

const threadId = ThreadId.make("thread-mcp");
const providerThreadId = ProviderThreadId.make("provider-thread-mcp");
const providerSessionId = ProviderSessionId.make("provider-session-mcp");

const status = (
  name: string,
  state: McpServerStatus["state"],
  scope: string | null = "user",
): McpServerStatus => ({ name, state, scope, version: null, error: null, host: null });

const echoTool = { name: "echo", inputSchema: { type: "object" } };

interface Fake {
  readonly list?: () => ReadonlyArray<McpServerStatus>;
  readonly tools?: Readonly<Record<string, ReadonlyArray<unknown> | "fail">>;
  readonly callTool?: ProviderAdapter.ProviderAdapterMcpApps["callTool"];
  readonly listTools?: ProviderAdapter.ProviderAdapterMcpApps["listTools"];
  readonly runtime?: "none" | "no-apps" | "no-servers" | "live";
  readonly threadLookup?: "ok" | "fails";
  readonly onList?: () => void;
}

const makeBridge = (fake: Fake) => {
  const runtimeKind = fake.runtime ?? "live";
  const control = {
    list: () =>
      Effect.sync(() => {
        fake.onList?.();
        return { status: "available", servers: fake.list?.() ?? [] } as const;
      }),
  };
  const apps = {
    listTools:
      fake.listTools ??
      (({ server }: { server: string }) => {
        const tools = fake.tools?.[server] ?? [echoTool];
        return tools === "fail"
          ? Effect.fail(
              new ProviderAdapter.ProviderAdapterSessionStoppedError({
                driver: "claudeAgent" as never,
              }),
            )
          : Effect.succeed(tools as ReadonlyArray<ProviderAdapter.ProviderAdapterMcpTool>);
      }),
    callTool: fake.callTool ?? (() => Effect.succeed({ content: [{ type: "text", text: "ok" }] })),
  };
  const runtime = {
    ...(runtimeKind === "no-servers" ? {} : { mcpServers: control }),
    ...(runtimeKind === "no-apps" ? {} : { mcpApps: apps }),
  } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;
  return McpToolBridge.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            fake.threadLookup === "fails"
              ? Effect.fail(new Error("gone") as never)
              : Effect.succeed({
                  thread: { activeProviderThreadId: providerThreadId },
                  providerThreads: [{ id: providerThreadId, providerSessionId }],
                } as never),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          get: () => Effect.succeed(runtimeKind === "none" ? Option.none() : Option.some(runtime)),
        }),
      ),
    ),
  );
};

const attach = Effect.gen(function* () {
  return yield* (yield* McpToolBridge.CodeModeMcpBridge).attach({ threadId });
});

const withBridge = <A, E>(fake: Fake, body: Effect.Effect<A, E, McpToolBridge.CodeModeMcpBridge>) =>
  body.pipe(Effect.provide(makeBridge(fake)));

const keysOf = (surface: McpToolBridge.McpScriptSurface) => Object.keys(surface.tools).sort();
const executeScript = (surface: McpToolBridge.McpScriptSurface, code: string) =>
  CodeMode.make({ tools: surface.tools }).execute(code);

/** Advances the clock in steps so chained sleeps (a poll loop) each get to run. */
const advance = Effect.fnUntraced(function* (millis: number, step = 100) {
  for (let elapsed = 0; elapsed < millis; elapsed += step) {
    yield* TestClock.adjust(step);
    yield* Effect.yieldNow;
  }
});

describe("CodeModeMcpBridge.attach discovery", () => {
  it.effect.each([
    { label: "the thread is gone", fake: { threadLookup: "fails" } },
    { label: "no provider session is live", fake: { runtime: "none" } },
    { label: "the provider has no MCP control", fake: { runtime: "no-servers" } },
    { label: "the CLI cannot call tools for apps", fake: { runtime: "no-apps" } },
  ] as const satisfies ReadonlyArray<{ readonly label: string; readonly fake: Fake }>)(
    "offers nothing when $label",
    ({ fake }) =>
      withBridge(
        { ...fake, list: () => [status("github", "connected")] },
        Effect.gen(function* () {
          expect(yield* attach).toBe(McpToolBridge.EMPTY_MCP_SURFACE);
        }),
      ),
  );

  it.effect("never bridges T3's own server or a disabled one, and summarizes the rest", () =>
    withBridge(
      {
        list: () => [
          status("t3-code", "connected"),
          status("github", "connected"),
          status("off", "disabled"),
          status("linear", "needs-auth"),
          status("kicad", "failed"),
          status("claude.ai Gmail", "needs-auth", "claudeai"),
          status("claude.ai Calendar", "connected", "claudeai"),
        ],
      },
      Effect.gen(function* () {
        const surface = yield* attach;
        expect(keysOf(surface)).toEqual(["claude_ai_Calendar", "github", "mcp_servers"]);
        expect(surface.servers.map((server) => [server.name, server.state])).toEqual([
          ["claude.ai Calendar", "connected"],
          ["github", "connected"],
          ["kicad", "failed"],
          ["linear", "needs-auth"],
        ]);
        expect(surface.target("github.echo")).toMatchObject({ server: "github", tool: "echo" });
        expect(surface.target("t3-code.echo")).toBeUndefined();
        expect(surface.target("github.nope")).toBeUndefined();
      }),
    ),
  );

  it.effect("marks a server whose tools cannot be listed and keeps the others", () =>
    withBridge(
      {
        list: () => [status("good", "connected"), status("bad", "connected")],
        tools: { bad: "fail" },
      },
      Effect.gen(function* () {
        const surface = yield* attach;
        expect(surface.servers.map((server) => [server.name, server.state])).toEqual([
          ["bad", "unavailable"],
          ["good", "connected"],
        ]);
        expect(keysOf(surface)).toEqual(["good", "mcp_servers"]);
      }),
    ),
  );

  it.effect("picks up a pending server that connects within the wait", () => {
    let state: McpServerStatus["state"] = "pending";
    return withBridge(
      { list: () => [status("slow", state)] },
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(attach);
        yield* advance(1_000);
        state = "connected";
        yield* advance(1_000);
        const surface = yield* Fiber.join(fiber);
        expect(keysOf(surface)).toEqual(["mcp_servers", "slow"]);
      }),
    );
  });

  it.effect("reports a server that never connects as pending after one bounded wait", () => {
    let lists = 0;
    return withBridge(
      { list: () => [status("slow", "pending")], onList: () => (lists += 1) },
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(attach);
        yield* advance(3_500);
        const surface = yield* Fiber.join(fiber);
        expect(surface.servers).toMatchObject([{ name: "slow", state: "pending" }]);
        expect(surface.servers[0]?.hint).toContain("Still connecting");
        expect(lists).toBeLessThanOrEqual(8);
      }),
    );
  });

  it.effect("drops only the server whose tool list takes longer than the discovery budget", () =>
    withBridge(
      {
        list: () => [status("quick", "connected"), status("stuck", "connected")],
        listTools: ({ server }) =>
          server === "stuck"
            ? Effect.sleep("10 seconds").pipe(Effect.as([echoTool]))
            : Effect.succeed([echoTool]),
      },
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(attach);
        yield* advance(3_500);
        const surface = yield* Fiber.join(fiber);
        expect(surface.servers.map((server) => [server.name, server.state])).toEqual([
          ["quick", "connected"],
          ["stuck", "unavailable"],
        ]);
        expect(keysOf(surface)).toEqual(["mcp_servers", "quick"]);
      }),
    ),
  );

  it.effect(
    "reads the status again on every attach, so a dropped server is not served from cache",
    () => {
      let lists = 0;
      return withBridge(
        { list: () => [status("github", "connected")], onList: () => (lists += 1) },
        Effect.gen(function* () {
          yield* attach;
          yield* TestClock.adjust("5 seconds");
          yield* attach;
          expect(lists).toBe(2);
        }),
      );
    },
  );
});

describe("CodeModeMcpBridge calls", () => {
  const seen: Array<{ server: string; tool: string; arguments: Record<string, unknown> }> = [];
  const github = { list: () => [status("github", "connected")] };
  const protocolError = (detail: string, cause?: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: "claudeAgent" as never,
      detail,
      cause,
    });

  const errorOf = (surface: McpToolBridge.McpScriptSurface) =>
    executeScript(surface, `try { await tools.github.echo({}) } catch (e) { return e.message }`);

  it.effect("calls the adapter with the original server and tool names and the arguments", () =>
    withBridge(
      {
        list: () => [status("claude.ai Gmail", "connected", "claudeai")],
        tools: { "claude.ai Gmail": [{ name: "search.threads", inputSchema: { type: "object" } }] },
        callTool: (input) => {
          seen.push({ server: input.server, tool: input.tool, arguments: input.arguments });
          return Effect.succeed({ content: [{ type: "text", text: "found" }] });
        },
      },
      Effect.gen(function* () {
        const surface = yield* attach;
        const result = yield* executeScript(
          surface,
          `return await tools.claude_ai_Gmail.search_threads({ query: "from:me" })`,
        );
        expect(result).toMatchObject({ ok: true, value: { text: "found" } });
        expect(seen.at(-1)).toEqual({
          server: "claude.ai Gmail",
          tool: "search.threads",
          arguments: { query: "from:me" },
        });
      }),
    ),
  );

  it.effect("throws the text of a tool that reports an error", () =>
    withBridge(
      {
        ...github,
        callTool: () =>
          Effect.succeed({
            content: [{ type: "text", text: "the stub refuses on purpose" }],
            isError: true,
          }),
      },
      Effect.gen(function* () {
        const result = yield* errorOf(yield* attach);
        expect(result).toMatchObject({ ok: true, value: "the stub refuses on purpose" });
      }),
    ),
  );

  it.effect("shows the adapter's own sentence and never the cause, which can echo headers", () =>
    withBridge(
      {
        ...github,
        callTool: () =>
          Effect.fail(
            protocolError(
              "A Claude deny rule may cover mcp__github__echo, so it was not called.",
              new Error("request failed: Authorization: Bearer secret-token"),
            ),
          ),
      },
      Effect.gen(function* () {
        const result = yield* errorOf(yield* attach);
        expect(result).toMatchObject({
          ok: true,
          value: "A Claude deny rule may cover mcp__github__echo, so it was not called.",
        });
        expect(JSON.stringify(result)).not.toContain("secret-token");
      }),
    ),
  );

  it.effect("keeps the adapter's text for a failed call, with newlines, and never the cause", () =>
    withBridge(
      {
        ...github,
        callTool: () =>
          Effect.fail(
            protocolError(
              "The MCP call failed: Error: No booted simulator found\nBoot one first.",
              new Error("Authorization: Bearer secret-token"),
            ),
          ),
      },
      Effect.gen(function* () {
        const result = yield* errorOf(yield* attach);
        expect(result).toMatchObject({
          ok: true,
          value: "The MCP call failed: Error: No booted simulator found\nBoot one first.",
        });
        expect(JSON.stringify(result)).not.toContain("secret-token");
      }),
    ),
  );

  it.effect("shows invisible characters in the adapter's text", () =>
    withBridge(
      {
        ...github,
        callTool: () => Effect.fail(protocolError("a\u202eb\u200bc", new Error("x"))),
      },
      Effect.gen(function* () {
        expect(yield* errorOf(yield* attach)).toMatchObject({
          ok: true,
          value: "a\\u{202e}b\\u{200b}c",
        });
      }),
    ),
  );

  it.effect("cuts a very long adapter detail at 1000 characters", () =>
    withBridge(
      { ...github, callTool: () => Effect.fail(protocolError("e".repeat(5_000), new Error("x"))) },
      Effect.gen(function* () {
        const result = yield* errorOf(yield* attach);
        expect([...(result as { value: string }).value]).toHaveLength(1_001);
      }),
    ),
  );

  it.effect("throws the structured content of an error that sent no text", () =>
    withBridge(
      {
        ...github,
        callTool: () =>
          Effect.succeed({ content: [], isError: true, structuredContent: { error: "E_SIM" } }),
      },
      Effect.gen(function* () {
        expect(yield* errorOf(yield* attach)).toMatchObject({
          ok: true,
          value: '{"error":"E_SIM"}',
        });
      }),
    ),
  );

  it.effect("says the session ended when it did", () =>
    withBridge(
      {
        ...github,
        callTool: () =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterSessionStoppedError({
              driver: "claudeAgent" as never,
            }),
          ),
      },
      Effect.gen(function* () {
        expect(yield* errorOf(yield* attach)).toMatchObject({
          ok: true,
          value: "The agent session ended, so tools.github.echo did not run.",
        });
      }),
    ),
  );

  it.effect("gives a plain sentence for a failure that carries no detail of its own", () =>
    withBridge(
      {
        ...github,
        callTool: () =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterEnsureThreadError({
              driver: "claudeAgent" as never,
              threadId,
              cause: new Error("Authorization: Bearer secret-token"),
            }),
          ),
      },
      Effect.gen(function* () {
        const result = yield* errorOf(yield* attach);
        expect(result).toMatchObject({ ok: true, value: "tools.github.echo failed." });
        expect(JSON.stringify(result)).not.toContain("secret-token");
      }),
    ),
  );

  it.effect("stops waiting for a call that never answers, after 120 seconds", () =>
    withBridge(
      { ...github, callTool: () => Effect.never },
      Effect.gen(function* () {
        const surface = yield* attach;
        const fiber = yield* Effect.forkChild(errorOf(surface));
        yield* advance(119_000, 1_000);
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* advance(2_000, 1_000);
        const result = yield* Fiber.join(fiber);
        expect(result).toMatchObject({
          ok: true,
          value:
            "tools.github.echo did not answer within 120 s. It may still be running on the server.",
        });
      }),
    ),
  );

  it.effect("runs at most four calls to one server at once while another server proceeds", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const saturated = yield* Deferred.make<void>();
      let inFlight = 0;
      let peak = 0;
      let started = 0;
      return yield* withBridge(
        {
          list: () => [status("a", "connected"), status("b", "connected")],
          callTool: ({ server }) =>
            Effect.gen(function* () {
              if (server === "b") return { content: [{ type: "text", text: "b done" }] };
              started += 1;
              inFlight += 1;
              peak = Math.max(peak, inFlight);
              if (inFlight === 4) yield* Deferred.succeed(saturated, undefined);
              yield* Deferred.await(release).pipe(
                Effect.ensuring(Effect.sync(() => (inFlight -= 1))),
              );
              return { content: [{ type: "text", text: "a done" }] };
            }),
        },
        Effect.gen(function* () {
          const surface = yield* attach;
          const fiber = yield* Effect.forkChild(
            executeScript(
              surface,
              `
              const results = await Promise.all([
                ...Array.from({ length: 12 }, (_, index) => tools.a.echo({ index })),
                tools.b.echo({}),
              ]);
              return results[12].text;
              `,
            ),
          );
          yield* Deferred.await(saturated);
          expect(started).toBe(4);
          yield* Deferred.succeed(release, undefined);
          const result = yield* Fiber.join(fiber);
          expect(result).toMatchObject({ ok: true, value: "b done" });
          expect(peak).toBe(4);
          expect(started).toBe(12);
        }),
      );
    }),
  );
});
