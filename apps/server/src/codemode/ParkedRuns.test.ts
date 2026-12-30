import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";

import type { Approval } from "../mcp/McpClientInput.ts";
import {
  type Asker,
  makeRunHost,
  type Question,
  type RunAnswer,
  type RunHost,
  type RunReply,
  ScriptRunLimitError,
  ScriptRunLostError,
} from "./ParkedRuns.ts";

const threadId = ThreadId.make("thread:parked");
const echo = { sessionId: "session-1", codeDigest: "digest-1" };
const identity = { threadId, ...echo, echo };

/**
 * A sessionless client, as McpClientInput treats it: a question is answered when the call brings
 * a reply for that very state, and is otherwise left as this call's answer ("asked").
 */
const request = (reply?: { readonly state: string; readonly answer: Approval }) => {
  const left: Array<Question> = [];
  const approver: Asker<Approval> = {
    ask: (question) =>
      Effect.sync(() => {
        if (reply?.state === question.state) return reply.answer;
        left.push(question);
        return "asked" as const;
      }),
  };
  return { left, approver };
};

type Reply = RunReply<string>;

type Host = RunHost<string>;
const makeHost = () => makeRunHost<string>();
const withHost = <A, E>(use: (host: Host) => Effect.Effect<A, E>) =>
  Effect.scoped(makeHost().pipe(Effect.flatMap(use)));

/** A body that asks the given questions one after the other and finishes with the answers. */
const asking =
  (
    states: ReadonlyArray<string>,
    seen: Array<RunAnswer> = [],
    token?: Ref.Ref<string | undefined>,
  ) =>
  (run: { readonly token: string; readonly approver: Asker<RunAnswer> }): Effect.Effect<string> =>
    Effect.gen(function* () {
      if (token !== undefined) yield* Ref.set(token, run.token);
      for (const state of states) {
        const answer = yield* run.approver.ask({ state, message: `question ${state}` });
        seen.push(answer);
        if (answer !== "accepted") break;
      }
      return seen.join(",");
    });

const fresh = (
  host: Host,
  body: Parameters<Host["start"]>[0]["body"],
  approver: Asker<Approval> = request().approver,
  overrides: Partial<typeof identity> = {},
) =>
  host.start({
    ...identity,
    ...overrides,
    approver,
    body,
    onDefect: () => "defect",
  });

const tokenOf = (token: Ref.Ref<string | undefined>) =>
  Ref.get(token).pipe(Effect.map((value) => value ?? ""));

describe("ParkedRuns", () => {
  it.effect("parks a run that asks, and delivers the answer to the call that was asked", () =>
    withHost((host) =>
      Effect.gen(function* () {
        const effects = yield* Ref.make(0);
        const token = yield* Ref.make<string | undefined>(undefined);
        const first = request();
        const reply = yield* fresh(
          host,
          (run) =>
            asking(
              ["s1"],
              [],
              token,
            )(run).pipe(Effect.tap(() => Ref.update(effects, (n) => n + 1))),
          first.approver,
        );
        expect(reply).toEqual({ _tag: "Asked" });
        expect(first.left).toEqual([{ state: "s1", message: "question s1" }]);
        expect(yield* Ref.get(effects)).toBe(0);

        const second = request({ state: "s1", answer: "accepted" });
        const done = yield* host.continue({
          ...identity,
          token: yield* tokenOf(token),
          approver: second.approver,
        });
        expect(done).toEqual<Reply>({ _tag: "Finished", value: "accepted" });
        expect(second.left).toEqual([]);
        expect(yield* Ref.get(effects)).toBe(1);
      }),
    ),
  );

  it.effect("hands a decline to the parked call as the answer it asked for", () =>
    withHost((host) =>
      Effect.gen(function* () {
        const token = yield* Ref.make<string | undefined>(undefined);
        yield* fresh(host, asking(["s1", "s2"], [], token));
        const done = yield* host.continue({
          ...identity,
          token: yield* tokenOf(token),
          approver: request({ state: "s1", answer: "declined" }).approver,
        });
        expect(done).toEqual<Reply>({ _tag: "Finished", value: "declined" });
      }),
    ),
  );

  it.effect("stays parked when the call brings no answer for the question that was asked", () =>
    withHost((host) =>
      Effect.gen(function* () {
        const token = yield* Ref.make<string | undefined>(undefined);
        yield* fresh(host, asking(["s1"], [], token));
        const wrong = request({ state: "another-state", answer: "accepted" });
        const again = yield* host.continue({
          ...identity,
          token: yield* tokenOf(token),
          approver: wrong.approver,
        });
        expect(again).toEqual({ _tag: "Asked" });
        expect(wrong.left).toEqual([{ state: "s1", message: "question s1" }]);

        const right = yield* host.continue({
          ...identity,
          token: yield* tokenOf(token),
          approver: request({ state: "s1", answer: "accepted" }).approver,
        });
        expect(right).toEqual<Reply>({ _tag: "Finished", value: "accepted" });
      }),
    ),
  );

  it.effect("asks one question at a time while several calls ask at once", () =>
    withHost((host) =>
      Effect.gen(function* () {
        const token = yield* Ref.make<string | undefined>(undefined);
        const answers: Array<string> = [];
        // The bridge's own rule: one outstanding ask per run.
        const permit = yield* Semaphore.make(1);
        const first = request();
        const reply = yield* fresh(
          host,
          (run) =>
            Effect.gen(function* () {
              yield* Ref.set(token, run.token);
              yield* Effect.forEach(
                ["a", "b", "c"],
                (state) =>
                  permit
                    .withPermits(1)(run.approver.ask({ state, message: `question ${state}` }))
                    .pipe(
                      Effect.tap((answer) => Effect.sync(() => answers.push(`${state}:${answer}`))),
                    ),
                { concurrency: "unbounded" },
              );
              return answers.join(",");
            }),
          first.approver,
        );
        expect(reply).toEqual({ _tag: "Asked" });
        expect(first.left.map((question) => question.state)).toEqual(["a"]);

        const outstanding: Array<ReadonlyArray<string>> = [];
        for (const [state, answer] of [
          ["a", "accepted"],
          ["b", "declined"],
        ] as const) {
          const call = request({ state, answer });
          const next = yield* host.continue({
            ...identity,
            token: yield* tokenOf(token),
            approver: call.approver,
          });
          expect(next).toEqual({ _tag: "Asked" });
          outstanding.push(call.left.map((question) => question.state));
        }
        // Each answer produced exactly one next question, in order.
        expect(outstanding).toEqual([["b"], ["c"]]);

        const last = yield* host.continue({
          ...identity,
          token: yield* tokenOf(token),
          approver: request({ state: "c", answer: "accepted" }).approver,
        });
        expect(last).toEqual<Reply>({
          _tag: "Finished",
          value: "a:accepted,b:declined,c:accepted",
        });
      }),
    ),
  );

  describe("a continuation that is not for this run", () => {
    const parkedRun = (host: Host) =>
      Effect.gen(function* () {
        const token = yield* Ref.make<string | undefined>(undefined);
        yield* fresh(host, asking(["s1"], [], token));
        return yield* tokenOf(token);
      });
    const answer = request({ state: "s1", answer: "accepted" }).approver;

    it.effect.each([
      ["another thread", { threadId: ThreadId.make("thread:other") }],
      ["another provider session", { echo: { ...echo, sessionId: "session-2" } }],
      ["other code", { echo: { ...echo, codeDigest: "digest-2" } }],
      ["a call that only names the token", { echo: undefined }],
    ] as const)("%s is lost, and the run keeps waiting", ([, overrides]) =>
      withHost((host) =>
        Effect.gen(function* () {
          const token = yield* parkedRun(host);
          const error = yield* Effect.flip(
            host.continue({ threadId, echo, ...overrides, token, approver: answer }),
          );
          expect(error).toBeInstanceOf(ScriptRunLostError);
          const done = yield* host.continue({ ...identity, token, approver: answer });
          expect(done).toEqual<Reply>({ _tag: "Finished", value: "accepted" });
        }),
      ),
    );

    it.effect("an unknown token is lost", () =>
      withHost((host) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            host.continue({ ...identity, token: "no-such-run", approver: answer }),
          );
          expect(error).toBeInstanceOf(ScriptRunLostError);
        }),
      ),
    );

    it.effect("a run already collected cannot be collected again", () =>
      withHost((host) =>
        Effect.gen(function* () {
          const token = yield* parkedRun(host);
          yield* host.continue({ ...identity, token, approver: answer });
          const error = yield* Effect.flip(host.continue({ ...identity, token, approver: answer }));
          expect(error).toBeInstanceOf(ScriptRunLostError);
        }),
      ),
    );

    it.effect("a second call on a run that another call is answering is lost", () =>
      withHost((host) =>
        Effect.gen(function* () {
          const token = yield* Ref.make<string | undefined>(undefined);
          const gate = yield* Deferred.make<void>();
          const entered = yield* Deferred.make<void>();
          // The first answer is accepted, then the run goes on running (not parked) so its request waits.
          yield* fresh(host, (run) =>
            Effect.gen(function* () {
              yield* Ref.set(token, run.token);
              yield* run.approver.ask({ state: "s1", message: "question s1" });
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(gate);
              return "finished";
            }),
          );
          const first = yield* host
            .continue({ ...identity, token: yield* tokenOf(token), approver: answer })
            .pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          const error = yield* Effect.flip(
            host.continue({ ...identity, token: yield* tokenOf(token), approver: answer }),
          );
          expect(error).toBeInstanceOf(ScriptRunLostError);
          yield* Deferred.succeed(gate, undefined);
          expect(yield* Fiber.join(first)).toEqual<Reply>({ _tag: "Finished", value: "finished" });
        }),
      ),
    );
  });

  it.effect("returns a run that ended while parked for the late reply, then forgets it", () =>
    withHost((host) =>
      Effect.gen(function* () {
        const token = yield* Ref.make<string | undefined>(undefined);
        // The script's own time limit ends the call that waits.
        yield* fresh(host, (run) =>
          Effect.gen(function* () {
            yield* Ref.set(token, run.token);
            return yield* run.approver.ask({ state: "s1", message: "question s1" }).pipe(
              Effect.timeoutOrElse({
                duration: "10 minutes",
                orElse: () => Effect.succeed("timeout" as const),
              }),
            );
          }),
        );
        yield* TestClock.adjust("10 minutes");
        const late = yield* host.continue({
          ...identity,
          token: yield* tokenOf(token),
          approver: request({ state: "s1", answer: "accepted" }).approver,
        });
        expect(late).toEqual<Reply>({ _tag: "Finished", value: "timeout" });
        const again = yield* Effect.flip(
          host.continue({
            ...identity,
            token: yield* tokenOf(token),
            approver: request().approver,
          }),
        );
        expect(again).toBeInstanceOf(ScriptRunLostError);
      }),
    ),
  );

  it.effect("drops a finished run nobody collected after five minutes", () =>
    withHost((host) =>
      Effect.gen(function* () {
        const token = yield* Ref.make<string | undefined>(undefined);
        yield* fresh(host, (run) =>
          Effect.gen(function* () {
            yield* Ref.set(token, run.token);
            return yield* run.approver.ask({ state: "s1", message: "question s1" }).pipe(
              Effect.timeoutOrElse({
                duration: "1 minute",
                orElse: () => Effect.succeed("timeout" as const),
              }),
            );
          }),
        );
        yield* TestClock.adjust("1 minute");
        yield* TestClock.adjust("301 seconds");
        const error = yield* Effect.flip(
          host.continue({
            ...identity,
            token: yield* tokenOf(token),
            approver: request().approver,
          }),
        );
        expect(error).toBeInstanceOf(ScriptRunLostError);
      }),
    ),
  );

  it.effect("keeps the time spent waiting on a person apart from the run's own", () =>
    withHost((host) =>
      Effect.gen(function* () {
        const token = yield* Ref.make<string | undefined>(undefined);
        const waited = yield* Ref.make<ReadonlyArray<number>>([]);
        yield* fresh(host, (run) =>
          Effect.gen(function* () {
            yield* Ref.set(token, run.token);
            yield* run.approver.ask({ state: "s1", message: "question s1" });
            yield* Ref.set(waited, [yield* Ref.get(run.parking.parkedMs)]);
            return "ok";
          }),
        );
        yield* TestClock.adjust("2 minutes");
        yield* host.continue({
          ...identity,
          token: yield* tokenOf(token),
          approver: request({ state: "s1", answer: "accepted" }).approver,
        });
        expect(yield* Ref.get(waited)).toEqual([120_000]);
      }),
    ),
  );

  it.effect(
    "a card nobody answers ends as unconfirmed after half an hour, and the run goes on",
    () =>
      withHost((host) =>
        Effect.gen(function* () {
          const token = yield* Ref.make<string | undefined>(undefined);
          const seen: Array<RunAnswer> = [];
          yield* fresh(host, asking(["s1"], seen, token));
          yield* TestClock.adjust("29 minutes");
          expect(seen).toEqual([]);
          yield* TestClock.adjust("2 minutes");
          expect(seen).toEqual(["unconfirmed"]);
          const late = yield* host.continue({
            ...identity,
            token: yield* tokenOf(token),
            approver: request().approver,
          });
          expect(late).toEqual<Reply>({ _tag: "Finished", value: "unconfirmed" });
        }),
      ),
  );

  describe("handing a run off", () => {
    const callId = "toolu-1";
    /** A run its request waits on, which ends (or first asks) once `gate` opens. */
    const running = Effect.fnUntraced(function* (host: Host, question?: string) {
      const gate = yield* Deferred.make<void>();
      const started = yield* Deferred.make<string>();
      const ended = yield* Deferred.make<void>();
      const reported = yield* Queue.unbounded<string>();
      const call = yield* host
        .start({
          ...identity,
          callId,
          approver: request().approver,
          body: (run) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, run.token);
              yield* Deferred.await(gate);
              if (question === undefined) return "finished";
              return yield* run.approver.ask({ state: question, message: question });
            }).pipe(Effect.ensuring(Deferred.succeed(ended, undefined))),
          onDefect: () => "defect",
          onUncollected: (token) => Queue.offer(reported, token),
        })
        .pipe(Effect.forkChild);
      const token = yield* Deferred.await(started);
      return { gate, ended, reported, call, token };
    });
    const collect = (host: Host, token: string, approver = request().approver, id?: string) =>
      host.continue({ threadId, token, approver, callId: id });

    it.effect("ends only the named call, and a later call collects the result", () =>
      withHost((host) =>
        Effect.gen(function* () {
          const run = yield* running(host);
          expect(yield* host.handOff(threadId, "toolu-other")).toBe(false);
          expect(yield* host.handOff(ThreadId.make("thread:other"), callId)).toBe(false);
          expect(yield* host.handOff(threadId, callId)).toBe(true);
          expect(yield* Fiber.join(run.call)).toEqual<Reply>({
            _tag: "HandedOff",
            token: run.token,
          });
          expect(yield* host.uncollected(run.token)).toBeUndefined();

          // The call that waits for it can be handed off in turn.
          const second = yield* collect(host, run.token, undefined, "toolu-2").pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          expect(yield* host.handOff(threadId, "toolu-2")).toBe(true);
          expect((yield* Fiber.join(second))._tag).toBe("HandedOff");

          yield* Deferred.succeed(run.gate, undefined);
          expect(yield* Queue.take(run.reported)).toBe(run.token);
          expect(yield* host.uncollected(run.token)).toEqual({ state: "finished", asks: 0 });
          expect(yield* collect(host, run.token)).toEqual<Reply>({
            _tag: "Finished",
            value: "finished",
          });
          expect(yield* host.uncollected(run.token)).toBeUndefined();
        }),
      ),
    );

    it.effect("a question asked after the hand-off waits for the call that collects the run", () =>
      withHost((host) =>
        Effect.gen(function* () {
          const run = yield* running(host, "s1");
          yield* host.handOff(threadId, callId);
          yield* Fiber.join(run.call);
          yield* Deferred.succeed(run.gate, undefined);
          expect(yield* Queue.take(run.reported)).toBe(run.token);
          expect(yield* host.uncollected(run.token)).toEqual({ state: "asking", asks: 1 });
          const answer = request({ state: "s1", answer: "accepted" }).approver;
          expect(yield* collect(host, run.token, answer)).toEqual<Reply>({
            _tag: "Finished",
            value: "accepted",
          });
        }),
      ),
    );

    it.effect("keeps a call that is showing the person a question", () =>
      withHost((host) =>
        Effect.gen(function* () {
          const shown = yield* Deferred.make<void>();
          const answer = yield* Deferred.make<Approval>();
          const call = yield* host
            .start({
              ...identity,
              callId,
              approver: {
                ask: () =>
                  Deferred.succeed(shown, undefined).pipe(Effect.andThen(Deferred.await(answer))),
              },
              body: asking(["s1"]),
              onDefect: () => "defect",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(shown);
          expect(yield* host.handOff(threadId, callId)).toBe(false);
          yield* Deferred.succeed(answer, "accepted");
          expect(yield* Fiber.join(call)).toEqual<Reply>({ _tag: "Finished", value: "accepted" });
        }),
      ),
    );

    it.effect.each([
      ["stopping the run", (host: Host, token: string) => host.stop(threadId, token)],
      ["stopping the turn", (host: Host) => host.releaseThread(threadId)],
    ] as const)("%s ends it", ([, end]) =>
      withHost((host) =>
        Effect.gen(function* () {
          const run = yield* running(host);
          expect(yield* host.stop(threadId, run.token)).toBe(false);
          yield* host.handOff(threadId, callId);
          yield* Fiber.join(run.call);
          yield* end(host, run.token);
          yield* Deferred.await(run.ended);
          expect(yield* Effect.flip(collect(host, run.token))).toBeInstanceOf(ScriptRunLostError);
        }),
      ),
    );
  });

  describe("limits", () => {
    it.effect("a run asks at most eight times, and the ninth question is never put to anyone", () =>
      withHost((host) =>
        Effect.gen(function* () {
          const token = yield* Ref.make<string | undefined>(undefined);
          const seen: Array<RunAnswer> = [];
          const states = Array.from({ length: 9 }, (_, index) => `s${index + 1}`);
          const first = request();
          yield* fresh(host, asking(states, seen, token), first.approver);
          const put: Array<string> = first.left.map((question) => question.state);
          let last: Reply = { _tag: "Asked" };
          for (const state of states.slice(0, 8)) {
            const call = request({ state, answer: "accepted" });
            last = yield* host.continue({
              ...identity,
              token: yield* tokenOf(token),
              approver: call.approver,
            });
            put.push(...call.left.map((question) => question.state));
          }
          expect(put).toEqual(states.slice(0, 8));
          expect(seen).toEqual([...Array(8).fill("accepted"), "limit"]);
          expect(last._tag).toBe("Finished");
        }),
      ),
    );

    it.effect("a fifth waiting run of a thread ends the oldest one", () =>
      withHost((host) =>
        Effect.gen(function* () {
          const interrupted = yield* Ref.make<ReadonlyArray<number>>([]);
          const tokens: Array<string> = [];
          for (const index of [1, 2, 3, 4, 5]) {
            const holder = yield* Ref.make<string | undefined>(undefined);
            yield* fresh(host, (run) =>
              asking(
                ["s1"],
                [],
                holder,
              )(run).pipe(
                Effect.onInterrupt(() => Ref.update(interrupted, (list) => [...list, index])),
              ),
            );
            tokens.push(yield* tokenOf(holder));
          }
          expect(yield* Ref.get(interrupted)).toEqual([1]);
          const error = yield* Effect.flip(
            host.continue({ ...identity, token: tokens[0]!, approver: request().approver }),
          );
          expect(error).toBeInstanceOf(ScriptRunLostError);
          const second = yield* host.continue({
            ...identity,
            token: tokens[1]!,
            approver: request({ state: "s1", answer: "accepted" }).approver,
          });
          expect(second._tag).toBe("Finished");
        }),
      ),
    );

    it.effect(
      "a fifth run of a thread is refused while the others are executing, and none is stopped",
      () =>
        withHost((host) =>
          Effect.gen(function* () {
            const stopped = yield* Ref.make(0);
            const started = yield* Queue.unbounded<void>();
            for (let index = 0; index < 4; index++) {
              yield* fresh(host, () =>
                Queue.offer(started, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Ref.update(stopped, (n) => n + 1)),
                ),
              ).pipe(Effect.forkChild);
              yield* Queue.take(started);
            }
            const error = yield* Effect.flip(fresh(host, asking(["s1"])));
            expect(error).toBeInstanceOf(ScriptRunLimitError);
            expect(yield* Ref.get(stopped)).toBe(0);
          }),
        ),
    );

    it.effect("refuses a 33rd waiting run on the server", () =>
      withHost((host) =>
        Effect.gen(function* () {
          for (let index = 0; index < 32; index++) {
            yield* fresh(host, asking(["s1"]), request().approver, {
              threadId: ThreadId.make(`thread:${Math.floor(index / 4)}`),
            });
          }
          const error = yield* Effect.flip(
            fresh(host, asking(["s1"]), request().approver, {
              threadId: ThreadId.make("thread:other"),
            }),
          );
          expect(error).toBeInstanceOf(ScriptRunLimitError);
        }),
      ),
    );
  });

  describe("cleanup", () => {
    it.effect("a request interrupted while its run is still running ends the run", () =>
      withHost((host) =>
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const interrupted = yield* Deferred.make<void>();
          const token = yield* Ref.make<string | undefined>(undefined);
          const call = yield* fresh(host, (run) =>
            Ref.set(token, run.token).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            ),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(started);
          yield* Fiber.interrupt(call);
          yield* Deferred.await(interrupted);
          const error = yield* Effect.flip(
            host.continue({
              ...identity,
              token: yield* tokenOf(token),
              approver: request().approver,
            }),
          );
          expect(error).toBeInstanceOf(ScriptRunLostError);
        }),
      ),
    );

    it.effect("a defect in the run is the run's answer", () =>
      withHost((host) =>
        Effect.gen(function* () {
          const reply = yield* fresh(host, () => Effect.die("boom"));
          expect(reply).toEqual<Reply>({ _tag: "Finished", value: "defect" });
        }),
      ),
    );

    it.effect("releasing a thread ends its parked runs and no other thread's", () =>
      withHost((host) =>
        Effect.gen(function* () {
          const interrupted = yield* Ref.make<ReadonlyArray<string>>([]);
          const holders = new Map<string, Ref.Ref<string | undefined>>();
          const park = (name: string, overrides: Partial<typeof identity>) =>
            Effect.gen(function* () {
              const holder = yield* Ref.make<string | undefined>(undefined);
              holders.set(name, holder);
              yield* fresh(
                host,
                (run) =>
                  asking(
                    ["s1"],
                    [],
                    holder,
                  )(run).pipe(
                    Effect.onInterrupt(() => Ref.update(interrupted, (list) => [...list, name])),
                  ),
                request().approver,
                overrides,
              );
            });
          const other = ThreadId.make("thread:other");
          yield* park("mine", {});
          yield* park("theirs", { threadId: other });

          yield* host.releaseThread(threadId);

          expect(yield* Ref.get(interrupted)).toEqual(["mine"]);
          const lost = yield* Effect.flip(
            host.continue({
              ...identity,
              token: yield* tokenOf(holders.get("mine")!),
              approver: request().approver,
            }),
          );
          expect(lost).toBeInstanceOf(ScriptRunLostError);
          const kept = yield* host.continue({
            ...identity,
            threadId: other,
            token: yield* tokenOf(holders.get("theirs")!),
            approver: request({ state: "s1", answer: "accepted" }).approver,
          });
          expect(kept._tag).toBe("Finished");
        }),
      ),
    );

    it.effect("closing the host's scope interrupts the runs that are parked", () =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const host = yield* makeHost().pipe(Effect.provideService(Scope.Scope, scope));
        const interrupted = yield* Deferred.make<void>();
        yield* fresh(host, (run) =>
          asking(["s1"])(run).pipe(
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
        );
        yield* Scope.close(scope, Exit.void);
        yield* Deferred.await(interrupted);
      }),
    );
  });
});
