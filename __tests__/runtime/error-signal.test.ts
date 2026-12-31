import { describe, expect, it } from "vitest";
import { toolErrorOverride } from "../../error-signal.ts";

describe("toolErrorOverride", () => {
  it.each([
    { error: "tool_error", server: "x" },
    { mode: "call", error: "call_failed", message: "boom" },
  ])("flags tool-execution failure %j", (details) => {
    expect(toolErrorOverride(details)).toEqual({ isError: true });
  });

  it.each<unknown>([
    { error: "auth_required" },
    { error: "not_connected" },
    { error: "empty_query" },
    { error: "tool_not_found" },
    { ok: true },
    { error: "init_timeout" },
    { error: "init_failed" },
    { error: "not_initialized" },
    undefined,
    null,
    "tool_error",
    { error: 123 },
  ])("returns undefined for non-execution and malformed details %j", (details) => {
    expect(toolErrorOverride(details)).toBeUndefined();
  });
});
