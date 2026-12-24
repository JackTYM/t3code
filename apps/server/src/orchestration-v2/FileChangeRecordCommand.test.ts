import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for record controls"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "file-change-record" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const projectId = ProjectId.make("project:file-change-record");
const threadId = ThreadId.make("thread:file-change-record");
const sessionId = ProviderSessionId.make("session:file-change-record");
const providerThreadId = ProviderThreadId.make("provider-thread:file-change-record");
const providerTurnId = ProviderTurnId.make("provider-turn:file-change-record");
const runId = RunId.make("run:file-change-record");
const attemptId = RunAttemptId.make("attempt:file-change-record:1");
const steeredAttemptId = RunAttemptId.make("attempt:file-change-record:2");
const rootNode = NodeId.make("node:file-change-record:root");
const steeredRoot = NodeId.make("node:file-change-record:steered");
const messageId = MessageId.make("message:file-change-record");
const outerId = TurnItemId.make("turn-item:provider:codex:native-item:outer");
const nextId = TurnItemId.make("turn-item:provider:codex:native-item:next");
const now = DateTime.makeUnsafe("2026-12-05T10:00:00.000Z");
const MARKER = "\n… output truncated for transport";

const runPayload = {
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId: instanceId,
  modelSelection,
  providerThreadId,
  userMessageId: messageId,
  requestedAt: now,
  startedAt: now,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
};

/** A thread with one running run whose adapter already committed the `execute_script` item. */
const setup = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-file-change-record"),
    threadId,
    projectId,
    title: "File change record",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* projections.apply({
    id: EventId.make("file-change-record:session"),
    type: "provider-session.attached",
    threadId,
    occurredAt: now,
    payload: {
      id: sessionId,
      driver: adapter.driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: "/repo",
      model: modelSelection.model,
      capabilities: CodexProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  });
  yield* projections.apply({
    id: EventId.make("file-change-record:provider-thread"),
    type: "provider-thread.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: providerThreadId,
      driver: adapter.driver,
      providerInstanceId: instanceId,
      providerSessionId: sessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver: adapter.driver, nativeId: "native-thread", strength: "strong" },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* projections.apply({
    id: EventId.make("file-change-record:run"),
    type: "run.created",
    threadId,
    occurredAt: now,
    payload: {
      ...runPayload,
      rootNodeId: rootNode,
      activeAttemptId: attemptId,
      status: "running",
    },
  });
  yield* projections.apply({
    id: EventId.make("file-change-record:attempt"),
    type: "run-attempt.created",
    threadId,
    occurredAt: now,
    payload: {
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId: rootNode,
      providerInstanceId: instanceId,
      providerThreadId,
      providerTurnId: null,
      reason: "initial",
      status: "running",
      startedAt: now,
      completedAt: null,
    },
  });
  yield* projections.apply({
    id: EventId.make("file-change-record:turn"),
    type: "provider-turn.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: providerTurnId,
      providerThreadId,
      nodeId: rootNode,
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running",
      startedAt: now,
      completedAt: null,
    },
  });
  // The adapter's items go through the event sink, which places each new one at the end of its run.
  const sink = yield* EventSink.EventSinkV2;
  const writeProviderItem = (id: TurnItemId) =>
    sink.write({
      events: [
        {
          id: EventId.make(`file-change-record:${id}`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id,
            threadId,
            runId,
            nodeId: rootNode,
            providerThreadId,
            providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "running" as const,
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "dynamic_tool" as const,
            toolName: "mcp__t3-code__execute_script",
            input: { code: "await tools.edit({})" },
          },
        },
      ],
    });
  yield* writeProviderItem(outerId);

  const record = (
    commandId: string,
    turnItemId: string,
    overrides: {
      readonly runId?: RunId;
      readonly nodeId?: NodeId;
      readonly diffStr?: string;
    } = {},
  ) =>
    orchestrator.dispatch({
      type: "file_change.record",
      commandId: CommandId.make(commandId),
      threadId,
      runId: overrides.runId ?? runId,
      nodeId: overrides.nodeId ?? rootNode,
      turnItemId: TurnItemId.make(turnItemId),
      fileName: "src/a.ts",
      diffStr: overrides.diffStr ?? "--- src/a.ts\n+++ src/a.ts\n",
    });
  // The order clients draw: ordinal, then id.
  const timeline = projections
    .getThreadRecords(threadId, ["turnItems"])
    .pipe(
      Effect.map((records) =>
        records.turnItems.toSorted(
          (a, b) => a.ordinal - b.ordinal || String(a.id).localeCompare(String(b.id)),
        ),
      ),
    );
  return { orchestrator, projections, record, timeline, writeProviderItem };
});

it.effect("places rows after the tool item that ran the script and before what follows", () =>
  Effect.gen(function* () {
    const { record, timeline, writeProviderItem } = yield* setup;
    const first = "turn-item:code-mode:file:script:0010";
    const second = "turn-item:code-mode:file:script:0002";
    yield* record("file-change-record:10", first);
    yield* record("file-change-record:2", second);
    yield* writeProviderItem(nextId);

    const items = yield* timeline;
    assert.deepEqual(
      items.map((item) => item.id),
      [outerId, first, second, nextId],
    );
    const ordinals = items.map((item) => item.ordinal);
    assert.deepEqual(
      ordinals,
      ordinals.toSorted((a, b) => a - b),
    );
    assert.equal(new Set(ordinals).size, ordinals.length);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records a settled file_change row with its name and diff", () =>
  Effect.gen(function* () {
    const { record, timeline } = yield* setup;
    yield* record("file-change-record:1", "turn-item:code-mode:file:script:0001");
    const row = (yield* timeline).find((item) => item.type === "file_change");
    assert.equal(row?.status, "completed");
    assert.equal(row?.runId, runId);
    assert.equal(row?.nodeId, rootNode);
    assert.equal(row?.parentItemId, null);
    assert.equal(row?.providerThreadId, providerThreadId);
    assert.equal(row?.providerTurnId, providerTurnId);
    assert.equal(row?.type === "file_change" ? row.fileName : undefined, "src/a.ts");
    assert.equal(
      row?.type === "file_change" ? row.diffStr : undefined,
      "--- src/a.ts\n+++ src/a.ts\n",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("adds nothing when the same command or the same row is recorded again", () =>
  Effect.gen(function* () {
    const { record, timeline } = yield* setup;
    const row = "turn-item:code-mode:file:script:0001";
    yield* record("file-change-record:1", row);
    yield* record("file-change-record:1", row);
    yield* record("file-change-record:1-again", row);
    const items = yield* timeline;
    assert.equal(items.filter((item) => item.type === "file_change").length, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stores a huge diff at the wire cap with the truncation marker", () =>
  Effect.gen(function* () {
    const { record, timeline } = yield* setup;
    yield* record("file-change-record:big", "turn-item:code-mode:file:script:0001", {
      diffStr: "+x\n".repeat(100_000),
    });
    const row = (yield* timeline).find((item) => item.type === "file_change");
    const diff = row?.type === "file_change" ? row.diffStr : undefined;
    assert.isDefined(diff);
    assert.isTrue(diff!.endsWith(MARKER));
    assert.isAtMost(Buffer.byteLength(diff!, "utf8"), 32_768);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("rejects a row for a run that does not exist", () =>
  Effect.gen(function* () {
    const { record } = yield* setup;
    const failure = yield* Effect.flip(
      record("file-change-record:ghost", "turn-item:code-mode:file:script:0001", {
        runId: RunId.make("run:ghost"),
      }),
    );
    assert.match(String((failure as { cause?: unknown }).cause ?? ""), /was not found/);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("still records after a steering restart replaced the run's root node", () =>
  Effect.gen(function* () {
    const { projections, record, timeline } = yield* setup;
    yield* projections.apply({
      id: EventId.make("file-change-record:run-steered"),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...runPayload,
        rootNodeId: steeredRoot,
        activeAttemptId: steeredAttemptId,
        status: "starting",
      },
    });
    yield* projections.apply({
      id: EventId.make("file-change-record:attempt-2"),
      type: "run-attempt.created",
      threadId,
      occurredAt: now,
      payload: {
        id: steeredAttemptId,
        runId,
        attemptOrdinal: 2,
        rootNodeId: steeredRoot,
        providerInstanceId: instanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "steering_restart",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    });
    // The recorder cached the root it saw when the script began.
    yield* record("file-change-record:steered", "turn-item:code-mode:file:script:0001", {
      nodeId: rootNode,
    });
    const row = (yield* timeline).find((item) => item.type === "file_change");
    assert.equal(row?.nodeId, rootNode);
  }).pipe(Effect.provide(layerTest)),
);
