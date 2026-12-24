import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { RunId } from "@t3tools/contracts/baseSchemas";

import { repositoryCheckpointScopeIds } from "./threadRepositories.ts";

export interface RewindTarget {
  /** The app run count to rewind to: the thread as it stood before the message's run. */
  readonly turnCount: number;
  /** Only a ready checkpoint can put files back; any other rewinds the conversation alone. */
  readonly filesRestorable: boolean;
}

const SETTLED_RUN_STATUSES = new Set(["completed", "interrupted", "failed", "cancelled"]);

/**
 * Where "Edit from here" on a message sends the thread, by the run that message started. The
 * target is the previous run's checkpoint, so a run that never captured one (a failure before
 * checkpoints covered failed runs) still has a button when the run before it did.
 */
export function deriveRewindTargetsByRunId(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "checkpoints" | "checkpointScopes">,
): ReadonlyMap<RunId, RewindTarget> {
  const repositoryScopeIds = repositoryCheckpointScopeIds(projection.checkpointScopes);
  // A stale snapshot no longer pins a position; a missing or failed one still does.
  const own = projection.checkpoints.filter(
    (checkpoint) => !repositoryScopeIds.has(checkpoint.scopeId) && checkpoint.status !== "stale",
  );
  const afterRun = new Map<RunId, (typeof own)[number]>();
  for (const checkpoint of own) {
    if (checkpoint.runId !== null && checkpoint.appRunOrdinal !== null) {
      afterRun.set(checkpoint.runId, checkpoint);
    }
  }
  const threadStart = own.findLast(
    (checkpoint) => checkpoint.ordinalWithinScope === 0 && checkpoint.appRunOrdinal === null,
  );

  const targets = new Map<RunId, RewindTarget>();
  const runs = projection.runs
    .filter((run) => run.status !== "rolled_back")
    .sort((left, right) => left.ordinal - right.ordinal);
  runs.forEach((run, index) => {
    if (!SETTLED_RUN_STATUSES.has(run.status)) return;
    const previous = runs[index - 1];
    if (previous === undefined) {
      // A first loaded run is the thread's start only when it is the first run there was.
      if (run.ordinal === 1 && threadStart !== undefined) {
        targets.set(run.id, { turnCount: 0, filesRestorable: threadStart.status === "ready" });
      }
      return;
    }
    const checkpoint = afterRun.get(previous.id);
    if (checkpoint?.appRunOrdinal == null) return;
    targets.set(run.id, {
      turnCount: checkpoint.appRunOrdinal,
      filesRestorable: checkpoint.status === "ready",
    });
  });
  return targets;
}
