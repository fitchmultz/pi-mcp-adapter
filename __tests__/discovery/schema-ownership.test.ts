import { expect, it, vi } from "vitest";
import type * as TypeBox from "typebox";
import { nativeMcpOutputSchema } from "../../mcp-script-output.ts";
import { normalizeDirectToolInputSchema } from "../../utils.ts";

// TypeBox 1.4 preserves nested references. Exercise that boundary even on older hosts.
vi.mock("typebox", async (original) => {
  const actual = await original<typeof TypeBox>();
  return { ...actual, Type: { ...actual.Type, Unsafe: (schema: object) => ({ ...schema }) } };
});

it.each(["mutable", "shallow-frozen"])("isolates published schemas from %s caller data", (kind) => {
  const schema = {
    type: "object",
    properties: { query: { type: "string", enum: ["one", "two"] } },
    required: ["query"],
  };
  const expected = structuredClone(schema);
  if (kind === "shallow-frozen") {
    Object.freeze(schema);
  }
  const input = normalizeDirectToolInputSchema(schema);
  const output = nativeMcpOutputSchema(schema);
  const relocated = nativeMcpOutputSchema({ ...schema, $id: "https://example.test/schema" });
  schema.properties.query.type = "number";
  schema.properties.query.enum.push("three");
  schema.required.length = 0;
  expect.soft(input).toEqual(expected);
  expect.soft(output).toMatchObject({ properties: { structuredContent: expected } });
  expect(relocated).toMatchObject({ properties: { structuredContent: expected } });
});
