// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalConsole:off globalConsoleInEffect:off globalJsonInEffect:off globalDate:off - Host-side demo: drives CodeModeService over a scratch repository and prints a report.
/**
 * `--offline` replays fixed tasks as one script and as one call at a time, with no model.
 * `--model <name> [--base-url <openai-compatible url>] [--task "..."]` lets a local model use
 * execute_script at full access; `--model scripted` plays a canned model to check the loop.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import { CodeModeToolkit } from "../src/mcp/toolkits/codeMode/tools.ts";
import { make } from "../src/codemode/CodeModeService.ts";
import { CodeModeMcpBridge, EMPTY_MCP_SURFACE } from "../src/codemode/mcp/McpToolBridge.ts";
import { HOST_TOOL_CATALOG } from "../src/codemode/hostTools.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../src/config.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as ProcessRunner from "../src/processRunner.ts";
import * as KnownWorkspaces from "../src/workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../src/workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../src/workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "../src/workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    offline: { type: "boolean", default: false },
    "base-url": { type: "string", default: "http://localhost:11434/v1" },
    model: { type: "string" },
    task: {
      type: "string",
      default:
        "List every TODO comment in the src folder as file:line, then tell me how many there are.",
    },
    files: { type: "string", default: "40" },
  },
});
const fileCount = Number(values.files);
const threadId = ThreadId.make("thread:codemode-demo");

// A thread in full access, whose workspace is whichever scratch repository is current.
const makeHarness = Effect.gen(function* () {
  const workspace = yield* Ref.make("");
  const services = Layer.mergeAll(
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: () =>
        Effect.succeed({
          id: threadId,
          projectId: "project:demo",
          worktreePath: null,
          deletedAt: null,
          runtimeMode: "full-access",
          interactionMode: "default",
        } as never),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: () =>
        Ref.get(workspace).pipe(
          Effect.map((workspaceRoot) => Option.some({ workspaceRoot } as never)),
        ),
    }),
    Layer.mock(WorkspaceFolders.WorkspaceFolders)({
      forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
    }),
    Layer.mock(CodeModeMcpBridge)({ attach: () => Effect.succeed(EMPTY_MCP_SURFACE) }),
  );
  const service = yield* make().pipe(Effect.provide(services));
  return { service, workspace };
});

const layerHost = Layer.mergeAll(
  WorkspaceFileSystem.layer.pipe(
    Layer.provide(
      Layer.mock(KnownWorkspaces.KnownWorkspaces)({ assertContains: () => Effect.void }),
    ),
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  ),
  WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer)),
  ProcessRunner.layer,
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-codemode-demo-state-" })),
  Layer.provideMerge(NodeServices.layer),
);

/** The same small TypeScript project every time: `fileCount` modules, TODOs, one failing check. */
const makeRepository = (): string => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-codemode-demo-")),
  );
  NodeFS.mkdirSync(NodePath.join(root, "src"));
  for (let index = 0; index < fileCount; index++) {
    const lines = [`export const value${index} = ${index};`];
    for (let line = 0; line < 50; line++) {
      lines.push(`export function foo${index}_${line}(input: number) { return input + ${line}; }`);
    }
    lines.push(`export const useFoo = () => foo${index}_0(value${index});`);
    lines.push(`export function foo(input: number) { return input * ${index}; }`);
    if (index % 3 === 0) lines.splice(10, 0, `// TODO: tighten the types of module ${index}`);
    NodeFS.writeFileSync(NodePath.join(root, "src", `module${index}.ts`), `${lines.join("\n")}\n`);
  }
  NodeFS.writeFileSync(
    NodePath.join(root, "check.sh"),
    `#!/bin/sh\nfor f in src/module1.ts src/module7.ts; do echo "FAIL $f: missing header"; done\nexit 1\n`,
  );
  return root;
};

const bytes = (value: unknown) =>
  Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value));

interface Measure {
  roundTrips: number;
  /** What the model writes: the script, or each call's arguments. */
  sentBytes: number;
  /** What comes back into its context. */
  receivedBytes: number;
}

type Call = (name: string, input: Record<string, unknown>) => Effect.Effect<unknown>;

interface Task {
  readonly name: string;
  /** One script, one round trip. */
  readonly script: string;
  /** The same work as a model would do it one tool call per round trip, reading each result first. */
  readonly stepwise: (call: Call) => Effect.Effect<void>;
  /** A fact both ways must reach, so a shortcut cannot win. */
  readonly outcome: (root: string, answer: unknown) => string;
}

const countTodos = (root: string) =>
  NodeFS.readdirSync(NodePath.join(root, "src"))
    .map((file) => NodeFS.readFileSync(NodePath.join(root, "src", file), "utf8"))
    .filter((text) => text.includes("TODO")).length;

const tasks: ReadonlyArray<Task> = [
  {
    name: "list every TODO with its file and line",
    script: `
      const found = await tools.grep({ pattern: "TODO", path: "src", limit: 500 })
      return found.matches.map((match) => match.path + ":" + match.line)
    `,
    stepwise: (call) => Effect.asVoid(call("grep", { pattern: "TODO", path: "src", limit: 500 })),
    outcome: (root) => `${countTodos(root)} files hold a TODO`,
  },
  {
    name: "total the lines of every TypeScript file",
    script: `
      const { matches } = await tools.glob({ pattern: "src/**/*.ts" })
      const files = await Promise.all(matches.map((path) => tools.read({ path, limit: 2000 })))
      return files.reduce((sum, file) => sum + file.totalLines, 0)
    `,
    stepwise: Effect.fnUntraced(function* (call) {
      const { matches } = (yield* call("glob", { pattern: "src/**/*.ts" })) as {
        matches: string[];
      };
      for (const path of matches) yield* call("read", { path, limit: 2000 });
    }),
    outcome: () => `${fileCount} files read`,
  },
  {
    name: "rename foo to renamedFoo in every file that has it",
    script: `
      const { files } = await tools.grep({ pattern: "function foo(", path: "src", outputMode: "files" })
      await Promise.all(files.map((path) =>
        tools.edit({ path, oldString: "function foo(", newString: "function renamedFoo(", replaceAll: true })))
      return files.length
    `,
    stepwise: Effect.fnUntraced(function* (call) {
      const { files } = (yield* call("grep", {
        pattern: "function foo(",
        path: "src",
        outputMode: "files",
      })) as { files: string[] };
      for (const path of files) {
        yield* call("read", { path, limit: 2000 });
        yield* call("edit", {
          path,
          oldString: "function foo(",
          newString: "function renamedFoo(",
          replaceAll: true,
        });
      }
    }),
    outcome: (root) => {
      const left = NodeFS.readdirSync(NodePath.join(root, "src")).filter((file) =>
        NodeFS.readFileSync(NodePath.join(root, "src", file), "utf8").includes("function foo("),
      ).length;
      return `${left} files still hold the old name`;
    },
  },
  {
    name: "run the checks and name the failing files",
    script: `
      const run = await tools.bash({ command: "sh check.sh" })
      return run.stdout.split("\\n").filter((line) => line.startsWith("FAIL")).map((line) => line.slice(5))
    `,
    stepwise: (call) => Effect.asVoid(call("bash", { command: "sh check.sh" })),
    outcome: () => "2 failing files named",
  },
];

const runOffline = Effect.gen(function* () {
  const { service, workspace } = yield* makeHarness;
  const approver = { ask: () => Effect.succeed("accepted" as const) };
  const run = (code: string) =>
    service.run({ threadId, code, approver }).pipe(Effect.map((output) => output.result));

  const rows: Array<{ name: string; scripted: Measure; stepwise: Measure; outcomes: string }> = [];
  for (const task of tasks) {
    const scriptedRoot = makeRepository();
    yield* Ref.set(workspace, scriptedRoot);
    const result = yield* run(task.script);
    if (!result.ok) throw new Error(`${task.name}: script failed: ${result.error?.message}`);
    const scripted: Measure = {
      roundTrips: 1,
      sentBytes: bytes(task.script),
      receivedBytes: bytes(result),
    };
    const scriptedOutcome = task.outcome(scriptedRoot, result.value);

    const stepwiseRoot = makeRepository();
    yield* Ref.set(workspace, stepwiseRoot);
    const stepwise: Measure = { roundTrips: 0, sentBytes: 0, receivedBytes: 0 };
    // Each step needs the previous answer, so the steps run one script call at a time.
    const stepwiseCall: Call = (name, input) => {
      stepwise.roundTrips += 1;
      stepwise.sentBytes += bytes({ name, input });
      return run(`return await tools.${name}(${JSON.stringify(input)})`).pipe(
        Effect.orDie,
        Effect.map((single) => {
          if (!single.ok) throw new Error(`${task.name}: ${name} failed: ${single.error?.message}`);
          // A native tool answers with its output alone.
          stepwise.receivedBytes += bytes(single.value);
          return single.value;
        }),
      );
    };
    yield* task.stepwise(stepwiseCall);
    const stepwiseOutcome = task.outcome(stepwiseRoot, undefined);

    if (scriptedOutcome !== stepwiseOutcome) {
      throw new Error(`${task.name}: outcomes differ: ${scriptedOutcome} vs ${stepwiseOutcome}`);
    }
    rows.push({ name: task.name, scripted, stepwise, outcomes: scriptedOutcome });
  }

  const catalogBytes = HOST_TOOL_CATALOG.reduce(
    (sum, tool) => sum + bytes(tool.description) + bytes(tool.signature),
    0,
  );
  const scriptToolBytes = bytes(CodeModeToolkit.tools.execute_script.description);

  const pad = (text: string | number, width: number) => String(text).padStart(width);
  console.log("\nCode Mode offline measurement (same host tools, same scratch repository)\n");
  console.log(
    `${"task".padEnd(52)} ${pad("trips s/c", 11)} ${pad("bytes s/c", 24)}   outcome   (s = one script, c = one call per round trip)`,
  );
  let scriptedTotal = 0;
  let stepwiseTotal = 0;
  let scriptedTrips = 0;
  let stepwiseTrips = 0;
  for (const row of rows) {
    const scriptedBytes = row.scripted.sentBytes + row.scripted.receivedBytes;
    const stepwiseBytes = row.stepwise.sentBytes + row.stepwise.receivedBytes;
    scriptedTotal += scriptedBytes;
    stepwiseTotal += stepwiseBytes;
    scriptedTrips += row.scripted.roundTrips;
    stepwiseTrips += row.stepwise.roundTrips;
    console.log(
      `${row.name.padEnd(52)} ${pad(`${row.scripted.roundTrips}/${row.stepwise.roundTrips}`, 11)} ${pad(`${scriptedBytes} / ${stepwiseBytes}`, 24)}   ${row.outcomes}`,
    );
  }
  console.log(
    `${"total".padEnd(52)} ${pad(`${scriptedTrips}/${stepwiseTrips}`, 11)} ${pad(`${scriptedTotal} / ${stepwiseTotal}`, 24)}`,
  );
  console.log(
    `\nTool definitions held in context: execute_script ${scriptToolBytes} bytes, six separate tools ${catalogBytes} bytes (signatures and descriptions only).`,
  );
  console.log(
    `Each model round trip also repeats the whole conversation so far; fewer trips saves that too. ~4 bytes per token.`,
  );
});

interface ChatMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content?: string | null;
  readonly tool_calls?: ReadonlyArray<{
    readonly id: string;
    readonly type: "function";
    readonly function: { readonly name: string; readonly arguments: string };
  }>;
  readonly tool_call_id?: string;
}

const SYSTEM_PROMPT =
  "You work in a code repository through one tool, execute_script. Write a short JavaScript program that does the whole job with the tools namespace, and return only the data needed. Then answer in one or two sentences.";

const scriptedModel = async (messages: ReadonlyArray<ChatMessage>): Promise<ChatMessage> =>
  messages.some((message) => message.role === "tool")
    ? { role: "assistant", content: "Done: the TODO locations are in the tool result above." }
    : {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: {
              name: "execute_script",
              arguments: JSON.stringify({ code: tasks[0]!.script }),
            },
          },
        ],
      };

const chat = (baseUrl: string, model: string) => async (messages: ReadonlyArray<ChatMessage>) => {
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages,
      tools: [
        {
          type: "function",
          function: {
            name: "execute_script",
            description: CodeModeToolkit.tools.execute_script.description,
            parameters: {
              type: "object",
              properties: { code: { type: "string", description: "The JavaScript program." } },
              required: ["code"],
            },
          },
        },
      ],
    }),
  });
  if (!response.ok)
    throw new Error(`${baseUrl} answered ${response.status}: ${await response.text()}`);
  const body = (await response.json()) as { choices: ReadonlyArray<{ message: ChatMessage }> };
  return body.choices[0]!.message;
};

const runLocalModel = Effect.gen(function* () {
  const model = values.model;
  if (model === undefined) throw new Error("Pass --model <name>, or --model scripted.");
  const { service, workspace } = yield* makeHarness;
  const root = makeRepository();
  yield* Ref.set(workspace, root);
  const complete = model === "scripted" ? scriptedModel : chat(values["base-url"], model);
  const approver = { ask: () => Effect.succeed("accepted" as const) };

  const messages: Array<ChatMessage> = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: values.task },
  ];
  let roundTrips = 0;
  let toolBytes = 0;
  for (let turn = 0; turn < 8; turn++) {
    const reply = yield* Effect.promise(() => complete(messages));
    roundTrips += 1;
    messages.push(reply);
    if (reply.tool_calls === undefined || reply.tool_calls.length === 0) {
      console.log(
        `\nModel (${model}) answered after ${roundTrips} round trips, ${toolBytes} bytes of tool results:\n`,
      );
      console.log(reply.content ?? "");
      return;
    }
    for (const call of reply.tool_calls) {
      const code = (JSON.parse(call.function.arguments) as { code?: string }).code ?? "";
      console.log(`\n[round trip ${roundTrips}] execute_script:\n${code}`);
      const { result } = yield* service.run({ threadId, code, approver });
      const content = JSON.stringify(result);
      toolBytes += bytes(content);
      console.log(
        `-> ${result.ok ? "ok" : `failed: ${result.error?.message}`}, ${result.calls.length} inner calls`,
      );
      messages.push({ role: "tool", tool_call_id: call.id, content });
    }
  }
  console.log("\nStopped after 8 round trips without a final answer.");
});

const main = values.offline ? runOffline : runLocalModel;
await Effect.runPromise(
  main.pipe(Effect.scoped, Effect.provide(Layer.merge(layerHost, Logger.layer([])))),
);
