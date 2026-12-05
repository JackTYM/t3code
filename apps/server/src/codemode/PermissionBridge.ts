import {
  type CodeModeCall,
  CodeModeToolName,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { CodeModeApprover } from "./CodeModeService.ts";
import { accessOf, decide, summarizeCall } from "./policy.ts";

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
  readonly tool: CodeModeToolName;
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
};

const isToolName = Schema.is(CodeModeToolName);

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
}) {
  const entries = yield* Ref.make<ReadonlyArray<Entry>>([]);
  // At most one approval card exists at a time, so the client can match an answer to its message.
  const asks = yield* Semaphore.make(1);

  const patch = (key: string, changes: Partial<Entry>) =>
    Ref.update(entries, (list) =>
      list.map((entry) => (entry.key === key ? { ...entry, ...changes } : entry)),
    );

  // A key already admitted keeps its place, so a repeated hook cannot add a second row.
  const admit = (key: string, tool: CodeModeToolName, callInput: unknown) =>
    Ref.modify(entries, (list): [Entry, ReadonlyArray<Entry>] => {
      const existing = list.find((entry) => entry.key === key);
      if (existing !== undefined) return [existing, list];
      const entry: Entry = {
        key,
        n: list.length + 1,
        tool,
        summary: summarizeCall(tool, callInput),
      };
      return [entry, [...list, entry]];
    });

  const decideNow = (tool: CodeModeToolName, callInput: unknown) =>
    input.currentModes.pipe(
      Effect.map((modes) =>
        decide({ ...modes, readOnlySandbox: input.readOnlySandbox }, { tool, input: callInput }),
      ),
    );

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
    if (!isToolName(call.name)) {
      return yield* new CodeModeCallRefusedError({ reason: `Unknown tool ${call.name}` });
    }
    const tool = call.name;
    const entry = yield* admit(call.key, tool, call.input);
    const decision = yield* decideNow(tool, call.input);
    if (decision.kind === "allow") return yield* start(call.key, "allowed");
    if (decision.kind === "deny") return yield* refuse(call.key, "denied", decision.reason);

    // The mode may change while this call waits its turn, so it is decided again with the permit.
    const outcome = yield* asks.withPermits(1)(
      Effect.gen(function* () {
        const latest = yield* decideNow(tool, call.input);
        if (latest.kind !== "ask") return latest;
        const answer = yield* input.approver.ask({
          state: `code-mode:${call.key}`,
          // A multi-line question (a command, a file's contents) starts on its own line.
          message: `Script step ${entry.n}: ${VERB[tool]}${latest.question.includes("\n") ? ":\n" : " "}${latest.question}`,
        });
        return { kind: "answer" as const, answer };
      }),
    );

    if (outcome.kind === "allow") return yield* start(call.key, "allowed");
    if (outcome.kind === "deny") return yield* refuse(call.key, "denied", outcome.reason);
    switch (outcome.answer) {
      case "accepted":
        return yield* start(call.key, "approved");
      case "declined":
        return yield* refuse(
          call.key,
          "declined",
          `The user declined this tools.${tool} call. It did not run. Do not retry it; continue without it or ask the user what to do.`,
        );
      case "unconfirmed":
        return yield* refuse(
          call.key,
          "declined",
          `The approval could not be confirmed, so tools.${tool} did not run.`,
        );
      case "asked":
      case "unavailable":
        return yield* refuse(
          call.key,
          "denied",
          `This client cannot ask the user to approve tools.${tool} from a script. It did not run. Ask the user to switch the thread to Full access, or do this step another way.`,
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
        access: accessOf(entry.tool),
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
