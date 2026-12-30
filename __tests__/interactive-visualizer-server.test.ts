import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServerManager } from "../server-manager.ts";
import type { ServerStreamResultPatchNotification } from "../ui-stream-types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const exampleDist = join(__dirname, "..", "examples", "interactive-visualizer", "dist");

function svgFromFrame(frame: ServerStreamResultPatchNotification["params"] | undefined): string {
  const structuredContent: unknown = frame?.result.structuredContent;
  if (
    typeof structuredContent === "object" &&
    structuredContent !== null &&
    "svg" in structuredContent &&
    typeof structuredContent.svg === "string"
  ) {
    return structuredContent.svg;
  }
  throw new Error("Expected the adventure tool to return an SVG string");
}

function assertAccessibleAdventureLayout(svg: string): void {
  expect(svg).toContain('role="button" tabindex="0" data-choice="hide"');
  expect(svg).not.toMatch(/<rect[^>]*data-choice=/);
  expect(svg).not.toMatch(/<text[^>]*data-choice=/);
  const choiceGroups = [
    ...svg.matchAll(
      /<g role="button" tabindex="0" data-choice="([^"]+)" aria-label="([^"]+)"[^>]*>.*?<\/g>/g,
    ),
  ];
  expect(choiceGroups).toHaveLength(11);
  const nodeRects = [...svg.matchAll(/<rect x="([^"]+)" y="([^"]+)" width="140" height="36"/g)].map(
    (match) => ({
      x: Number(match[1]),
      y: Number(match[2]),
      width: 140,
      height: 36,
    }),
  );
  expect(nodeRects).toHaveLength(17);
  for (const [i, a] of nodeRects.entries()) {
    for (const [j, b] of nodeRects.entries()) {
      if (j <= i) {
        continue;
      }
      const overlap =
        a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
      expect(overlap, `nodes ${i} and ${j} overlap`).toBe(false);
    }
  }
}

describe("interactive visualizer", () => {
  it.each([
    { datasets: [{ label: "Test", data: [1] }] },
    {
      datasets: [
        { label: "Test", data: [1] },
        { label: "Second", data: [2], color: "#3f6771" },
      ],
    },
  ])("streams chart notifications from the built v2 server: $datasets", async ({ datasets }) => {
    const manager = new McpServerManager();
    const frames: unknown[] = [];
    manager.registerUiStreamListener("example-stream", (_name, frame) => frames.push(frame));
    try {
      const connection = await manager.connect("example", {
        command: process.execPath,
        args: [join(exampleDist, "server.js")],
      });
      const result = await connection.client.callTool({
        name: "show_chart",
        arguments: {
          type: "bar",
          title: "Local test",
          labels: "A",
          datasets: JSON.stringify(datasets),
        },
        _meta: { "pi-mcp-adapter/stream-token": "example-stream" },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ chart: { title: "Local test" } });
      expect(frames).toHaveLength(datasets.length);
      expect(frames).toEqual(
        datasets.map((_dataset, index) => ({
          streamToken: "example-stream",
          result: {
            content: [{ type: "text", text: `Dataset ${index + 1}/${datasets.length}` }],
            structuredContent: {
              "pi-mcp-adapter/stream": {
                frameType: index === datasets.length - 1 ? "final" : "patch",
                phase: index === datasets.length - 1 ? "settled" : "structure",
                status: "ok",
              },
              chart: {
                type: "bar",
                title: "Local test",
                labels: ["A"],
                datasets: datasets.slice(0, index + 1),
              },
            },
          },
        })),
      );
      const resource = await connection.client.readResource({
        uri: "ui://interactive-visualizer/app.html",
      });
      expect(resource.contents).toEqual([
        {
          uri: "ui://interactive-visualizer/app.html",
          mimeType: "text/html;profile=mcp-app",
          text: readFileSync(join(exampleDist, "app.html"), "utf-8"),
        },
      ]);
    } finally {
      await manager.closeAll();
    }
  });

  it("streams all adventure tiers and preserves choice nodes in the final SVG", async () => {
    const manager = new McpServerManager();
    const frames: ServerStreamResultPatchNotification["params"][] = [];
    manager.registerUiStreamListener("adventure-stream", (_name, frame) => frames.push(frame));
    try {
      const connection = await manager.connect("example", {
        command: process.execPath,
        args: [join(exampleDist, "server.js")],
      });
      const result = await connection.client.callTool({
        name: "stream_adventure",
        arguments: {},
        _meta: { "pi-mcp-adapter/stream-token": "adventure-stream" },
      });
      expect(result.isError).not.toBe(true);
      expect(frames).toHaveLength(6);
      expect(frames.map((frame) => frame.result.content)).toEqual(
        [1, 2, 3, 4, 5, 6].map((tier) => [{ type: "text", text: `Tier ${tier}/6` }]),
      );
      expect(frames[0]?.result.structuredContent).toMatchObject({
        "pi-mcp-adapter/stream": { frameType: "patch", phase: "structure", status: "ok" },
      });
      expect(frames[0]?.result.structuredContent?.["svg"]).toContain("You find a locked door");
      expect(frames[0]?.result.structuredContent?.["svg"]).not.toContain('data-choice="pick"');
      expect(frames[1]?.result.structuredContent?.["svg"]).toContain('data-choice="pick"');
      expect(frames[5]?.result.structuredContent).toMatchObject({
        "pi-mcp-adapter/stream": { frameType: "final", phase: "settled", status: "ok" },
      });
      expect(frames[5]?.result.structuredContent?.["svg"]).toContain('data-choice="hide"');
      expect(result.structuredContent).toEqual({
        svg: frames[5]?.result.structuredContent?.["svg"],
      });
      assertAccessibleAdventureLayout(svgFromFrame(frames[5]));
      expect(result.content).toEqual([
        {
          type: "text",
          text: "Adventure tree complete. Click a choice to tell the agent your decision.",
        },
      ]);
    } finally {
      await manager.closeAll();
    }
  });

  it("dist/app.html exists and contains chart.js", () => {
    const html = readFileSync(join(exampleDist, "app.html"), "utf-8");
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("chart.js");
    expect(html).toContain('<div id="app">');
  });

  it.each([
    {
      name: "point objects",
      type: "scatter",
      data: [
        { x: 1, y: 2 },
        { x: 2, y: 4 },
      ],
    },
    { name: "plain object data map", type: "bar", data: { January: 10, February: 20 } },
  ])("accepts valid Chart.js dataset format: $name", async ({ type, data }) => {
    const manager = new McpServerManager();
    try {
      const connection = await manager.connect("example", {
        command: process.execPath,
        args: [join(exampleDist, "server.js")],
      });
      const datasets = [{ label: "Valid", data, backgroundColor: "#3f6771" }];
      const result = await connection.client.callTool({
        name: "show_chart",
        arguments: {
          type,
          title: "Valid format",
          labels: "A,B",
          datasets: JSON.stringify(datasets),
        },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({
        chart: { type, title: "Valid format", labels: ["A", "B"], datasets },
      });
    } finally {
      await manager.closeAll();
    }
  });

  it.each([
    { name: "non-array datasets", datasets: { label: "not an array" } },
    { name: "primitive dataset entry", datasets: [1] },
    { name: "scalar dataset data", datasets: [{ label: "Invalid", data: "1,2" }] },
    { name: "null dataset data", datasets: [{ label: "Invalid", data: null }] },
  ])("rejects invalid dataset shape: $name", async ({ datasets }) => {
    const manager = new McpServerManager();
    try {
      const connection = await manager.connect("example", {
        command: process.execPath,
        args: [join(exampleDist, "server.js")],
      });
      const result = await connection.client.callTool({
        name: "show_chart",
        arguments: {
          type: "bar",
          title: "Invalid format",
          labels: "A",
          datasets: JSON.stringify(datasets),
        },
      });
      expect(result.isError).toBe(true);
    } finally {
      await manager.closeAll();
    }
  });

  it("emits the Node shebang for the built server", () => {
    const server = readFileSync(join(exampleDist, "server.js"), "utf-8");
    expect(server.startsWith("#!/usr/bin/env node\n")).toBe(true);
  });
});
