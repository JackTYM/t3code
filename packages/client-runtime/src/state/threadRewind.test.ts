import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveRewindTargetsByRunId } from "./threadRewind.ts";

const SCOPE = CheckpointScopeId.make("scope");

function run(ordinal: number, status: OrchestrationV2Run["status"]): OrchestrationV2Run {
  return { id: RunId.make(`run-${ordinal}`), ordinal, status } as OrchestrationV2Run;
}

function checkpoint(
  ordinal: number | null,
  overrides: Partial<OrchestrationV2Checkpoint> = {},
): OrchestrationV2Checkpoint {
  return {
    id: CheckpointId.make(`checkpoint-${ordinal ?? "start"}`),
    threadId: ThreadId.make("thread"),
    scopeId: SCOPE,
    runId: ordinal === null ? null : RunId.make(`run-${ordinal}`),
    nodeId: NodeId.make("node"),
    parentCheckpointId: null,
    ordinalWithinScope: ordinal ?? 0,
    appRunOrdinal: ordinal,
    ref: CheckpointRef.make(`ref-${ordinal ?? "start"}`),
    status: "ready",
    files: [],
    capturedAt: DateTime.makeUnsafe("2026-10-26T09:30:00.123+11:00"),
    ...overrides,
  } as OrchestrationV2Checkpoint;
}

function derive(input: {
  runs: ReadonlyArray<OrchestrationV2Run>;
  checkpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
}) {
  return deriveRewindTargetsByRunId({ ...input, checkpointScopes: [] });
}

describe("deriveRewindTargetsByRunId", () => {
  it("rewinds a run to the previous run's checkpoint", () => {
    const targets = derive({
      runs: [run(1, "completed"), run(2, "completed"), run(3, "completed")],
      checkpoints: [checkpoint(null), checkpoint(1), checkpoint(2), checkpoint(3)],
    });
    expect(targets.get(RunId.make("run-1"))).toEqual({ turnCount: 0, filesRestorable: true });
    expect(targets.get(RunId.make("run-2"))).toEqual({ turnCount: 1, filesRestorable: true });
    expect(targets.get(RunId.make("run-3"))).toEqual({ turnCount: 2, filesRestorable: true });
  });

  it("keeps a failed run editable when the run before it has a checkpoint", () => {
    const targets = derive({
      runs: [run(33, "completed"), run(34, "failed"), run(35, "failed")],
      checkpoints: [checkpoint(33, { status: "missing" })],
    });
    expect(targets.get(RunId.make("run-34"))).toEqual({ turnCount: 33, filesRestorable: false });
    // Runs that failed before checkpoints covered them leave nothing to rewind to.
    expect(targets.has(RunId.make("run-35"))).toBe(false);
  });

  it("only restores files from a ready checkpoint", () => {
    const targets = derive({
      runs: [run(1, "completed"), run(2, "completed")],
      checkpoints: [checkpoint(1, { status: "error" })],
    });
    expect(targets.get(RunId.make("run-2"))).toEqual({ turnCount: 1, filesRestorable: false });
  });

  it("skips rolled back runs when finding the previous run", () => {
    const targets = derive({
      runs: [run(1, "completed"), run(2, "rolled_back"), run(3, "completed")],
      checkpoints: [checkpoint(1), checkpoint(2)],
    });
    expect(targets.get(RunId.make("run-3"))?.turnCount).toBe(1);
    expect(targets.has(RunId.make("run-2"))).toBe(false);
  });

  it("offers no rewind for a run still in flight or after a stale snapshot", () => {
    const targets = derive({
      runs: [run(1, "completed"), run(2, "completed"), run(3, "running")],
      checkpoints: [checkpoint(1, { status: "stale" }), checkpoint(2)],
    });
    expect(targets.has(RunId.make("run-2"))).toBe(false);
    expect(targets.has(RunId.make("run-3"))).toBe(false);
  });

  it("does not treat the first loaded run of a trimmed history as the thread start", () => {
    const targets = derive({
      runs: [run(5, "completed")],
      checkpoints: [checkpoint(null)],
    });
    expect(targets.size).toBe(0);
  });
});
