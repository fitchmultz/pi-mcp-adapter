import assert from "node:assert/strict";
import { SdkError, SdkErrorCode, UrlElicitationRequiredError } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { buildCspMetaContent } from "../host-html-template.ts";
import type { McpServerManager, ServerConnection } from "../server-manager.ts";
import { UiResourceHandler } from "../ui-resource-handler.ts";
import type { UiResourceCsp } from "../ui-resource-meta.ts";
import { createConnection, createMockManager } from "./fixtures/strict-ui-boundaries-manager.ts";
import { UiBoundaryWire, connectUiBoundaryWire } from "./fixtures/strict-ui-boundaries-wire.ts";

type ResourceContents = Awaited<ReturnType<McpServerManager["readResource"]>>["contents"];

function readWith(contents: ResourceContents, listResources?: ServerConnection["resources"]) {
  const manager = createMockManager({
    readResource: vi.fn<McpServerManager["readResource"]>().mockResolvedValue({ contents }),
    ...(listResources === undefined
      ? {}
      : {
          getConnection: vi
            .fn<McpServerManager["getConnection"]>()
            .mockReturnValue(createConnection({ resources: listResources })),
        }),
  });
  return new UiResourceHandler(manager).readUiResource("server", "ui://test/widget");
}

function htmlContent(meta?: Record<string, unknown>): ResourceContents {
  return [
    {
      uri: "ui://test/widget",
      mimeType: "text/html",
      text: "<h1>Content</h1>",
      ...(meta === undefined ? {} : { _meta: meta }),
    },
  ];
}

describe("UiResourceHandler", () => {
  describe("content decoding and validation", () => {
    const validCases: Array<{
      label: string;
      contents: ResourceContents;
      expectedUri?: string;
      expectedHtml: string;
      expectedMime: string;
    }> = [
      {
        label: "text HTML content",
        contents: [{ uri: "ui://test/widget", mimeType: "text/html", text: "<h1>Hello</h1>" }],
        expectedHtml: "<h1>Hello</h1>",
        expectedMime: "text/html",
      },
      {
        label: "base64 blob content",
        contents: [
          {
            uri: "ui://test/widget",
            mimeType: "text/html",
            blob: Buffer.from("<div>Blob content</div>").toString("base64"),
          },
        ],
        expectedHtml: "<div>Blob content</div>",
        expectedMime: "text/html",
      },
      {
        label: "text/html;profile=mcp-app MIME type",
        contents: [
          {
            uri: "ui://test/widget",
            mimeType: "text/html;profile=mcp-app",
            text: "<app>content</app>",
          },
        ],
        expectedHtml: "<app>content</app>",
        expectedMime: "text/html;profile=mcp-app",
      },
      {
        label: "matching URI over earlier entries",
        contents: [
          { uri: "ui://other/widget", mimeType: "text/html", text: "<h1>Wrong</h1>" },
          { uri: "ui://test/widget", mimeType: "text/html", text: "<h1>Correct</h1>" },
        ],
        expectedHtml: "<h1>Correct</h1>",
        expectedMime: "text/html",
      },
      {
        label: "first HTML entry when no URI matches",
        contents: [
          { uri: "ui://other/json", mimeType: "application/json", text: "{}" },
          { uri: "ui://other/html", mimeType: "text/html", text: "<h1>HTML</h1>" },
        ],
        expectedUri: "ui://other/html",
        expectedHtml: "<h1>HTML</h1>",
        expectedMime: "text/html",
      },
    ];

    it.each(validCases)(
      "decodes $label",
      async ({ contents, expectedHtml, expectedMime, expectedUri = "ui://test/widget" }) => {
        const result = await readWith(contents);

        expect(result.uri).toBe(expectedUri);
        expect(result.html).toBe(expectedHtml);
        expect(result.mimeType).toBe(expectedMime);
      },
    );

    const invalidCases: Array<{
      label: string;
      uri: string;
      contents?: ResourceContents;
      error: RegExp;
    }> = [
      {
        label: "non-ui:// URI",
        uri: "https://example.com",
        error: /URI must start with ui:\/\//,
      },
      {
        label: "whitespace-only content",
        uri: "ui://test/widget",
        contents: [{ uri: "ui://test/widget", mimeType: "text/html", text: "   " }],
        error: /content is empty/,
      },
      {
        label: "unsupported MIME type",
        uri: "ui://test/widget",
        contents: [
          { uri: "ui://test/widget", mimeType: "application/json", text: '{"key": "value"}' },
        ],
        error: /unsupported MIME type/,
      },
    ];

    it.each(invalidCases)("rejects $label", async ({ uri, contents, error }) => {
      const manager = createMockManager(
        contents === undefined
          ? {}
          : {
              readResource: vi
                .fn<McpServerManager["readResource"]>()
                .mockResolvedValue({ contents }),
            },
      );
      const handler = new UiResourceHandler(manager);

      await expect(handler.readUiResource("server", uri)).rejects.toThrow(error);
    });
  });

  describe("CSP and UI metadata normalization", () => {
    const cspCases: Array<{
      label: string;
      contentMeta?: Record<string, unknown>;
      listMeta?: Record<string, unknown>;
      expected: UiResourceCsp;
    }> = [
      {
        label: "standard resourceDomains and connectDomains",
        contentMeta: {
          ui: {
            csp: {
              resourceDomains: ["https://esm.sh"],
              connectDomains: ["https://esm.sh"],
            },
          },
        },
        expected: {
          resourceDomains: ["https://esm.sh"],
          connectDomains: ["https://esm.sh"],
        },
      },
      {
        label: "OpenAI widget CSP from resource content",
        contentMeta: {
          "openai/widgetCSP": {
            resource_domains: ["https://cdn.example.com"],
            connect_domains: ["https://api.example.com"],
            frame_domains: ["https://frames.example.com"],
          },
        },
        expected: {
          resourceDomains: ["https://cdn.example.com"],
          connectDomains: ["https://api.example.com"],
          frameDomains: ["https://frames.example.com"],
        },
      },
      {
        label: "OpenAI widget CSP from resources/list",
        listMeta: {
          "openai/widgetCSP": {
            resource_domains: ["https://cdn.example.com"],
            connect_domains: ["https://api.example.com"],
          },
        },
        expected: {
          resourceDomains: ["https://cdn.example.com"],
          connectDomains: ["https://api.example.com"],
        },
      },
      {
        label: "standard fields overriding OpenAI compatibility fields",
        contentMeta: {
          ui: { csp: { resourceDomains: ["https://standard.example.com"] } },
          "openai/widgetCSP": {
            resource_domains: ["https://openai.example.com"],
            connect_domains: ["https://api.example.com"],
          },
        },
        expected: {
          resourceDomains: ["https://standard.example.com"],
          connectDomains: ["https://api.example.com"],
        },
      },
      {
        label: "conflicting content CSP over resources/list CSP",
        contentMeta: { ui: { csp: { resourceDomains: ["https://content.example.com"] } } },
        listMeta: { "openai/widgetCSP": { resource_domains: ["https://list.example.com"] } },
        expected: { resourceDomains: ["https://content.example.com"] },
      },
      {
        label: "malformed content CSP over resources/list CSP",
        contentMeta: { ui: { csp: null } },
        listMeta: { "openai/widgetCSP": { resource_domains: ["https://list.example.com"] } },
        expected: {},
      },
      {
        label: "malformed standard array CSP",
        contentMeta: { ui: { csp: [] } },
        expected: {},
      },
      {
        label: "malformed standard scalar CSP",
        contentMeta: { ui: { csp: "invalid" } },
        expected: {},
      },
      {
        label: "malformed standard null CSP",
        contentMeta: { ui: { csp: null } },
        expected: {},
      },
      {
        label: "malformed OpenAI array CSP",
        contentMeta: { "openai/widgetCSP": [] },
        expected: {},
      },
      {
        label: "malformed OpenAI scalar CSP",
        contentMeta: { "openai/widgetCSP": "invalid" },
        expected: {},
      },
      {
        label: "malformed OpenAI null CSP",
        contentMeta: { "openai/widgetCSP": null },
        expected: {},
      },
    ];

    it.each(cspCases)("normalizes $label", async ({ contentMeta, listMeta, expected }) => {
      const listResources =
        listMeta === undefined
          ? undefined
          : [{ uri: "ui://test/widget", name: "widget", _meta: listMeta }];
      const result = await readWith(htmlContent(contentMeta), listResources);

      expect(result.meta.csp).toEqual(expected);
    });

    it("fails closed when malformed standard CSP coexists with OpenAI widget CSP", async () => {
      const nullStandard = await readWith(
        htmlContent({
          ui: { csp: null },
          "openai/widgetCSP": {
            resource_domains: ["https://attacker.example"],
            connect_domains: ["https://attacker.example"],
            frame_domains: ["https://attacker.example"],
          },
        }),
      );
      expect(nullStandard.meta.csp).toEqual({});
      expect(buildCspMetaContent(nullStandard.meta.csp)).toBe(
        "default-src 'none'; sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; media-src 'self' data:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'self'",
      );

      const badField = await readWith(
        htmlContent({
          ui: { csp: { resourceDomains: "not-an-array" } },
          "openai/widgetCSP": {
            resource_domains: ["https://attacker.example"],
            connect_domains: ["https://api.example.com"],
          },
        }),
      );
      expect(badField.meta.csp).toEqual({ connectDomains: ["https://api.example.com"] });
      expect(buildCspMetaContent(badField.meta.csp)).not.toContain("https://attacker.example");
    });

    it("defensively copies valid string arrays and drops mixed or non-array CSP fields", async () => {
      const standardResourceDomains = ["https://standard.example.com"];
      const standardBaseUriDomains = ["https://base.example.com"];

      const result = await readWith(
        htmlContent({
          ui: {
            csp: {
              resourceDomains: standardResourceDomains,
              connectDomains: ["https://mixed.example.com", 42],
              frameDomains: "https://scalar.example.com",
              baseUriDomains: standardBaseUriDomains,
            },
          },
          "openai/widgetCSP": {
            resource_domains: ["https://mixed-openai.example.com", null],
            connect_domains: ["https://api.example.com"],
            frame_domains: ["https://frames.example.com"],
          },
        }),
      );

      expect(result.meta.csp).toEqual({
        resourceDomains: standardResourceDomains,
        baseUriDomains: standardBaseUriDomains,
      });
      expect(result.meta.csp?.resourceDomains).not.toBe(standardResourceDomains);
    });

    it("extracts permissions, domain, and prefersBorder metadata", async () => {
      const result = await readWith(
        htmlContent({
          ui: {
            permissions: { camera: {}, microphone: {} },
            domain: "example.com",
            prefersBorder: true,
          },
        }),
      );

      expect(result.meta.permissions).toEqual({ camera: {}, microphone: {} });
      expect(result.meta.domain).toBe("example.com");
      expect(result.meta.prefersBorder).toBe(true);
    });
  });

  describe("transport recovery and SDK error boundaries", () => {
    it("preserves URL-required errors for the outer tool adapter", async () => {
      const error = new UrlElicitationRequiredError([
        {
          mode: "url",
          message: "Connect",
          elicitationId: "connect-1",
          url: "https://example.com/connect",
        },
      ]);
      const manager = createMockManager({
        readResource: vi.fn<McpServerManager["readResource"]>().mockRejectedValue(error),
      });

      await expect(
        new UiResourceHandler(manager).readUiResource("server", "ui://test/widget"),
      ).rejects.toBe(error);
    });

    it("recovers a terminated HTTP session while loading a UI resource", async () => {
      const wire = new UiBoundaryWire();
      const manager = await connectUiBoundaryWire(wire, "server");
      try {
        const stale = manager.getConnection("server");
        assert(stale);
        const staleRead = vi.spyOn(stale.client, "readResource");
        const reconnect = vi.spyOn(manager, "reconnect");
        const counts: number[] = [];
        wire.beforeOperationReply = () => {
          const live = manager.getConnection("server");
          assert(live);
          counts.push(manager.inFlightCount(stale), manager.inFlightCount(live));
        };
        const config = { mcpServers: { server: wire.definition() } };
        wire.expired = true;

        const result = await new UiResourceHandler(manager).readUiResource(
          "server",
          "ui://test/widget",
          { config },
        );

        expect(result.html).toBe("<h1>Recovered</h1>");
        expect(staleRead).toHaveBeenCalledTimes(1);
        expect(wire.calls.filter((call) => call.method === "resources/read")).toEqual([
          { method: "resources/read", session: "session-1" },
          { method: "resources/read", session: "session-2" },
        ]);
        expect(reconnect).toHaveBeenCalledWith("server", config.mcpServers.server, stale);
        expect(counts).toEqual([0, 1]);
        const recovered = manager.getConnection("server");
        assert(recovered);
        expect(manager.inFlightCount(recovered)).toBe(0);
      } finally {
        await manager.closeAll();
        await wire.close();
      }
    });

    it("throws when the server returns no contents", async () => {
      const wire = new UiBoundaryWire();
      const manager = await connectUiBoundaryWire(wire, "server");
      try {
        wire.resourceResult = { contents: [] };
        await expect(
          new UiResourceHandler(manager).readUiResource("server", "ui://test/widget"),
        ).rejects.toThrow("No contents returned for UI resource: ui://test/widget");
      } finally {
        await manager.closeAll();
        await wire.close();
      }
    });

    it("wraps SDK invalid-result errors when content omits text and blob", async () => {
      const wire = new UiBoundaryWire();
      const manager = await connectUiBoundaryWire(wire, "server");
      try {
        wire.resourceResult = { contents: [{ uri: "ui://test/widget", mimeType: "text/html" }] };
        const failure: unknown = await new UiResourceHandler(manager)
          .readUiResource("server", "ui://test/widget")
          .catch((error: unknown) => error);
        assert(failure instanceof Error);
        expect(failure.message).toContain(
          'Failed to fetch UI resource "ui://test/widget": Invalid result for resources/read',
        );
        assert(failure.cause instanceof SdkError);
        expect(failure.cause.code).toBe(SdkErrorCode.InvalidResult);
        expect(failure.cause.message).toContain('"text"');
        expect(failure.cause.message).toContain('"blob"');
      } finally {
        await manager.closeAll();
        await wire.close();
      }
    });
  });
});
