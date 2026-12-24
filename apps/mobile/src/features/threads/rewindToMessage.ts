/* oxlint-disable t3code/no-untranslated-copy -- fork-only copy, not localized */
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { RewindTarget } from "@t3tools/client-runtime/state/thread-rewind";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { mSource as m } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import type { ThreadFeedMessage } from "@t3tools/client-runtime/work-log/thread-feed";
import { mergeComposerDraftContent } from "../../state/use-composer-drafts";

/** Asks before rewinding; only a ready checkpoint offers to put the files back as well. */
export function confirmRewind(
  message: Pick<ThreadFeedMessage, "attachments">,
  target: RewindTarget,
  onChoose: (restoreFiles: boolean) => void,
) {
  const attachmentNote =
    message.attachments.length > 0 ? " Its attachments are not put back in the composer." : "";
  const body = `This removes the message and everything after it from the conversation, and puts the message back in the composer.${attachmentNote}`;
  if (!target.filesRestorable) {
    Dialog.confirm({
      title: "Edit from here?",
      message: body,
      confirmText: "Edit message",
      destructive: true,
      onConfirm: () => onChoose(false),
    });
    return;
  }
  Dialog.alert("Edit from here?", body, [
    { text: "Cancel", style: "cancel" },
    { text: "Keep my files", onPress: () => onChoose(false) },
    { text: "Restore files too", style: "destructive", onPress: () => onChoose(true) },
  ]);
}

/**
 * Rewinds the thread to before `message`, then puts its text back in the composer draft. The
 * draft is untouched when the rewind fails.
 */
export async function rewindToMessage(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draftKey: string;
  readonly message: Pick<ThreadFeedMessage, "text" | "context">;
  readonly target: RewindTarget;
  readonly restoreFiles: boolean;
  readonly revert: (value: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly threadId: ThreadId;
      readonly turnCount: number;
      readonly restoreFiles: boolean;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
}): Promise<boolean> {
  const result = await input.revert({
    environmentId: input.environmentId,
    input: {
      threadId: input.threadId,
      turnCount: input.target.turnCount,
      restoreFiles: input.restoreFiles,
    },
  });
  if (result._tag === "Failure") {
    if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        "Could not edit message",
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? "Please try again.",
      );
    }
    return false;
  }
  await mergeComposerDraftContent(input.draftKey, {
    text: input.message.text,
    ...(input.message.context === undefined ? {} : { context: input.message.context }),
    attachments: [],
  });
  return true;
}
