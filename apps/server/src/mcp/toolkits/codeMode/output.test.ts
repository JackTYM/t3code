import { describe, expect, it } from "@effect/vitest";
import { CodeModeScriptResult } from "@t3tools/contracts/codeMode";
import * as Schema from "effect/Schema";

import { CodeModeToolOutput, codeModeToolContent } from "./output.ts";

const decodeResult = Schema.decodeUnknownSync(CodeModeScriptResult);
const decodeOutput = Schema.decodeUnknownSync(CodeModeToolOutput);

const result: CodeModeScriptResult = {
  ok: true,
  value: { text: "line one\nline two" },
  calls: [],
  durationMs: 4,
};

describe("codeModeToolContent", () => {
  it("is exactly the result's JSON as one text block when no picture was viewed", () => {
    expect(codeModeToolContent({ result, attachments: [] })).toEqual([
      { type: "text", text: JSON.stringify(result) },
    ]);
  });

  it("follows the JSON with the pictures in attachment order", () => {
    const first = Uint8Array.from([1, 2, 3]);
    const second = Uint8Array.from([4, 5]);
    const content = codeModeToolContent({
      result,
      attachments: [
        { mimeType: "image/png", data: first },
        { mimeType: "image/webp", data: second },
      ],
    });
    expect(content).toEqual([
      { type: "text", text: JSON.stringify(result) },
      { type: "image", data: first, mimeType: "image/png" },
      { type: "image", data: second, mimeType: "image/webp" },
    ]);
  });

  it("keeps the first block readable as the contract result", () => {
    const [block] = codeModeToolContent({
      result,
      attachments: [{ mimeType: "image/gif", data: Uint8Array.of(7) }],
    });
    const text = block?.type === "text" ? block.text : "";
    expect(decodeResult(JSON.parse(text))).toEqual(result);
  });
});

describe("CodeModeToolOutput", () => {
  it("carries bytes beside the result and refuses a type the model API does not take", () => {
    const data = new Uint8Array(2);
    expect(decodeOutput({ result, attachments: [{ mimeType: "image/png", data }] })).toEqual({
      result,
      attachments: [{ mimeType: "image/png", data }],
    });
    expect(() =>
      decodeOutput({ result, attachments: [{ mimeType: "image/svg+xml", data }] }),
    ).toThrow();
  });
});
