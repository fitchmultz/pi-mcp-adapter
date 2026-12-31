import { expect, it } from "vitest";
import { resolveMcpResultContent } from "../tool-registrar.ts";

const text = (value: string) => ({ type: "text", text: value });

it.each([
  ["compact JSON", ['{"rows":[{"id":1}],"count":1}']],
  ["formatted and reordered JSON", ['  {\n  "count": 1,\n  "rows": [{ "id": 1 }]\n}  ']],
  ["summary followed by JSON", ["Query returned 1 row.", '{"rows":[{"id":1}],"count":1}']],
] as const)("keeps the original blocks without duplicating %s", (_label, lines) => {
  const content = lines.map(text);
  expect(
    resolveMcpResultContent({ content, structuredContent: { rows: [{ id: 1 }], count: 1 } }),
  ).toEqual(content);
});

it.each([
  ["lossy serialization", '{"value":0}', 2],
  ["the same negative zero", '{"value":-0}', 1],
] as const)("distinguishes %s before deduplicating structured content", (_label, value, count) => {
  expect(
    resolveMcpResultContent({ content: [text(value)], structuredContent: { value: -0 } }),
  ).toHaveLength(count);
});

it.each(["Query returned 2 rows.", '{"summary":"2 rows"}', "{not valid json}"])(
  "appends structured data to non-equivalent content %s",
  (value) => {
    const structuredContent = { rows: [{ id: 1 }, { id: 2 }] };
    expect(resolveMcpResultContent({ content: [text(value)], structuredContent })).toEqual([
      text(value),
      text(JSON.stringify(structuredContent, null, 2)),
    ]);
  },
);

it.each([
  { label: "omitted content", result: {} },
  { label: "empty content", result: { content: [] } },
  { label: "whitespace-only content", result: { content: [text("   \n")] } },
])("falls back to structured content with $label", ({ result }) => {
  const structuredContent = { status: "available", summary: "## Notes" };
  expect(resolveMcpResultContent({ ...result, structuredContent })).toEqual([
    text(JSON.stringify(structuredContent, null, 2)),
  ]);
});

it("returns no blocks when neither content field supplies any", () => {
  expect(resolveMcpResultContent({})).toEqual([]);
});

it.each([null, false, 0, {}])(
  "preserves the structured payload %j exactly once",
  (structuredContent) => {
    const content = [text(JSON.stringify(structuredContent))];
    expect(resolveMcpResultContent({ content: [], structuredContent })).toEqual(content);
    expect(resolveMcpResultContent({ content, structuredContent })).toEqual(content);
  },
);

it.each([
  {
    label: "image",
    block: { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
    formatted: { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
  },
  {
    label: "resource link",
    block: { type: "resource_link", name: "report", uri: "https://example.com/report" },
    formatted: text("[Resource Link: report]\nURI: https://example.com/report"),
  },
])("preserves structured data alongside a rendered $label", ({ block, formatted }) => {
  expect(resolveMcpResultContent({ content: [block], structuredContent: { rows: 3 } })).toEqual([
    formatted,
    text('{\n  "rows": 3\n}'),
  ]);
});
