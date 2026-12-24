import { Namespace, Tool, toolError, toolExpression, type ToolError } from "@opencode/codemode";
import type { McpServerState } from "@t3tools/contracts/mcpServers";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { revealed } from "../policy.ts";
import { MCP_SCRIPT_LIMITS } from "./mcpLimits.ts";
import { keyServers, keyTools } from "./mcpNames.ts";
import type { McpToolTarget } from "./mcpPolicy.ts";
import type { McpScriptResult } from "./mcpResult.ts";

type JsonSchema = Tool.JsonSchema;
type ScriptTool = Tool.Tool<never> | Namespace.Namespace<never>;

/** What every MCP tool returns, as render-only JSON Schema. A tool without `output` returns nothing to the script. */
const MCP_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    text: { type: "string", description: "Text the tool returned." },
    data: { description: "The tool's structured result, when it sent one." },
    notes: {
      type: "array",
      items: { type: "string" },
      description: "What was left out of the result.",
    },
    truncated: { type: "boolean" },
  },
} as const;

// Renders `{ [key: string]: unknown }`. `additionalProperties: true` would render as no arguments
// at all, which would tell the model the tool takes none.
const OPEN_INPUT_SCHEMA: JsonSchema = { type: "object", additionalProperties: {} };

/**
 * The Claude CLI reports no input schemas, so every tool arrives as the placeholder
 * `{ type: "object" }` and renders open. A real object schema (one that lists `properties`) within
 * the size cap passes through; the renderer resolves `$ref` and does not validate.
 */
export function scriptInputSchema(inputSchema: unknown): JsonSchema {
  if (
    !Predicate.isObject(inputSchema) ||
    Array.isArray(inputSchema) ||
    inputSchema.type !== "object" ||
    !Predicate.isObject(inputSchema.properties)
  ) {
    return OPEN_INPUT_SCHEMA;
  }
  const size = Buffer.byteLength(JSON.stringify(inputSchema) ?? "");
  return size > MCP_SCRIPT_LIMITS.schemaMaxBytes ? OPEN_INPUT_SCHEMA : (inputSchema as JsonSchema);
}

const flatClip = (value: string, max: number) => {
  const flat = revealed(value, false).replace(/\s+/g, " ").trim();
  const points = [...flat];
  return points.length <= max ? flat : `${points.slice(0, max - 1).join("")}…`;
};

/** Third-party text shown to the model: flattened to one line and clipped. An empty one becomes the tool name. */
export function scriptDescription(tool: {
  readonly name: string;
  readonly description?: string;
}): string {
  const description = flatClip(tool.description ?? "", MCP_SCRIPT_LIMITS.descriptionMaxChars);
  return description === ""
    ? flatClip(tool.name, MCP_SCRIPT_LIMITS.descriptionMaxChars)
    : description;
}

// The adapter does return a description, but its facade type does not declare one.
type McpTool = ProviderAdapter.ProviderAdapterMcpTool & { readonly description?: string };

export interface McpServerSnapshot {
  readonly name: string;
  readonly state: McpServerState | "unavailable";
  readonly tools: ReadonlyArray<McpTool>;
}

export interface McpServerSummary {
  /** The `tools.<key>` namespace, or the key it would have had. */
  readonly key: string;
  readonly name: string;
  readonly state: McpServerState | "unavailable";
  readonly tools: number;
  /** Tools left out: app-only, ambiguous names, or over the cap. */
  readonly omitted?: number;
  /** One fixed sentence per state, never the server's own error text, which can echo headers. */
  readonly hint?: string;
}

export interface McpSurfaceParts {
  readonly tools: Readonly<Record<string, ScriptTool>>;
  readonly targets: ReadonlyMap<string, McpToolTarget>;
  readonly summaries: ReadonlyArray<McpServerSummary>;
}

const STATE_HINTS: Partial<Record<McpServerSummary["state"], string>> = {
  "needs-auth": "Needs a sign-in. The user can sign in from the thread's MCP servers list.",
  failed: "Failed to connect. The user can reconnect it from the thread's MCP servers list.",
  pending: "Still connecting. Try again in a moment.",
  unavailable: "Its tools could not be listed.",
};

// A tool an app alone may call is hidden from the model, matching `mcpAppToolCallableByApp`.
const modelCanCall = (meta: unknown) => {
  const visibility =
    Predicate.isObject(meta) && Predicate.isObject(meta.ui) ? meta.ui.visibility : undefined;
  return !Array.isArray(visibility) || visibility.includes("model");
};

// A tool that also says it is destructive contradicts itself, so it is not trusted as read-only.
const isReadOnly = (annotations: unknown) =>
  Predicate.isObject(annotations) &&
  annotations.readOnlyHint === true &&
  annotations.destructiveHint !== true;

const isOpenWorld = (annotations: unknown) =>
  Predicate.isObject(annotations) && annotations.openWorldHint === true;

const byName = <T extends { readonly name: string }>(left: T, right: T) =>
  left.name < right.name ? -1 : left.name > right.name ? 1 : 0;

const argumentsRecord = (input: unknown): Effect.Effect<Record<string, unknown>, ToolError> =>
  input === undefined || input === null
    ? Effect.succeed({})
    : Predicate.isObject(input) && !Array.isArray(input)
      ? Effect.succeed({ ...input })
      : Effect.fail(toolError("The arguments must be an object."));

const ServerSummarySchema = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  state: Schema.String,
  tools: Schema.Number,
  omitted: Schema.optionalKey(Schema.Number),
  hint: Schema.optionalKey(Schema.String),
});

export function buildMcpSurface(input: {
  readonly servers: ReadonlyArray<McpServerSnapshot>;
  /** Runs one call. Supplied by the bridge: semaphore, timeout, adapter, normalization. */
  readonly run: (
    target: McpToolTarget,
    args: Record<string, unknown>,
  ) => Effect.Effect<McpScriptResult, ToolError>;
}): McpSurfaceParts {
  // Built through `Object.fromEntries`: assigning a server key of `__proto__` would set a prototype.
  const toolEntries: Array<[string, ScriptTool]> = [];
  const targets = new Map<string, McpToolTarget>();
  const summaries: Array<McpServerSummary> = [];
  let remaining = MCP_SCRIPT_LIMITS.maxTools;

  for (const { key: serverKey, server } of keyServers(input.servers)) {
    const hint = STATE_HINTS[server.state];
    if (server.state !== "connected") {
      summaries.push({
        key: serverKey,
        name: server.name,
        state: server.state,
        tools: 0,
        ...(hint === undefined ? {} : { hint }),
      });
      continue;
    }

    const visible = server.tools.filter((tool) => modelCanCall(tool._meta));
    const { keyed } = keyTools(visible);
    const budget = Math.min(MCP_SCRIPT_LIMITS.maxToolsPerServer, remaining);
    const offered = keyed.toSorted((left, right) => byName(left.tool, right.tool)).slice(0, budget);
    remaining -= offered.length;

    const namespaceTools: Array<[string, Tool.Tool<never>]> = [];
    for (const { key: toolKey, tool } of offered) {
      const target: McpToolTarget = {
        name: `${serverKey}.${toolKey}`,
        expression: toolExpression(`${serverKey}.${toolKey}`),
        server: server.name,
        tool: tool.name,
        readOnly: isReadOnly(tool.annotations),
        openWorld: isOpenWorld(tool.annotations),
      };
      targets.set(target.name, target);
      namespaceTools.push([
        toolKey,
        Tool.make({
          description: scriptDescription(tool),
          input: scriptInputSchema(tool.inputSchema),
          output: MCP_OUTPUT_SCHEMA,
          execute: (args) =>
            argumentsRecord(args).pipe(Effect.flatMap((record) => input.run(target, record))),
        }),
      ]);
    }

    const omitted = server.tools.length - offered.length;
    summaries.push({
      key: serverKey,
      name: server.name,
      state: server.state,
      tools: offered.length,
      ...(omitted > 0 ? { omitted } : {}),
    });
    if (offered.length > 0) {
      toolEntries.push([
        serverKey,
        Namespace.make({
          description: `MCP server ${flatClip(server.name, 80)}`,
          tools: Object.fromEntries(namespaceTools),
        }),
      ]);
    }
  }

  if (summaries.length > 0) {
    toolEntries.push([
      "mcp_servers",
      Tool.make({
        description:
          "List the user's MCP servers: which are connected, how many tools each has, and why one is missing. Takes no arguments.",
        input: Schema.Struct({}),
        output: Schema.Struct({ servers: Schema.Array(ServerSummarySchema) }),
        execute: () => Effect.succeed({ servers: summaries }),
      }),
    ]);
  }
  return { tools: Object.fromEntries(toolEntries), targets, summaries };
}
