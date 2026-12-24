// @effect-diagnostics nodeBuiltinImport:off - `matchesGlob` has no Effect Path equivalent.
import * as NodePath from "node:path";

import { CodeMode, Tool, toolError } from "@opencode/codemode";
import type { CodeModeToolName } from "@t3tools/contracts/codeMode";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import * as ProcessRunner from "../processRunner.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import { CONTENT_SEARCH_MAX_MATCHES_PER_FILE } from "../workspace/WorkspaceSearchIndex.ts";
import { runBash } from "./bash.ts";
import { displayPath, resolveWithinRoots } from "./containment.ts";
import type { FileChangeSink } from "./FileChangeRecorder.ts";
import { buildFileDiff } from "./fileDiff.ts";
import { HOST_TOOL_SPECS } from "./hostToolSpecs.ts";
import { CODE_MODE_LIMITS as LIMITS } from "./limits.ts";
import type { MediaCollector } from "./media.ts";
import { globQueryFor, grepScopeFor } from "./searchScope.ts";
import { makeViewTool } from "./viewTool.ts";

export interface HostToolOptions {
  /**
   * Absolute real paths the script may touch. roots[0] is the thread's cwd, the base for relative
   * paths; the rest are its task-folder worktrees. Nothing outside these is readable or writable.
   */
  readonly roots: readonly [string, ...ReadonlyArray<string>];
  /** Environment for `bash`; undefined = the server's. */
  readonly environment?: NodeJS.ProcessEnv | undefined;
  /** Where `tools.view` keeps the pictures the script looked at, for the end of the run. */
  readonly media: MediaCollector;
  /** Told after every successful write and edit; the timeline row for it. Never fails. */
  readonly onFileChange?: FileChangeSink | undefined;
}

type ToolInput<Name extends CodeModeToolName> = (typeof HOST_TOOL_SPECS)[Name]["input"]["Type"];

export type HostTools = { readonly [Name in CodeModeToolName]: Tool.Tool<never> };

const CONTENT_SEARCH_QUERY_MAX_CHARS = 256;
const FILE_CHECK_CONCURRENCY = 8;

/** Signatures the model sees, built from the schemas alone (no services). */
export const HOST_TOOL_CATALOG = CodeMode.make({
  tools: {
    read: Tool.make({ ...HOST_TOOL_SPECS.read, execute: () => Effect.die("catalog only") }),
    glob: Tool.make({ ...HOST_TOOL_SPECS.glob, execute: () => Effect.die("catalog only") }),
    grep: Tool.make({ ...HOST_TOOL_SPECS.grep, execute: () => Effect.die("catalog only") }),
    bash: Tool.make({ ...HOST_TOOL_SPECS.bash, execute: () => Effect.die("catalog only") }),
    write: Tool.make({ ...HOST_TOOL_SPECS.write, execute: () => Effect.die("catalog only") }),
    edit: Tool.make({ ...HOST_TOOL_SPECS.edit, execute: () => Effect.die("catalog only") }),
    view: Tool.make({ ...HOST_TOOL_SPECS.view, execute: () => Effect.die("catalog only") }),
  },
}).catalog;

// Models often write `content` for `contents`. The alias is accepted but not advertised in
// HOST_TOOL_CATALOG, and both keys decode to `contents`, so hooks and approval previews only ever
// see `contents`.
const WRITE_INPUT = Schema.Union([
  HOST_TOOL_SPECS.write.input,
  Schema.Struct({ path: Schema.String, content: Schema.String }),
]).pipe(
  Schema.decodeTo(
    HOST_TOOL_SPECS.write.input,
    SchemaTransformation.transform({
      decode: (value) =>
        "contents" in value ? value : { path: value.path, contents: value.content },
      encode: (value) => value,
    }),
  ),
);

const splitLines = (contents: string): Array<string> => {
  const lines = contents.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

const cutLine = (line: string): string => {
  if (line.length <= LIMITS.readMaxLineChars) return line;
  const lastKept = line.charCodeAt(LIMITS.readMaxLineChars - 1);
  // Keep a surrogate pair whole.
  const end =
    lastKept >= 0xd800 && lastKept <= 0xdbff
      ? LIMITS.readMaxLineChars - 1
      : LIMITS.readMaxLineChars;
  return `${line.slice(0, end)}…[cut]`;
};

const lineNumberAt = (contents: string, index: number): number => {
  let line = 1;
  for (
    let at = contents.indexOf("\n");
    at !== -1 && at < index;
    at = contents.indexOf("\n", at + 1)
  ) {
    line += 1;
  }
  return line;
};

const matchesGlobPattern = (candidate: string, pattern: string): boolean => {
  try {
    return NodePath.posix.matchesGlob(candidate, pattern);
  } catch {
    return false;
  }
};

/** A pattern without a slash names files at any depth, as in .gitignore. */
const normalizeGlob = (pattern: string): string => {
  const trimmed = pattern.startsWith("./") ? pattern.slice(2) : pattern;
  return trimmed.includes("/") ? trimmed : `**/${trimmed}`;
};

const errorCode = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause
    ? String((cause as { code: unknown }).code)
    : undefined;

/** Turns a file-service failure into the one line the script (and the model) reads. */
const describeFileError = (error: unknown, shown: string) => {
  if (typeof error !== "object" || error === null || !("_tag" in error)) {
    return toolError(String(error));
  }
  const failure = error as { _tag: string; message: string; cause?: unknown };
  switch (failure._tag) {
    case "ToolError":
      return toolError(failure.message);
    case "WorkspaceBinaryFileError":
      return toolError(`${shown} is binary. Use tools.bash("file ...") or skip it.`);
    case "WorkspacePathNotFileError":
      return toolError(`${shown} is not a regular file.`);
    case "WorkspaceFilePathEscapeError":
    case "WorkspacePathOutsideRootError":
      return toolError(
        `${shown} resolves outside the workspace or is protected (.git, server state).`,
      );
    case "UnknownWorkspaceError":
      return toolError(`${shown} is not in a registered workspace.`);
    case "WorkspaceFileSystemOperationError": {
      const code = errorCode(failure.cause);
      if (code === "ENOENT" || code === "ENOTDIR") return toolError(`No such file: ${shown}`);
      if (code === "EACCES" || code === "EPERM") return toolError(`Permission denied: ${shown}`);
      if (code === "EISDIR") return toolError(`${shown} is a directory, not a file.`);
      return toolError(failure.message);
    }
    default:
      return toolError(failure.message);
  }
};

/** Closes over the services, so the tools have no Effect requirements and CodeMode.make stays `R = never`. */
export const makeHostTools = Effect.fn("codemode.makeHostTools")(function* (
  options: HostToolOptions,
) {
  const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { roots, environment } = options;
  // Two `Promise.all` edits to one file must both land, so each read-modify-write is serialized.
  const fileLocks = yield* KeyedLock.make<string>();

  const resolve = (requested: string) =>
    resolveWithinRoots(roots, requested).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const show = (absolutePath: string) => displayPath(path, roots, absolutePath);
  // The file services expand a leading `~/`, which would leave the workspace.
  const serviceRelativePath = (relativePath: string) =>
    relativePath.startsWith("~") ? `./${relativePath}` : relativePath;

  const readText = (
    resolved: { readonly root: string; readonly relativePath: string },
    shown: string,
  ) =>
    workspaceFileSystem
      .readFile({
        cwd: resolved.root,
        relativePath: serviceRelativePath(resolved.relativePath),
        allowMissing: true,
      })
      .pipe(
        Effect.mapError((error) => describeFileError(error, shown)),
        Effect.flatMap((result) => {
          if (result.exists === false) return Effect.fail(toolError(`No such file: ${shown}`));
          // A link taking the path out of the workspace reads like an absolute path would.
          if (result.readOnly === true) {
            return Effect.fail(toolError(`${shown} resolves outside the workspace.`));
          }
          return Effect.succeed(result);
        }),
      );

  /** Roots to search: the one a `path` names (a directory, or a file for grep), else every root. */
  const searchScopes = Effect.fn("codemode.searchScopes")(function* (
    requested: string | undefined,
    allowFile: boolean,
  ) {
    if (requested === undefined) {
      return roots.map((root) => ({ root, directory: ".", isFile: false }));
    }
    const resolved = yield* resolve(requested);
    const stat = yield* fileSystem.stat(resolved.absolutePath).pipe(Effect.option);
    const isFile = stat._tag === "Some" && stat.value.type === "File";
    if (isFile && !allowFile) {
      return yield* toolError(`${requested} is a file; pass a directory.`);
    }
    return [{ root: resolved.root, directory: resolved.relativePath, isFile }];
  });

  /** The entry's path relative to the scope, or undefined when it lies outside it. */
  const withinScope = (
    entryPath: string,
    scope: { readonly directory: string; readonly isFile: boolean },
  ) => {
    if (scope.isFile) return entryPath === scope.directory ? path.basename(entryPath) : undefined;
    if (scope.directory === ".") return entryPath;
    return entryPath.startsWith(`${scope.directory}/`)
      ? entryPath.slice(scope.directory.length + 1)
      : undefined;
  };

  const read = Tool.make({
    ...HOST_TOOL_SPECS.read,
    execute: Effect.fn("codemode.read")(function* (input: ToolInput<"read">) {
      const resolved = yield* resolve(input.path);
      const shown = show(resolved.absolutePath);
      const file = yield* readText(resolved, shown);
      const lines = splitLines(file.contents);
      const totalLines = lines.length;
      const offset = input.offset ?? 1;
      if (totalLines > 0 && offset > totalLines) {
        return yield* toolError(
          `offset ${offset} is past the end of ${shown} (${totalLines} lines).`,
        );
      }
      const maxLines = input.limit ?? LIMITS.readDefaultLines;
      const window: Array<string> = [];
      let bytes = 0;
      for (let index = offset - 1; index < totalLines && window.length < maxLines; index += 1) {
        const line = cutLine(lines[index] ?? "");
        const size = Buffer.byteLength(line) + 1;
        if (window.length > 0 && bytes + size > LIMITS.readMaxBytes) break;
        bytes += size;
        window.push(line);
      }
      const endLine = totalLines === 0 ? 0 : offset - 1 + window.length;
      const more = endLine < totalLines;
      return {
        path: shown,
        text: window.join("\n"),
        startLine: totalLines === 0 ? 1 : offset,
        endLine,
        totalLines,
        truncated: more || file.truncated,
        ...(more ? { nextOffset: endLine + 1 } : {}),
        ...(file.truncated
          ? {
              note: `${shown} is ${file.byteLength} bytes; only the first ${LIMITS.readFileMaxBytes} bytes were read. Use tools.bash for the rest.`,
            }
          : {}),
      };
    }),
  });

  const glob = Tool.make({
    ...HOST_TOOL_SPECS.glob,
    execute: Effect.fn("codemode.glob")(function* (input: ToolInput<"glob">) {
      if (input.pattern.trim() === "") return yield* toolError("pattern must not be empty.");
      const limit = input.limit ?? LIMITS.globDefaultLimit;
      const pattern = normalizeGlob(input.pattern);
      const scopes = yield* searchScopes(input.path, false);
      const matches: Array<string> = [];
      let overflowed = false;
      let indexCapped = false;
      for (const scope of scopes) {
        const found = yield* workspaceEntries
          .search({
            cwd: scope.root,
            query: globQueryFor(scope.directory, pattern),
            // The index reads `*` as `**`, so a single-level pattern has more candidates than
            // matches; take its largest page and filter exactly here.
            limit: LIMITS.globMaxLimit,
            kind: "file",
          })
          .pipe(Effect.mapError((error) => toolError(error.message)));
        indexCapped ||= found.truncated;
        for (const entry of found.entries) {
          const relative = withinScope(entry.path, scope);
          if (relative === undefined || !matchesGlobPattern(relative, pattern)) continue;
          if (matches.length >= limit) {
            overflowed = true;
            break;
          }
          matches.push(show(path.join(scope.root, entry.path)));
        }
      }
      return {
        matches,
        truncated: overflowed || indexCapped,
        ...(indexCapped && !overflowed
          ? {
              note: `The file index may be incomplete or capped at ${LIMITS.globMaxLimit} candidates for this pattern, so more files may match. Use a longer folder path or a more specific pattern.`,
            }
          : {}),
      };
    }),
  });

  const grep = Tool.make({
    ...HOST_TOOL_SPECS.grep,
    execute: Effect.fn("codemode.grep")(function* (input: ToolInput<"grep">) {
      if (input.pattern === "") return yield* toolError("pattern must not be empty.");
      if (input.pattern.length > CONTENT_SEARCH_QUERY_MAX_CHARS) {
        return yield* toolError(
          `pattern is too long (at most ${CONTENT_SEARCH_QUERY_MAX_CHARS} characters).`,
        );
      }
      const limit = input.limit ?? LIMITS.grepDefaultLimit;
      const outputMode = input.outputMode ?? "content";
      const contextLines = input.contextLines ?? 0;
      const fileGlob = input.glob === undefined ? undefined : normalizeGlob(input.glob);
      const scopes = yield* searchScopes(input.path, true);

      const hits: Array<{
        readonly root: string;
        readonly path: string;
        readonly line: number;
        readonly text: string;
      }> = [];
      let stoppedEarly = false;
      let regexFallbackError: string | undefined;
      for (const scope of scopes) {
        const contentScope = grepScopeFor(scope, fileGlob);
        const found = yield* workspaceEntries
          .searchContents({
            cwd: scope.root,
            query: input.pattern,
            // The scope narrows the search itself; what it leaves in (wildcarded names, a glob
            // wider than node's) is dropped below, so ask for as many as the service allows.
            limit: LIMITS.grepMaxLimit,
            caseSensitive: input.ignoreCase !== true,
            wholeWord: input.wholeWord === true,
            useRegex: input.regex === true,
            ...(contentScope === undefined ? {} : { scope: contentScope }),
          })
          .pipe(Effect.mapError((error) => toolError(error.message)));
        stoppedEarly ||= found.truncated;
        regexFallbackError ??= found.regexFallbackError;
        for (const match of found.matches) {
          const relative = withinScope(match.path, scope);
          if (relative === undefined) continue;
          if (fileGlob !== undefined && !matchesGlobPattern(relative, fileGlob)) continue;
          hits.push({
            root: scope.root,
            path: match.path,
            line: match.lineNumber,
            text: match.lineContent,
          });
        }
      }

      // The index may follow links; a hit whose real path leaves the roots is dropped.
      const absoluteOf = (hit: { readonly root: string; readonly path: string }) =>
        path.join(hit.root, hit.path);
      const distinctFiles = [...new Set(hits.map(absoluteOf))];
      const contained = new Set<string>();
      yield* Effect.forEach(
        distinctFiles,
        (absolutePath) =>
          resolve(absolutePath).pipe(
            Effect.map(() => {
              contained.add(absolutePath);
            }),
            Effect.ignore,
          ),
        { concurrency: FILE_CHECK_CONCURRENCY },
      );
      const kept = hits.filter((hit) => contained.has(absoluteOf(hit)));

      // The note is for a stop the caller's own limit does not explain.
      const stopNote = (shown: number) =>
        stoppedEarly && shown <= limit
          ? {
              note: `The search stopped early (at ${LIMITS.grepMaxLimit} matches or its time budget), so more matches may exist. Narrow it with path, glob or a more specific pattern.`,
            }
          : {};
      const fallback = regexFallbackError === undefined ? {} : { regexFallbackError };

      if (outputMode === "files") {
        const files = [...new Set(kept.map((hit) => show(absoluteOf(hit))))];
        return {
          files: files.slice(0, limit),
          ...fallback,
          truncated: stoppedEarly || files.length > limit,
          ...stopNote(files.length),
        };
      }
      if (outputMode === "count") {
        const counts: Record<string, number> = {};
        for (const hit of kept) {
          const key = show(absoluteOf(hit));
          counts[key] = (counts[key] ?? 0) + 1;
        }
        // The index stops reading a file at its per-file cap without saying so, so a count that
        // reaches it is a floor.
        const capped = Object.values(counts).some(
          (count) => count >= CONTENT_SEARCH_MAX_MATCHES_PER_FILE,
        );
        return {
          counts,
          ...fallback,
          truncated: stoppedEarly || capped,
          // The index now reports a file at its cap as a truncated search, so the cap's own note
          // comes first: it says what the count means.
          ...(capped
            ? {
                note: `A file's count stops at ${CONTENT_SEARCH_MAX_MATCHES_PER_FILE} matches, so a count of ${CONTENT_SEARCH_MAX_MATCHES_PER_FILE} means at least that many.`,
              }
            : stopNote(0)),
        };
      }

      const listed = kept.slice(0, limit);
      const contextByFile = new Map<string, Array<string>>();
      if (contextLines > 0) {
        yield* Effect.forEach(
          [...new Set(listed.map(absoluteOf))],
          (absolutePath) =>
            resolve(absolutePath).pipe(
              Effect.flatMap((resolved) => readText(resolved, show(absolutePath))),
              Effect.map((file) => {
                contextByFile.set(absolutePath, splitLines(file.contents));
              }),
              Effect.ignore,
            ),
          { concurrency: FILE_CHECK_CONCURRENCY },
        );
      }
      const matches = listed.map((hit) => {
        const fileLines = contextByFile.get(absoluteOf(hit));
        const before = fileLines
          ?.slice(Math.max(0, hit.line - 1 - contextLines), hit.line - 1)
          .map(cutLine);
        const after = fileLines?.slice(hit.line, hit.line + contextLines).map(cutLine);
        return {
          path: show(absoluteOf(hit)),
          line: hit.line,
          text: cutLine(hit.text),
          ...(before === undefined || before.length === 0 ? {} : { before }),
          ...(after === undefined || after.length === 0 ? {} : { after }),
        };
      });
      return {
        matches,
        ...fallback,
        truncated: stoppedEarly || kept.length > limit,
        ...stopNote(kept.length),
      };
    }),
  });

  // Unlike the file tools, a command is not confined to the workspace (it can `cd` anywhere), so
  // its cwd is not either. Whether it may run is the permission policy's call, not a path wall.
  const bashCwd = Effect.fn("codemode.bashCwd")(function* (requested: string | undefined) {
    if (requested === undefined) return roots[0];
    if (requested.trim() === "") return yield* toolError("cwd must not be empty.");
    if (requested.includes("\0")) return yield* toolError("cwd must not contain NUL bytes.");
    if (requested.startsWith("~")) {
      return yield* toolError(
        `cwd ${requested} starts with ~, which is not expanded. Use an absolute path.`,
      );
    }
    const absolutePath = path.resolve(roots[0], requested);
    const info = yield* fileSystem.stat(absolutePath).pipe(Effect.option);
    if (info._tag === "None") return yield* toolError(`cwd ${absolutePath} does not exist.`);
    if (info.value.type !== "Directory") {
      return yield* toolError(`cwd ${absolutePath} is not a directory.`);
    }
    return absolutePath;
  });

  const bash = Tool.make({
    ...HOST_TOOL_SPECS.bash,
    execute: Effect.fn("codemode.bash")(function* (input: ToolInput<"bash">) {
      if (input.command.trim() === "") return yield* toolError("command must not be empty.");
      const cwd = yield* bashCwd(input.cwd);
      return yield* runBash({
        command: input.command,
        cwd,
        timeoutMs: input.timeoutMs ?? LIMITS.bashDefaultTimeoutMs,
        environment,
      }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    }),
  });

  const write = Tool.make({
    ...HOST_TOOL_SPECS.write,
    input: WRITE_INPUT,
    execute: Effect.fn("codemode.write")(function* (
      input: ToolInput<"write">,
      context: Tool.ToolContext,
    ) {
      const bytes = Buffer.byteLength(input.contents);
      if (bytes > LIMITS.writeMaxBytes) {
        return yield* toolError(
          `contents is ${bytes} bytes; tools.write accepts at most ${LIMITS.writeMaxBytes}.`,
        );
      }
      const resolved = yield* resolve(input.path);
      const shown = show(resolved.absolutePath);
      if (resolved.relativePath === ".") return yield* toolError(`${shown} is a directory.`);
      const changed = yield* fileLocks.withLock(
        resolved.realPath,
        Effect.gen(function* () {
          const created = !(yield* fileSystem
            .exists(resolved.absolutePath)
            .pipe(Effect.orElseSucceed(() => false)));
          // An unreadable, binary or oversized old file has no diff to show, only the file name.
          const before = created
            ? { known: true as const, text: undefined }
            : yield* readText(resolved, shown).pipe(
                Effect.map((file) =>
                  file.truncated
                    ? { known: false as const }
                    : { known: true as const, text: file.contents },
                ),
                Effect.orElseSucceed(() => ({ known: false as const })),
              );
          // The row belongs to the write: a stop between them would leave a changed file with no
          // timeline entry. Rewriting identical text changed nothing, so it gets no row.
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* workspaceFileSystem
                .writeFile({
                  cwd: resolved.root,
                  relativePath: serviceRelativePath(resolved.relativePath),
                  contents: input.contents,
                })
                .pipe(Effect.mapError((error) => describeFileError(error, shown)));
              if (options.onFileChange === undefined) return;
              if (before.known && before.text === input.contents) return;
              yield* options.onFileChange({
                key: context.key,
                fileName: shown,
                diff: before.known
                  ? buildFileDiff({ fileName: shown, before: before.text, after: input.contents })
                  : undefined,
              });
            }),
          );
          return { path: shown, bytes, created };
        }),
      );
      return changed;
    }),
  });

  const edit = Tool.make({
    ...HOST_TOOL_SPECS.edit,
    execute: Effect.fn("codemode.edit")(function* (
      input: ToolInput<"edit">,
      context: Tool.ToolContext,
    ) {
      if (input.oldString === "") return yield* toolError("oldString must not be empty.");
      if (input.oldString === input.newString) {
        return yield* toolError("oldString and newString are identical; nothing to change.");
      }
      const resolved = yield* resolve(input.path);
      const shown = show(resolved.absolutePath);
      const changed = yield* fileLocks.withLock(
        resolved.realPath,
        Effect.gen(function* () {
          const file = yield* readText(resolved, shown);
          if (file.truncated) {
            return yield* toolError(
              `${shown} is too large to edit with tools.edit; use tools.bash.`,
            );
          }
          const contents = file.contents;
          const indexes: Array<number> = [];
          for (
            let at = contents.indexOf(input.oldString);
            at !== -1;
            at = contents.indexOf(input.oldString, at + input.oldString.length)
          ) {
            indexes.push(at);
          }
          if (indexes.length === 0) {
            return yield* toolError(`oldString was not found in ${shown}`);
          }
          if (indexes.length > 1 && input.replaceAll !== true) {
            const lines = indexes.slice(0, 10).map((index) => lineNumberAt(contents, index));
            return yield* toolError(
              `oldString appears ${indexes.length} times (lines ${lines.join(", ")}${indexes.length > 10 ? ", ..." : ""}). Add surrounding context to make it unique, or pass replaceAll: true.`,
            );
          }
          // Joined from slices so `$&` and friends in newString stay literal.
          const replaced =
            input.replaceAll === true
              ? contents.split(input.oldString).join(input.newString)
              : contents.slice(0, indexes[0]) +
                input.newString +
                contents.slice((indexes[0] ?? 0) + input.oldString.length);
          // The row belongs to the write: a stop between them would leave a changed file with no
          // timeline entry.
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* workspaceFileSystem
                .writeFile({
                  cwd: resolved.root,
                  relativePath: serviceRelativePath(resolved.relativePath),
                  contents: replaced,
                })
                .pipe(Effect.mapError((error) => describeFileError(error, shown)));
              if (options.onFileChange === undefined) return;
              yield* options.onFileChange({
                key: context.key,
                fileName: shown,
                diff: buildFileDiff({ fileName: shown, before: contents, after: replaced }),
              });
            }),
          );
          return { path: shown, replacements: input.replaceAll === true ? indexes.length : 1 };
        }),
      );
      return changed;
    }),
  });

  const view = yield* makeViewTool({ roots, media: options.media });

  return { read, glob, grep, bash, write, edit, view } satisfies HostTools;
});
