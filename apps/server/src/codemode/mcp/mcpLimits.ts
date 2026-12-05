export const MCP_SCRIPT_LIMITS = {
  /** One server's tools/list. On expiry that server is reported unavailable and the others stay. */
  discoveryBudgetMs: 3_000,
  /** Servers connect after the session starts, so a `pending` one is waited for once. */
  pendingWaitMs: 3_000,
  pendingPollMs: 500,
  /** The CLI's own default is effectively unbounded. */
  callTimeoutMs: 120_000,
  callsInFlightPerServer: 4,
  /** Matches `readFileMaxBytes`. */
  resultMaxBytes: 1_048_576,
  maxToolsPerServer: 500,
  maxTools: 1_000,
  descriptionMaxChars: 400,
  /** A tool schema larger than this is replaced by the open form. */
  schemaMaxBytes: 8_192,
  argumentsPreviewChars: 600,
  argumentValueChars: 160,
} as const;
