import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import type { ElicitRequest, ElicitRequestFormParams } from "@modelcontextprotocol/client";
import {
  coerceAndValidateFormValues,
  handleElicitationRequest,
} from "../../elicitation-handler.ts";
import { createElicitationUi } from "./fixtures/elicitation-ui.ts";

describe("MCP elicitation schema boundaries", () => {
  it("handles prototype-key field names safely in validation and form flow", async () => {
    const textField = { type: "string" } as const;
    const params: ElicitRequestFormParams = {
      mode: "form",
      message: "Enter fields",
      requestedSchema: {
        type: "object",
        properties: {
          toString: { ...textField, title: "ToString" },
          constructor: { ...textField, title: "Constructor" },
          ["__proto__"]: { ...textField, title: "Proto" },
        },
        required: ["toString", "constructor", "__proto__"],
      },
    };

    expect(() => coerceAndValidateFormValues(params, {})).toThrow(
      "Missing required elicitation field: toString",
    );

    const validated = coerceAndValidateFormValues(params, {
      toString: "t-val",
      constructor: "c-val",
      ["__proto__"]: "p-val",
    });
    expect(Object.hasOwn(validated, "toString")).toBe(true);
    expect(Object.hasOwn(validated, "constructor")).toBe(true);
    expect(Object.hasOwn(validated, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(validated)).toBe(Object.prototype);
    expect(validated["__proto__"]).toBe("p-val");

    const ui = createElicitationUi(
      ["Continue", "Edit", "Proto (__proto__)", "Submit"],
      ["t1", "c1", "p1", "p2"],
    );
    const request: ElicitRequest = { method: "elicitation/create", params };
    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false },
      request,
    );
    assert.ok(result.action === "accept" && result.content !== undefined);
    expect(Object.hasOwn(result.content, "__proto__")).toBe(true);
    expect(result.content["__proto__"]).toBe("p2");
    expect(result.content["toString"]).toBe("t1");
    expect(result.content["constructor"]).toBe("c1");

    // Omitting optional prototype-key fields must not fail Ajv via inherited Object.prototype properties.
    const optionalProtoParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Optional proto fields",
      requestedSchema: {
        type: "object",
        properties: { toString: textField, constructor: textField, valueOf: textField },
      },
    };
    expect(coerceAndValidateFormValues(optionalProtoParams, {})).toEqual({});
  });

  it("isolates schemas with $id while preserving internal $ref and $defs", () => {
    const formOne: ElicitRequestFormParams = {
      mode: "form",
      message: "One",
      requestedSchema: {
        $id: "https://example.com/shared-form",
        type: "object",
        $defs: {
          label: { type: "string", minLength: 2 },
        },
        properties: {
          a: Object.assign({ type: "string" as const }, { $ref: "#/$defs/label" }),
        },
        required: ["a"],
      },
    };
    const formTwo: ElicitRequestFormParams = {
      mode: "form",
      message: "Two",
      requestedSchema: {
        $id: "https://example.com/shared-form",
        type: "object",
        $defs: {
          count: { type: "integer", minimum: 10 },
        },
        properties: {
          b: Object.assign({ type: "integer" as const }, { $ref: "#/$defs/count" }),
        },
        required: ["b"],
      },
    };

    expect(coerceAndValidateFormValues(formOne, { a: "ok" })).toEqual({ a: "ok" });
    expect(() => coerceAndValidateFormValues(formOne, { a: "x" })).toThrow(
      /Invalid elicitation response/,
    );
    expect(coerceAndValidateFormValues(formTwo, { b: "42" })).toEqual({ b: 42 });
    expect(() => coerceAndValidateFormValues(formTwo, { b: "5" })).toThrow(
      /Invalid elicitation response/,
    );
    expect(() => coerceAndValidateFormValues(formTwo, { a: "wrong" })).toThrow(
      "Missing required elicitation field: b",
    );

    const propertyRefForm: ElicitRequestFormParams = {
      mode: "form",
      message: "Code",
      requestedSchema: {
        type: "object",
        properties: {
          code: Object.assign(
            { type: "string" as const },
            {
              $id: "https://example.com/code",
              $defs: { c: { minLength: 2 } },
              $ref: "#/$defs/c",
            },
          ),
        },
        required: ["code"],
      },
    };
    expect(coerceAndValidateFormValues(propertyRefForm, { code: "ab" })).toEqual({ code: "ab" });
    expect(() => coerceAndValidateFormValues(propertyRefForm, { code: "a" })).toThrow(
      /Invalid elicitation response/,
    );
  });

  it("enforces strict primitive type checks while keeping string numbers and booleans", () => {
    const params: ElicitRequestFormParams = {
      mode: "form",
      message: "Types",
      requestedSchema: {
        type: "object",
        properties: {
          s: { type: "string" },
          n: { type: "number" },
          b: { type: "boolean" },
          a: { type: "array", items: { type: "string", enum: ["1", "x"] } },
        },
      },
    };

    expect(() => coerceAndValidateFormValues(params, { s: 123 })).toThrow(/must be a string/);
    expect(() => coerceAndValidateFormValues(params, { n: true })).toThrow(/must be a number/);
    expect(() => coerceAndValidateFormValues(params, { n: [] })).toThrow(/must be a number/);
    expect(() => coerceAndValidateFormValues(params, { b: "yes" })).toThrow(/must be a boolean/);
    expect(() => coerceAndValidateFormValues(params, { b: 1 })).toThrow(/must be a boolean/);

    expect(
      coerceAndValidateFormValues(params, {
        s: "hello",
        n: "3.5",
        b: "true",
        a: ["1", "x"],
      }),
    ).toEqual({
      s: "hello",
      n: 3.5,
      b: true,
      a: ["1", "x"],
    });
    expect(coerceAndValidateFormValues(params, { b: "false" })).toEqual({ b: false });
  });
});
