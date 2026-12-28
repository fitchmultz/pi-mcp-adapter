import { describe, it, expect } from "vitest";
import { toolErrorOverride } from "../../error-signal.ts";

describe("toolErrorOverride", () => {
  it("flags tool-execution failures (tool_error, call_failed)", () => {
    expect(toolErrorOverride({ error: "tool_error", server: "x" })).toEqual({ isError: true });
    expect(toolErrorOverride({ mode: "call", error: "call_failed", message: "boom" })).toEqual({
      isError: true,
    });
  });

  it("leaves the adapter's other details.error codes as successes (auth, connection, validation, routing)", () => {
    for (const code of ["auth_required", "not_connected", "empty_query", "tool_not_found"]) {
      expect(toolErrorOverride({ error: code }), code).toBeUndefined();
    }
    expect(toolErrorOverride({ ok: true })).toBeUndefined(); // no error breadcrumb at all
  });

  it.each(["init_timeout", "init_failed", "not_initialized"])(
    "does not classify initialization code %s; producers set isError directly",
    (code) => {
      expect(toolErrorOverride({ error: code })).toBeUndefined();
    },
  );

  it.each([undefined, null, "tool_error", { error: 123 }])(
    "ignores malformed details: %j",
    (details) => {
      expect(toolErrorOverride(details)).toBeUndefined();
    },
  );
});
