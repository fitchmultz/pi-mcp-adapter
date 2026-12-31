import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCspMetaContent,
  buildHostHtmlTemplate,
  type HostHtmlTemplateInput,
} from "../../host-html-template.ts";
import { materializeUiMessages } from "../../ui-message-history.ts";
import type { UiServerOptions } from "../../ui-server-options.ts";
import { hostConfiguration } from "../fixtures/host-document.ts";
import { closeHosts, openHost } from "../fixtures/host-runtime.ts";

afterEach(closeHosts);

const DEFAULT_CSP = [
  "default-src 'none'",
  "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
].join("; ");

function createMinimalInput(overrides: Partial<HostHtmlTemplateInput> = {}): HostHtmlTemplateInput {
  return {
    sessionToken: "test-token-123",
    uiResourceToken: "resource-token-456",
    serverName: "test-server",
    toolName: "test-tool",
    toolArgs: { arg1: "value1" },
    resource: {
      uri: "ui://test/widget",
      html: "<h1>Test Widget</h1>",
      mimeType: "text/html",
      meta: {},
    },
    allowAttribute: "",
    requireToolConsent: false,
    ...overrides,
  };
}

describe("host HTML template", () => {
  describe("document structure, configuration, and escaping", () => {
    it("renders sandboxed iframe attributes, header metadata, and hidden overlays", () => {
      const html = buildHostHtmlTemplate(
        createMinimalInput({ serverName: "demo-server", toolName: "widget-tool" }),
      );
      const dom = new JSDOM(html);
      try {
        const { document } = dom.window;
        expect(document.title).toBe("MCP UI - demo-server / widget-tool");
        expect(document.getElementById("server-name")).not.toBeNull();
        expect(document.getElementById("tool-name")).not.toBeNull();
        expect(document.getElementById("completion-overlay")?.classList.contains("visible")).toBe(
          false,
        );

        const iframe = document.getElementById("mcp-app");
        expect(iframe?.tagName).toBe("IFRAME");
        const sandbox = iframe?.getAttribute("sandbox") ?? "";
        expect(sandbox).toBe("allow-scripts allow-forms allow-modals allow-popups allow-downloads");
        expect(sandbox).not.toContain("allow-popups-to-escape-sandbox");
        expect(sandbox).not.toContain("allow-same-origin");
        expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");
      } finally {
        dom.window.close();
      }
    });

    it("injects configuration, permissions, and isolates the session token from /ui-app", async () => {
      const html = buildHostHtmlTemplate(
        createMinimalInput({
          sessionToken: "secret-session-token",
          uiResourceToken: "app-resource-token",
          toolArgs: { location: "NYC", units: "metric" },
          hostContext: { displayMode: "fullscreen", theme: "dark" },
          allowAttribute: "camera; microphone",
          requireToolConsent: true,
        }),
      );
      expect(hostConfiguration(html)).toEqual({
        sessionToken: "secret-session-token",
        uiResourceToken: "app-resource-token",
        toolArgs: { location: "NYC", units: "metric" },
        hostContext: { displayMode: "fullscreen", theme: "dark" },
        allowAttribute: "camera; microphone",
        requireToolConsent: true,
      });
      expect(
        hostConfiguration(buildHostHtmlTemplate(createMinimalInput({ requireToolConsent: false })))
          .requireToolConsent,
      ).toBe(false);

      const host = await openHost({ permissions: { camera: {}, microphone: {} } });
      expect(host.iframe.getAttribute("allow")).toBe("camera; microphone");
      const url = new URL(host.iframe.src);
      expect(url.pathname).toBe("/ui-app");
      expect([...url.searchParams.keys()]).toEqual(["resource"]);
      expect(url.searchParams.get("resource")).toBe(
        hostConfiguration(await (await fetch(host.handle.url)).text()).uiResourceToken,
      );
      expect(host.iframe.src).not.toContain(host.handle.sessionToken);
    });

    it("escapes HTML in titles and unsafe sequences in inline JSON", () => {
      const html = buildHostHtmlTemplate(
        createMinimalInput({
          serverName: "<script>evil</script>",
          toolName: '<img onerror="alert(1)">',
          toolArgs: {
            script: "<script>alert('xss')</script>",
            separators: "line\u2028separator\u2029here",
          },
        }),
      );

      expect(html).toContain("&lt;script&gt;evil&lt;/script&gt;");
      expect(html).toContain("&lt;img onerror=&quot;alert(1)&quot;&gt;");
      expect(html).not.toContain("<script>evil</script>");
      expect(html).not.toContain("<script>alert");
      expect(html).toContain("\\u003cscript\\u003e");
      expect(html).toContain("\\u2028");
      expect(html).toContain("\\u2029");
    });

    it.each([
      { label: "default", appBridgeModuleUrl: undefined },
      { label: "custom", appBridgeModuleUrl: "https://cdn.example.com/app-bridge.js" },
    ])(
      "builds a content-addressed import map for $label AppBridge URL",
      ({ appBridgeModuleUrl }) => {
        const sdkUrl = `/app-bridge.bundle.js?v=${createHash("sha256")
          .update(readFileSync(new URL("../../app-bridge.bundle.js", import.meta.url)))
          .digest("base64url")}`;
        const html = buildHostHtmlTemplate(
          createMinimalInput(appBridgeModuleUrl === undefined ? {} : { appBridgeModuleUrl }),
        );
        const importMap: unknown = JSON.parse(
          html.match(/<script type="importmap">([\s\S]*?)<\/script>/)?.[1] ?? "null",
        );

        // A custom bridge replaces only AppBridge and PostMessageTransport; shared schemas stay local.
        expect(importMap).toEqual({
          imports: {
            "@modelcontextprotocol/ext-apps/app-bridge": appBridgeModuleUrl ?? sdkUrl,
            "@modelcontextprotocol/ext-apps": sdkUrl,
            "@modelcontextprotocol/core": sdkUrl,
            zod: sdkUrl,
          },
        });
      },
    );
  });

  describe("CSP serialization", () => {
    it("maps resourceDomains, connectDomains, frameDomains, and baseUriDomains without duplicates", () => {
      const csp = buildCspMetaContent({
        resourceDomains: ["https://esm.sh", "https://esm.sh"],
        connectDomains: ["https://api.example.com"],
        frameDomains: ["https://frames.example.com", "https://frames.example.com"],
        baseUriDomains: ["https://base.example.com", "https://base.example.com"],
      });

      expect(csp).toBe(
        [
          "default-src 'none'",
          "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads",
          "script-src 'self' 'unsafe-inline' https://esm.sh",
          "style-src 'self' 'unsafe-inline' https://esm.sh",
          "font-src 'self' https://esm.sh",
          "img-src 'self' data: https://esm.sh",
          "media-src 'self' data: https://esm.sh",
          "connect-src https://api.example.com",
          "frame-src https://frames.example.com",
          "worker-src 'none'",
          "object-src 'none'",
          "base-uri https://base.example.com",
        ].join("; "),
      );
      expect(csp).not.toContain("'unsafe-eval'");
    });

    it.each([
      { label: "absent metadata", input: undefined },
      {
        label: "malformed domain containers",
        input: { resourceDomains: {}, connectDomains: "https://api.example.com" },
      },
    ])("returns the restrictive default CSP for $label", ({ input }) => {
      expect(buildCspMetaContent(input)).toBe(DEFAULT_CSP);
    });

    it("rejects directive injections, quotes, control characters, and non-ASCII sources", () => {
      const rejectedSources = [
        "https://evil.example.com; script-src *",
        "https://evil.example.com\nimg-src",
        "https://evil.example.com\rimg-src",
        "https://evil.example.com\timg-src",
        "https://evil.example.com\fimg-src",
        "https://nul-evil.example.com\0img-src",
        "https://del-evil.example.com\x7Fimg-src",
        "https://vertical-tab.example.com\vimg-src",
        "https://unit-separator.example.com\x1Fimg-src",
        "https://c1-low.example.com\x80img-src",
        "https://c1-high.example.com\x9Fimg-src",
        "https://two sources.example.com",
        'https://evil.example.com"img-src',
        "'unsafe-eval'",
        "https://emoji.example.com/😀",
        "https://accent.example.com/café",
      ];

      const csp = buildCspMetaContent({
        resourceDomains: [
          "https://safe.example.com",
          "https://safe.example.com",
          ...rejectedSources,
          42,
        ],
      });

      expect(csp.match(/https:\/\/safe\.example\.com/g)).toHaveLength(5);
      for (const source of rejectedSources) {
        expect(csp).not.toContain(source);
      }
      expect(csp).not.toContain("evil.example.com");
      expect(csp).not.toContain("'unsafe-eval'");
    });
  });

  describe("frame isolation, openLink defense-in-depth, and iframe errors", () => {
    it(
      "rejects nested-frame protocol and raw messages by binding to the sandboxed app frame",
      { timeout: 15_000 },
      async () => {
        const host = await openHost();
        const child = host.document.createElement("iframe");
        host.document.body.append(child);
        assert(child.contentWindow !== null);
        const ping = { jsonrpc: "2.0", id: "nested", method: "ping" };
        host.dispatchWindow(ping, child.contentWindow);
        host.dispatchWindow(
          { type: "prompt", prompt: "nested must not forward" },
          child.contentWindow,
        );
        host.dispatchWindow({ ...ping, id: "app" });
        host.dispatchWindow({ type: "prompt", prompt: "direct app message" });
        await vi.waitFor(() =>
          expect(host.appMessages).toContainEqual({ jsonrpc: "2.0", id: "app", result: {} }),
        );
        await host.settleRequests();
        expect(host.appMessages).not.toContainEqual(expect.objectContaining({ id: "nested" }));
        expect((await materializeUiMessages(host.handle.getSessionMessages())).prompts).toEqual([
          "direct app message",
        ]);
      },
    );

    it("forwards raw app messages with their original fields and key order", async () => {
      const onMessage = vi.fn<NonNullable<UiServerOptions["onMessage"]>>();
      const host = await openHost({ onMessage });
      const params = { node: "雪😀", ["__proto__"]: { own: "intent parameter" } };
      host.dispatchWindow({
        vendor: { opaque: ["raw extension"] },
        ["__proto__"]: { own: "top-level key" },
        method: "vendor/raw",
        type: "intent",
        payload: { intent: "inspect", params },
      });
      await vi.waitFor(() => expect(onMessage).toHaveBeenCalledOnce());
      const forwarded = {
        type: "intent",
        vendor: { opaque: ["raw extension"] },
        ["__proto__"]: { own: "top-level key" },
        method: "vendor/raw",
        intent: "inspect",
        params,
      };
      expect(onMessage).toHaveBeenCalledExactlyOnceWith(forwarded);
      // Serialized text also proves key order, which deep equality ignores.
      expect(JSON.stringify(onMessage.mock.calls[0]?.[0])).toBe(JSON.stringify(forwarded));
      const { intents } = await materializeUiMessages(host.handle.getSessionMessages());
      expect(JSON.stringify(intents)).toBe(JSON.stringify([{ intent: "inspect", params }]));
    });

    it("blocks unsafe openLink schemes client-side before window.open and allows http/https/mailto", async () => {
      const host = await openHost();
      const openSpy = vi.fn<typeof host.window.open>();
      host.window.open = openSpy;

      const blockedUrls = [
        "javascript:alert(1)",
        "file:///etc/passwd",
        "data:text/html,<script>alert(1)</script>",
        "vscode://file/etc/passwd",
      ];
      for (const [index, url] of blockedUrls.entries()) {
        const id = `blocked-${index}`;
        host.dispatchWindow({
          jsonrpc: "2.0",
          id,
          method: "ui/open-link",
          params: { url },
        });
        await vi.waitFor(() =>
          expect(host.appMessages).toContainEqual({
            jsonrpc: "2.0",
            id,
            result: { isError: true },
          }),
        );
      }
      await host.settleRequests();
      expect(openSpy).not.toHaveBeenCalled();
      expect(host.requests("/proxy/ui/open-link")).toHaveLength(0);

      const allowedUrls = ["https://example.com/docs", "mailto:test@example.com"];
      for (const [index, url] of allowedUrls.entries()) {
        const id = `allowed-${index}`;
        host.dispatchWindow({
          jsonrpc: "2.0",
          id,
          method: "ui/open-link",
          params: { url },
        });
        await vi.waitFor(() =>
          expect(host.appMessages).toContainEqual({
            jsonrpc: "2.0",
            id,
            result: {},
          }),
        );
      }
      await host.settleRequests();
      expect(openSpy).toHaveBeenCalledTimes(2);
      expect(openSpy).toHaveBeenNthCalledWith(
        1,
        "https://example.com/docs",
        "_blank",
        "noopener,noreferrer",
      );
      expect(openSpy).toHaveBeenNthCalledWith(
        2,
        "mailto:test@example.com",
        "_blank",
        "noopener,noreferrer",
      );
      const { intents } = await materializeUiMessages(host.handle.getSessionMessages());
      expect(intents).toEqual([
        { intent: "open_link", params: { url: "https://example.com/docs" } },
        { intent: "open_link", params: { url: "mailto:test@example.com" } },
      ]);
    });

    it("surfaces iframe load errors back to the UI server and error overlay", async () => {
      const onError = vi.fn<NonNullable<UiServerOptions["onError"]>>();
      const host = await openHost({ failIframeLoad: true, onError });
      await host.settleRequests("/proxy/ui/error");

      expect(host.element("error-overlay").classList.contains("visible")).toBe(true);
      expect(host.element("error-message").textContent).toContain("Failed to load MCP app iframe");
      expect(host.requests("/proxy/ui/error").map((request) => request.status)).toEqual([200]);
      expect(onError).toHaveBeenCalledWith(
        expect.stringContaining("Failed to load MCP app iframe"),
      );
      const { notifications } = await materializeUiMessages(host.handle.getSessionMessages());
      expect(notifications).toContainEqual(
        expect.stringContaining("UI host error: Failed to load MCP app iframe"),
      );
    });
  });
});
