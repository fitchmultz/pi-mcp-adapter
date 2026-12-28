import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { z } from "zod";
import {
  LATEST_PROTOCOL_VERSION,
  McpUiInitializeResultSchema,
} from "@modelcontextprotocol/ext-apps";
import { materializeUiMessages } from "../../ui-message-history.ts";
import { describe, it, expect, afterEach, vi } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import { ConsentManager } from "../../consent-manager.ts";
import type { McpServerManager } from "../../server-manager.ts";
import { hostConfiguration } from "../fixtures/host-document.ts";
import { closeHosts, openHost } from "../fixtures/host-runtime.ts";
import {
  createClient,
  createConnection,
  createMockManager,
} from "../fixtures/strict-ui-boundaries-manager.ts";
import { readToolResult } from "../../host-browser-contracts.ts";
import { createTestState } from "../test-state.ts";
import type { McpConfig } from "../../types.ts";
import type { UiServerOptions } from "../../ui-server-options.ts";

afterEach(closeHosts);
import { buildHostHtmlTemplate, type HostHtmlTemplateInput } from "../../host-html-template.ts";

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

type TestHost = Awaited<ReturnType<typeof openHost>>;

async function initializeApp(host: TestHost): Promise<void> {
  host.dispatchWindow({
    jsonrpc: "2.0",
    id: "initialize",
    method: "ui/initialize",
    params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      appInfo: { name: "native-test-peer", version: "1" },
      appCapabilities: {},
    },
  });
  await vi.waitFor(() =>
    expect(
      host.appMessages.some(
        (message) =>
          z
            .object({
              id: z.literal("initialize"),
              result: McpUiInitializeResultSchema,
            })
            .safeParse(message).success,
      ),
    ).toBe(true),
  );
  host.dispatchWindow({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
}

async function waitForStatus(host: TestHost, text: string): Promise<void> {
  await vi.waitFor(() => expect(host.element("status").textContent).toBe(text));
}

describe("buildHostHtmlTemplate", () => {
  describe("structure", () => {
    it("generates valid HTML document", () => {
      const html = buildHostHtmlTemplate(createMinimalInput());

      expect(html).toContain("<!doctype html>");
      expect(html).toContain('<html lang="en">');
      expect(html).toContain("</html>");
    });

    it("includes title with server and tool name", () => {
      const html = buildHostHtmlTemplate(
        createMinimalInput({ serverName: "my-server", toolName: "my-tool" }),
      );

      expect(html).toContain("<title>MCP UI - my-server / my-tool</title>");
    });

    it("includes header with server and tool info", () => {
      const html = buildHostHtmlTemplate(
        createMinimalInput({ serverName: "demo-server", toolName: "widget-tool" }),
      );

      expect(html).toContain('id="server-name"');
      expect(html).toContain('id="tool-name"');
      expect(html).toContain("Sandboxed");
    });

    it("includes iframe for app content", () => {
      const html = buildHostHtmlTemplate(createMinimalInput());

      expect(html).toContain('<iframe id="mcp-app"');
      expect(html).toContain(
        'sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads"',
      );
      expect(html).not.toContain("allow-popups-to-escape-sandbox");
      expect(html).not.toContain("allow-same-origin");
      expect(html).toContain('referrerpolicy="no-referrer"');
    });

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

    it("forwards raw app messages with their original fields", async () => {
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

    it("includes control buttons", () => {
      const html = buildHostHtmlTemplate(createMinimalInput());

      expect(html).toContain('id="done-btn"');
      expect(html).toContain('id="cancel-btn"');
    });

    it("includes mobile and in-app-browser host shell affordances", () => {
      const html = buildHostHtmlTemplate(createMinimalInput());

      expect(html).toContain("min-height: 100dvh");
      expect(html).toContain("env(safe-area-inset-top");
      expect(html).toContain("@media (max-width: 640px)");
      expect(html).toContain('id="completion-overlay"');
      // Close fallback and visibility recovery are exercised by the lifecycle owner.
      const dom = new JSDOM(html);
      expect(
        dom.window.document.getElementById("completion-overlay")?.classList.contains("visible"),
      ).toBe(false);
      dom.window.close();
    });
  });

  describe("data injection", () => {
    it("keeps the session token out of the sandboxed app URL", async () => {
      const html = buildHostHtmlTemplate(
        createMinimalInput({
          sessionToken: "secret-session-token",
          uiResourceToken: "app-resource-token",
        }),
      );
      expect(hostConfiguration(html)).toMatchObject({
        sessionToken: "secret-session-token",
        uiResourceToken: "app-resource-token",
      });
      const host = await openHost();
      const url = new URL(host.iframe.src);
      expect(url.pathname).toBe("/ui-app");
      expect([...url.searchParams.keys()]).toEqual(["resource"]);
      expect(url.searchParams.get("resource")).toBe(
        hostConfiguration(await (await fetch(host.handle.url)).text()).uiResourceToken,
      );
      expect(host.iframe.src).not.toContain(host.handle.sessionToken);
    });

    it("injects tool arguments", () => {
      const html = buildHostHtmlTemplate(
        createMinimalInput({ toolArgs: { location: "NYC", units: "metric" } }),
      );

      expect(html).toContain('"location"');
      expect(html).toContain('"NYC"');
      expect(html).toContain('"units"');
      expect(html).toContain('"metric"');
    });

    it("injects host context", () => {
      const html = buildHostHtmlTemplate(
        createMinimalInput({
          hostContext: {
            displayMode: "fullscreen",
            theme: "dark",
          },
        }),
      );

      expect(html).toContain('"displayMode"');
      expect(html).toContain('"fullscreen"');
      expect(html).toContain('"theme"');
      expect(html).toContain('"dark"');
    });

    it("escapes HTML in injected values", () => {
      const html = buildHostHtmlTemplate(
        createMinimalInput({
          toolArgs: { script: "<script>alert('xss')</script>" },
        }),
      );

      // Should be escaped
      expect(html).not.toContain("<script>alert");
      expect(html).toContain("\\u003cscript\\u003e");
    });
  });

  describe("consent handling", () => {
    it("includes a hidden native dialog in the host document", () => {
      const html = buildHostHtmlTemplate(createMinimalInput());
      const dom = new JSDOM(html);
      try {
        const dialog = dom.window.document.getElementById("consent-dialog");
        expect(dialog?.tagName).toBe("DIALOG");
        expect(dialog?.hasAttribute("open")).toBe(false);
        expect(dialog?.classList.contains("panel")).toBe(true);
        expect(dom.window.document.getElementById("consent-allow-btn")?.textContent).toBe("Allow");
        expect(dom.window.document.getElementById("consent-deny-btn")?.textContent).toBe("Deny");
      } finally {
        dom.window.close();
      }
    });

    it("injects requireToolConsent=false", () => {
      const html = buildHostHtmlTemplate(createMinimalInput({ requireToolConsent: false }));

      expect(hostConfiguration(html).requireToolConsent).toBe(false);
    });

    it("injects requireToolConsent=true", () => {
      const html = buildHostHtmlTemplate(createMinimalInput({ requireToolConsent: true }));

      expect(hostConfiguration(html).requireToolConsent).toBe(true);
    });

    it("shows server, tool and arguments and records explicit consent denials", async () => {
      const consentManager = new ConsentManager();
      const registerDecision = vi.spyOn(consentManager, "registerDecision");
      const host = await openHost({ consentManager });
      const args = {
        query: "hello",
        nested: { count: 1 },
        html: "<img src=x onerror=alert(1)>",
      };
      host.dispatchWindow({
        jsonrpc: "2.0",
        id: "denied",
        method: "tools/call",
        params: { name: "echo", arguments: args },
      });
      const dialog = host.element("consent-dialog");
      await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
      expect(host.element("consent-server").textContent).toBe("test-server");
      expect(host.element("consent-tool").textContent).toBe("echo");
      expect(host.element("consent-arguments").textContent).toBe(JSON.stringify(args, null, 2));
      expect(host.element("consent-description").textContent).toContain(
        "MCP server test-server requested tool echo",
      );
      expect(host.element("consent-description").textContent).toContain(
        "call server tools on this server for this session",
      );
      expect(dialog.querySelector("img, script")).toBeNull();
      expect(host.document.activeElement).toBe(host.element("consent-deny-btn"));

      host.element("consent-deny-btn").click();
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual(
          expect.objectContaining({
            id: "denied",
            result: {
              isError: true,
              content: [{ type: "text", text: "Tool call denied by user." }],
            },
          }),
        ),
      );
      expect(dialog.hasAttribute("open")).toBe(false);
      await host.settleRequests();
      expect(host.requests("/proxy/ui/consent").map((request) => request.status)).toEqual([200]);
      expect(registerDecision).toHaveBeenCalledExactlyOnceWith("test-server", false);
      expect(consentManager.requiresPrompt("test-server")).toBe(true);
      expect(host.requests("/proxy/tools/call").map((request) => request.status)).toEqual([403]);

      host.dispatchWindow({
        jsonrpc: "2.0",
        id: "denied-again",
        method: "tools/call",
        params: { name: "echo", arguments: {} },
      });
      await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
      host.element("consent-deny-btn").click();
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual(
          expect.objectContaining({
            id: "denied-again",
            result: {
              isError: true,
              content: [{ type: "text", text: "Tool call denied by user." }],
            },
          }),
        ),
      );
      await host.settleRequests();
      expect(host.requests("/proxy/tools/call").map((request) => request.status)).toEqual([
        403, 403,
      ]);
    });

    it("dismisses consent from the dialog cancel/close events without closing the UI session", async () => {
      const host = await openHost();
      host.dispatchWindow({
        jsonrpc: "2.0",
        id: "cancelled",
        method: "tools/call",
        params: { name: "echo", arguments: {} },
      });
      const dialog = host.element("consent-dialog");
      await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
      // The browser's Escape shortcut must not reach the host session shortcut while consent is open.
      host.window.dispatchEvent(
        new host.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(host.requests("/proxy/ui/complete")).toHaveLength(0);
      expect(host.eventSource.closed).toBe(false);
      dialog.dispatchEvent(new host.window.Event("cancel", { cancelable: true }));
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual(
          expect.objectContaining({
            id: "cancelled",
            result: {
              isError: true,
              content: [{ type: "text", text: "Tool call denied by user." }],
            },
          }),
        ),
      );
      expect(dialog.hasAttribute("open")).toBe(false);
      expect(host.requests("/proxy/ui/complete")).toHaveLength(0);
      await host.settleRequests();
      expect(host.requests("/proxy/ui/consent").map((request) => request.status)).toEqual([200]);
      expect(host.requests("/proxy/tools/call").map((request) => request.status)).toEqual([403]);

      host.dispatchWindow({
        jsonrpc: "2.0",
        id: "reopened",
        method: "tools/call",
        params: { name: "echo", arguments: {} },
      });
      await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
      // A queued close event from the previous dismissal must not settle the new prompt.
      dialog.dispatchEvent(new host.window.Event("close"));
      await host.settleRequests();
      expect(dialog.hasAttribute("open")).toBe(true);
      expect(host.appMessages).not.toContainEqual(expect.objectContaining({ id: "reopened" }));
      host.element("consent-deny-btn").click();
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual(
          expect.objectContaining({
            id: "reopened",
            result: {
              isError: true,
              content: [{ type: "text", text: "Tool call denied by user." }],
            },
          }),
        ),
      );

      host.dispatchWindow({
        jsonrpc: "2.0",
        id: "closed",
        method: "tools/call",
        params: { name: "echo", arguments: {} },
      });
      await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
      dialog.removeAttribute("open");
      dialog.dispatchEvent(new host.window.Event("close"));
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual(
          expect.objectContaining({
            id: "closed",
            result: {
              isError: true,
              content: [{ type: "text", text: "Tool call denied by user." }],
            },
          }),
        ),
      );
      await host.settleRequests();
      expect(host.requests("/proxy/tools/call").map((request) => request.status)).toEqual([
        403, 403, 403,
      ]);
    });

    it("grants consent for the session and calls the requested server tool", async () => {
      const manager = createMockManager();
      const consentManager = new ConsentManager();
      const registerDecision = vi.spyOn(consentManager, "registerDecision");
      const host = await openHost({ manager, consentManager });
      host.dispatchWindow({
        jsonrpc: "2.0",
        id: "allowed",
        method: "tools/call",
        params: { name: "some_tool", arguments: { query: "data" } },
      });
      const dialog = host.element("consent-dialog");
      await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
      expect(host.element("consent-tool").textContent).toBe("some_tool");
      expect(host.element("consent-arguments").textContent).toBe(
        JSON.stringify({ query: "data" }, null, 2),
      );
      host.element("consent-allow-btn").click();
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          id: "allowed",
          result: { content: [{ type: "text", text: "result" }] },
        }),
      );
      expect(dialog.hasAttribute("open")).toBe(false);
      await host.settleRequests();
      expect(registerDecision).toHaveBeenCalledExactlyOnceWith("test-server", true);
      expect(consentManager.requiresPrompt("test-server")).toBe(false);
      expect(host.requests("/proxy/ui/consent").map((request) => request.status)).toEqual([200]);
      expect(host.requests("/proxy/tools/call").map((request) => request.status)).toEqual([
        403, 200,
      ]);

      host.dispatchWindow({
        jsonrpc: "2.0",
        id: "allowed-again",
        method: "tools/call",
        params: { name: "some_tool", arguments: { query: "again" } },
      });
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          id: "allowed-again",
          result: { content: [{ type: "text", text: "result" }] },
        }),
      );
      await host.settleRequests();
      expect(dialog.hasAttribute("open")).toBe(false);
      expect(host.requests("/proxy/ui/consent")).toHaveLength(1);
      expect(host.requests("/proxy/tools/call").map((request) => request.status)).toEqual([
        403, 200, 200,
      ]);
    });

    it("does not show the dialog when server consent is not required", async () => {
      const manager = createMockManager();
      const consentManager = new ConsentManager();
      consentManager.registerDecision("test-server", true);
      const host = await openHost({ manager, consentManager });
      host.dispatchWindow({
        jsonrpc: "2.0",
        id: "preapproved",
        method: "tools/call",
        params: { name: "some_tool", arguments: {} },
      });
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          id: "preapproved",
          result: { content: [{ type: "text", text: "result" }] },
        }),
      );
      await host.settleRequests();
      expect(host.element("consent-dialog").hasAttribute("open")).toBe(false);
      expect(host.requests("/proxy/ui/consent")).toHaveLength(0);
      expect(host.requests("/proxy/tools/call")).toHaveLength(1);
    });

    it("refreshes live consent policy and shares one decision across a concurrent batch", async () => {
      const callTool = vi.fn<Client["callTool"]>().mockResolvedValue({
        content: [{ type: "text", text: "result" }],
      });
      const manager = createMockManager({
        getConnection: vi.fn<McpServerManager["getConnection"]>().mockReturnValue(
          createConnection({
            status: "connected",
            client: createClient({ callTool }),
            tools: [{ name: "some_tool", inputSchema: { type: "object" } }],
          }),
        ),
      });
      const config: McpConfig = {
        mcpServers: { "test-server": { command: "demo", uiToolConsent: "always" } },
      };
      const state = createTestState({ config, manager });
      const host = await openHost({ manager, state });
      const initialPage = await fetch(host.handle.url);
      expect(hostConfiguration(await initialPage.text()).requireToolConsent).toBe(false);

      const always = state.config.mcpServers["test-server"];
      assert(always);
      state.config = {
        ...state.config,
        mcpServers: {
          ...state.config.mcpServers,
          "test-server": { ...always, uiToolConsent: "once-per-server" },
        },
      };
      const originalFetch = host.window.fetch;
      let toolCallAttempts = 0;
      const delayedResponse = Promise.withResolvers<undefined>();
      host.window.fetch = (input, init) => {
        let path: string;
        if (typeof input === "string") {
          path = input;
        } else if (input instanceof URL) {
          path = input.href;
        } else {
          path = input.url;
        }
        const response = originalFetch(input, init);
        if (path === "/proxy/tools/call" && ++toolCallAttempts === 2) {
          return response.then(async (delayed) => {
            await delayedResponse.promise;
            return delayed;
          });
        }
        return response;
      };
      const dialog = host.element("consent-dialog");
      const waitForResult = (id: string) =>
        vi.waitFor(() =>
          expect(host.appMessages).toContainEqual({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "result" }] },
          }),
        );

      for (const [id, query] of [
        ["first", "one"],
        ["second", "two"],
      ] as const) {
        host.dispatchWindow({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "some_tool", arguments: { query } },
        });
      }
      await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
      host.element("consent-allow-btn").click();
      await waitForResult("first");
      delayedResponse.resolve(undefined);
      await waitForResult("second");
      await host.settleRequests();
      expect(dialog.hasAttribute("open")).toBe(false);
      expect(host.requests("/proxy/ui/consent").map((r) => r.status)).toEqual([200]);
      expect(host.requests("/proxy/tools/call").map((r) => r.status)).toEqual([403, 403, 200, 200]);
      expect(callTool).toHaveBeenCalledTimes(2);
    });

    it("follows live server policy changes and re-prompts after a prior denial", async () => {
      const callTool = vi.fn<Client["callTool"]>().mockResolvedValue({
        content: [{ type: "text", text: "result" }],
      });
      const manager = createMockManager({
        getConnection: vi.fn<McpServerManager["getConnection"]>().mockReturnValue(
          createConnection({
            status: "connected",
            client: createClient({ callTool }),
            tools: [{ name: "some_tool", inputSchema: { type: "object" } }],
          }),
        ),
      });
      const config: McpConfig = {
        mcpServers: { "test-server": { command: "demo", uiToolConsent: "once-per-server" } },
      };
      const state = createTestState({ config, manager });
      const host = await openHost({ manager, state });
      const initialPage = await fetch(host.handle.url);
      expect(hostConfiguration(await initialPage.text()).requireToolConsent).toBe(true);
      const dialog = host.element("consent-dialog");
      const setPolicy = (policy: "once-per-server" | "always" | "never") => {
        const current = state.config.mcpServers["test-server"];
        assert(current);
        state.config = {
          ...state.config,
          mcpServers: {
            ...state.config.mcpServers,
            "test-server": { ...current, uiToolConsent: policy },
          },
        };
      };
      const deniedResult = {
        isError: true,
        content: [{ type: "text", text: "Tool call denied by user." }],
      };

      host.dispatchWindow({
        jsonrpc: "2.0",
        id: "denied",
        method: "tools/call",
        params: { name: "some_tool", arguments: {} },
      });
      await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
      host.element("consent-deny-btn").click();
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual(
          expect.objectContaining({ id: "denied", result: deniedResult }),
        ),
      );
      await host.settleRequests();
      expect(callTool).not.toHaveBeenCalled();

      setPolicy("always");
      host.dispatchWindow({
        jsonrpc: "2.0",
        id: "always",
        method: "tools/call",
        params: { name: "some_tool", arguments: { query: "always" } },
      });
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          id: "always",
          result: { content: [{ type: "text", text: "result" }] },
        }),
      );
      expect(dialog.hasAttribute("open")).toBe(false);
      expect(callTool).toHaveBeenCalledTimes(1);

      setPolicy("never");
      host.dispatchWindow({
        jsonrpc: "2.0",
        id: "never",
        method: "tools/call",
        params: { name: "some_tool", arguments: { query: "never" } },
      });
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual(
          expect.objectContaining({ id: "never", result: deniedResult }),
        ),
      );
      expect(dialog.hasAttribute("open")).toBe(false);
      await host.settleRequests();
      expect(callTool).toHaveBeenCalledTimes(1);

      setPolicy("once-per-server");
      host.dispatchWindow({
        jsonrpc: "2.0",
        id: "reprompt",
        method: "tools/call",
        params: { name: "some_tool", arguments: { query: "again" } },
      });
      await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
      host.element("consent-allow-btn").click();
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          id: "reprompt",
          result: { content: [{ type: "text", text: "result" }] },
        }),
      );
      await host.settleRequests();
      expect(dialog.hasAttribute("open")).toBe(false);
      expect(host.requests("/proxy/ui/consent").map((request) => request.status)).toEqual([
        200, 200,
      ]);
      expect(host.requests("/proxy/tools/call").map((request) => request.status)).toEqual([
        403, 200, 403, 403, 200,
      ]);
      expect(callTool).toHaveBeenCalledTimes(2);
    });

    it("closes an open consent dialog when the UI session finishes", async () => {
      const host = await openHost();
      host.dispatchWindow({
        jsonrpc: "2.0",
        id: "pending",
        method: "tools/call",
        params: { name: "echo", arguments: {} },
      });
      const dialog = host.element("consent-dialog");
      await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
      host.handle.close("done");
      await host.eventSource.completed.promise;
      await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(false));
      expect(host.element("completion-overlay").classList.contains("visible")).toBe(false);
      host.clock.advance(1_000);
      expect(host.element("completion-overlay").classList.contains("visible")).toBe(true);
      expect(dialog.hasAttribute("open")).toBe(false);
      await host.settleRequests();
    });
  });

  describe("iframe permissions", () => {
    it("sets allow attribute when provided", async () => {
      const html = buildHostHtmlTemplate(
        createMinimalInput({ allowAttribute: "camera; microphone" }),
      );

      expect(hostConfiguration(html).allowAttribute).toBe("camera; microphone");
      const host = await openHost({ permissions: { camera: {}, microphone: {} } });
      expect(host.iframe.getAttribute("allow")).toBe("camera; microphone");
    });
  });

  describe("CSP handling", () => {
    it("maps standard resourceDomains to static resource directives", async () => {
      const { buildCspMetaContent } = await import("../../host-html-template.ts");

      const csp = buildCspMetaContent({
        resourceDomains: ["https://esm.sh"],
        connectDomains: ["https://api.example.com"],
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
          "frame-src 'none'",
          "worker-src 'none'",
          "object-src 'none'",
          "base-uri 'self'",
        ].join("; "),
      );
      expect(csp).not.toContain("'unsafe-eval'");
    });

    it("rejects CSP source expressions that can inject directives", async () => {
      const { buildCspMetaContent } = await import("../../host-html-template.ts");

      const csp = buildCspMetaContent({
        resourceDomains: [
          "https://safe.example.com",
          "https://safe.example.com",
          "https://evil.example.com; script-src *",
          "https://evil.example.com\nimg-src",
          "https://evil.example.com\rimg-src",
          "https://evil.example.com\timg-src",
          "https://evil.example.com\fimg-src",
          "https://nul-evil.example.com\0img-src",
          "https://del-evil.example.com\x7Fimg-src",
          "https://two sources.example.com",
          'https://evil.example.com"img-src',
          "'unsafe-eval'",
          42,
        ],
      });

      expect(csp).toContain("https://safe.example.com");
      expect(csp.match(/https:\/\/safe\.example\.com/g)).toHaveLength(5);
      expect(csp).not.toContain("evil.example.com");
      expect(csp).not.toContain("nul-evil.example.com");
      expect(csp).not.toContain("del-evil.example.com");
      expect(csp).not.toContain("https://two sources.example.com");
      expect(csp).not.toContain("'unsafe-eval'");
    });

    it("rejects all control characters and non-ASCII CSP sources before serialization", async () => {
      const { buildCspMetaContent } = await import("../../host-html-template.ts");
      const rejectedSources = [
        "https://vertical-tab.example.com\vimg-src",
        "https://unit-separator.example.com\x1Fimg-src",
        "https://c1-low.example.com\x80img-src",
        "https://c1-high.example.com\x9Fimg-src",
        "https://emoji.example.com/😀",
        "https://accent.example.com/café",
      ];

      const csp = buildCspMetaContent({
        resourceDomains: ["https://safe.example.com", ...rejectedSources],
      });

      expect(csp.match(/https:\/\/safe\.example\.com/g)).toHaveLength(5);
      for (const source of rejectedSources) {
        expect(csp).not.toContain(source);
      }
    });

    it("fails closed for malformed CSP domain containers", async () => {
      const { buildCspMetaContent } = await import("../../host-html-template.ts");

      const csp = buildCspMetaContent({
        resourceDomains: {},
        connectDomains: "https://api.example.com",
      });

      expect(csp).toBe(
        [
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
        ].join("; "),
      );
    });

    it("deduplicates frame and base URI domains", async () => {
      const { buildCspMetaContent } = await import("../../host-html-template.ts");

      const csp = buildCspMetaContent({
        frameDomains: ["https://frames.example.com", "https://frames.example.com"],
        baseUriDomains: ["https://base.example.com", "https://base.example.com"],
      });

      expect(csp).toContain("frame-src https://frames.example.com");
      expect(csp).toContain("base-uri https://base.example.com");
      expect(csp.match(/https:\/\/frames\.example\.com/g)).toHaveLength(1);
      expect(csp.match(/https:\/\/base\.example\.com/g)).toHaveLength(1);
    });

    it("returns a restrictive default when the app declares no CSP metadata", async () => {
      const { buildCspMetaContent } = await import("../../host-html-template.ts");

      expect(buildCspMetaContent()).toBe(
        [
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
        ].join("; "),
      );
    });
  });

  describe("module loading", () => {
    const importMap = (html: string): unknown =>
      JSON.parse(html.match(/<script type="importmap">([\s\S]*?)<\/script>/)?.[1] ?? "null");
    // The year-long cached asset is content-addressed, so an upgraded host never
    // links against an earlier cached copy that lacks its imports.
    const sdkUrl = `/app-bridge.bundle.js?v=${createHash("sha256")
      .update(readFileSync(new URL("../../app-bridge.bundle.js", import.meta.url)))
      .digest("base64url")}`;

    it("uses default AppBridge module URL", () => {
      const html = buildHostHtmlTemplate(createMinimalInput());

      expect(html).toContain("/app-bridge.bundle.js");
      // The host shares the cached native SDK asset for its bridge, schemas and Zod.
      expect(importMap(html)).toEqual({
        imports: {
          "@modelcontextprotocol/ext-apps/app-bridge": sdkUrl,
          "@modelcontextprotocol/ext-apps": sdkUrl,
          "@modelcontextprotocol/core": sdkUrl,
          zod: sdkUrl,
        },
      });
    });

    it("uses custom AppBridge module URL when provided", () => {
      const html = buildHostHtmlTemplate(
        createMinimalInput({
          appBridgeModuleUrl: "https://cdn.example.com/app-bridge.js",
        }),
      );

      expect(html).toContain("https://cdn.example.com/app-bridge.js");
      // A custom bridge supplies only AppBridge and PostMessageTransport; shared schemas stay local.
      expect(importMap(html)).toEqual({
        imports: {
          "@modelcontextprotocol/ext-apps/app-bridge": "https://cdn.example.com/app-bridge.js",
          "@modelcontextprotocol/ext-apps": sdkUrl,
          "@modelcontextprotocol/core": sdkUrl,
          zod: sdkUrl,
        },
      });
    });
  });

  describe("stream mode", () => {
    it("honors the native tool-result content default without dropping opaque fields", () => {
      expect(
        readToolResult({
          structuredContent: ["opaque", { nested: true }],
          vendor: { extension: "retained" },
        }),
      ).toEqual({
        content: [],
        structuredContent: ["opaque", { nested: true }],
        vendor: { extension: "retained" },
      });
      expect(
        readToolResult({
          content: [{ type: "text", text: "known", vendor: { opaque: "nested" } }],
        }),
      ).toEqual({
        content: [{ type: "text", text: "known", vendor: { opaque: "nested" } }],
      });
      expect(() => readToolResult({ content: "not native content" })).toThrow(
        "Invalid tool result",
      );
    });

    it.each(["eager", "stream-first"] as const)(
      "reopens %s mode with current input once before the latest result",
      async (mode) => {
        const result = {
          content: [],
          structuredContent: {
            "pi-mcp-adapter/stream": {
              streamId: "second",
              sequence: 1,
              frameType: "final",
              phase: "settled",
              status: "ok",
            },
          },
        };
        const host = await openHost({
          toolArgs: { call: 1 },
          hostContext: {
            "pi-mcp-adapter/stream": {
              mode,
              streamId: "first",
              intermediateResultPatches: true,
              partialInput: false,
            },
          },
          beforeHostLoad: (handle) => {
            handle.sendToolInput({ call: 2 });
            handle.sendToolResult(result);
          },
        });
        await initializeApp(host);
        await vi.waitFor(() =>
          expect(host.appMessages).toContainEqual({
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: result,
          }),
        );
        const notifications = () =>
          host.appMessages.filter(
            (message) => z.object({ method: z.string() }).safeParse(message).success,
          );
        expect(notifications()).toEqual([
          {
            jsonrpc: "2.0",
            method: "ui/notifications/tool-input",
            params: { arguments: { call: 2 } },
          },
          { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: result },
        ]);
        // Identical arguments in a new call are a new input, not a replay.
        host.handle.sendToolInput({ call: 2 });
        await vi.waitFor(() => expect(notifications()).toHaveLength(3));
        expect(notifications().at(-1)).toEqual({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params: { arguments: { call: 2 } },
        });
      },
    );

    it.each(["eager", "stream-first", "plain"] as const)(
      "does not replay the prior call result while a reused %s call is pending",
      async (mode) => {
        const previous = {
          content: [{ type: "text" as const, text: "previous result" }],
          ...(mode === "plain"
            ? {}
            : {
                structuredContent: {
                  "pi-mcp-adapter/stream": {
                    streamId: "first",
                    sequence: 1,
                    frameType: "final",
                    phase: "settled",
                    status: "ok",
                  },
                },
              }),
        };
        const patch = { content: [{ type: "text" as const, text: "current progress" }] };
        const host = await openHost({
          toolArgs: { call: 1 },
          hostContext:
            mode === "plain"
              ? {}
              : {
                  "pi-mcp-adapter/stream": {
                    mode,
                    streamId: "first",
                    intermediateResultPatches: true,
                    partialInput: false,
                  },
                },
          beforeHostLoad: (handle) => {
            handle.sendToolResult(previous);
            handle.sendToolInput({ call: 2 });
            handle.sendResultPatch(patch);
          },
        });
        await initializeApp(host);
        await vi.waitFor(() =>
          expect(host.appMessages).toContainEqual({
            jsonrpc: "2.0",
            method: "notifications/pi-mcp-adapter/ui-result-patch",
            params: patch,
          }),
        );
        expect(
          host.appMessages.filter(
            (message) => z.object({ method: z.string() }).safeParse(message).success,
          ),
        ).toEqual([
          {
            jsonrpc: "2.0",
            method: "ui/notifications/tool-input",
            params: { arguments: { call: 2 } },
          },
          { jsonrpc: "2.0", method: "notifications/pi-mcp-adapter/ui-result-patch", params: patch },
        ]);
      },
    );

    it("does not replay older inputs after the current snapshot in a plain reused session", async () => {
      const previous = { content: [{ type: "text" as const, text: "previous result" }] };
      const current = { content: [{ type: "text" as const, text: "current result" }] };
      const host = await openHost({
        toolArgs: { call: 1 },
        beforeHostLoad: (handle) => {
          handle.sendToolInput({ call: 2 });
          handle.sendToolResult(previous);
          handle.sendToolInput({ call: 3 });
          handle.sendToolResult(current);
        },
      });
      await initializeApp(host);
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: current,
        }),
      );
      const inputs = () =>
        host.appMessages.filter(
          (message) =>
            z.object({ method: z.literal("ui/notifications/tool-input") }).safeParse(message)
              .success,
        );
      expect(inputs()).toEqual([
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params: { arguments: { call: 3 } },
        },
      ]);
      expect(host.appMessages).not.toContainEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: previous,
      });
      host.handle.sendToolInput({ call: 3 });
      await vi.waitFor(() => expect(inputs()).toHaveLength(2));
      expect(inputs().at(-1)).toEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: { arguments: { call: 3 } },
      });
    });

    it("registers the stream patch notification method", async () => {
      const host = await openHost();
      await initializeApp(host);
      // A valid JSON result may use an own "__proto__" key; the app receives the original.
      const patch = {
        ["__proto__"]: { own: "result key" },
        content: [],
        structuredContent: { extension: { values: [1, "unknown"] } },
      };
      host.handle.sendResultPatch(patch);
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          method: "notifications/pi-mcp-adapter/ui-result-patch",
          params: patch,
        }),
      );
      const delivered = host.appMessages
        .map(
          (message) =>
            z
              .object({
                method: z.literal("notifications/pi-mcp-adapter/ui-result-patch"),
                params: z.unknown(),
              })
              .safeParse(message).data?.params,
        )
        .filter((params) => params !== undefined);
      expect(JSON.stringify(delivered)).toBe(JSON.stringify([patch]));
    });

    it("clears Streaming status when a tool call is cancelled", async () => {
      const host = await openHost({ toolArgs: { call: 1 } });
      await initializeApp(host);
      await waitForStatus(host, "Connected");

      host.handle.sendToolInput({ call: 2 });
      await waitForStatus(host, "Streaming…");

      host.handle.sendToolCancelled("Tool call cancelled by user");
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-cancelled",
          params: { reason: "Tool call cancelled by user" },
        }),
      );
      await waitForStatus(host, "Connected");
    });

    it("streams reused stream-first patches without redundant status writes", async () => {
      const host = await openHost({
        toolArgs: { call: 1 },
        hostContext: {
          "pi-mcp-adapter/stream": {
            mode: "stream-first",
            streamId: "first",
            intermediateResultPatches: true,
            partialInput: false,
          },
        },
      });
      await initializeApp(host);
      await waitForStatus(host, "Streaming…");

      host.handle.sendToolResult({ content: [{ type: "text", text: "first" }] });
      await waitForStatus(host, "Connected");

      const status = host.element("status");
      const statusWrites: string[] = [];
      const observer = new host.window.MutationObserver((records) => {
        statusWrites.push(...records.map(() => status.textContent));
      });
      observer.observe(status, { childList: true, characterData: true, subtree: true });

      const firstPatch = { content: [{ type: "text" as const, text: "progress 1" }] };
      const secondPatch = { content: [{ type: "text" as const, text: "progress 2" }] };
      const finalResult = { content: [{ type: "text" as const, text: "final" }] };
      host.handle.sendResultPatch(firstPatch);
      host.handle.sendResultPatch(secondPatch);
      host.handle.sendToolResult(finalResult);
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          method: "notifications/pi-mcp-adapter/ui-result-patch",
          params: secondPatch,
        }),
      );
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: finalResult,
        }),
      );
      await waitForStatus(host, "Connected");
      await vi.waitFor(() => expect(statusWrites).toEqual(["Streaming…", "Connected"]));
      observer.disconnect();
    });

    it.each(["stream-first", "eager"] as const)(
      "buffers early frames until initialization and sends initial tool input only in eager mode (%s)",
      async (mode) => {
        const toolArgs = { marker: "initial tool input" };
        const host = await openHost({
          toolArgs,
          hostContext: {
            "pi-mcp-adapter/stream": {
              mode,
              streamId: "stream-1",
              intermediateResultPatches: true,
              partialInput: false,
            },
          },
        });
        const patch = { content: [], structuredContent: { progress: "early" } };
        const result: Parameters<typeof host.handle.sendToolResult>[0] = {
          content: [{ type: "text", text: "complete" }],
        };
        host.handle.sendResultPatch(patch);
        host.handle.sendToolResult(result);
        await vi.waitFor(() =>
          expect(host.eventSource.receivedEvents).toEqual(["result-patch", "tool-result"]),
        );
        expect(host.appMessages).toEqual([]);
        await initializeApp(host);
        await vi.waitFor(() =>
          expect(host.appMessages).toContainEqual({
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: result,
          }),
        );
        const methods = host.appMessages.flatMap((message) => {
          const parsed = z.object({ method: z.string() }).safeParse(message);
          return parsed.success ? [parsed.data.method] : [];
        });
        expect(methods).toEqual([
          ...(mode === "eager" ? ["ui/notifications/tool-input"] : []),
          "notifications/pi-mcp-adapter/ui-result-patch",
          "ui/notifications/tool-result",
        ]);
        await vi.waitFor(() => expect(host.element("status").textContent).toBe("Connected"));
        const initial = {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params: { arguments: toolArgs },
        };
        const inputs = host.appMessages.filter(
          (message) =>
            typeof message === "object" &&
            message !== null &&
            "method" in message &&
            message.method === "ui/notifications/tool-input",
        );
        expect(inputs).toEqual(mode === "eager" ? [initial] : []);
        host.handle.sendToolInput({ marker: "subsequent input" });
        await vi.waitFor(() =>
          expect(host.appMessages).toContainEqual({
            jsonrpc: "2.0",
            method: "ui/notifications/tool-input",
            params: { arguments: { marker: "subsequent input" } },
          }),
        );
        host.handle.sendToolResult({ content: [{ type: "text", text: "last before close" }] });
        host.handle.close("done");
        await host.teardownStarted;
        const ending = host.appMessages.slice(-2);
        expect(ending).toEqual([
          {
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: { content: [{ type: "text", text: "last before close" }] },
          },
          expect.objectContaining({ method: "ui/resource-teardown" }),
        ]);
        host.respondToTeardowns();
      },
    );

    it("clears obsolete stream context on a connected app when a reused call is ordinary", async () => {
      const host = await openHost({
        hostContext: {
          "pi-mcp-adapter/stream": {
            mode: "stream-first",
            streamId: "stream-1",
            intermediateResultPatches: true,
            partialInput: false,
          },
        },
      });
      await initializeApp(host);
      host.handle.beginReplayBoundary?.({
        toolArgs: { call: 2 },
        streamHostContext: undefined,
      });
      await vi.waitFor(() =>
        expect(host.appMessages).toContainEqual({
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params: { "pi-mcp-adapter/stream": null },
        }),
      );
      const page = hostConfiguration(await (await fetch(host.handle.url)).text());
      expect(page.hostContext).not.toHaveProperty("pi-mcp-adapter/stream");
    });
  });

  describe("XSS prevention", () => {
    it("escapes server name in title", () => {
      const html = buildHostHtmlTemplate(
        createMinimalInput({ serverName: "<script>evil</script>" }),
      );

      expect(html).toContain("&lt;script&gt;evil&lt;/script&gt;");
      expect(html).not.toContain("<script>evil</script>");
    });

    it("escapes tool name in title", () => {
      const html = buildHostHtmlTemplate(
        createMinimalInput({ toolName: '<img onerror="alert(1)">' }),
      );

      expect(html).toContain("&lt;img onerror=");
    });

    it("escapes unicode line/paragraph separators", () => {
      const html = buildHostHtmlTemplate(
        createMinimalInput({
          toolArgs: { text: "line\u2028separator\u2029here" },
        }),
      );

      // Should be escaped to prevent JS parsing issues
      expect(html).toContain("\\u2028");
      expect(html).toContain("\\u2029");
    });
  });

  describe("openLink scheme defense-in-depth and host error reporting", () => {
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
