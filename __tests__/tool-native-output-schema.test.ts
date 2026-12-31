import { describe, expect, it } from "vitest";
import { arr, compile, obj, opt, recursive, str } from "@earendil-works/pi-schema";
import { Value } from "typebox/value";
import { nativeMcpOutputSchema } from "../mcp-script-output.ts";

describe("nativeMcpOutputSchema", () => {
  it("wraps tools without a server outputSchema in the standard CallToolResult schema", () => {
    const schema = nativeMcpOutputSchema();

    expect(Value.Check(schema, { content: [{ type: "text", text: "ok" }] })).toBe(true);
    expect(
      Value.Check(schema, {
        content: [{ type: "image", data: "abc", mimeType: "image/png" }],
        structuredContent: { anything: [1, true] },
        isError: true,
      }),
    ).toBe(true);
    expect(Value.Check(schema, { structuredContent: { missingContent: true } })).toBe(false);
  });

  it("relocates $defs, definitions, and root # $refs cleanly without mangling data keywords or property names", () => {
    const serverSchema = {
      type: "object",
      $defs: {
        Row: {
          type: "object",
          properties: {
            id: { type: "number" },
            $ref: { type: "string" },
          },
          required: ["id"],
        },
      },
      definitions: {
        Meta: {
          type: "object",
          properties: { source: { type: "string" } },
          required: ["source"],
        },
      },
      properties: {
        rows: { type: "array", items: { $ref: "#/$defs/Row" } },
        meta: { $ref: "#/definitions/Meta" },
        example: {
          type: "object",
          default: { $ref: "#/should-stay-literal" },
        },
        nested: { $ref: "#" },
      },
      required: ["rows"],
    };
    const schema = nativeMcpOutputSchema(serverSchema);

    expect(schema).toHaveProperty(
      ["properties", "structuredContent", "properties", "example", "default"],
      { $ref: "#/should-stay-literal" },
    );
    expect(
      Value.Check(schema, {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          rows: [{ id: 1, $ref: "literal-field" }],
          meta: { source: "db" },
        },
      }),
    ).toBe(true);
    expect(
      Value.Check(schema, {
        content: [{ type: "text", text: "ok" }],
        structuredContent: { rows: [{ id: "not-a-number" }] },
      }),
    ).toBe(false);
    expect(
      Value.Check(schema, {
        content: [{ type: "text", text: "err" }],
        isError: true,
      }),
    ).toBe(true);
  });

  it("resolves root $id with local and same-document $refs while preserving nested $id boundaries", () => {
    const serverSchema = {
      $id: "https://example.com/schemas/query-output.json",
      type: "object",
      $defs: {
        Row: {
          type: "object",
          properties: {
            id: { type: "number" },
            $id: { type: "string" },
          },
          required: ["id"],
        },
        EmbeddedResource: {
          $id: "nested/embedded.json",
          type: "object",
          $defs: {
            Row: {
              type: "object",
              properties: { label: { type: "string", minLength: 2 } },
              required: ["label"],
            },
          },
          properties: {
            localRow: { $ref: "#/$defs/Row" },
            localSelf: { $ref: "#" },
            rootRow: { $ref: "../query-output.json#/$defs/Row" },
          },
          required: ["localRow"],
        },
      },
      properties: {
        rows: { type: "array", items: { $ref: "#/$defs/Row" } },
        byDocUri: { $ref: "https://example.com/schemas/query-output.json#/$defs/Row" },
        selfRoot: { $ref: "#" },
        selfByUri: { $ref: "https://example.com/schemas/query-output.json" },
        embeddedRel: { $ref: "nested/embedded.json" },
        embeddedAbs: { $ref: "https://example.com/schemas/nested/embedded.json" },
        literalDefault: {
          type: "object",
          default: { $id: "https://example.com/literal", $ref: "#/should-stay-literal" },
        },
      },
      required: ["rows", "embeddedRel", "embeddedAbs"],
    };

    const schema = nativeMcpOutputSchema(serverSchema);
    const validator = compile(schema);
    const validResult = {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        rows: [{ id: 1, $id: "row-1" }],
        byDocUri: { id: 2 },
        embeddedRel: { localRow: { label: "ok" }, rootRow: { id: 3 } },
        embeddedAbs: {
          localRow: { label: " nested " },
          localSelf: { localRow: { label: "inner" } },
        },
      },
    };
    const invalidRootRef = {
      content: [{ type: "text", text: "bad" }],
      structuredContent: {
        rows: [{ id: "wrong-type" }],
        embeddedRel: { localRow: { label: "ok" } },
        embeddedAbs: { localRow: { label: "ok" } },
      },
    };
    const invalidNestedBoundaryRef = {
      content: [{ type: "text", text: "bad" }],
      structuredContent: {
        rows: [{ id: 1 }],
        // Would pass if nested `#/$defs/Row` had been rewritten to root's Row `{ id: number }`.
        embeddedRel: { localRow: { id: 1 } },
        embeddedAbs: { localRow: { label: "ok" } },
      },
    };

    expect(validator.check(validResult)).toBe(true);
    expect(validator.check(invalidRootRef)).toBe(false);
    expect(validator.check(invalidNestedBoundaryRef)).toBe(false);
    expect(Value.Check(schema, validResult)).toBe(true);
    expect(Value.Check(schema, invalidRootRef)).toBe(false);
    expect(Value.Check(schema, invalidNestedBoundaryRef)).toBe(false);
  });

  it("validates recursive root $id schemas", () => {
    interface Tree {
      readonly name: string;
      readonly children?: readonly Tree[];
    }
    const treeSchema = recursive<Tree>("Tree", (tree) =>
      obj({ name: str(), children: opt(arr(tree)) }),
    );
    const wrappedTree = nativeMcpOutputSchema(treeSchema);
    const treeValidator = compile(wrappedTree);
    expect(
      treeValidator.check({
        content: [{ type: "text", text: "ok" }],
        structuredContent: { name: "root", children: [{ name: "leaf" }] },
      }),
    ).toBe(true);
    expect(
      treeValidator.check({
        content: [{ type: "text", text: "bad" }],
        structuredContent: { name: "root", children: [{ name: 42 }] },
      }),
    ).toBe(false);
  });

  it("validates draft-7 fragment $id anchors", () => {
    const fragmentAnchorSchema = nativeMcpOutputSchema({
      $id: "#RootPayload",
      type: "object",
      definitions: {
        Tag: { $id: "#TagAnchor", type: "string", minLength: 2 },
        Count: { type: "number" },
      },
      properties: {
        tag: { $ref: "#TagAnchor" },
        count: { $ref: "#/definitions/Count" },
        again: { $ref: "#RootPayload" },
      },
      required: ["tag", "count"],
    });
    const anchorValidator = compile(fragmentAnchorSchema);
    expect(
      anchorValidator.check({
        content: [{ type: "text", text: "ok" }],
        structuredContent: { tag: "ab", count: 3, again: { tag: "cd", count: 4 } },
      }),
    ).toBe(true);
    expect(
      anchorValidator.check({
        content: [{ type: "text", text: "bad" }],
        structuredContent: { tag: "x", count: 3 },
      }),
    ).toBe(false);
  });

  it("resolves dynamic references and relative references to the default base", () => {
    const dynamicAndDefaultBaseSchema = nativeMcpOutputSchema({
      type: "object",
      $defs: {
        Item: { type: "number" },
        Flexible: { $dynamicAnchor: "flex", type: "string" },
        Nested: {
          $id: "nested/sub.json",
          type: "object",
          properties: {
            fromRoot: { $ref: "../root.json#/$defs/Item" },
          },
          required: ["fromRoot"],
        },
      },
      properties: {
        dynPtr: { $dynamicRef: "#/$defs/Item" },
        dynAnchor: { $dynamicRef: "#flex" },
        nested: { $ref: "nested/sub.json" },
      },
      required: ["dynPtr", "dynAnchor", "nested"],
    });
    const dynamicValidator = compile(dynamicAndDefaultBaseSchema);
    expect(
      dynamicValidator.check({
        content: [{ type: "text", text: "ok" }],
        structuredContent: { dynPtr: 7, dynAnchor: "ok", nested: { fromRoot: 9 } },
      }),
    ).toBe(true);
    expect(
      dynamicValidator.check({
        content: [{ type: "text", text: "bad" }],
        structuredContent: { dynPtr: "nope", dynAnchor: "ok", nested: { fromRoot: 9 } },
      }),
    ).toBe(false);
  });

  it.each([
    { $id: "#tag%2", type: "object", properties: { a: { type: "string" } }, required: ["a"] },
    {
      $id: "https://x.test/s.json#%ZZ",
      type: "object",
      properties: { a: { type: "string" } },
      required: ["a"],
    },
    {
      type: "object",
      definitions: { Bad: { $id: "#nested%2", type: "string" } },
      properties: { a: { type: "string" } },
      required: ["a"],
    },
  ])("continues validating payloads with a malformed schema identifier %j", (malformed) => {
    const validator = compile(nativeMcpOutputSchema(malformed));
    expect(validator.check({ content: [], structuredContent: { a: "ok" } })).toBe(true);
    expect(validator.check({ content: [], structuredContent: { a: 123 } })).toBe(false);
  });
});
