import { describe, it, expect, vi } from "vitest";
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

  it("skips parsing oversized JSON text blocks when lengths differ wildly from structuredContent", () => {
    const hugeText = JSON.stringify({ blob: "x".repeat(300_000) });
    const tinyStructured = { ok: true };
    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      const blocks = resolveMcpResultContent({
        content: [{ type: "text", text: hugeText }],
        structuredContent: tinyStructured,
      });
      expect(parseSpy).not.toHaveBeenCalled();
      expect(blocks).toEqual([
        { type: "text", text: hugeText },
        { type: "text", text: JSON.stringify(tinyStructured, null, 2) },
      ]);
    } finally {
      parseSpy.mockRestore();
    }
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
    circular.self = circular;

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
});
