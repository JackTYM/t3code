import { describe, expect, it } from "@effect/vitest";

import { approvalStateOf, codeDigestOf, runTokenOfRequestState } from "./approvalState.ts";

const token = "0b9c6d2e-5a41-4c8e-9a31-2f6d7c1e8b44";
const call = { name: "bash", input: { command: "touch x" }, key: `${token}:3` };

describe("approvalStateOf", () => {
  it("carries the call key and changes with the tool or the arguments", () => {
    const state = approvalStateOf(call);
    expect(state).toMatch(new RegExp(`^code-mode:${token}:3:[0-9a-f]{16}$`));
    expect(approvalStateOf({ ...call })).toBe(state);
    expect(approvalStateOf({ ...call, name: "write" })).not.toBe(state);
    expect(approvalStateOf({ ...call, input: { command: "touch y" } })).not.toBe(state);
    expect(approvalStateOf({ ...call, key: `${token}:4` })).not.toBe(state);
  });

  it("does not depend on the order of the arguments' keys", () => {
    const a = approvalStateOf({ ...call, input: { path: "a", contents: "b" } });
    const b = approvalStateOf({ ...call, input: { contents: "b", path: "a" } });
    expect(a).toBe(b);
  });
});

describe("runTokenOfRequestState", () => {
  it("reads the token from a state, with or without the request id McpClientInput appends", () => {
    const state = approvalStateOf(call);
    expect(runTokenOfRequestState(state)).toBe(token);
    expect(runTokenOfRequestState(`${state} request=3f2b8a7e-1c4d-4e5f-8a9b-0c1d2e3f4a5b`)).toBe(
      token,
    );
  });

  it.each([
    undefined,
    "",
    "push-hooks",
    `other:${token}:3:0123456789abcdef`,
    `code-mode:${token}:3`,
    `code-mode:not-a-token:3:0123456789abcdef`,
    `code-mode:${token}:x:0123456789abcdef`,
    `code-mode:${token}:3:0123456789abcdef extra`,
    `prefix code-mode:${token}:3:0123456789abcdef`,
    `code-mode:${token}:3:0123456789abcdef request=nope`,
  ])("rejects %j", (requestState) => {
    expect(runTokenOfRequestState(requestState)).toBeUndefined();
  });
});

describe("codeDigestOf", () => {
  it("tells one script from another", () => {
    expect(codeDigestOf("return 1")).toBe(codeDigestOf("return 1"));
    expect(codeDigestOf("return 1")).not.toBe(codeDigestOf("return 2"));
  });
});
