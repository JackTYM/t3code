import * as Schema from "effect/Schema";

import { CODE_MODE_LIMITS as LIMITS } from "./limits.ts";

const boundedInt = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const GrepMatch = Schema.Struct({
  path: Schema.String,
  line: Schema.Number,
  text: Schema.String,
  before: Schema.optionalKey(Schema.Array(Schema.String)),
  after: Schema.optionalKey(Schema.Array(Schema.String)),
});

/**
 * One source for the model-visible contract of each host tool: the runtime tools and the catalog
 * embedded in the MCP tool description are both built from it, so they cannot drift.
 * Descriptions are what the model reads; they name the failures it has to handle.
 */
export const HOST_TOOL_SPECS = {
  read: {
    description: `Read a text file in the workspace. Returns a window of lines (default ${LIMITS.readDefaultLines}, long lines cut at ${LIMITS.readMaxLineChars} chars, window capped at ${LIMITS.readMaxBytes / 1024} KiB); when truncated, call again with offset: nextOffset. Throws for missing, binary or out-of-workspace paths.`,
    input: Schema.Struct({
      path: Schema.String,
      offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
      limit: Schema.optionalKey(boundedInt(1, LIMITS.readDefaultLines)),
    }),
    output: Schema.Struct({
      path: Schema.String,
      text: Schema.String,
      startLine: Schema.Number,
      endLine: Schema.Number,
      totalLines: Schema.Number,
      truncated: Schema.Boolean,
      nextOffset: Schema.optionalKey(Schema.Number),
      note: Schema.optionalKey(Schema.String),
    }),
  },
  glob: {
    description: `List workspace files matching a glob such as "src/**/*.ts" (a pattern without "/" matches names at any depth). Respects .gitignore. Paths are relative to the workspace. At most ${LIMITS.globMaxLimit} results; check truncated.`,
    input: Schema.Struct({
      pattern: Schema.String,
      path: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(boundedInt(1, LIMITS.globMaxLimit)),
    }),
    output: Schema.Struct({
      matches: Schema.Array(Schema.String),
      truncated: Schema.Boolean,
    }),
  },
  grep: {
    description: `Search file contents in the workspace (respects .gitignore). pattern is literal text unless regex: true. outputMode "content" (default) returns matches, "files" returns file paths, "count" returns matches per file. glob filters files, path scopes a directory, both after the workspace-wide search. At most ${LIMITS.grepMaxLimit} matches; check truncated and note.`,
    input: Schema.Struct({
      pattern: Schema.String,
      path: Schema.optionalKey(Schema.String),
      glob: Schema.optionalKey(Schema.String),
      regex: Schema.optionalKey(Schema.Boolean),
      ignoreCase: Schema.optionalKey(Schema.Boolean),
      wholeWord: Schema.optionalKey(Schema.Boolean),
      contextLines: Schema.optionalKey(boundedInt(0, LIMITS.grepMaxContextLines)),
      outputMode: Schema.optionalKey(Schema.Literals(["content", "files", "count"])),
      limit: Schema.optionalKey(boundedInt(1, LIMITS.grepMaxLimit)),
    }),
    output: Schema.Struct({
      matches: Schema.optionalKey(Schema.Array(GrepMatch)),
      files: Schema.optionalKey(Schema.Array(Schema.String)),
      counts: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
      truncated: Schema.Boolean,
      regexFallbackError: Schema.optionalKey(Schema.String),
      note: Schema.optionalKey(Schema.String),
    }),
  },
  bash: {
    description: `Run a shell command (bash) and wait for it. A non-zero exit is not an error: read exitCode. Each of stdout and stderr keeps its first ${LIMITS.bashReturnedHeadBytes / 1024} KiB and last ${LIMITS.bashReturnedTailBytes / 1024} KiB. stdin is closed. On timeout (default ${LIMITS.bashDefaultTimeoutMs / 1000}s, max ${LIMITS.bashMaxTimeoutMs / 1000}s) the command is killed, timedOut is true and only partial stdout is returned. May ask the user for approval and can be declined.`,
    input: Schema.Struct({
      command: Schema.String,
      cwd: Schema.optionalKey(Schema.String),
      timeoutMs: Schema.optionalKey(boundedInt(1_000, LIMITS.bashMaxTimeoutMs)),
    }),
    output: Schema.Struct({
      exitCode: Schema.NullOr(Schema.Number),
      stdout: Schema.String,
      stderr: Schema.String,
      timedOut: Schema.Boolean,
      truncated: Schema.Boolean,
      durationMs: Schema.Number,
    }),
  },
  write: {
    description: `Create or overwrite a text file in the workspace with contents (at most ${LIMITS.writeMaxBytes / 1024 / 1024} MiB). Creates parent folders; refuses .git. May ask the user for approval and can be declined.`,
    input: Schema.Struct({
      path: Schema.String,
      contents: Schema.String,
    }),
    output: Schema.Struct({
      path: Schema.String,
      bytes: Schema.Number,
      created: Schema.Boolean,
    }),
  },
  edit: {
    description: `Replace exact text in a file. oldString must occur exactly once unless replaceAll: true; otherwise it throws, so add surrounding context. Throws if oldString is missing or identical to newString, or the file is binary or over 1 MiB. May ask the user for approval and can be declined.`,
    input: Schema.Struct({
      path: Schema.String,
      oldString: Schema.String,
      newString: Schema.String,
      replaceAll: Schema.optionalKey(Schema.Boolean),
    }),
    output: Schema.Struct({
      path: Schema.String,
      replacements: Schema.Number,
    }),
  },
} as const;
