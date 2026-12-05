import * as Predicate from "effect/Predicate";

const FALLBACK = "Claude MCP tool call failed.";
const DETAIL_MAX_CHARS = 1_000;
const HEADER_LINE =
  /^\s*(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key)\s*:/i;
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g;
const JSON_RPC_ERROR = /(?:^|\s)MCP error -?\d+: ([\s\S]+)/u;

const messageOf = (cause: unknown): string => {
  const failure =
    Predicate.isTagged(cause, "ClaudeAgentSdkQueryRunnerError") &&
    Predicate.hasProperty(cause, "cause")
      ? cause.cause
      : cause;
  if (failure instanceof Error) return failure.message;
  return typeof failure === "string" ? failure : "";
};

// The CLI's error is untrusted text that may echo request headers, so those never leave this file.
const cleaned = (message: string): string => {
  const text = message
    .split("\n")
    .filter((line) => !HEADER_LINE.test(line))
    .join("\n")
    .replace(BEARER_TOKEN, "Bearer [redacted]")
    .trim();
  const points = [...text];
  return points.length <= DETAIL_MAX_CHARS
    ? text
    : `${points.slice(0, DETAIL_MAX_CHARS).join("")}…`;
};

/**
 * What a failed `mcp_call` tells the caller. A JSON-RPC error is the server's own sentence; any
 * other text may be a tool error or a CLI sentence and the CLI does not say which, so it is
 * labelled as the call's failure rather than as something the server said.
 */
export function claudeMcpCallErrorDetail(cause: unknown): string {
  const text = cleaned(messageOf(cause));
  if (text === "") return FALLBACK;
  const jsonRpc = JSON_RPC_ERROR.exec(text);
  return jsonRpc === null
    ? `The MCP call failed: ${text}`
    : `The MCP server answered: ${jsonRpc[1]}`;
}
