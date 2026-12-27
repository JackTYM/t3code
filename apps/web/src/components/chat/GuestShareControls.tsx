import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { GuestMessageId, GuestShareId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  GUEST_SHARE_MIN_TTL_MS,
  GUEST_SHARE_TTL_CHOICES_MS,
  GUEST_SHARE_TTL_MS,
  type ThreadGuestShare,
} from "@t3tools/contracts/guestShare";
import { msg, T, useGT, plural, part } from "gt-react";
import { CheckIcon, CopyIcon, UserIcon } from "lucide-react";
import { useState } from "react";
import * as Atom from "effect/reactivity/Atom";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useNowMinute } from "~/hooks/useNowMinute";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { cn } from "~/lib/utils";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { formatGuestExpiry } from "../guest/guestStream.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useAssetUrls } from "~/assets/assetUrls";
import { type ChatFileAttachment, isImageAttachment } from "../../types";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";
import { GuestMessageAttachments } from "./GuestMessageAttachments";
import { GuestMessageName, guestBubbleClassName } from "./guestMessageStyle";
import { guestShareDialog, openGuestShareDialog } from "./guestShareDialogState";
import { type Msg } from "gt-react";
import { useMessages } from "gt-react";

const NO_THREAD = Atom.make(null);
const selectGuestShare = (thread: EnvironmentThreadStructure | null) =>
  thread?.projection.thread.guestShare ?? null;

function useThreadGuestShare(threadRef: ScopedThreadRef | null): ThreadGuestShare | null {
  return useAtomValue(
    threadRef === null ? NO_THREAD : environmentThreadDetails.quietThreadAtom(threadRef),
    selectGuestShare,
  );
}

export function GuestShareDialogHost() {
  const request = useAtomValue(guestShareDialog.atom);
  if (request === null) return null;
  const close = () => guestShareDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <GuestShareDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

const TTL_LABEL: Record<(typeof GUEST_SHARE_TTL_CHOICES_MS)[number], string | Msg> = {
  [GUEST_SHARE_TTL_CHOICES_MS[0]]: msg("1 hour"),
  [GUEST_SHARE_TTL_CHOICES_MS[1]]: msg("24 hours"),
  [GUEST_SHARE_TTL_CHOICES_MS[2]]: msg("7 days"),
  [GUEST_SHARE_TTL_CHOICES_MS[3]]: msg("30 days"),
};
/** Leaves the current link's expiry as it is. */
const KEEP_EXPIRY = "keep";

type RequestState =
  | { readonly status: "idle" }
  | { readonly status: "creating" }
  | { readonly status: "saving" }
  | { readonly status: "created"; readonly url: string }
  | { readonly status: "failed"; readonly message: string };

function GuestShareDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const share = useThreadGuestShare(threadRef);
  const expired = useDeadlinePassed(share === null ? null : Date.parse(share.expiresAt));
  const activeShare = expired ? null : share;
  const nowMs = Date.parse(`${useNowMinute()}Z`);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const canCreate = useAtomValue(
    serverEnvironment.createGuestShare.permissionAtom(threadRef.environmentId),
  );
  const createGuestShare = useAtomCommand(serverEnvironment.createGuestShare, {
    reportFailure: false,
  });
  const updateGuestShare = useAtomCommand(threadEnvironment.updateGuestShare, {
    reportFailure: false,
  });
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "guest link",
      unavailableMessage: msg("Clipboard API is unavailable while copying guest link."),
      failureMessage: msg("Failed to copy guest link to the clipboard."),
    },
  });
  const [state, setState] = useState<RequestState>({ status: "idle" });
  const busy = state.status === "creating" || state.status === "saving";
  // Unset until the owner picks, so the form follows the link it describes.
  const [pickedAutoApprove, setAutoApprove] = useState<boolean | null>(null);
  const [pickedTtl, setTtl] = useState<string | null>(null);
  const autoApprove = pickedAutoApprove ?? activeShare?.autoApprove === true;
  const defaultTtl = activeShare === null ? String(GUEST_SHARE_TTL_MS) : KEEP_EXPIRY;
  const ttl =
    pickedTtl === KEEP_EXPIRY && activeShare === null ? defaultTtl : (pickedTtl ?? defaultTtl);
  const changed =
    activeShare !== null &&
    (autoApprove !== (activeShare.autoApprove === true) || ttl !== KEEP_EXPIRY);
  const ttlLabel = (value: string) => {
    if (value === KEEP_EXPIRY) {
      return activeShare === null ? "" : formatGuestExpiry(activeShare.expiresAt, nowMs, m);
    }
    const choice = GUEST_SHARE_TTL_CHOICES_MS.find((ms) => String(ms) === value);
    return choice === undefined ? "" : m(TTL_LABEL[choice]);
  };

  const fail = (cause: unknown, fallback: string) =>
    setState({ status: "failed", message: cause instanceof Error ? cause.message : fallback });

  const save = async () => {
    if (activeShare === null) return;
    setState({ status: "saving" });
    const result = await updateGuestShare({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        shareId: activeShare.id,
        autoApprove,
        ...(ttl === KEEP_EXPIRY ? {} : { ttlMs: Number(ttl) }),
      },
    });
    if (result._tag === "Success") onClose();
    else if (isAtomCommandInterrupted(result)) setState({ status: "idle" });
    else fail(squashAtomCommandFailure(result), gt`Could not change the guest link.`);
  };

  const create = async () => {
    setState({ status: "creating" });
    const result = await createGuestShare({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        autoApprove,
        ttlMs:
          ttl === KEEP_EXPIRY && activeShare !== null
            ? Math.max(GUEST_SHARE_MIN_TTL_MS, Date.parse(activeShare.expiresAt) - Date.now())
            : Number(ttl),
      },
    });
    if (result._tag === "Success") {
      setState({ status: "created", url: result.value.url });
      return;
    }
    if (isAtomCommandInterrupted(result)) {
      setState({ status: "idle" });
      return;
    }
    fail(squashAtomCommandFailure(result), gt`Could not create a guest link.`);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Share with guest</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              The guest sees the thread and its subagents as you do, including command output and
              the agent&apos;s reasoning.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {state.status === "created" ? (
            <div className="flex items-center gap-2">
              <Input
                data-broadcast-field
                readOnly
                aria-label={gt`Guest link`}
                value={state.url}
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button size="sm" variant="outline" onClick={() => copyToClipboard(state.url)}>
                {isCopied ? <CheckIcon /> : <CopyIcon />}
                {isCopied ? gt`Copied` : gt({ context: "verb, copy the link" })`Copy`}
              </Button>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex items-start justify-between gap-4">
                <div className="flex min-w-0 flex-col gap-1">
                  <Label htmlFor="guest-share-auto-approve">
                    <T>Run messages without approval</T>
                  </Label>
                  <p id="guest-share-auto-approve-hint" className="text-muted-foreground text-xs">
                    {autoApprove
                      ? gt`Their messages go straight to the agent, with this thread's permissions.`
                      : gt`Each message they send waits for you.`}
                  </p>
                </div>
                <Switch
                  id="guest-share-auto-approve"
                  aria-describedby="guest-share-auto-approve-hint"
                  checked={autoApprove}
                  disabled={!canOperate || busy}
                  onCheckedChange={setAutoApprove}
                />
              </div>
              <div className="flex items-center justify-between gap-4">
                <Label htmlFor="guest-share-expiry">
                  <T>Expires after</T>
                </Label>
                <div className="w-40 shrink-0">
                  <Select
                    value={ttl}
                    disabled={busy}
                    onValueChange={(value) => {
                      if (value) setTtl(value);
                    }}
                  >
                    <SelectTrigger id="guest-share-expiry" size="sm">
                      <SelectValue>{ttlLabel(ttl)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {[
                        ...(activeShare === null ? [] : [KEEP_EXPIRY]),
                        ...GUEST_SHARE_TTL_CHOICES_MS.map(String),
                      ].map((value) => (
                        <SelectItem key={value} value={value}>
                          {ttlLabel(value)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              </div>
              <p className="text-muted-foreground text-xs">
                {activeShare !== null
                  ? gt`A new link ends the current one.`
                  : gt`The link works in one browser.`}
              </p>
            </div>
          )}
          {state.status === "failed" ? (
            <p role="alert" className="text-destructive text-xs">
              {state.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          {state.status === "created" ? (
            <Button size="sm" onClick={onClose}>
              <T context="button that closes the dialog">Done</T>
            </Button>
          ) : (
            <>
              <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                variant={activeShare === null ? "default" : "outline"}
                onClick={() => void create()}
                disabled={!canCreate || busy}
              >
                {state.status === "creating"
                  ? gt`Creating...`
                  : activeShare === null
                    ? gt`Create link`
                    : gt`Create new link`}
              </Button>
              {activeShare === null ? null : (
                <Button
                  size="sm"
                  onClick={() => void save()}
                  disabled={!canCreate || !canOperate || !changed || busy}
                >
                  {state.status === "saving" ? gt`Saving...` : gt`Save changes`}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Header status for a shared thread, with the way to end the share. */
export function GuestShareIndicator({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const share = useThreadGuestShare(threadRef);
  if (share === null) return null;
  return (
    <div className="flex shrink-0 items-center gap-1 text-muted-foreground text-xs">
      <UserIcon aria-hidden className="size-3.5" />
      <GuestShareStatus share={share} />
      <Button size="xs" variant="ghost-muted" onClick={() => openGuestShareDialog(threadRef)}>
        <T context="verb, change the guest link">Edit</T>
      </Button>
      <StopSharingButton threadRef={threadRef} shareId={share.id} />
    </div>
  );
}

export function StopSharingButton({
  threadRef,
  shareId,
  onStopped,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly shareId: GuestShareId;
  readonly onStopped?: () => void;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const closeGuestShare = useOrchestrationCommand(threadEnvironment.closeGuestShare, {
    label: "stop guest share",
  });
  const [closing, setClosing] = useState(false);
  return (
    <Button
      size="xs"
      variant="ghost-muted"
      disabled={closing || !canOperate}
      onClick={async () => {
        setClosing(true);
        const result = await closeGuestShare({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, shareId },
        });
        setClosing(false);
        if (result._tag === "Success") onStopped?.();
        else if (!isAtomCommandInterrupted(result)) {
          toastManager.add(
            stackedThreadToast({ type: "error", title: gt`Could not stop sharing` }),
          );
        }
      }}
    >
      <T>Stop sharing</T>
    </Button>
  );
}

function GuestShareStatus({ share }: { readonly share: ThreadGuestShare }) {
  const gt = useGT();
  const expired = useDeadlinePassed(Date.parse(share.expiresAt));
  // The share stays on the thread after it expires, until the owner clears it.
  if (expired) {
    return (
      <span>
        <T>Guest link expired</T>
      </span>
    );
  }
  return (
    <span>
      {share.guestName !== null
        ? share.autoApprove === true
          ? gt`${{ guestName: share.guestName }} is a guest, no approval needed`
          : gt`${{ guestName: share.guestName }} is a guest`
        : gt`Guest link active`}
    </span>
  );
}

/**
 * A guest's messages wait at the end of the timeline until the owner sends or dismisses each one.
 * Sent ones then show in the timeline as normal user messages with the guest's name.
 */
export function GuestPendingMessages({
  threadRef,
  onImageExpand,
  onFileOpen,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
  readonly onFileOpen: (attachment: ChatFileAttachment) => void;
}) {
  const gt = useGT();
  const share = useThreadGuestShare(threadRef);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const resolveGuestMessage = useOrchestrationCommand(threadEnvironment.resolveGuestMessage, {
    label: "resolve guest message",
  });
  const [busyIds, setBusyIds] = useState<ReadonlySet<GuestMessageId>>(new Set());
  const pending = share?.messages.filter((message) => message.status === "pending") ?? [];
  // The files are the thread's attachments, which the owner's environment serves like any other.
  const images = pending.flatMap((message) => message.attachments ?? []).filter(isImageAttachment);
  const imageUrls = useAssetUrls(
    threadRef.environmentId,
    images.map((image) => ({ _tag: "attachment" as const, attachmentId: image.id })),
  );
  const imageUrlById = new Map(
    images.flatMap((image, index) => {
      const url = imageUrls[index];
      return url ? [[image.id, url] as const] : [];
    }),
  );
  if (share === null || pending.length === 0) return null;
  const guestName = share.guestName ?? gt`Guest`;
  const openImage = (attachment: ChatAttachment) => {
    const preview = buildExpandedImagePreview(
      images.map((image) => ({ ...image, previewUrl: imageUrlById.get(image.id) ?? "" })),
      attachment.id,
    );
    if (preview) onImageExpand(preview);
  };

  const resolve = async (guestMessageId: GuestMessageId, decision: "send" | "dismiss") => {
    setBusyIds((ids) => new Set(ids).add(guestMessageId));
    await resolveGuestMessage({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, guestMessageId, decision },
    });
    setBusyIds((ids) => {
      const next = new Set(ids);
      next.delete(guestMessageId);
      return next;
    });
  };

  return (
    <ol
      className="chat-content-lane flex flex-col gap-4 pb-4"
      aria-label={gt`${plural(
        { count: pending.length },
        {
          one: part`${{ count: pending.length }} guest message waiting`,
          other: part`${{ count: pending.length }} guest messages waiting`,
        },
      )}`}
      aria-live="polite"
    >
      {pending.map((message) => {
        const busy = busyIds.has(message.id);
        return (
          <li key={message.id} className="flex flex-col items-end gap-1">
            <GuestMessageName name={guestName} />
            <div
              className={cn(
                "flex min-w-0 max-w-[80%] flex-col gap-2 rounded-2xl p-3 text-foreground",
                guestBubbleClassName(true),
              )}
            >
              <GuestMessageAttachments
                attachments={message.attachments ?? []}
                imageUrl={(attachment) => imageUrlById.get(attachment.id)}
                onOpenImage={openImage}
                onOpenFile={onFileOpen}
              />
              {message.text ? (
                <p className="text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {message.text}
                </p>
              ) : null}
            </div>
            {canOperate ? (
              <div className="flex items-center gap-1 pe-1">
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={busy}
                  aria-label={gt`Dismiss message from ${{ guestName }}`}
                  onClick={() => void resolve(message.id, "dismiss")}
                >
                  <T>Dismiss</T>
                </Button>
                <Button
                  size="xs"
                  disabled={busy}
                  aria-label={gt`Send message from ${{ guestName }}`}
                  onClick={() => void resolve(message.id, "send")}
                >
                  <T>Send</T>
                </Button>
              </div>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
