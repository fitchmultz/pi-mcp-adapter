import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  Client,
  InMemoryTransport,
  type CallToolResult,
  type ReadResourceResult,
} from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { readMcpResult } from "../../mcp-output-guard.ts";
import { executeCall } from "../../proxy-modes.ts";
import { executeResourceRead } from "../../resource-tools.ts";
import { createTestState } from "../test-state.ts";

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function createBoundaryFixture(options: {
  toolResult?: CallToolResult;
  resourceResult?: ReadResourceResult;
  outputGuard?: { maxBytes?: number; maxLines?: number; detailsMaxBytes?: number };
}) {
  const directory = await tempDir("mcp-media-boundary-");
  let currentToolResult: CallToolResult = options.toolResult ?? {
    content: [{ type: "text", text: "ok" }],
  };
  let currentResourceResult: ReadResourceResult = options.resourceResult ?? {
    contents: [{ uri: "test://item", text: "ok" }],
  };

  const tool = {
    name: "fetch",
    description: "Fetch data",
    inputSchema: { type: "object" as const, properties: {} },
  };
  const resource = { name: "item", uri: "test://item" };

  const server = new McpServer({ name: "mcp-media-fixture", version: "1.0.0" });
  server.server.registerCapabilities({ tools: {}, resources: {} });
  server.server.setRequestHandler("tools/list", () => ({ tools: [tool] }));
  server.server.setRequestHandler("tools/call", () => currentToolResult);
  server.server.setRequestHandler("resources/list", () => ({ resources: [resource] }));
  server.server.setRequestHandler("resources/read", () => currentResourceResult);

  const definition = { url: "https://unused.invalid/mcp", auth: false as const };
  const state = createTestState({
    config: {
      settings: options.outputGuard ? { outputGuard: options.outputGuard } : {},
      mcpServers: { demo: definition },
    },
    toolMetadata: new Map([
      [
        "demo",
        [
          { ...tool, name: "demo_fetch", originalName: "fetch" },
          {
            name: "demo_read_item",
            originalName: "read_item",
            description: "Read item",
            resourceUri: resource.uri,
          },
        ],
      ],
    ]),
    outputDirectory: directory,
  });

  onTestFinished(async () => {
    await state.manager.closeAll();
    await server.close();
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const connectSpy = vi.spyOn(Client.prototype, "connect").mockImplementation(function (
    this: Client,
    _transport,
    connectOptions,
  ) {
    connectSpy.mockRestore();
    return this.connect(clientTransport, connectOptions);
  });
  try {
    await state.manager.connect("demo", definition);
  } finally {
    connectSpy.mockRestore();
  }

  return {
    state,
    directory,
    setToolResult: (next: CallToolResult) => {
      currentToolResult = next;
    },
    setResourceResult: (next: ReadResourceResult) => {
      currentResourceResult = next;
    },
  };
}

describe("single-artifact spilling and unified truncation notice", () => {
  it("writes exactly one private artifact and one notice for oversized tool and resource calls", async () => {
    const bigPayload = JSON.stringify({
      containersDaily: Array.from({ length: 60 }, (_, i) => ({
        id: i,
        name: `container-${i}-${"x".repeat(40)}`,
      })),
    });
    const { state, directory } = await createBoundaryFixture({
      toolResult: { content: [{ type: "text", text: bigPayload }] },
      resourceResult: { contents: [{ uri: "test://item", text: "resource-line\n".repeat(400) }] },
      outputGuard: { maxBytes: 600, maxLines: 20, detailsMaxBytes: 200 },
    });

    const spillSchema = z.object({
      resultRef: z.string(),
      outputGuard: z.object({
        truncated: z.literal(true),
        fullOutputPath: z.undefined().optional(),
      }),
    });

    const toolResult = await executeCall(state, { toolName: "mcp__demo__fetch", args: {} });
    const toolDetails = spillSchema.parse(toolResult.details);
    expect(basename(toolDetails.resultRef)).toMatch(/^mcp-result-[a-f0-9]+\.txt$/);
    expect(toolResult.content).toHaveLength(1);
    const toolBlock = toolResult.content[0];
    assert.ok(toolBlock?.type === "text");
    expect(toolBlock.text).toContain("MCP text output truncated");
    expect(toolBlock.text).toContain(toolDetails.resultRef);
    expect(toolBlock.text).toContain('mcp action "read-result"');
    expect(toolBlock.text).not.toContain("Full text saved to:");
    expect((await stat(toolDetails.resultRef)).mode & 0o777).toBe(0o600);

    const filesAfterTool = (await readdir(directory, { recursive: true })).filter((name) =>
      name.endsWith(".txt"),
    );
    expect(filesAfterTool).toHaveLength(1);

    const firstContainer = await readMcpResult(
      { ref: toolDetails.resultRef, path: "/containersDaily/0/name" },
      { outputDirectory: directory },
    );
    expect(firstContainer.details.error).toBeUndefined();
    expect(firstContainer.content[0]?.text).toBe(`container-0-${"x".repeat(40)}`);

    const resourceResult = await executeResourceRead(state, { server: "demo", uri: "test://item" });
    const resourceDetails = spillSchema.parse(resourceResult.details);
    expect(resourceResult.content).toHaveLength(1);
    const resBlock = resourceResult.content[0];
    assert.ok(resBlock?.type === "text");
    expect(resBlock.text).toContain(resourceDetails.resultRef);
    expect(resBlock.text).not.toContain("Full text saved to:");

    const filesAfterBoth = (await readdir(directory, { recursive: true })).filter((name) =>
      name.endsWith(".txt"),
    );
    expect(filesAfterBoth).toHaveLength(2);
  });
});

describe("native media/blob rendering and resource_link metadata", () => {
  it("renders image/* blobs as native ImageContent for embedded resources and read-resource", async () => {
    const pngBase64 = Buffer.from("fake-png-bytes").toString("base64");
    const { state, directory } = await createBoundaryFixture({
      toolResult: {
        content: [
          { type: "text", text: "caption\n".repeat(80) },
          {
            type: "resource",
            resource: {
              uri: "img://embedded-chart",
              mimeType: "IMAGE/WEBP; charset=binary",
              blob: pngBase64,
            },
          },
        ],
      },
      resourceResult: {
        contents: [{ uri: "test://item", mimeType: "image/png", blob: pngBase64 }],
      },
      outputGuard: { maxBytes: 300, maxLines: 5, detailsMaxBytes: 100 },
    });

    const toolResult = await executeCall(state, { toolName: "mcp__demo__fetch", args: {} });
    expect(toolResult.details["payloadFiles"]).toBeUndefined();
    expect(toolResult.details["outputGuard"]).toMatchObject({
      truncated: true,
      imageBlocksPassedThrough: 1,
    });
    expect(toolResult.content).toContainEqual({
      type: "image",
      data: pngBase64,
      mimeType: "image/webp",
    });

    const resourceResult = await executeResourceRead(state, { server: "demo", uri: "test://item" });
    expect(resourceResult.details["payloadFiles"]).toBeUndefined();
    expect(resourceResult.content).toEqual([
      { type: "image", data: pngBase64, mimeType: "image/png" },
    ]);

    const payloadFiles = (await readdir(directory, { recursive: true })).filter((name) =>
      basename(name).startsWith("payload-"),
    );
    expect(payloadFiles).toEqual([]);
  });

  it("decodes UTF-8 text/JSON/XML blobs inline with readback and falls back to binary file on invalid UTF-8", async () => {
    const jsonPayload = JSON.stringify({ ok: true, symbol: "€" });
    const xmlPayload = "<feed><title>Updates</title></feed>";
    const invalidUtf8 = Buffer.from([0xff, 0xfe, 0x80, 0x81]);
    const { state, directory, setToolResult, setResourceResult } = await createBoundaryFixture({
      outputGuard: { maxBytes: 400, maxLines: 50, detailsMaxBytes: 200 },
    });

    setToolResult({
      content: [
        {
          type: "resource",
          resource: {
            uri: "data://config.json",
            mimeType: "application/vnd.api+json; charset=utf-8",
            blob: Buffer.from(jsonPayload, "utf8").toString("base64"),
          },
        },
        {
          type: "resource",
          resource: {
            uri: "data://feed.xml",
            mimeType: "application/atom+xml",
            blob: Buffer.from(xmlPayload, "utf8").toString("base64"),
          },
        },
      ],
    });
    const decodedTool = await executeCall(state, { toolName: "mcp__demo__fetch", args: {} });
    expect(decodedTool.details["payloadFiles"]).toBeUndefined();
    const joined = decodedTool.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    expect(joined).toContain("[Resource: data://config.json]");
    expect(joined).toContain(jsonPayload);
    expect(joined).toContain(xmlPayload);

    const hugeNdjson = `${JSON.stringify({ row: "x".repeat(40) })}\n`.repeat(30);
    setResourceResult({
      contents: [
        {
          uri: "test://item",
          mimeType: "application/x-ndjson",
          blob: Buffer.from(hugeNdjson, "utf8").toString("base64"),
        },
      ],
    });
    const oversizedBlob = await executeResourceRead(state, { server: "demo", uri: "test://item" });
    expect(oversizedBlob.details["payloadFiles"]).toBeUndefined();
    expect(oversizedBlob.details["outputGuard"]).toMatchObject({ truncated: true });
    const oversizedBlock = oversizedBlob.content[0];
    assert.ok(oversizedBlock?.type === "text");
    expect(oversizedBlock.text).toContain('{"row":"xxxx');
    expect(oversizedBlock.text).toContain("MCP text output truncated");

    const oversizedRef = z.object({ resultRef: z.string() }).parse(oversizedBlob.details).resultRef;
    for (const path of ["/contents/0/blob", "/contents/0/text"]) {
      const readback = await readMcpResult(
        { ref: oversizedRef, path, limit: 10_000 },
        { outputDirectory: directory },
      );
      expect("isError" in readback).toBe(false);
      expect(readback.content[0]?.text).toBe(hugeNdjson);
      expect(readback.details.nextOffset).toBeNull();
    }

    const embeddedRef = z.object({ resultRef: z.string() }).parse(decodedTool.details).resultRef;
    expect(
      (
        await readMcpResult(
          { ref: embeddedRef, path: "/content/0/resource/blob" },
          { outputDirectory: directory },
        )
      ).content[0]?.text,
    ).toBe(jsonPayload);
    expect(
      (
        await readMcpResult(
          { ref: embeddedRef, path: "/content/0/resource/blob/ok" },
          { outputDirectory: directory },
        )
      ).content[0]?.text,
    ).toBe("true");

    setResourceResult({
      contents: [
        { uri: "test://item", mimeType: "text/plain", blob: invalidUtf8.toString("base64") },
      ],
    });
    const invalidResult = await executeResourceRead(state, { server: "demo", uri: "test://item" });
    const payloadFiles = z
      .array(z.object({ path: z.string(), mimeType: z.string() }))
      .parse(invalidResult.details["payloadFiles"]);
    expect(payloadFiles).toHaveLength(1);
    const saved = payloadFiles[0];
    assert.ok(saved !== undefined);
    expect(saved.path.endsWith(".txt")).toBe(true);
    expect(await readFile(saved.path)).toEqual(invalidUtf8);
    const fallbackBlock = invalidResult.content[0];
    assert.ok(fallbackBlock?.type === "text");
    expect(fallbackBlock.text).toContain("not rendered");
    expect(fallbackBlock.text).toContain(saved.path);
  });

  it("preserves safe binary file extensions from MIME types, sanitized URIs, and prototype-key MIME types", async () => {
    const rawBytes = Buffer.from([1, 2, 3, 4]);
    const b64 = rawBytes.toString("base64");
    const { state } = await createBoundaryFixture({
      toolResult: {
        content: [
          {
            type: "resource",
            resource: { uri: "docs://quarterly", mimeType: "application/pdf", blob: b64 },
          },
          {
            type: "resource",
            resource: {
              uri: "s3://bucket/exports/table.Parquet?token=abc#v1",
              mimeType: "application/octet-stream",
              blob: b64,
            },
          },
          {
            type: "resource",
            resource: {
              uri: "https://example.com",
              mimeType: "application/octet-stream",
              blob: b64,
            },
          },
          {
            type: "resource",
            resource: {
              uri: "file:///tmp/bad.ext!@#",
              mimeType: "application/octet-stream",
              blob: b64,
            },
          },
          {
            type: "resource",
            resource: {
              uri: "file:///tmp/too.abcdefghijk",
              mimeType: "application/octet-stream",
              blob: b64,
            },
          },
          { type: "audio", mimeType: "audio/mpeg", data: b64 },
          {
            type: "resource",
            resource: { uri: "bin://module", mimeType: "application/wasm", blob: b64 },
          },
          {
            type: "resource",
            resource: { uri: "bin://one", mimeType: "Constructor; charset=utf-8", blob: b64 },
          },
          {
            type: "resource",
            resource: { uri: "bin://two", mimeType: "__proto__", blob: b64 },
          },
          { type: "audio", mimeType: "toString", data: b64 },
        ],
      },
    });

    const result = await executeCall(state, { toolName: "mcp__demo__fetch", args: {} });
    const files = z
      .array(z.object({ index: z.number(), path: z.string() }))
      .parse(result.details["payloadFiles"]);
    expect(files.map((file) => basename(file.path).split(".").at(-1))).toEqual([
      "pdf",
      "parquet",
      "bin",
      "bin",
      "bin",
      "mp3",
      "wasm",
      "bin",
      "bin",
      "bin",
    ]);
    for (const file of files) {
      expect(await readFile(file.path)).toEqual(rawBytes);
      expect((await stat(file.path)).mode & 0o777).toBe(0o600);
    }
  });

  it("preserves title, description, mimeType, and size on resource_link blocks", async () => {
    const { state } = await createBoundaryFixture({
      toolResult: {
        content: [
          {
            type: "resource_link",
            name: "q4-report",
            uri: "docs://reports/q4.pdf",
            title: "Q4 Financial Report",
            description: "Audited quarterly summary",
            mimeType: "application/pdf",
            size: 4096,
          },
          {
            type: "resource_link",
            name: "empty-log",
            uri: "logs://empty",
            size: 0,
          },
        ],
      },
    });

    const result = await executeCall(state, { toolName: "mcp__demo__fetch", args: {} });
    const first = result.content[0];
    assert.ok(first?.type === "text");
    expect(first.text).toBe(
      [
        "[Resource Link: q4-report]",
        "URI: docs://reports/q4.pdf",
        "Title: Q4 Financial Report",
        "Description: Audited quarterly summary",
        "MIME type: application/pdf",
        "Size: 4096 bytes",
      ].join("\n"),
    );

    const second = result.content[1];
    assert.ok(second?.type === "text");
    expect(second.text).toBe(
      ["[Resource Link: empty-log]", "URI: logs://empty", "Size: 0 bytes"].join("\n"),
    );
  });

  it("decodes image/svg+xml blobs inline as UTF-8 text and saves non-vision image binaries with extensions", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>';
    const tiffBytes = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00]);
    const { state } = await createBoundaryFixture({
      toolResult: {
        content: [
          {
            type: "resource",
            resource: {
              uri: "assets://icon.svg",
              mimeType: "image/svg+xml",
              blob: Buffer.from(svg, "utf8").toString("base64"),
            },
          },
          {
            type: "resource",
            resource: {
              uri: "assets://scan",
              mimeType: "image/tiff",
              blob: tiffBytes.toString("base64"),
            },
          },
        ],
      },
    });

    const result = await executeCall(state, { toolName: "mcp__demo__fetch", args: {} });
    expect(result.content.some((block) => block.type === "image")).toBe(false);
    const joinedText = result.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    expect(joinedText).toContain(svg);
    const files = z
      .array(z.object({ index: z.number(), path: z.string() }))
      .parse(result.details["payloadFiles"]);
    expect(files.map((file) => basename(file.path).split(".").at(-1))).toEqual(["tiff"]);
  });
});
