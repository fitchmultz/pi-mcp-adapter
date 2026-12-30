import { describe, it, expect } from "vitest";
import { arr, compile, obj, opt, recursive, str } from "@earendil-works/pi-schema";
import { Value } from "typebox/value";
import { nativeMcpOutputSchema } from "../mcp-script-output.ts";
import { resolveMcpResultContent } from "../tool-registrar.ts";

describe("resolveMcpResultContent", () => {
  it("omits duplicate structuredContent when a text block already serializes an equal JSON value", () => {
    const payload = { rows: [{ id: 1 }], count: 1 };
    expect(
      resolveMcpResultContent({
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
      }),
    ).toEqual([{ type: "text", text: JSON.stringify(payload) }]);

    const pretty = JSON.stringify(payload, null, 2);
    expect(
      resolveMcpResultContent({
        content: [{ type: "text", text: pretty }],
        structuredContent: payload,
      }),
    ).toEqual([{ type: "text", text: pretty }]);

    const reordered = '  {\n  "count": 1,\n  "rows": [{ "id": 1 }]\n}  ';
    expect(
      resolveMcpResultContent({
        content: [{ type: "text", text: reordered }],
        structuredContent: payload,
      }),
    ).toEqual([{ type: "text", text: reordered }]);

    expect(
      resolveMcpResultContent({
        content: [
          { type: "text", text: "Query returned 1 row." },
          { type: "text", text: pretty },
        ],
        structuredContent: payload,
      }),
    ).toEqual([
      { type: "text", text: "Query returned 1 row." },
      { type: "text", text: pretty },
    ]);
  });

  it("does not treat lossy canonical encodings as equal structured content", () => {
    for (const payload of [
      { value: -0 },
      { value: undefined },
      { value: Number.NaN },
      { value: new Date(0) },
    ]) {
      expect(
        resolveMcpResultContent({
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        }),
      ).toHaveLength(2);
    }
    expect(
      resolveMcpResultContent({
        content: [{ type: "text", text: '{"value":-0}' }],
        structuredContent: { value: -0 },
      }),
    ).toHaveLength(1);
  });

  it("appends pretty-printed structuredContent when content has a summary or different JSON", () => {
    const structured = { rows: [{ id: 1 }, { id: 2 }] };
    expect(
      resolveMcpResultContent({
        content: [{ type: "text", text: "Query returned 2 rows." }],
        structuredContent: structured,
      }),
    ).toEqual([
      { type: "text", text: "Query returned 2 rows." },
      { type: "text", text: JSON.stringify(structured, null, 2) },
    ]);

    expect(
      resolveMcpResultContent({
        content: [{ type: "text", text: '{"summary":"2 rows"}' }],
        structuredContent: structured,
      }),
    ).toEqual([
      { type: "text", text: '{"summary":"2 rows"}' },
      { type: "text", text: JSON.stringify(structured, null, 2) },
    ]);

    expect(
      resolveMcpResultContent({
        content: [{ type: "text", text: "{not valid json}" }],
        structuredContent: { ok: true },
      }),
    ).toEqual([
      { type: "text", text: "{not valid json}" },
      { type: "text", text: JSON.stringify({ ok: true }, null, 2) },
    ]);
  });

  it("falls back to structuredContent when content is empty, omitted, or whitespace-only", () => {
    const structured = { status: "available", summary: "## Notes" };
    const expected = [{ type: "text", text: JSON.stringify(structured, null, 2) }];

    expect(resolveMcpResultContent({ content: [], structuredContent: structured })).toEqual(
      expected,
    );
    expect(resolveMcpResultContent({ structuredContent: structured })).toEqual(expected);
    expect(
      resolveMcpResultContent({
        content: [{ type: "text", text: "   \n" }],
        structuredContent: structured,
      }),
    ).toEqual(expected);
  });

  it("returns empty array when both content and structuredContent are absent", () => {
    expect(resolveMcpResultContent({ content: [] })).toEqual([]);
    expect(resolveMcpResultContent({})).toEqual([]);
  });

  it.each([null, false, 0])(
    "preserves JSON primitive structuredContent %s when content is empty",
    (structuredContent) => {
      expect(resolveMcpResultContent({ content: [], structuredContent })).toEqual([
        { type: "text", text: JSON.stringify(structuredContent) },
      ]);
      expect(
        resolveMcpResultContent({
          content: [{ type: "text", text: JSON.stringify(structuredContent) }],
          structuredContent,
        }),
      ).toEqual([{ type: "text", text: JSON.stringify(structuredContent) }]);
    },
  );

  it("treats an empty structuredContent object as a present fallback payload", () => {
    // guards against a truthy check that would drop a legitimately empty object
    expect(resolveMcpResultContent({ content: [], structuredContent: {} })).toEqual([
      { type: "text", text: "{}" },
    ]);
  });

  it("appends structuredContent alongside non-text content such as images and resource links", () => {
    const blocks = resolveMcpResultContent({
      content: [{ type: "image", data: "abc", mimeType: "image/png" }],
      structuredContent: { caption: "image" },
    });

    expect(blocks).toEqual([
      { type: "image", data: "abc", mimeType: "image/png" },
      { type: "text", text: JSON.stringify({ caption: "image" }, null, 2) },
    ]);

    const withLink = resolveMcpResultContent({
      content: [{ type: "resource_link", name: "report", uri: "https://example.com/report" }],
      structuredContent: { rows: 3 },
    });
    expect(withLink).toEqual([
      { type: "text", text: "[Resource Link: report]\nURI: https://example.com/report" },
      { type: "text", text: JSON.stringify({ rows: 3 }, null, 2) },
    ]);
  });

  it("degrades gracefully when structuredContent is not serializable", () => {
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;

    const blocks = resolveMcpResultContent({ content: [], structuredContent: circular });

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: "text" });
  });
});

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
    expect(nativeMcpOutputSchema(undefined)).toBe(schema);
    expect(Object.isFrozen(schema)).toBe(true);
    expect(Object.isFrozen(Reflect.get(schema, "properties"))).toBe(true);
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

    expect(schema).toMatchObject({
      type: "object",
      required: ["content"],
      properties: {
        structuredContent: {
          properties: {
            rows: { items: { $ref: "#/properties/structuredContent/$defs/Row" } },
            meta: { $ref: "#/properties/structuredContent/definitions/Meta" },
            example: { default: { $ref: "#/should-stay-literal" } },
            nested: { $ref: "#/properties/structuredContent" },
          },
          $defs: {
            Row: {
              properties: {
                $ref: { type: "string" },
              },
            },
          },
        },
      },
    });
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
    expect(schema).toHaveProperty("$id", "https://example.com/schemas/query-output.json");
    expect(schema).toMatchObject({
      properties: {
        structuredContent: {
          $defs: {
            EmbeddedResource: {
              $id: "nested/embedded.json",
              properties: {
                localRow: { $ref: "#/$defs/Row" },
                localSelf: { $ref: "#" },
              },
            },
          },
        },
      },
    });
    expect(schema).not.toHaveProperty(["properties", "structuredContent", "$id"]);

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

  it("supports recursive root $id schemas and draft-7 fragment $id anchors", () => {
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
    expect(dynamicAndDefaultBaseSchema).toMatchObject({
      properties: {
        structuredContent: {
          $defs: {
            Nested: {
              properties: {
                fromRoot: { $ref: "../root.json#/properties/structuredContent/$defs/Item" },
              },
            },
          },
          properties: {
            dynPtr: { $dynamicRef: "#/properties/structuredContent/$defs/Item" },
            dynAnchor: { $dynamicRef: "#flex" },
          },
        },
      },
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

    for (const malformed of [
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
    ]) {
      const malformedWrapped = nativeMcpOutputSchema(malformed);
      expect(malformedWrapped).not.toHaveProperty(["properties", "structuredContent", "$anchor"]);
      const malformedValidator = compile(malformedWrapped);
      expect(malformedValidator.check({ content: [], structuredContent: { a: "ok" } })).toBe(true);
      expect(malformedValidator.check({ content: [], structuredContent: { a: 123 } })).toBe(false);
    }
  });
});
