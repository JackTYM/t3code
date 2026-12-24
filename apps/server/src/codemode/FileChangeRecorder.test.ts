import { describe, expect, it } from "@effect/vitest";
import { NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { makeFileChangeRecorder } from "./FileChangeRecorder.ts";

const threadId = ThreadId.make("thread:file-change-recorder");
const runId = RunId.make("run:file-change-recorder");
const rootNodeId = NodeId.make("node:root");

/** A stand-in thread service over one run; counts what the recorder reads and keeps what it sends. */
const makeHarness = (
  options: {
    readonly rootNodeId?: NodeId | null;
    readonly failReads?: boolean;
    readonly failDispatch?: boolean;
  } = {},
) => {
  const reads = { runs: 0 };
  const dispatched: Array<Record<string, unknown>> = [];
  const layer = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadRecords: (() => {
      if (options.failReads === true) return Effect.fail("read failed");
      reads.runs += 1;
      return Effect.succeed({
        runs: [
          {
            id: runId,
            rootNodeId: options.rootNodeId === undefined ? rootNodeId : options.rootNodeId,
          },
        ],
      });
    }) as never,
    dispatch: ((command: Record<string, unknown>) => {
      if (options.failDispatch === true) return Effect.fail("dispatch failed");
      dispatched.push(command);
      return Effect.succeed({});
    }) as never,
  });
  return { reads, dispatched, layer };
};

const change = (callId: number) => ({
  key: `script-1:${callId}`,
  fileName: "src/a.ts",
  diff: "--- a\n+++ a\n" as string | undefined,
});

describe("makeFileChangeRecorder", () => {
  it.effect("dispatches one command per change, named after the script and call", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const sink = yield* makeFileChangeRecorder({ threadId, runId });
      yield* sink(change(3));
      expect(harness.dispatched).toEqual([
        {
          type: "file_change.record",
          commandId: "command:code-mode:file-change:script-1:3",
          threadId,
          runId,
          nodeId: rootNodeId,
          turnItemId: "turn-item:code-mode:file:script-1:0003",
          fileName: "src/a.ts",
          diffStr: "--- a\n+++ a\n",
        },
      ]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("omits the diff when there is none", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const sink = yield* makeFileChangeRecorder({ threadId, runId });
      yield* sink({ ...change(1), diff: undefined });
      expect("diffStr" in harness.dispatched[0]!).toBe(false);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("sorts ids in call order and repeats the ids of a repeated call", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const sink = yield* makeFileChangeRecorder({ threadId, runId });
      yield* sink(change(10));
      yield* sink(change(2));
      yield* sink(change(2));
      const ids = harness.dispatched.map((command) => String(command.turnItemId));
      expect(ids[1]! < ids[0]!).toBe(true);
      expect(ids[1]).toBe(ids[2]);
      expect(harness.dispatched[1]!.commandId).toBe(harness.dispatched[2]!.commandId);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("reads the run once for a whole script", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const sink = yield* makeFileChangeRecorder({ threadId, runId });
      yield* sink(change(1));
      yield* sink(change(2));
      yield* sink(change(3));
      expect(harness.reads.runs).toBe(1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("does nothing without an active run", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const sink = yield* makeFileChangeRecorder({ threadId, runId: null });
      yield* sink(change(1));
      expect(harness.dispatched).toEqual([]);
      expect(harness.reads.runs).toBe(0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("skips a run that has no root node", () => {
    const harness = makeHarness({ rootNodeId: null });
    return Effect.gen(function* () {
      const sink = yield* makeFileChangeRecorder({ threadId, runId });
      yield* sink(change(1));
      expect(harness.dispatched).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("never fails the tool when the row cannot be recorded", () => {
    const failingDispatch = makeHarness({ failDispatch: true });
    const failingRead = makeHarness({ failReads: true });
    return Effect.gen(function* () {
      const dispatchSink = yield* makeFileChangeRecorder({ threadId, runId }).pipe(
        Effect.provide(failingDispatch.layer),
      );
      yield* dispatchSink(change(1));
      const readSink = yield* makeFileChangeRecorder({ threadId, runId }).pipe(
        Effect.provide(failingRead.layer),
      );
      yield* readSink(change(1));
      expect(failingDispatch.dispatched).toEqual([]);
      expect(failingRead.dispatched).toEqual([]);
    });
  });
});
