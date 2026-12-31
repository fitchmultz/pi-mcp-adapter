import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { tempDir } from "../fixtures/temp-dir.ts";
import {
  guardMcpOutput,
  readMcpResult,
  retainMcpResult,
  saveMcpOutputStream,
} from "../../mcp-output-guard.ts";

describe("readMcpResult", () => {
  it("returns raw unescaped text when selecting a string and pages across UTF-8 boundaries", async () => {
    await using temp = await tempDir("mcp-read-raw-text-");
    const outputDirectory = temp.path;
    const rawText = 'line 1: "quoted"\nline 2: café 😀\nline 3: end';
    const saved = await retainMcpResult(
      { content: [{ type: "text", text: rawText }] },
      { outputDirectory, detailsMaxBytes: 1 },
    );
    assert.ok(typeof saved.resultRef === "string");

    const full = await readMcpResult(
      { ref: saved.resultRef, path: "/content/0/text" },
      { outputDirectory },
    );
    expect(full.details.error).toBeUndefined();
    expect(full.content).toEqual([{ type: "text", text: rawText }]);

    let offset = 0;
    let reconstructed = "";
    for (let guard = 0; guard < 100; guard++) {
      const page = await readMcpResult(
        { ref: saved.resultRef, path: "/content/0/text", offset, limit: 12 },
        { outputDirectory, maxBytes: 128, maxLines: 2 },
      );
      expect(page.details.error).toBeUndefined();
      assert.ok(page.details.error === undefined);
      const block = page.content[0];
      assert.ok(block !== undefined);
      expect(block.text).not.toContain("\uFFFD");
      reconstructed += block.text;
      if (page.details.nextOffset === null) {
        break;
      }
      offset = page.details.nextOffset;
    }
    expect(reconstructed).toBe(rawText);
  });

  it.each([
    { label: "object", raw: { nested: { emoji: "😀" } }, expected: '{"nested":{"emoji":"😀"}}' },
    { label: "array", raw: [{ nested: { emoji: "😀" } }], expected: '[{"nested":{"emoji":"😀"}}]' },
    { label: "string", raw: "malformed-envelope", expected: "malformed-envelope" },
  ])("returns unfiltered retained $label results cleanly", async ({ raw, expected }) => {
    await using temp = await tempDir("mcp-read-unfiltered-");
    const outputDirectory = temp.path;
    const saved = await retainMcpResult(raw, { outputDirectory });
    assert.ok(saved.resultRef !== undefined);
    const result = await readMcpResult({ ref: saved.resultRef }, { outputDirectory });
    expect(result.content).toEqual([{ type: "text", text: expected }]);
  });

  it("traverses JSON-in-text transparently while keeping outer-envelope priority", async () => {
    await using temp = await tempDir("mcp-read-json-in-text-");
    const outputDirectory = temp.path;
    const embedded = {
      containersDaily: [
        { name: "api-edge", cpu: 42 },
        { name: "worker-1", cpu: 19 },
      ],
      content: { shadowedByOuterEnvelope: true },
      summary: { total: 2 },
    };
    const saved = await retainMcpResult(
      {
        isError: false,
        content: [
          { type: "text", text: "Summary below:" },
          { type: "text", text: JSON.stringify(embedded) },
        ],
        structuredContent: { envelopeOnly: "outer-value" },
      },
      { outputDirectory, detailsMaxBytes: 1 },
    );
    assert.ok(typeof saved.resultRef === "string");
    const ref = saved.resultRef;

    const checks: Array<[string, string, string[] | undefined]> = [
      ["/containersDaily", JSON.stringify(embedded.containersDaily), undefined],
      ["/containersDaily/0/name", "api-edge", undefined],
      ["/containersDaily", JSON.stringify([{ name: "api-edge" }, { name: "worker-1" }]), ["name"]],
      ["/content/1/text/summary/total", "2", undefined],
      ["/content/1/text", JSON.stringify(embedded), undefined],
      ["/structuredContent/envelopeOnly", "outer-value", undefined],
      ["/isError", "false", undefined],
    ];
    for (const [path, expected, fields] of checks) {
      const result = await readMcpResult(
        { ref, path, ...(fields === undefined ? {} : { fields }) },
        { outputDirectory },
      );
      expect(result.details.error).toBeUndefined();
      expect(result.content[0]?.text).toBe(expected);
    }

    const outerContent = await readMcpResult({ ref, path: "/content" }, { outputDirectory });
    expect(outerContent.details.error).toBeUndefined();
    expect(JSON.parse(outerContent.content[0]?.text ?? "")).toHaveLength(2);

    const resourceSaved = await retainMcpResult(
      { contents: [{ uri: "metrics://daily", text: JSON.stringify({ metrics: [{ id: 9 }] }) }] },
      { outputDirectory, detailsMaxBytes: 1 },
    );
    assert.ok(typeof resourceSaved.resultRef === "string");
    const metricId = await readMcpResult(
      { ref: resourceSaved.resultRef, path: "/metrics/0/id" },
      { outputDirectory },
    );
    expect(metricId.details.error).toBeUndefined();
    expect(metricId.content[0]?.text).toBe("9");
  });

  it("falls back to embedded JSON on deeper envelope collisions and preserves outer hints on total miss", async () => {
    await using temp = await tempDir("mcp-read-collide-");
    const outputDirectory = temp.path;
    const embedded = {
      content: { title: "Embedded Doc", items: [{ slug: "intro" }] },
      isError: { code: "E_NONE" },
      structuredContent: { items: [{ id: "payload-item" }] },
      onlyInText: "ok",
    };
    const saved = await retainMcpResult(
      {
        isError: false,
        content: [{ type: "text", text: JSON.stringify(embedded) }],
        structuredContent: { status: "ok" },
      },
      { outputDirectory, detailsMaxBytes: 1 },
    );
    assert.ok(typeof saved.resultRef === "string");
    const ref = saved.resultRef;

    for (const [path, expected] of [
      ["/onlyInText", "ok"],
      ["/content/title", "Embedded Doc"],
      ["/content/items/0/slug", "intro"],
      ["/isError/code", "E_NONE"],
      ["/structuredContent/items/0/id", "payload-item"],
    ] as const) {
      const hit = await readMcpResult({ ref, path }, { outputDirectory });
      expect(hit.details.error).toBeUndefined();
      expect(hit.content[0]?.text).toBe(expected);
    }

    const outerContent = await readMcpResult({ ref, path: "/content" }, { outputDirectory });
    expect(outerContent.details.error).toBeUndefined();
    expect(JSON.parse(outerContent.content[0]?.text ?? "")).toHaveLength(1);

    const missed = await readMcpResult(
      { ref, path: "/structuredContent/missing" },
      { outputDirectory },
    );
    expect("isError" in missed && missed.isError).toBe(true);
    expect(missed.details.message).toMatch(/Nearest valid parent: \/structuredContent/);
  });

  it("reports nearest valid parent, capped keys/bounds, and embedded JSON top-level keys on miss", async () => {
    await using temp = await tempDir("mcp-read-hints-");
    const outputDirectory = temp.path;
    const wideObject = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, i]));
    const saved = await retainMcpResult(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              containersDaily: [{ name: "web", port: 8080 }],
              wide: wideObject,
            }),
          },
        ],
      },
      { outputDirectory, detailsMaxBytes: 1 },
    );
    assert.ok(typeof saved.resultRef === "string");
    const ref = saved.resultRef;

    const missChecks: Array<[string, string[]]> = [
      [
        "/typoKey",
        ["Nearest valid parent: /", '"content"', "/content/0/text", '"containersDaily"', '"wide"'],
      ],
      [
        "/containersDaily/0/nonexistent",
        ["Nearest valid parent: /containersDaily/0", '"name"', '"port"'],
      ],
      [
        "/containersDaily/5",
        ["Nearest valid parent: /containersDaily", "array of length 1, indices 0..0"],
      ],
      ["/wide/missing", ["Nearest valid parent: /wide", "(+5 more)"]],
    ];
    for (const [path, fragments] of missChecks) {
      const miss = await readMcpResult({ ref, path }, { outputDirectory });
      expect(miss.details.error).toBe("result_read_failed");
      const message = miss.content[0]?.text ?? "";
      for (const fragment of fragments) {
        expect(message).toContain(fragment);
      }
    }

    const resourceSaved = await retainMcpResult(
      { contents: [{ uri: "data://list", text: JSON.stringify([{ id: 1 }, { id: 2 }]) }] },
      { outputDirectory, detailsMaxBytes: 1 },
    );
    assert.ok(typeof resourceSaved.resultRef === "string");
    const resMiss = await readMcpResult(
      { ref: resourceSaved.resultRef, path: "/items" },
      { outputDirectory },
    );
    expect(resMiss.details.error).toBe("result_read_failed");
    expect(resMiss.content[0]?.text ?? "").toContain(
      "Parsed JSON at /contents/0/text has array of length 2, indices 0..1",
    );
  });

  it("projects envelope fields, payload fields, and JSON-encoded text or blob paths", async () => {
    await using temp = await tempDir("mcp-read-fields-");
    const outputDirectory = temp.path;
    const jsonInText = await retainMcpResult(
      {
        content: [
          { type: "text", text: "1 row returned:" },
          {
            type: "text",
            text: JSON.stringify({ id: "r1", title: "Alpha", dropped: "secret" }),
          },
        ],
      },
      { outputDirectory, detailsMaxBytes: 1 },
    );
    assert.ok(typeof jsonInText.resultRef === "string");

    const textCases: Array<[Record<string, unknown>, unknown]> = [
      [{ fields: ["id", "title"] }, { id: "r1", title: "Alpha" }],
      [
        { fields: ["content"] },
        {
          content: [
            { type: "text", text: "1 row returned:" },
            { type: "text", text: '{"id":"r1","title":"Alpha","dropped":"secret"}' },
          ],
        },
      ],
      [{ path: "", fields: ["title"] }, { title: "Alpha" }],
      [{ path: "/content/1/text", fields: ["id"] }, { id: "r1" }],
    ];
    for (const [args, expected] of textCases) {
      const result = await readMcpResult(
        { ref: jsonInText.resultRef, ...args },
        { outputDirectory },
      );
      expect(result.details.error).toBeUndefined();
      expect(result.content[0]?.text).toBe(JSON.stringify(expected));
    }

    const structuredRows = [
      { id: 1, name: "one", extra: true },
      { id: 2, name: "two", extra: false },
    ];
    const structured = await retainMcpResult(
      { content: [{ type: "text", text: "summary" }], structuredContent: structuredRows },
      { outputDirectory, detailsMaxBytes: 1 },
    );
    assert.ok(typeof structured.resultRef === "string");
    expect(
      (
        await readMcpResult(
          { ref: structured.resultRef, fields: ["structuredContent"] },
          { outputDirectory },
        )
      ).content[0]?.text,
    ).toBe(JSON.stringify({ structuredContent: structuredRows }));
    expect(
      (
        await readMcpResult(
          { ref: structured.resultRef, fields: ["id", "name"] },
          { outputDirectory },
        )
      ).content[0]?.text,
    ).toBe(
      JSON.stringify([
        { id: 1, name: "one" },
        { id: 2, name: "two" },
      ]),
    );

    const resourceBlob = Buffer.from(
      JSON.stringify({ uri: "res://1", label: "BlobJson", internal: 99 }),
      "utf8",
    ).toString("base64");
    const resourceSaved = await retainMcpResult(
      { contents: [{ uri: "res://1", mimeType: "application/json", blob: resourceBlob }] },
      { outputDirectory, detailsMaxBytes: 1 },
    );
    assert.ok(typeof resourceSaved.resultRef === "string");
    expect(
      (
        await readMcpResult(
          { ref: resourceSaved.resultRef, fields: ["label"] },
          { outputDirectory },
        )
      ).content[0]?.text,
    ).toBe(JSON.stringify({ label: "BlobJson" }));
    expect(
      (
        await readMcpResult(
          { ref: resourceSaved.resultRef, path: "/contents/0/blob", fields: ["uri", "label"] },
          { outputDirectory },
        )
      ).content[0]?.text,
    ).toBe(JSON.stringify({ uri: "res://1", label: "BlobJson" }));
  });

  it("treats path: '' like omitted path on plain-text output-*.txt artifacts", async () => {
    await using temp = await tempDir("mcp-read-plain-empty-path-");
    const outputDirectory = temp.path;
    const text = "plain heading\nsecond line\n".repeat(40);
    const guarded = await guardMcpOutput([{ type: "text", text }], {
      outputDirectory,
      maxBytes: 120,
      maxLines: 3,
    });
    const ref = guarded.outputGuard?.fullOutputPath;
    assert.ok(typeof ref === "string");

    const paged = await readMcpResult({ ref, path: "", limit: 26 }, { outputDirectory });
    expect(paged.details.error).toBeUndefined();
    expect(paged.content[0]?.text).toBe("plain heading\nsecond line\n");
    expect(paged.details.path).toBeUndefined();

    const all = await readMcpResult(
      { ref, path: "", format: "structured", readAll: true },
      { outputDirectory },
    );
    assert.ok(!("isError" in all));
    expect(all.structuredContent?.text).toBe(text);
  });

  it.each([
    ["missing format", { readAll: true }, 'readAll requires format: "structured"'],
    [
      "combined with offset",
      { format: "structured", readAll: true, offset: 0 },
      "readAll cannot be combined with offset or limit",
    ],
    [
      "combined with limit",
      { format: "structured", readAll: true, limit: 100 },
      "readAll cannot be combined with offset or limit",
    ],
  ] as const)("rejects invalid readAll options (%s)", async (_label, args, message) => {
    await using temp = await tempDir("mcp-readall-validate-");
    const outputDirectory = temp.path;
    const saved = await retainMcpResult({ structuredContent: { ok: true } }, { outputDirectory });
    assert.ok(typeof saved.resultRef === "string");
    const result = await readMcpResult({ ref: saved.resultRef, ...args }, { outputDirectory });
    assert.ok("isError" in result);
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ error: "result_read_failed", message });
  });

  it("returns the full multi-page readAll selection in structuredContent while bounding content", async () => {
    await using temp = await tempDir("mcp-readall-full-");
    const outputDirectory = temp.path;
    const rows = Array.from({ length: 2200 }, (_, i) => ({
      id: i,
      payload: `row-${i}-${"x".repeat(30)}`,
    }));
    const saved = await retainMcpResult(
      { structuredContent: { rows } },
      { outputDirectory, detailsMaxBytes: 1 },
    );
    assert.ok(typeof saved.resultRef === "string");
    const expected = JSON.stringify(rows);
    expect(Buffer.byteLength(expected, "utf8")).toBeGreaterThan(50 * 1024);

    const full = await readMcpResult(
      {
        ref: saved.resultRef,
        path: "/structuredContent/rows",
        format: "structured",
        readAll: true,
      },
      { outputDirectory },
    );
    assert.ok(full.details.error === undefined, full.details.message);
    assert.ok(!("isError" in full));
    const resolvedRef = await realpath(saved.resultRef);
    expect(full.structuredContent).toEqual({
      text: expected,
      ref: resolvedRef,
      path: "/structuredContent/rows",
      offset: 0,
      nextOffset: null,
      totalCharacters: expected.length,
    });
    expect(full.details).toEqual({
      ref: resolvedRef,
      path: "/structuredContent/rows",
      offset: 0,
      nextOffset: null,
      totalCharacters: expected.length,
    });
    const visible = full.content.map((block) => block.text).join("\n");
    expect(Buffer.byteLength(visible, "utf8")).toBeLessThanOrEqual(50 * 1024);
    expect(visible.split("\n").length).toBeLessThanOrEqual(2000);
    expect(visible).toContain("preview truncated");

    const plainText = Array.from(
      { length: 2200 },
      (_, i) => `plain-line-${i}-${"y".repeat(30)}`,
    ).join("\n");
    const plainArtifact = await saveMcpOutputStream(
      (async function* () {
        yield plainText;
      })(),
      outputDirectory,
    );
    assert.ok(typeof plainArtifact.path === "string");
    const plainFull = await readMcpResult(
      { ref: plainArtifact.path, format: "structured", readAll: true },
      { outputDirectory },
    );
    assert.ok(plainFull.details.error === undefined, plainFull.details.message);
    assert.ok(!("isError" in plainFull));
    expect(plainFull.structuredContent).toEqual({
      text: plainText,
      ref: await realpath(plainArtifact.path),
      offset: 0,
      nextOffset: null,
      totalCharacters: plainText.length,
    });
    const plainVisible = plainFull.content.map((block) => block.text).join("\n");
    expect(Buffer.byteLength(plainVisible, "utf8")).toBeLessThanOrEqual(50 * 1024);
    expect(plainVisible.split("\n").length).toBeLessThanOrEqual(2000);
  });
});
