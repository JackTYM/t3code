import type { NodeId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type * as DateTime from "effect/DateTime";

type FileChangeItem = Extract<OrchestrationV2TurnItem, { readonly type: "file_change" }>;

/** The fields of a `file_change.record` command the row is built from. */
interface FileChangeRecordCommand {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly turnItemId: TurnItemId;
  readonly fileName: string;
  readonly diffStr?: string | undefined;
}

/**
 * The row for one file a script changed, shaped like the row Claude's own Edit makes. Its ordinal
 * is only a placeholder: the event sink places every new turn item at the end of its run.
 */
export function recordedFileChangeItem(input: {
  readonly command: FileChangeRecordCommand;
  readonly providerThreadId: FileChangeItem["providerThreadId"];
  readonly providerTurnId: FileChangeItem["providerTurnId"];
  readonly ordinal: number;
  readonly now: DateTime.Utc;
}): FileChangeItem {
  const { command, now } = input;
  return {
    id: command.turnItemId,
    threadId: command.threadId,
    runId: command.runId,
    nodeId: command.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "file_change",
    fileName: command.fileName,
    ...(command.diffStr === undefined ? {} : { diffStr: command.diffStr }),
  };
}
