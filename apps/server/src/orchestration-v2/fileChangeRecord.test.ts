import { describe, expect, it } from "@effect/vitest";
import {
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";

import { recordedFileChangeItem } from "./fileChangeRecord.ts";

const now = DateTime.makeUnsafe("2026-12-05T10:00:00.000Z");
const command = {
  threadId: ThreadId.make("thread:file-change"),
  runId: RunId.make("run:file-change"),
  nodeId: NodeId.make("node:root"),
  turnItemId: TurnItemId.make("turn-item:code-mode:file:script:0001"),
  fileName: "src/a.ts",
  diffStr: "--- src/a.ts\n+++ src/a.ts\n",
};
const placement = {
  providerThreadId: ProviderThreadId.make("provider-thread:file-change"),
  providerTurnId: ProviderTurnId.make("provider-turn:file-change"),
  ordinal: 41,
};

describe("recordedFileChangeItem", () => {
  it("is a settled file change of the run, with the diff it was given", () => {
    const item = recordedFileChangeItem({ command, ...placement, now });
    expect(item).toMatchObject({
      id: command.turnItemId,
      runId: command.runId,
      nodeId: command.nodeId,
      providerThreadId: placement.providerThreadId,
      providerTurnId: placement.providerTurnId,
      parentItemId: null,
      ordinal: 41,
      status: "completed",
      type: "file_change",
      fileName: "src/a.ts",
      diffStr: command.diffStr,
    });
    expect(item.startedAt).toBe(now);
    expect(item.completedAt).toBe(now);
  });

  it("omits the diff when there is none", () => {
    const item = recordedFileChangeItem({
      command: { ...command, diffStr: undefined },
      ...placement,
      now,
    });
    expect("diffStr" in item).toBe(false);
  });
});
