import { describe, expect, it } from "vitest";
import { isMcpInputSchemaDeclarable } from "../mcp-input-schema.ts";

describe("MCP input schema declarability", () => {
  it.each(["", "x".repeat(65), "$vectorSearch", "StartTime<"])(
    "rejects provider-incompatible property name %j inside nested alternatives",
    (name) => {
      expect(
        isMcpInputSchemaDeclarable({
          $defs: {
            clauses: {
              type: "array",
              items: { oneOf: [{ properties: { [name]: { type: "string" } } }] },
            },
          },
        }),
      ).toBe(false);
    },
  );

  it("ignores literal values but walks real properties named after schema keywords", () => {
    const literal = { properties: { $vectorSearch: true } };
    expect(
      isMcpInputSchemaDeclarable({
        properties: {
          ["a".repeat(64)]: {
            const: literal,
            enum: [literal],
            default: literal,
            examples: [literal],
          },
          "a.b_c-1": { type: "string" },
        },
      }),
    ).toBe(true);
    expect(
      isMcpInputSchemaDeclarable({
        properties: { default: { properties: { $vectorSearch: true } } },
      }),
    ).toBe(false);
  });
});
