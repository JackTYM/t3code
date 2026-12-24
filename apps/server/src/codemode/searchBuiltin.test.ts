import { CodeMode, Tool } from "@opencode/codemode";
import { expect, it } from "@effect/vitest";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";

import { makePermissionBridge } from "./PermissionBridge.ts";

const RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];
const INTERACTION_MODES: ReadonlyArray<ProviderInteractionMode> = ["default", "plan"];

const setup = Effect.fnUntraced(function* (
  options: {
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
    readonly readOnlySandbox?: boolean;
    readonly maxToolCalls?: number;
  } = {},
) {
  const asked: Array<string> = [];
  const ran: Array<string> = [];
  const bridge = yield* makePermissionBridge({
    approver: {
      ask: ({ message }) =>
        Effect.sync(() => {
          asked.push(message);
          return "declined" as const;
        }),
    },
    currentModes: Effect.succeed({
      runtimeMode: options.runtimeMode ?? "approval-required",
      interactionMode: options.interactionMode ?? "default",
    }),
    readOnlySandbox: options.readOnlySandbox ?? false,
  });
  const runtime = CodeMode.make({
    tools: {
      read: Tool.make({
        description: "Read a file",
        input: Schema.Struct({ path: Schema.String }),
        output: Schema.Struct({ text: Schema.String }),
        execute: ({ path }) => {
          ran.push(path);
          return Effect.succeed({ text: path });
        },
      }),
      bash: Tool.make({
        description: "Run a shell command",
        input: Schema.Struct({ command: Schema.String }),
        output: Schema.Struct({ stdout: Schema.String }),
        execute: ({ command }) => {
          ran.push(command);
          return Effect.succeed({ stdout: "" });
        },
      }),
    },
    limits: { maxToolCalls: options.maxToolCalls ?? 50 },
    hooks: { "tool.before": bridge.before, "tool.after": bridge.after },
  });
  return { asked, ran, bridge, runtime };
});

it.effect("search works as a function, as tools.search and with an options object", () =>
  Effect.gen(function* () {
    const { runtime, asked } = yield* setup();
    const paths = yield* runtime.execute(`return search("read").items.map((item) => item.path)`);
    expect(paths).toMatchObject({ ok: true, value: ["tools.read"] });
    const aliased = yield* runtime.execute(`return (await tools.search("shell")).items.length`);
    expect(aliased).toMatchObject({ ok: true, value: 1 });
    const options = yield* runtime.execute(`return search({ query: "", limit: 1 }).items.length`);
    expect(options).toMatchObject({ ok: true, value: 1 });
    expect(asked).toEqual([]);
  }),
);

it.effect("a malformed search is the library's own error, not a refusal from the bridge", () =>
  Effect.gen(function* () {
    const { runtime } = yield* setup();
    const result = yield* runtime.execute(`return search({ query: "x" }, 1)`);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("Unknown tool");
  }),
);

it.effect(
  "search never asks and leaves no row in every mode, plan and read-only sandbox included",
  () =>
    Effect.gen(function* () {
      for (const runtimeMode of RUNTIME_MODES) {
        for (const interactionMode of INTERACTION_MODES) {
          for (const readOnlySandbox of [false, true]) {
            const { runtime, asked, bridge } = yield* setup({
              runtimeMode,
              interactionMode,
              readOnlySandbox,
            });
            const result = yield* runtime.execute(`return search("read").items.length`);
            expect(result).toMatchObject({ ok: true, value: 1 });
            expect(asked).toEqual([]);
            expect(yield* bridge.calls).toEqual([]);
          }
        }
      }
    }),
);

it.effect("search counts toward the script's call limit", () =>
  Effect.gen(function* () {
    const { runtime } = yield* setup({ maxToolCalls: 3 });
    const result = yield* runtime.execute(`
      search("a"); search("b"); search("c");
      try { search("d"); return "not limited" } catch (error) { return error.message }
    `);
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && String(result.value)).not.toBe("not limited");
  }),
);

it.effect("only the exact name search is exempt; anything else unknown still fails closed", () =>
  Effect.gen(function* () {
    const { bridge } = yield* setup();
    for (const name of ["nope", "github.search", "Search", "tools.search", ""]) {
      const failure = yield* bridge
        .before({ name, input: {}, key: `run:${name}` })
        .pipe(Effect.flip);
      expect(failure.message).toBe(`Unknown tool ${name}`);
    }
    expect(yield* bridge.calls).toEqual([]);
  }),
);

it.effect("a refused host call keeps its row number when the script also searches", () =>
  Effect.gen(function* () {
    const { runtime, bridge, ran } = yield* setup({ interactionMode: "plan" });
    const result = yield* runtime.execute(`
      search("shell");
      await tools.read({ path: "a" });
      search("read");
      try { await tools.bash({ command: "rm x" }) } catch (error) { return error.message }
    `);
    expect(result.ok && String(result.value)).toContain("Plan mode");
    expect(ran).toEqual(["a"]);
    expect((yield* bridge.calls).map((call) => [call.n, call.tool, call.decision])).toEqual([
      [1, "read", "allowed"],
      [2, "bash", "denied"],
    ]);
  }),
);

it.effect("search leaves one audit line whose summary cannot carry control characters", () =>
  Effect.gen(function* () {
    const rows: Array<ReadonlyArray<unknown>> = [];
    const logger = Logger.make<unknown, void>(({ message }) => {
      rows.push(Array.isArray(message) ? message : [message]);
    });
    const { runtime } = yield* setup();
    yield* runtime
      .execute(`search("read\\nsecond line\\u202e"); search("");`)
      .pipe(Effect.provide(Logger.layer([logger])));
    const lines = rows.filter((row) => row[0] === "code-mode.search");
    expect(lines.map((row) => row[1])).toEqual([
      { summary: "read second line\\u{202e}" },
      { summary: "(browse)" },
    ]);
  }),
);
