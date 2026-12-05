// @effect-diagnostics nodeBuiltinImport:off - probes whether a spawned pid is still alive.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import { runBash } from "./bash.ts";
import { CODE_MODE_LIMITS as LIMITS } from "./limits.ts";

const isWindows = HostProcess.Platform.defaultValue() === "win32";

const layer = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));

const makeDirectory = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-bash-" });
  return yield* fileSystem.realPath(directory);
});

const run = (cwd: string, command: string, timeoutMs: number = LIMITS.bashDefaultTimeoutMs) =>
  runBash({ command, cwd, timeoutMs, environment: undefined });

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// The command writes its pids first, so the file exists by the time any output does.
const readPids = (file: string) =>
  NodeFS.readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map(Number);

describe.skipIf(isWindows)("runBash", () => {
  it.layer(layer, { excludeTestServices: true })("with the real process runner", (it) => {
    it.effect("returns stdout, stderr and a zero exit code separately", () =>
      Effect.gen(function* () {
        const cwd = yield* makeDirectory;
        const result = yield* run(cwd, "echo out; echo err 1>&2");
        expect(result).toMatchObject({
          exitCode: 0,
          stdout: "out\n",
          stderr: "err\n",
          timedOut: false,
          truncated: false,
        });
      }),
    );

    it.effect("reports a non-zero exit as a result, not a failure", () =>
      Effect.gen(function* () {
        const cwd = yield* makeDirectory;
        const result = yield* run(cwd, "echo nope 1>&2; exit 3");
        expect(result).toMatchObject({
          exitCode: 3,
          stdout: "",
          stderr: "nope\n",
          timedOut: false,
        });
      }),
    );

    it.effect(
      "leaves the server's own T3CODE_ and VITE_ variables out of the command's environment",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeDirectory;
          const result = yield* runBash({
            command: "env",
            cwd,
            timeoutMs: LIMITS.bashDefaultTimeoutMs,
            environment: { CODEMODE_EXPLICIT: "kept", T3CODE_FROM_OPTIONS: "asked for" },
          }).pipe(
            Effect.provideService(HostProcess.Environment, {
              ...HostProcess.Environment.defaultValue(),
              T3CODE_DEV_AUTH_TOKEN: "server-secret",
              t3code_lowercase: "server-secret",
              VITE_HTTP_URL: "http://localhost",
              CODEMODE_INHERITED: "kept",
            }),
          );
          const lines = result.stdout.split("\n");
          expect(lines).toContain("CODEMODE_INHERITED=kept");
          expect(lines).toContain("CODEMODE_EXPLICIT=kept");
          expect(lines).toContain("T3CODE_FROM_OPTIONS=asked for");
          expect(result.stdout).not.toMatch(/server-secret|VITE_HTTP_URL/);
        }),
    );

    it.effect("runs in the given cwd", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const cwd = yield* makeDirectory;
        const result = yield* run(cwd, "pwd");
        expect(path.resolve(result.stdout.trim())).toBe(cwd);
      }),
    );

    it.effect("fails with a readable error when the cwd does not exist", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const cwd = yield* makeDirectory;
        const error = yield* run(path.join(cwd, "missing"), "true").pipe(Effect.flip);
        expect(error.message).toContain("Failed to spawn");
      }),
    );

    it.effect("ends a command that reads stdin instead of hanging", () =>
      Effect.gen(function* () {
        const cwd = yield* makeDirectory;
        const result = yield* run(cwd, "cat; echo done", 20_000);
        expect(result).toMatchObject({ exitCode: 0, stdout: "done\n", timedOut: false });
      }),
    );

    it.effect("keeps the head and the tail of a long output and counts what it dropped", () =>
      Effect.gen(function* () {
        const cwd = yield* makeDirectory;
        const result = yield* run(cwd, "seq 1 200000; seq 1 100000 1>&2");
        const total = Buffer.byteLength(
          Array.from({ length: 200_000 }, (_, index) => `${index + 1}\n`).join(""),
        );
        const kept = LIMITS.bashReturnedHeadBytes + LIMITS.bashReturnedTailBytes;
        expect(result.truncated).toBe(true);
        expect(result.stdout.startsWith("1\n2\n3\n")).toBe(true);
        expect(result.stdout.endsWith("199999\n200000\n")).toBe(true);
        expect(result.stdout).toContain(`[... ${total - kept} bytes omitted ...]`);
        expect(Buffer.byteLength(result.stdout)).toBeLessThan(kept + 100);
        expect(result.stderr.startsWith("1\n2\n3\n")).toBe(true);
        expect(result.stderr.endsWith("99999\n100000\n")).toBe(true);
        expect(Buffer.byteLength(result.stderr)).toBeLessThan(kept + 100);
      }),
    );

    it.effect("caps what it collects at 1 MiB per stream and says so", () =>
      Effect.gen(function* () {
        const cwd = yield* makeDirectory;
        const result = yield* run(
          cwd,
          `head -c ${LIMITS.bashCollectBytes * 3} /dev/zero | tr '\\0' 'a' 1>&2`,
        );
        expect(result.exitCode).toBe(0);
        expect(result.truncated).toBe(true);
        expect(Buffer.byteLength(result.stderr)).toBeLessThan(
          LIMITS.bashReturnedHeadBytes + LIMITS.bashReturnedTailBytes + 100,
        );
      }),
    );

    it.effect("times out with the partial output and kills the child", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const cwd = yield* makeDirectory;
        const pidFile = path.join(cwd, "pids");
        const result = yield* run(
          cwd,
          `echo $$ > pids; echo partial; echo why 1>&2; sleep 30`,
          1_000,
        );
        expect(result).toMatchObject({
          exitCode: null,
          timedOut: true,
          stdout: "partial\n",
          stderr: "why\n",
        });
        const [shellPid] = readPids(pidFile);
        expect(shellPid).toBeDefined();
        // The runner force-kills one second after it asks the child to stop.
        yield* Effect.promise(() => expect.poll(() => isAlive(shellPid ?? 0)).toBe(false));
      }),
    );

    it.effect("a timeout also reaches a background grandchild of the shell", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const cwd = yield* makeDirectory;
        const pidFile = path.join(cwd, "pids");
        yield* run(cwd, `sleep 30 & echo $! > pids; wait`, 1_000);
        const [grandchildPid] = readPids(pidFile);
        expect(grandchildPid).toBeDefined();
        yield* Effect.promise(() => expect.poll(() => isAlive(grandchildPid ?? 0)).toBe(false));
      }),
    );

    it.effect("interrupting the run kills the child", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const cwd = yield* makeDirectory;
        const pidFile = path.join(cwd, "pids");
        const fiber = yield* run(cwd, `echo $$ > pids; sleep 30`).pipe(Effect.forkChild);
        yield* Effect.promise(() =>
          expect
            .poll(() => NodeFS.existsSync(pidFile) && NodeFS.readFileSync(pidFile, "utf8") !== "")
            .toBe(true),
        );
        const [shellPid] = readPids(pidFile);
        yield* Fiber.interrupt(fiber);
        yield* Effect.promise(() => expect.poll(() => isAlive(shellPid ?? 0)).toBe(false));
      }),
    );
  });
});
