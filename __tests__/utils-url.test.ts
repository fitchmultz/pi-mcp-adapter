import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { resolveServerUrl, truncateAtWord } from "../utils.ts";

function thrownError(operation: () => unknown): Error {
  try {
    operation();
  } catch (error) {
    assert.ok(error instanceof Error);
    return error;
  }
  assert.fail("Expected the operation to throw");
}

describe("server URL validation", () => {
  it.each(["invalid MCP URL", "http://", "https://exa mple.test"])(
    "retains the native invalid-URL cause for %s",
    (input) => {
      const actual = thrownError(() => resolveServerUrl({ url: input }));
      expect(actual.message).toBe(
        `Invalid MCP server URL after environment interpolation: ${input}`,
      );
      assert.ok(actual.cause instanceof TypeError);
      expect(actual.cause).toMatchObject({ code: "ERR_INVALID_URL", input });
    },
  );

  it("validates without canonicalizing valid configured bytes", () => {
    const input = "https://EXAMPLE.test:443/a/../b?query=%2f";
    expect(resolveServerUrl({ url: input })).toBe(input);
  });
});

it.each([
  ["abcdef😀gh", "abcdef..."],
  ["hello 😀world", "hello..."],
])("truncates %s without splitting words or surrogate pairs", (text, expected) => {
  expect(truncateAtWord(text, 7)).toBe(expected);
});
