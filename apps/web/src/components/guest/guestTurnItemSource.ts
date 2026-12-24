import {
  applyCommandOutputFrame,
  EMPTY_COMMAND_OUTPUT,
} from "@t3tools/client-runtime/state/command-output";
import { GUEST_COMMAND_OUTPUT_ROUTE, GUEST_ITEM_ROUTE } from "@t3tools/contracts/guestShare";
import {
  OrchestrationV2CommandOutputFrame,
  OrchestrationV2GetTurnItemResult,
} from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-react";

import { MarkedText, translatableMessage } from "@t3tools/client-runtime/errors";

import type { TurnItemSource } from "../chat/timelineRowContext";
import { type GuestThreadRef, guestThreadQuery } from "./guestStream.logic";

/** What an expanded guest row says when it cannot read the item. */
class GuestItemReadError extends Schema.TaggedError<GuestItemReadError>()("GuestItemReadError", {
  message: Schema.String,
  i18nMessage: MarkedText,
}) {}

const decodeDetail = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2GetTurnItemResult));
const decodeFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2CommandOutputFrame),
);

const itemUrl = (route: string, ref: GuestThreadRef, itemId: string) =>
  `${route}?${guestThreadQuery(ref)}&item=${encodeURIComponent(itemId)}`;

/** `item` is null when the thread no longer has the item, or the share ended. */
async function fetchGuestItemDetail(
  ref: GuestThreadRef,
  itemId: string,
): Promise<OrchestrationV2GetTurnItemResult> {
  const response = await fetch(itemUrl(GUEST_ITEM_ROUTE, ref, itemId));
  if (response.status === 403) return { item: null };
  if (!response.ok) throw new Error(`Guest item request failed with ${response.status}.`);
  return decodeDetail(await response.json());
}

// Keys are JSON so a share, thread or item id can never run into the next part.
const guestItemDetailAtom = Atom.family((key: string) => {
  const [ref, itemId] = JSON.parse(key) as [GuestThreadRef, string, string];
  return Atom.make(
    Effect.tryPromise({
      try: () => fetchGuestItemDetail(ref, itemId),
      catch: () => new GuestItemReadError(translatableMessage(msg("Could not load this item."))),
    }),
  );
});

/** Ends after the frame of a settled command, so the browser does not reconnect to it. */
const guestCommandOutputAtom = Atom.family((key: string) => {
  const [ref, itemId] = JSON.parse(key) as [GuestThreadRef, string];
  const frames = Stream.callback<OrchestrationV2CommandOutputFrame, GuestItemReadError>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const source = new EventSource(itemUrl(GUEST_COMMAND_OUTPUT_ROUTE, ref, itemId));
        source.addEventListener("message", (message) => {
          const frame = decodeFrame(message.data);
          if (Option.isNone(frame)) return;
          Queue.offerUnsafe(queue, frame.value);
          if (!frame.value.running) {
            source.close();
            Queue.endUnsafe(queue);
          }
        });
        // A non-200 response closes the source for good: the share ended or the item is gone.
        source.addEventListener("error", () => {
          if (source.readyState === EventSource.CLOSED) {
            Queue.failCauseUnsafe(
              queue,
              Cause.fail(
                new GuestItemReadError(translatableMessage(msg("Output is no longer available."))),
              ),
            );
          }
        });
        return source;
      }),
      (source) => Effect.sync(() => source.close()),
    ),
  );
  // `scan` emits its seed first; skipping it keeps the row "loading" until the first frame.
  return Atom.make(
    frames.pipe(
      Stream.scan(() => EMPTY_COMMAND_OUTPUT, applyCommandOutputFrame),
      Stream.filter((view) => view !== EMPTY_COMMAND_OUTPUT),
    ),
  );
});

/** Expanded rows on the guest page read through the guest routes, with the page's share cookie. */
export const guestTurnItemSource = (ref: GuestThreadRef): TurnItemSource => ({
  detail: ({ itemId, revision }) => guestItemDetailAtom(JSON.stringify([ref, itemId, revision])),
  commandOutput: ({ itemId }) => guestCommandOutputAtom(JSON.stringify([ref, itemId])),
});
