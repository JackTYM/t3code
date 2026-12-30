// oxlint-disable effecttsgo/node-builtin-import -- an unguessable run token has no Effect equivalent.
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { Approval } from "../mcp/McpClientInput.ts";

const LIMITS = {
  // The Claude CLI gives up a tool call after 10 rounds of input_required; stay under it.
  maxAsksPerRun: 8,
  maxUnfinishedPerThread: 4,
  maxUnfinished: 32,
  // A finished run nobody collected (the client went away) is dropped on the next call after this.
  finishedRetentionMs: 300_000,
  // A card nobody answers (the turn was stopped, the person left) ends as unconfirmed, so the run
  // does not hold its slot and heap for good.
  parkedWaitMs: 1_800_000,
  // A script handed off for a steer is collected once the agent has dealt with the message.
  handedOffRetentionMs: 3_600_000,
} as const;

export interface Question {
  readonly state: string;
  readonly message: string;
}

export interface Asker<Answer> {
  readonly ask: (question: Question) => Effect.Effect<Answer>;
}

/** "limit": the run already asked as often as one client call can collect. */
export type RunAnswer = Approval | "limit";

export type RunReply<A> =
  | { readonly _tag: "Asked" }
  /** The request ended early and the run goes on; `token` collects it. */
  | { readonly _tag: "HandedOff"; readonly token: string }
  | { readonly _tag: "Finished"; readonly value: A };

/** Time spent waiting on a person, so the run's duration can leave it out. */
export interface Parking {
  readonly parkedMs: Ref.Ref<number>;
}

/** Nothing to continue: unknown, expired, collected, answered elsewhere, or not this caller's. */
export class ScriptRunLostError extends Schema.TaggedError<ScriptRunLostError>()(
  "ScriptRunLostError",
  { reason: Schema.String },
) {}

export class ScriptRunLimitError extends Schema.TaggedError<ScriptRunLimitError>()(
  "ScriptRunLimitError",
  { reason: Schema.String },
) {}

interface Identity {
  readonly threadId: ThreadId;
  readonly sessionId: string;
  readonly codeDigest: string;
}

/** What a handed-off run that no request waits on needs collecting for. */
export interface Uncollected {
  readonly state: "asking" | "finished";
  readonly asks: number;
}

interface StartInput<A> extends Identity {
  /** The provider's id of the tool call this request carries, which `handOff` names. */
  readonly callId?: string | undefined;
  /** A handed-off run ended or asked while no request waits on it. Must not block. */
  readonly onUncollected?: (token: string) => Effect.Effect<void>;
  /** Asks over this request. */
  readonly approver: Asker<Approval>;
  /** Runs in the host's scope, not in the request, so it outlives a call that ends with a question. */
  readonly body: (run: {
    readonly token: string;
    /** Parks the run when a question went out as this request's answer. */
    readonly approver: Asker<RunAnswer>;
    readonly parking: Parking;
  }) => Effect.Effect<A>;
  /** A defect in `body` still ends the run with an answer for the caller. */
  readonly onDefect: (cause: Cause.Cause<unknown>) => A;
}

interface ContinueInput {
  readonly threadId: ThreadId;
  readonly token: string;
  readonly callId?: string | undefined;
  /**
   * What the client echoes with an answer. Absent when the agent collects a handed-off run by its
   * token, which any later provider session of the thread may do.
   */
  readonly echo?: Omit<Identity, "threadId"> | undefined;
  /** This request's: it reads the answer the client brought and takes the next question. */
  readonly approver: Asker<Approval>;
}

export interface RunHost<A> {
  readonly start: (input: StartInput<A>) => Effect.Effect<RunReply<A>, ScriptRunLimitError>;
  readonly continue: (input: ContinueInput) => Effect.Effect<RunReply<A>, ScriptRunLostError>;
  /**
   * Ends the request that carries the tool call `callId` and lets its run go on. False when there is
   * no such request, or it is showing the person a question that would go with it.
   */
  readonly handOff: (threadId: ThreadId, callId: string) => Effect.Effect<boolean>;
  /** Stops a handed-off run. False when it already ended or is not the thread's. */
  readonly stop: (threadId: ThreadId, token: string) => Effect.Effect<boolean>;
  readonly uncollected: (token: string) => Effect.Effect<Uncollected | undefined>;
  /** Ends the thread's runs that no request waits on: parked on a question, or handed off. */
  readonly releaseThread: (threadId: ThreadId) => Effect.Effect<void>;
}

interface Waiting {
  readonly question: Question;
  readonly reply: Deferred.Deferred<Approval>;
}

interface Run<A> extends Identity {
  readonly token: string;
  /** Holds at most one Asked, or the Finished. */
  readonly events: Queue.Queue<RunReply<A>>;
  /** The request now waiting on this run. Claimed by one request at a time. */
  readonly attached: Ref.Ref<Asker<Approval> | undefined>;
  readonly waiting: Ref.Ref<Waiting | undefined>;
  readonly asks: Ref.Ref<number>;
  readonly callId: Ref.Ref<string | undefined>;
  /** The attached request is showing the person a question. */
  readonly asking: Ref.Ref<boolean>;
  readonly handedOff: Ref.Ref<boolean>;
  readonly onUncollected: (token: string) => Effect.Effect<void>;
  readonly fiber: Ref.Ref<Fiber.Fiber<void> | undefined>;
  readonly finishedAt: Ref.Ref<number | undefined>;
  readonly parking: Parking;
}

const lost = (reason: string) => new ScriptRunLostError({ reason });

/**
 * Hosts runs that outlive their request: one that asks a person parks and its request ends with the
 * question, and one handed off lets its request end without a result. A later call names the token.
 * Nothing is re-run, so an earlier effect cannot repeat and an answer reaches only the parked call.
 */
// oxlint-disable-next-line t3code/prefer-effect-fn -- Effect.fn cannot carry the run's result type parameter.
export const makeRunHost = <A>(): Effect.Effect<RunHost<A>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const registry = yield* Ref.make<ReadonlyMap<string, Run<A>>>(new Map());

    const forget = (token: string) =>
      Ref.update(registry, (runs) => {
        const next = new Map(runs);
        next.delete(token);
        return next;
      });

    const isUnfinished = (run: Run<A>) =>
      Ref.get(run.finishedAt).pipe(Effect.map((at) => at === undefined));

    const purge = Effect.fn("ParkedRuns.purge")(function* () {
      const now = yield* Clock.currentTimeMillis;
      for (const run of (yield* Ref.get(registry)).values()) {
        const finishedAt = yield* Ref.get(run.finishedAt);
        const retention = (yield* Ref.get(run.handedOff))
          ? LIMITS.handedOffRetentionMs
          : LIMITS.finishedRetentionMs;
        if (finishedAt !== undefined && now - finishedAt > retention) {
          yield* forget(run.token);
        }
      }
    });

    const abandon = Effect.fn("ParkedRuns.abandon")(function* (run: Run<A>) {
      yield* forget(run.token);
      const fiber = yield* Ref.get(run.fiber);
      if (fiber !== undefined) yield* Fiber.interrupt(fiber);
    });

    const reportUncollected = Effect.fn("ParkedRuns.reportUncollected")(function* (run: Run<A>) {
      if ((yield* Ref.get(run.handedOff)) && (yield* Ref.get(run.attached)) === undefined) {
        yield* run.onUncollected(run.token);
      }
    });

    // Parks the run's own fiber, which the question's answer or the run's end wakes.
    const park = Effect.fn("ParkedRuns.park")(function* (run: Run<A>, question: Question) {
      const since = yield* Clock.currentTimeMillis;
      const release = Effect.gen(function* () {
        yield* Ref.set(run.waiting, undefined);
        // An Asked nobody took (the wait timed out) must not read as the next question.
        yield* Queue.clear(run.events);
        const now = yield* Clock.currentTimeMillis;
        yield* Ref.update(run.parking.parkedMs, (ms) => ms + Math.max(0, now - since));
      });
      const reply = yield* Deferred.make<Approval>();
      return yield* Effect.gen(function* () {
        yield* Ref.set(run.waiting, { question, reply });
        yield* Effect.logInfo("parked-run.paused", {
          threadId: run.threadId,
          n: yield* Ref.get(run.asks),
        });
        yield* Queue.offer(run.events, { _tag: "Asked" });
        yield* reportUncollected(run);
        return yield* Deferred.await(reply).pipe(
          Effect.timeoutOrElse({
            duration: LIMITS.parkedWaitMs,
            orElse: () => Effect.succeed("unconfirmed" as const),
          }),
        );
      }).pipe(Effect.ensuring(release));
    });

    const parkingAsker = (run: Run<A>): Asker<RunAnswer> => ({
      ask: Effect.fn("ParkedRuns.ask")(function* (question) {
        const attached = yield* Ref.get(run.attached);
        // Fails closed: a run asks only while a request waits on it, or one will come to collect it.
        const detached = attached === undefined;
        if (detached && !(yield* Ref.get(run.handedOff))) return "unavailable" as const;
        if ((yield* Ref.get(run.asks)) >= LIMITS.maxAsksPerRun) return "limit" as const;
        if (!detached) {
          yield* Ref.set(run.asking, true);
          const answer = yield* attached
            .ask(question)
            .pipe(Effect.ensuring(Ref.set(run.asking, false)));
          if (answer !== "asked") return answer;
        }
        yield* Ref.update(run.asks, (n) => n + 1);
        return yield* park(run, question);
      }),
    });

    // A parked run has handed its question over and waits for a request still to come, and a
    // handed-off one has let its request go; a request that goes while the run still runs for it
    // (the turn was stopped) takes the run with it.
    const abandonUnlessParked = Effect.fnUntraced(function* (run: Run<A>) {
      if ((yield* Ref.get(run.waiting)) !== undefined) return;
      if ((yield* Ref.get(run.attached)) !== undefined) yield* abandon(run);
    });

    const attachedTo = (run: Run<A>, work: Effect.Effect<RunReply<A>>) =>
      work.pipe(
        Effect.tap((reply) => (reply._tag === "Finished" ? forget(run.token) : Effect.void)),
        Effect.onInterrupt(() => abandonUnlessParked(run)),
        Effect.ensuring(Ref.set(run.attached, undefined)),
      );

    const nextEvent = (run: Run<A>) => Queue.take(run.events);

    const finish = Effect.fn("ParkedRuns.finish")(function* (run: Run<A>, value: A) {
      yield* Ref.set(run.finishedAt, yield* Clock.currentTimeMillis);
      // A question nobody collected before the run ended is moot.
      yield* Queue.clear(run.events);
      yield* Queue.offer(run.events, { _tag: "Finished", value });
      yield* reportUncollected(run);
    });

    const start = Effect.fn("ParkedRuns.start")(function* (input: StartInput<A>) {
      yield* purge();
      const unfinished: Array<Run<A>> = [];
      for (const run of (yield* Ref.get(registry)).values()) {
        if (yield* isUnfinished(run)) unfinished.push(run);
      }
      // A thread with a full set of waiting scripts is almost certainly abandoning the oldest. A run
      // that is executing, or still has a request waiting on it, is never the one to go: stopping
      // it mid-call would leave its effect half applied and that request without an answer.
      const ofThread = unfinished.filter((run) => run.threadId === input.threadId);
      let evicted = 0;
      if (ofThread.length >= LIMITS.maxUnfinishedPerThread) {
        let oldest: Run<A> | undefined;
        for (const run of ofThread) {
          if (
            (yield* Ref.get(run.waiting)) !== undefined &&
            (yield* Ref.get(run.attached)) === undefined
          ) {
            oldest = run;
            break;
          }
        }
        if (oldest === undefined) {
          return yield* new ScriptRunLimitError({
            reason:
              "This thread already has too many scripts running or waiting for approval. Let them finish, or answer or stop one, first.",
          });
        }
        yield* abandon(oldest);
        evicted = 1;
      }
      if (unfinished.length - evicted >= LIMITS.maxUnfinished) {
        return yield* new ScriptRunLimitError({
          reason: "Too many scripts are waiting for approval. Answer or stop one first.",
        });
      }

      const run: Run<A> = {
        token: NodeCrypto.randomUUID(),
        threadId: input.threadId,
        sessionId: input.sessionId,
        codeDigest: input.codeDigest,
        events: yield* Queue.unbounded<RunReply<A>>(),
        attached: yield* Ref.make<Asker<Approval> | undefined>(input.approver),
        waiting: yield* Ref.make<Waiting | undefined>(undefined),
        asks: yield* Ref.make(0),
        callId: yield* Ref.make(input.callId),
        asking: yield* Ref.make(false),
        handedOff: yield* Ref.make(false),
        onUncollected: input.onUncollected ?? (() => Effect.void),
        fiber: yield* Ref.make<Fiber.Fiber<void> | undefined>(undefined),
        finishedAt: yield* Ref.make<number | undefined>(undefined),
        parking: { parkedMs: yield* Ref.make(0) },
      };

      // Registered, forked and attached with no gap an interrupt could slip into and leak the run.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* Ref.update(registry, (runs) => new Map(runs).set(run.token, run));
          const fiber = yield* input
            .body({ token: run.token, approver: parkingAsker(run), parking: run.parking })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logError("parked-run.defect", Cause.pretty(cause)).pipe(
                  Effect.as(input.onDefect(cause)),
                ),
              ),
              Effect.flatMap((value) => finish(run, value)),
              Effect.forkIn(scope),
            );
          yield* Ref.set(run.fiber, fiber);
          return yield* restore(attachedTo(run, nextEvent(run)));
        }),
      );
    });

    const answerThenWait = Effect.fn("ParkedRuns.answerThenWait")(function* (
      run: Run<A>,
      approver: Asker<Approval>,
    ) {
      const waiting = yield* Ref.get(run.waiting);
      if (waiting !== undefined) {
        // An Asked left by a call that ended before taking it is not this call's answer.
        yield* Queue.clear(run.events);
        const answer = yield* approver.ask(waiting.question);
        // No matching reply came with this call: a fresh question went out as its answer.
        if (answer === "asked") return { _tag: "Asked" } as const;
        yield* Ref.set(run.waiting, undefined);
        yield* Deferred.succeed(waiting.reply, answer);
      }
      return yield* nextEvent(run);
    });

    const continueRun = Effect.fn("ParkedRuns.continue")(function* (input: ContinueInput) {
      yield* purge();
      const run = (yield* Ref.get(registry)).get(input.token);
      // One reason for every mismatch, so a token cannot be probed for what it belongs to.
      if (
        run === undefined ||
        run.threadId !== input.threadId ||
        (input.echo === undefined
          ? !(yield* Ref.get(run.handedOff))
          : run.sessionId !== input.echo.sessionId || run.codeDigest !== input.echo.codeDigest)
      ) {
        return yield* lost("This script run is not available.");
      }
      const claimed = yield* Ref.modify(run.attached, (current) =>
        current === undefined ? ([true, input.approver] as const) : ([false, current] as const),
      );
      if (!claimed) return yield* lost("This script run is already being answered.");
      yield* Ref.set(run.callId, input.callId);
      return yield* attachedTo(run, answerThenWait(run, input.approver));
    });

    const handOff = Effect.fn("ParkedRuns.handOff")(function* (threadId: ThreadId, callId: string) {
      for (const run of (yield* Ref.get(registry)).values()) {
        if (run.threadId !== threadId || (yield* Ref.get(run.callId)) !== callId) continue;
        if (
          (yield* Ref.get(run.attached)) === undefined ||
          (yield* Ref.get(run.waiting)) !== undefined ||
          (yield* Ref.get(run.asking)) ||
          !(yield* isUnfinished(run))
        ) {
          continue;
        }
        yield* Ref.set(run.handedOff, true);
        yield* Ref.set(run.attached, undefined);
        yield* Queue.offer(run.events, { _tag: "HandedOff", token: run.token });
        return true;
      }
      return false;
    }, Effect.uninterruptible);

    const stop = Effect.fn("ParkedRuns.stop")(function* (threadId: ThreadId, token: string) {
      const run = (yield* Ref.get(registry)).get(token);
      if (run === undefined || run.threadId !== threadId) return false;
      if (!(yield* Ref.get(run.handedOff)) || !(yield* isUnfinished(run))) return false;
      yield* abandon(run);
      return true;
    });

    const uncollected = Effect.fn("ParkedRuns.uncollected")(function* (token: string) {
      const run = (yield* Ref.get(registry)).get(token);
      if (run === undefined || !(yield* Ref.get(run.handedOff))) return undefined;
      if ((yield* Ref.get(run.attached)) !== undefined) return undefined;
      const asks = yield* Ref.get(run.asks);
      if (!(yield* isUnfinished(run))) return { state: "finished", asks } as const;
      return (yield* Ref.get(run.waiting)) === undefined
        ? undefined
        : ({ state: "asking", asks } as const);
    });

    // The turn was stopped: a parked run's card is gone, and a handed-off run was part of that work.
    // A run a request is attached to ends with that request.
    const releaseThread = Effect.fn("ParkedRuns.releaseThread")(function* (threadId: ThreadId) {
      for (const run of (yield* Ref.get(registry)).values()) {
        if (run.threadId !== threadId) continue;
        if ((yield* Ref.get(run.waiting)) !== undefined || (yield* Ref.get(run.handedOff))) {
          yield* abandon(run);
        }
      }
    });

    return { start, continue: continueRun, handOff, stop, uncollected, releaseThread };
  });
