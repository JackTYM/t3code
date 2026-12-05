import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Predicate from "effect/Predicate";

import { revealed } from "../policy.ts";

/** What a script receives from an MCP tool. Matches `MCP_OUTPUT_SCHEMA` in mcpToolDefs.ts. */
export interface McpScriptResult {
  /** Text blocks joined with a newline; omitted when `data` already carries the same JSON. */
  readonly text?: string;
  /** `structuredContent`, when the server sent it. */
  readonly data?: unknown;
  /** What was left out (images, audio, binary resources, cuts). */
  readonly notes?: ReadonlyArray<string>;
  readonly truncated?: true;
}

type McpResultOutcome =
  | { readonly ok: true; readonly value: McpScriptResult }
  | { readonly ok: false; readonly message: string };

const ERROR_MESSAGE_MAX_CHARS = 1_000;
const MAX_NOTES = 5;
const FIELD_MAX_CHARS = 200;

const clip = (value: string, max: number) => {
  const points = [...value];
  return points.length <= max ? value : `${points.slice(0, max).join("")}…`;
};

// Third-party strings go into a note the model reads, so control characters are flattened first.
const plain = (value: unknown, max = FIELD_MAX_CHARS) =>
  typeof value === "string" ? clip(revealed(value, false), max) : "unknown";

/** Server-authored error text for the script: layout kept, invisible characters shown, cut at 1000. */
export const scriptErrorText = (value: string) =>
  clip(revealed(value, true), ERROR_MESSAGE_MAX_CHARS);

const kilobytes = (base64: unknown) => {
  const kb = (typeof base64 === "string" ? base64.length * 0.75 : 0) / 1024;
  return kb >= 10 ? String(Math.round(kb)) : kb.toFixed(1);
};

const sizeLabel = (bytes: number) =>
  bytes >= 1_048_576 ? `${Math.round(bytes / 1_048_576)} MiB` : `${bytes} bytes`;

const truncateUtf8 = (text: string, maxBytes: number) => {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  // A cut inside a multi-byte character decodes to U+FFFD; drop it.
  return bytes.subarray(0, maxBytes).toString("utf8").replace(/�+$/u, "");
};

const sameJson = (text: string, data: unknown) => {
  try {
    return JSON.stringify(JSON.parse(text)) === JSON.stringify(data);
  } catch {
    return false;
  }
};

export function normalizeMcpResult(
  result: ProviderAdapter.ProviderAdapterV2McpCallToolResult,
  maxBytes: number,
): McpResultOutcome {
  const texts: Array<string> = [];
  const notes: Array<string> = [];

  for (const block of result.content) {
    if (typeof block === "string") {
      texts.push(block);
      continue;
    }
    if (!Predicate.isObject(block)) continue;
    switch (block.type) {
      case "text":
        if (typeof block.text === "string") texts.push(block.text);
        break;
      case "image":
      case "audio":
        notes.push(
          `${block.type === "image" ? "An image" : "Audio"} (${plain(block.mimeType, 60)}, ~${kilobytes(block.data)} KB) was not returned: scripts get text and data only.`,
        );
        break;
      case "resource": {
        const resource = Predicate.isObject(block.resource) ? block.resource : undefined;
        if (typeof resource?.text === "string") texts.push(resource.text);
        else notes.push(`A binary resource (${plain(resource?.mimeType, 60)}) was not returned.`);
        break;
      }
      case "resource_link":
        notes.push(`Resource link: ${plain(block.uri)}`);
        break;
      default:
        notes.push(`A ${plain(block.type, 40)} block was not returned.`);
    }
  }

  const joined = texts.join("\n");
  if (result.isError === true) {
    // A tool that only filled `structuredContent` still told the model what went wrong.
    const said =
      joined !== ""
        ? joined
        : result.structuredContent === undefined
          ? ""
          : (JSON.stringify(result.structuredContent) ?? "");
    return {
      ok: false,
      message: said === "" ? "The tool reported an error." : scriptErrorText(said),
    };
  }

  const hasData = result.structuredContent !== undefined;
  if (hasData && Buffer.byteLength(JSON.stringify(result.structuredContent)) > maxBytes) {
    const kib = Math.ceil(Buffer.byteLength(JSON.stringify(result.structuredContent)) / 1024);
    return {
      ok: false,
      message: `The result is ${kib} KiB, over the ${sizeLabel(maxBytes)} limit a script can receive. Ask the tool for less (a filter, a smaller page).`,
    };
  }

  const keepText = joined !== "" && !(hasData && sameJson(joined, result.structuredContent));
  const cut = keepText && Buffer.byteLength(joined) > maxBytes;
  if (cut) notes.push(`The text was cut at ${sizeLabel(maxBytes)}.`);

  const shownNotes =
    notes.length > MAX_NOTES
      ? [...notes.slice(0, MAX_NOTES - 1), `... and ${notes.length - (MAX_NOTES - 1)} more.`]
      : notes;
  return {
    ok: true,
    value: {
      ...(keepText ? { text: cut ? truncateUtf8(joined, maxBytes) : joined } : {}),
      ...(hasData ? { data: result.structuredContent } : {}),
      ...(shownNotes.length > 0 ? { notes: shownNotes } : {}),
      ...(cut ? { truncated: true as const } : {}),
    },
  };
}
