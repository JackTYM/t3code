import { type CodeModeCall, CodeModeToolName } from "@t3tools/contracts/codeMode";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { approvalStateOf } from "./approvalState.ts";
import type { CodeModeApprover } from "./CodeModeService.ts";
import { decideMcp, summarizeMcp, type McpToolTarget } from "./mcp/mcpPolicy.ts";
import {
  accessOf,
  decide,
  isSearchCall,
  settleInside,
  summarizeCall,
  summarizeSearch,
  type PolicyDecision,
  type SettledDecision,
} from "./policy.ts";

const MESSAGE_MAX_CHARS = 300;

export const clipText = (text: string, max: number) =>
  text.length <= max ? text : text.slice(0, splitsSurrogatePair(text, max) ? max - 1 : max);

/** What a script sees thrown when a call is refused: `message` is the reason, written for the model. */
class CodeModeCallRefusedError extends Schema.TaggedError<CodeModeCallRefusedError>()(
  "CodeModeCallRefusedError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface PermissionBridge {
  /** Runs before every inner call. Fails with an Error whose message is shown to the script and the model. */
  readonly before: (call: {
    name: string;
    input: unknown;
    key: string;
  }) => Effect.Effect<void, CodeModeCallRefusedError>;
  /** Runs after every inner call, including interrupted ones. */
  readonly after: (
    call: { name: string; input: unknown; key: string },
    result:
      | { status: "success"; value: unknown }
      | { status: "failure"; error: unknown }
      | { status: "interrupted" },
  ) => Effect.Effect<void>;
  /** Snapshot for the result and the audit log, in admission order. */
  readonly calls: Effect.Effect<ReadonlyArray<CodeModeCall>>;
}

interface Entry {
  readonly key: string;
  readonly n: number;
  readonly tool: CodeModeCall["tool"];
  readonly access: CodeModeCall["access"];
  readonly target?: string;
  readonly summary: string;
  readonly decision?: CodeModeCall["decision"];
  readonly status?: CodeModeCall["status"];
  readonly message?: string;
  readonly startedAt?: number;
  readonly ms?: number;
}

const VERB: Record<CodeModeToolName, string> = {
  read: "read",
  glob: "list files in",
  grep: "search",
  bash: "run command",
  write: "write",
  edit: "edit",
  view: "view image",
};

const isToolName = Schema.is(CodeModeToolName);

/** Both calls the policy decides: a host tool, or a tool of one of the user's MCP servers. */
interface Subject {
  readonly tool: CodeModeCall["tool"];
  readonly access: CodeModeCall["access"];
  readonly target?: string;
  readonly summary: string;
  readonly verb: string;
  /** How the refusal messages name the call. */
  readonly label: string;
  readonly decide: (modes: {
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly readOnlySandbox: boolean;
  }) => PolicyDecision;
}

// Pure lookups of what a script can call: no file, command or network is touched, so nothing is
// approved, and with no row the call list stays closed for older clients.
const PURE_READS: ReadonlySet<string> = new Set(["search", "mcp_servers"]);

const errorMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null && "message" in error) {
    return typeof error.message === "string" ? error.message : "The call failed.";
  }
  return "The call failed.";
};

const oneLine = (text: string) => clipText(text.replace(/\s+/g, " ").trim(), MESSAGE_MAX_CHARS);

export const makePermissionBridge = Effect.fn("PermissionBridge.make")(function* (input: {
  readonly approver: CodeModeApprover;
  /** Read on EVERY call: the user may switch the thread's mode while a script waits. */
  readonly currentModes: Effect.Effect<{
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  }>;
  readonly readOnlySandbox: boolean;
  /** Checks the file arguments of a command proven read-only; absent means every such command asks. */
  readonly pathsInside?: (input: {
    readonly cwd: string | undefined;
    readonly paths: ReadonlyArray<string>;
    readonly repoWide: boolean;
  }) => Effect.Effect<boolean>;
  /** The user's MCP tools a script can call; anything else not a host tool is refused. */
  readonly mcp?: { readonly target: (callName: string) => McpToolTarget | undefined };
}) {
  const pathsInside = input.pathsInside ?? (() => Effect.succeed(false));
  const entries = yield* Ref.make<ReadonlyArray<Entry>>([]);
  // At most one approval card exists at a time, so the client can match an answer to its message.
  const asks = yield* Semaphore.make(1);

  const patch = (key: string, changes: Partial<Entry>) =>
    Ref.update(entries, (list) =>
      list.map((entry) => (entry.key === key ? { ...entry, ...changes } : entry)),
    );

  // A key already admitted keeps its place, so a repeated hook cannot add a second row.
  const admit = (key: string, subject: Subject) =>
    Ref.modify(entries, (list): [Entry, ReadonlyArray<Entry>] => {
      const existing = list.find((entry) => entry.key === key);
      if (existing !== undefined) return [existing, list];
      const entry: Entry = {
        key,
        n: list.length + 1,
        tool: subject.tool,
        access: subject.access,
        ...(subject.target === undefined ? {} : { target: subject.target }),
        summary: subject.summary,
      };
      return [entry, [...list, entry]];
    });

  const settle = (decision: PolicyDecision): Effect.Effect<SettledDecision> =>
    decision.kind === "allow-if-inside"
      ? pathsInside({ cwd: decision.cwd, paths: decision.paths, repoWide: decision.repoWide }).pipe(
          Effect.map((inside) => settleInside(decision, inside)),
        )
      : Effect.succeed(decision);

  const decideNow = (subject: Subject) =>
    input.currentModes.pipe(
      Effect.flatMap((modes) =>
        settle(subject.decide({ ...modes, readOnlySandbox: input.readOnlySandbox })),
      ),
    );

  const subjectOf = (call: { name: string; input: unknown }): Subject | undefined => {
    if (isToolName(call.name)) {
      const tool = call.name;
      return {
        tool,
        access: accessOf(tool),
        summary: summarizeCall(tool, call.input),
        verb: VERB[tool],
        label: `tools.${tool}`,
        decide: (modes) => decide(modes, { tool, input: call.input }),
      };
    }
    const mcp = input.mcp?.target(call.name);
    if (mcp === undefined) return undefined;
    return {
      tool: "mcp",
      access: mcp.readOnly && !mcp.openWorld ? "read" : "external",
      target: call.name,
      summary: summarizeMcp(mcp, call.input),
      verb: "call",
      label: mcp.expression,
      decide: (modes) => decideMcp(modes, mcp, call.input),
    };
  };

  const refuse = Effect.fnUntraced(function* (
    key: string,
    decision: "denied" | "declined",
    reason: string,
  ) {
    yield* patch(key, { decision, status: "skipped", message: oneLine(reason) });
    return yield* new CodeModeCallRefusedError({ reason });
  });

  const start = Effect.fnUntraced(function* (key: string, decision: "allowed" | "approved") {
    yield* patch(key, { decision, startedAt: yield* Clock.currentTimeMillis });
  });

  const before: PermissionBridge["before"] = Effect.fn("PermissionBridge.before")(function* (call) {
    if (PURE_READS.has(call.name)) {
      if (isSearchCall(call.name)) {
        yield* Effect.logInfo("code-mode.search", { summary: summarizeSearch(call.input) });
      }
      return;
    }
    const subject = subjectOf(call);
    if (subject === undefined) {
      return yield* new CodeModeCallRefusedError({ reason: `Unknown tool ${call.name}` });
    }
    const entry = yield* admit(call.key, subject);
    const decision = yield* decideNow(subject);
    if (decision.kind === "allow") return yield* start(call.key, "allowed");
    if (decision.kind === "deny") return yield* refuse(call.key, "denied", decision.reason);

    // The mode may change while this call waits its turn, so it is decided again with the permit.
    const outcome = yield* asks.withPermits(1)(
      Effect.gen(function* () {
        const latest = yield* decideNow(subject);
        if (latest.kind !== "ask") return latest;
        const answer = yield* input.approver.ask({
          state: approvalStateOf(call),
          // A multi-line question (a command, a file's contents) starts on its own line.
          message: `Script step ${entry.n}: ${subject.verb}${latest.question.includes("\n") ? ":\n" : " "}${latest.question}`,
        });
        return { kind: "answer" as const, answer };
      }),
    );

    if (outcome.kind === "allow") return yield* start(call.key, "allowed");
    if (outcome.kind === "deny") return yield* refuse(call.key, "denied", outcome.reason);
    switch (outcome.answer) {
      case "accepted": {
        // The card may have waited through a switch to plan mode or a read-only sandbox.
        const now = yield* decideNow(subject);
        if (now.kind === "deny") return yield* refuse(call.key, "denied", now.reason);
        return yield* start(call.key, "approved");
      }
      case "declined":
        return yield* refuse(
          call.key,
          "declined",
          `The user declined this ${subject.label} call. It did not run. Do not retry it; continue without it or ask the user what to do.`,
        );
      case "unconfirmed":
        return yield* refuse(
          call.key,
          "declined",
          `The approval could not be confirmed, so ${subject.label} did not run.`,
        );
      case "limit":
        return yield* refuse(
          call.key,
          "denied",
          `This script has already asked for approval as many times as one call can collect, so ${subject.label} did not run. Do the remaining steps in another script, or ask the user to switch to Full access.`,
        );
      case "asked":
      case "unavailable":
        return yield* refuse(
          call.key,
          "denied",
          `This client cannot ask the user to approve ${subject.label} from a script. It did not run. Ask the user to switch the thread to Full access, or do this step another way.`,
        );
    }
  });

  const after: PermissionBridge["after"] = Effect.fn("PermissionBridge.after")(
    function* (call, result) {
      const now = yield* Clock.currentTimeMillis;
      // A call refused in `before` already has its final record.
      yield* Ref.update(entries, (list) =>
        list.map((entry) => {
          if (entry.key !== call.key || entry.status !== undefined) return entry;
          return {
            ...entry,
            status:
              result.status === "success"
                ? "ok"
                : result.status === "failure"
                  ? "error"
                  : "interrupted",
            ...(result.status === "failure"
              ? { message: oneLine(errorMessage(result.error)) }
              : {}),
            ms: entry.startedAt === undefined ? 0 : now - entry.startedAt,
          };
        }),
      );
    },
  );

  const calls = Ref.get(entries).pipe(
    Effect.map((list) =>
      list.map((entry): CodeModeCall => ({
        n: entry.n,
        tool: entry.tool,
        access: entry.access,
        ...(entry.target === undefined ? {} : { target: entry.target }),
        summary: entry.summary,
        // Still waiting on an answer when the script ended: nobody approved it.
        decision: entry.decision ?? "denied",
        status: entry.status ?? "interrupted",
        ...(entry.message === undefined
          ? entry.decision === undefined
            ? { message: "The script ended before this call was approved." }
            : {}
          : { message: entry.message }),
        ms: entry.ms ?? 0,
      })),
    ),
  );

  return { before, after, calls } satisfies PermissionBridge;
});
