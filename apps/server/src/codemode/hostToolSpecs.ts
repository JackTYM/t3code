import * as Schema from "effect/Schema";

import { CODE_MODE_LIMITS as LIMITS } from "./limits.ts";
import { VIEW_TOOL_SPEC } from "./viewTool.ts";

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
    description: `Read a text file: up to ${LIMITS.readDefaultLines} lines from offset (default 1), long lines cut at ${LIMITS.readMaxLineChars} chars, window capped at ${LIMITS.readMaxBytes / 1024} KiB. When truncated, call again with offset: nextOffset. Throws for missing, binary or out-of-workspace paths.`,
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
    description: `Files matching a glob such as "src/**/*.ts"; a pattern without "/" matches at any depth. path scopes a folder. Respects .gitignore. limit up to ${LIMITS.globMaxLimit}; check truncated and note.`,
    input: Schema.Struct({
      pattern: Schema.String,
      path: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(boundedInt(1, LIMITS.globMaxLimit)),
    }),
    output: Schema.Struct({
      matches: Schema.Array(Schema.String),
      truncated: Schema.Boolean,
      note: Schema.optionalKey(Schema.String),
    }),
  },
  grep: {
    description: `Search file contents (literal text unless regex: true; respects .gitignore, so ignored folders are never searched). path and glob narrow the search itself. outputMode "content" (default) returns matches, "files" paths, "count" matches per file. limit up to ${LIMITS.grepMaxLimit}; check truncated and note.`,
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
    description: `Run a shell command and wait. A non-zero exit is not an error: read exitCode. stdout and stderr each keep their first ${LIMITS.bashReturnedHeadBytes / 1024} KiB and last ${LIMITS.bashReturnedTailBytes / 1024} KiB. Default timeout ${LIMITS.bashDefaultTimeoutMs / 1000} s (max ${LIMITS.bashMaxTimeoutMs / 1000} s), then it is killed and timedOut is true. stdin is closed.`,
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
    description: `Create or overwrite a text file (at most ${LIMITS.writeMaxBytes / 1024 / 1024} MiB), creating parent folders; refuses .git.`,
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
    description: `Replace exact text. oldString must occur once unless replaceAll: true. Throws if oldString is missing or identical to newString, or the file is binary or over 1 MiB.`,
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
  view: VIEW_TOOL_SPEC,
} as const;
