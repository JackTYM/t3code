import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { CodeModeScriptResult } from "./codeMode.ts";
import { ExecutionEnvironmentCapabilities } from "./environment.ts";
import {
  ClientServerSettingsPatch,
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  ServerSettingsPatch,
} from "./settings.ts";

const decodeResult = Schema.decodeUnknownSync(CodeModeScriptResult);
const encodeResult = Schema.encodeSync(CodeModeScriptResult);
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const decodeClientPatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);
const decodeCapabilities = Schema.decodeUnknownSync(ExecutionEnvironmentCapabilities);

describe("CodeModeScriptResult", () => {
  it("round-trips a success", () => {
    const result = {
      ok: true,
      value: { files: ["src/a.ts"] },
      calls: [
        {
          n: 1,
          tool: "glob",
          access: "read",
          summary: "src/**/*.ts",
          decision: "allowed",
          status: "ok",
          ms: 12,
        },
      ],
      durationMs: 40,
    } as const;
    expect(encodeResult(decodeResult(result))).toEqual(result);
  });

  it("round-trips a failure with its diagnostic, logs and a declined call", () => {
    const result = {
      ok: false,
      error: {
        kind: "ToolFailure",
        message: "The user declined this tools.bash call.",
        location: { line: 4, column: 7 },
        suggestions: ["Continue without it."],
      },
      logs: ["before the failure"],
      calls: [
        {
          n: 1,
          tool: "bash",
          access: "shell",
          summary: "rm -rf build",
          decision: "declined",
          status: "skipped",
          message: "The user declined this tools.bash call.",
          ms: 0,
        },
      ],
      durationMs: 9,
    } as const;
    expect(encodeResult(decodeResult(result))).toEqual(result);
  });

  it("round-trips a capped result", () => {
    const result = {
      ok: true,
      value: "x…",
      truncated: true,
      calls: [],
      callsOmitted: 137,
      durationMs: 1200,
    } as const;
    expect(encodeResult(decodeResult(result))).toEqual(result);
  });

  it("rejects a call that is not a known tool", () => {
    expect(() =>
      decodeResult({
        ok: true,
        calls: [
          {
            n: 1,
            tool: "curl",
            access: "shell",
            summary: "x",
            decision: "allowed",
            status: "ok",
            ms: 0,
          },
        ],
        durationMs: 0,
      }),
    ).toThrow();
  });
});

describe("codeMode setting", () => {
  it("defaults to off for settings written before it existed", () => {
    expect(decodeSettings({}).codeMode).toEqual({ enabled: false });
    expect(DEFAULT_SERVER_SETTINGS.codeMode).toEqual({ enabled: false });
    expect(decodeSettings({ codeMode: {} }).codeMode).toEqual({ enabled: false });
  });

  it("decodes the patch and the same patch from a client", () => {
    expect(decodePatch({ codeMode: { enabled: true } })).toEqual({ codeMode: { enabled: true } });
    expect(decodePatch({ codeMode: {} })).toEqual({ codeMode: {} });
    expect(decodeClientPatch({ codeMode: { enabled: true } })).toEqual({
      codeMode: { enabled: true },
    });
  });
});

describe("codeMode environment capability", () => {
  it("is optional so older servers still decode", () => {
    expect(decodeCapabilities({}).codeMode).toBeUndefined();
    expect(decodeCapabilities({ codeMode: true }).codeMode).toBe(true);
  });
});
