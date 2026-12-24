import {
  CommandId,
  type NodeId,
  type RunId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

/** One successful `tools.write` or `tools.edit`, as the host tool reports it. */
interface CodeModeFileChange {
  /** `ToolContext.key` of the call, `<scriptRunId>:<callId>`: stable, so a replay is not a second row. */
  readonly key: string;
  /** `displayPath` of the file: relative to the workspace root, absolute outside it. */
  readonly fileName: string;
  /** From `buildFileDiff`; absent when there is nothing to show. */
  readonly diff: string | undefined;
}

/** Records a change on the timeline. Never fails: the file is already written. */
export type FileChangeSink = (change: CodeModeFileChange) => Effect.Effect<void>;

/** Splits `<scriptRunId>:<callId>`; the call number is padded so ids sort in call order. */
function parseKey(key: string) {
  const split = key.lastIndexOf(":");
  const script = split === -1 ? key : key.slice(0, split);
  const call = split === -1 ? "" : key.slice(split + 1);
  return { script, call: /^\d+$/.test(call) ? call.padStart(4, "0") : call };
}

/** Turns the changes of one script run into `file_change` rows on the thread's timeline. */
export const makeFileChangeRecorder = Effect.fn("FileChangeRecorder.make")(function* (input: {
  readonly threadId: ThreadId;
  /** `shell.activeRunId`; null means there is no run to attach to and the sink does nothing. */
  readonly runId: RunId | null;
}) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const { threadId, runId } = input;
  const rootNode = yield* Ref.make<NodeId | null>(null);

  const findRootNode = Effect.fn("FileChangeRecorder.rootNode")(function* (activeRunId: RunId) {
    const known = yield* Ref.get(rootNode);
    if (known !== null) return known;
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      runIds: [activeRunId],
    });
    const found = runs[0]?.rootNodeId ?? null;
    if (found !== null) yield* Ref.set(rootNode, found);
    return found;
  });

  const record = Effect.fn("FileChangeRecorder.record")(function* (
    activeRunId: RunId,
    change: CodeModeFileChange,
  ) {
    const nodeId = yield* findRootNode(activeRunId);
    if (nodeId === null) {
      yield* Effect.logWarning("code-mode.file-change", {
        threadId,
        key: change.key,
        error: "The run has no root node.",
      });
      return;
    }
    const { script, call } = parseKey(change.key);
    yield* threads.dispatch({
      type: "file_change.record",
      commandId: CommandId.make(`command:code-mode:file-change:${change.key}`),
      threadId,
      runId: activeRunId,
      nodeId,
      turnItemId: TurnItemId.make(`turn-item:code-mode:file:${script}:${call}`),
      fileName: change.fileName,
      ...(change.diff === undefined ? {} : { diffStr: change.diff }),
    });
  });

  const sink: FileChangeSink = (change) =>
    runId === null
      ? Effect.void
      : // The file is already written: an interrupt must not land before its row is committed.
        Effect.uninterruptible(
          record(runId, change).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("code-mode.file-change", {
                threadId,
                key: change.key,
                error: Cause.pretty(cause),
              }),
            ),
          ),
        );
  return sink;
});
