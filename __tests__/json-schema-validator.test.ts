import { describe, expect, it } from "vitest";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";

const draft07 = "http://json-schema.org/draft-07/schema#";
const tuple = [{ type: "string" }, { type: "number" }];

function validator(schema: Record<string, unknown>) {
  return new AjvJsonSchemaValidator().getValidator(schema);
}

describe("SDK schema dialect compatibility", () => {
  it.each([
    { dialect: draft07, constraints: { items: tuple, additionalItems: false } },
    {
      dialect: "https://json-schema.org/draft-07/schema#",
      constraints: { items: tuple, additionalItems: false },
    },
    {
      dialect: "https://json-schema.org/draft/2020-12/schema",
      constraints: { prefixItems: tuple, items: false },
    },
    { dialect: undefined, constraints: { prefixItems: tuple, items: false } },
  ])("uses the right tuple keywords for $dialect", ({ dialect, constraints }) => {
    const validate = validator({
      ...(dialect === undefined ? {} : { $schema: dialect }),
      type: "object",
      properties: { values: { type: "array", ...constraints } },
      required: ["values"],
    });
    expect(validate({ values: ["ok", 1] })).toMatchObject({
      valid: true,
      data: { values: ["ok", 1] },
    });
    expect(validate({ values: ["ok", 1, true] }).valid).toBe(false);
  });

  it("enforces draft-07 formats", () => {
    const validate = validator({
      $schema: draft07,
      type: "object",
      properties: { email: { type: "string", format: "email" } },
      required: ["email"],
    });
    expect(validate({ email: "valid@example.com" }).valid).toBe(true);
    expect(validate({ email: "not-an-email" }).valid).toBe(false);
  });

  it("accepts unstamped schemas that use draft-07-compatible keywords", () => {
    const validate = validator({
      type: "object",
      properties: { name: { type: "string", minLength: 1 } },
      required: ["name"],
      additionalProperties: false,
    });
    expect(validate({ name: "ok" }).valid).toBe(true);
    expect(validate({ name: "" }).valid).toBe(false);
    expect(validate({ name: "ok", extra: true }).valid).toBe(false);
  });

  it("does not downgrade an unsupported explicit dialect", () => {
    expect(() =>
      validator({ $schema: "https://example.com/custom-schema", type: "object" }),
    ).toThrow(/unsupported.*dialect|2020-12/i);
  });

  it("isolates schemas with the same ID from different providers", () => {
    const schema = { $schema: draft07, $id: "https://example.com/shared-schema" };
    const first = validator({ ...schema, type: "string" });
    const second = validator({ ...schema, type: "number" });
    expect(first("ok").valid).toBe(true);
    expect(first(42).valid).toBe(false);
    expect(second(42).valid).toBe(true);
    expect(second("ok").valid).toBe(false);
  });
});
