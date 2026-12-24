import { CodeModeScriptResult } from "@t3tools/contracts/codeMode";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeResult = Schema.decodeUnknownOption(CodeModeScriptResult);

const MAX_VALUE_CHARS = 2000;
const MAX_LOG_CHARS = 2000;
const MAX_SUMMARY_COLUMN = 40;
// Shorter calls were not worth the reader's attention; the list stays about what each step did.
const MIN_LISTED_DURATION_MS = 100;

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function compactJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Claude Code may add `[Image source: ...]` text blocks after the JSON when a script viewed
 * pictures; the result is one compact line, so the first line is the fallback.
 */
function parseResult(text: string): unknown {
  for (const candidate of [text, text.split("\n", 1)[0] ?? ""]) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the next reading.
    }
  }
  return undefined;
}

/**
 * The result is JSON the model reads; people read the outcome and the list of inner calls the
 * script made, so each call shows what was decided and what happened.
 */
export function formatCodeModeOutput(text: string): string | null {
  if (!text.trimStart().startsWith("{")) return null;
  const parsed = parseResult(text);
  if (parsed === undefined) return null;
  const result = Option.getOrNull(decodeResult(parsed));
  if (result === null) return null;

  const lines: string[] = [];
  if (result.ok) {
    lines.push(`Succeeded in ${formatDuration(result.durationMs)}`);
  } else if (result.error?.kind === "TimeoutExceeded") {
    lines.push("Timed out");
  } else {
    const location = result.error?.location;
    lines.push(
      `Failed: ${result.error?.message ?? "the script did not finish"}${
        location ? ` at line ${location.line}` : ""
      }`,
    );
  }
  if (result.ok && result.value !== undefined) {
    lines.push(`Result: ${clip(compactJson(result.value), MAX_VALUE_CHARS)}`);
  }
  if (result.truncated === true) lines.push("The output was cut at the size limit.");

  if (result.calls.length > 0) {
    const toolWidth = Math.max(...result.calls.map((call) => call.tool.length));
    const summaryWidth = Math.min(
      MAX_SUMMARY_COLUMN,
      Math.max(...result.calls.map((call) => call.summary.length)),
    );
    const decisionWidth = Math.max(...result.calls.map((call) => call.decision.length));
    lines.push(`Calls (${result.calls.length + (result.callsOmitted ?? 0)})`);
    for (const call of result.calls) {
      const row = [
        `  ${call.n}.`,
        call.tool.padEnd(toolWidth),
        call.summary.padEnd(summaryWidth),
        call.decision.padEnd(decisionWidth),
        call.status,
      ];
      if (call.ms >= MIN_LISTED_DURATION_MS) row.push(formatDuration(call.ms));
      if (call.message) row.push(call.message);
      lines.push(row.join("  ").trimEnd());
    }
  }
  if (result.callsOmitted !== undefined && result.callsOmitted > 0) {
    lines.push(`(+${result.callsOmitted} more calls not listed)`);
  }

  if (result.logs !== undefined && result.logs.length > 0) {
    lines.push(`Logs: ${clip(result.logs.join("\n"), MAX_LOG_CHARS)}`);
  }
  return lines.join("\n");
}
