import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";

// Mirrors MAX_DETAIL_STRING_BYTES in orchestration-v2/WireProjection.ts: a row never stores more.
const DIFF_MAX_BYTES = 32_768;
// Clients recognise a cut diff by this exact text (WireProjection.ts, web toolCallDiff.ts).
const TRUNCATION_MARKER = "\n… output truncated for transport";
const TRUNCATION_MARKER_BYTES = Buffer.byteLength(TRUNCATION_MARKER, "utf8");
// Two wholly different huge files would otherwise make the diff quadratic. Diffing against empty
// text is linear, so a big new file is not bounded.
const MAX_EDIT_LENGTH = 1_000;

function capDiff(text: string): string {
  if (text.length <= DIFF_MAX_BYTES && Buffer.byteLength(text, "utf8") <= DIFF_MAX_BYTES) {
    return text;
  }
  const budget = DIFF_MAX_BYTES - TRUNCATION_MARKER_BYTES;
  // Without a flush the decoder drops a UTF-8 sequence split by the cut instead of emitting U+FFFD.
  const prefix = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    Buffer.from(text.slice(0, budget), "utf8").subarray(0, budget),
    { stream: true },
  );
  // A whole line keeps the diff parseable; the marker brings its own newline.
  const lastLineBreak = prefix.lastIndexOf("\n");
  return `${lastLineBreak === -1 ? prefix : prefix.slice(0, lastLineBreak)}${TRUNCATION_MARKER}`;
}

/**
 * The diff of one file in the form Claude's own file rows use. `before` is `undefined` for a file
 * the script created. Returns `undefined` when there is nothing to show: identical text, or text
 * too different to diff within the effort bound.
 */
export function buildFileDiff(input: {
  readonly fileName: string;
  readonly before: string | undefined;
  readonly after: string;
}): string | undefined {
  const oldName = input.before === undefined ? "/dev/null" : input.fileName;
  const before = input.before ?? "";
  const patch =
    before === ""
      ? structuredPatch(oldName, input.fileName, before, input.after, undefined, undefined, {
          context: 3,
        })
      : structuredPatch(oldName, input.fileName, before, input.after, undefined, undefined, {
          context: 3,
          maxEditLength: MAX_EDIT_LENGTH,
        });
  if (patch === undefined || patch.hunks.length === 0) return undefined;
  return capDiff(
    formatPatch(
      {
        ...patch,
        oldFileName: quoteGitPatchPath(patch.oldFileName),
        newFileName: quoteGitPatchPath(patch.newFileName),
        oldHeader: undefined,
        newHeader: undefined,
      },
      FILE_HEADERS_ONLY,
    ),
  );
}
