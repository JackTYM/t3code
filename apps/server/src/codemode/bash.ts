import { toolError, type ToolError } from "@opencode/codemode";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { gitForWindowsBash, isCommandAvailable, resolveCommandPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import { CODE_MODE_LIMITS as LIMITS } from "./limits.ts";

interface BashInput {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  /** Merged over the server's environment, minus the keys that are the server's own. */
  readonly environment: NodeJS.ProcessEnv | undefined;
}

interface BashResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly durationMs: number;
}

interface Rendered {
  readonly text: string;
  readonly omitted: number;
}

/**
 * Keeps the first `headBytes` and the last `tailBytes` of a stream. Errors sit at the end of a
 * long output, so a head-only cap would hide exactly the part a script needs.
 */
const makeHeadTail = (headBytes: number, tailBytes: number) => {
  const head: Array<Buffer> = [];
  let headLength = 0;
  let tail: Buffer = Buffer.alloc(0);
  let total = 0;

  const push = (chunk: Uint8Array) => {
    total += chunk.byteLength;
    let rest = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (headLength < headBytes) {
      const take = Math.min(headBytes - headLength, rest.length);
      head.push(rest.subarray(0, take));
      headLength += take;
      rest = rest.subarray(take);
    }
    if (rest.length === 0) return;
    // Compact only once the buffer doubles, so a flood of small chunks stays linear.
    tail = Buffer.concat([tail, rest]);
    if (tail.length > tailBytes * 2) tail = tail.subarray(tail.length - tailBytes);
  };

  const render = (): Rendered => {
    const headBuffer = Buffer.concat(head);
    const tailBuffer = tail.length > tailBytes ? tail.subarray(tail.length - tailBytes) : tail;
    const omitted = total - headBuffer.length - tailBuffer.length;
    if (omitted <= 0) {
      return { text: Buffer.concat([headBuffer, tailBuffer]).toString("utf8"), omitted: 0 };
    }
    return {
      text: `${headBuffer.toString("utf8")}\n[... ${omitted} bytes omitted ...]\n${tailBuffer.toString("utf8")}`,
      omitted,
    };
  };

  return { push, render };
};

// The integrated terminal drops the same prefixes: they carry the server's auth and telemetry tokens.
const isServerOnlyEnvironmentKey = (key: string) => /^(T3CODE_|VITE_)/i.test(key);

const childEnvironment = (
  server: NodeJS.ProcessEnv,
  override: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(server).filter(([key]) => !isServerOnlyEnvironmentKey(key))),
  ...override,
});

const resolveShell = Effect.fn("codemode.bash.resolveShell")(function* (
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<string, ToolError, FileSystem.FileSystem | Path.Path> {
  const options = { env: environment };
  if ((yield* HostProcess.Platform) === "win32") {
    const git = yield* resolveCommandPath("git", options);
    const bash = git === null ? undefined : gitForWindowsBash(git);
    if (bash === undefined) return yield* toolError("bash is not available on this host.");
    return bash;
  }
  return (yield* isCommandAvailable("bash", options)) ? "bash" : "sh";
});

export const runBash = Effect.fn("codemode.bash.run")(function* (
  input: BashInput,
): Effect.fn.Return<
  BashResult,
  ToolError,
  ProcessRunner.ProcessRunner | FileSystem.FileSystem | Path.Path
> {
  const runner = yield* ProcessRunner.ProcessRunner;
  const environment = childEnvironment(yield* HostProcess.Environment, input.environment);
  const shell = yield* resolveShell(environment);
  const startedAt = yield* Clock.currentTimeMillis;
  // The runner keeps a stream's head only; the chunk hooks see every byte, so the tails come from them.
  const stdout = makeHeadTail(LIMITS.bashReturnedHeadBytes, LIMITS.bashReturnedTailBytes);
  const stderr = makeHeadTail(LIMITS.bashReturnedHeadBytes, LIMITS.bashReturnedTailBytes);

  const outcome = yield* runner
    .run({
      command: shell,
      // Redirecting stdin in the shell keeps a command that reads it from hanging until the timeout.
      // Writing an empty stdin from the runner instead races a child that has already exited, and
      // the broken pipe fails the whole run.
      args: ["-c", `exec </dev/null; ${input.command}`],
      cwd: input.cwd,
      env: environment,
      // Exactly `environment`: a key the scrub dropped must not come back from the server's own.
      inheritEnv: false,
      timeout: input.timeoutMs,
      maxOutputBytes: LIMITS.bashCollectBytes,
      outputMode: "truncate",
      onStdoutChunk: stdout.push,
      onStderrChunk: stderr.push,
    })
    .pipe(
      Effect.catchTags({ ProcessTimeoutError: () => Effect.succeed("timedOut" as const) }),
      Effect.mapError((error) => toolError(error.message)),
    );
  const durationMs = (yield* Clock.currentTimeMillis) - startedAt;

  if (outcome === "timedOut") {
    const partialStdout = stdout.render();
    const partialStderr = stderr.render();
    return {
      exitCode: null,
      stdout: partialStdout.text,
      stderr: partialStderr.text,
      timedOut: true,
      truncated: partialStdout.omitted > 0 || partialStderr.omitted > 0,
      durationMs,
    };
  }

  const renderedStdout = stdout.render();
  const renderedStderr = stderr.render();
  return {
    exitCode: outcome.code,
    stdout: renderedStdout.text,
    stderr: renderedStderr.text,
    timedOut: false,
    truncated:
      renderedStdout.omitted > 0 ||
      renderedStderr.omitted > 0 ||
      outcome.stdoutTruncated ||
      outcome.stderrTruncated,
    durationMs,
  };
});
