export const CODE_MODE_LIMITS = {
  scriptTimeoutMs: 900_000, // 15 min total, approval waits included (the library counts wall clock)
  // The interpreter shares the server's heap and the library has no memory cap, so a run that
  // grows the heap this far past where it started is stopped.
  heapGrowthBytes: 512 * 1024 * 1024,
  heapPollMs: 100,
  maxToolCalls: 200,
  maxOutputBytes: 48_000, // library cap on the returned value + logs
  resultBytes: 90_000, // cap on the whole serialized CodeModeScriptResult
  callsListed: 100,
  bashDefaultTimeoutMs: 120_000,
  bashMaxTimeoutMs: 600_000,
  bashCollectBytes: 1_048_576, // per stream, collected
  bashReturnedHeadBytes: 8_192, // per stream, what the script gets back: head + tail
  bashReturnedTailBytes: 24_576,
  readDefaultLines: 2_000,
  readMaxLineChars: 2_000,
  readMaxBytes: 131_072,
  readFileMaxBytes: 1_048_576, // WorkspaceFileSystem's own read cap
  writeMaxBytes: 2_097_152,
  globDefaultLimit: 200,
  globMaxLimit: 500,
  grepDefaultLimit: 100,
  grepMaxLimit: 500,
  grepMaxContextLines: 5,
  // The approval shows a command whole, so one this long cannot be reviewed and is refused instead.
  bashReviewableMaxChars: 4_000,
  shellMaxSimpleCommands: 24,
  shellMaxWords: 64,
  shellMaxPaths: 64,
} as const;
export type CodeModeLimits = typeof CODE_MODE_LIMITS;
