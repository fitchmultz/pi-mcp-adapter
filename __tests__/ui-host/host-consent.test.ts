import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsentManager } from "../../consent-manager.ts";
import type { McpServerManager } from "../../server-manager.ts";
import type { McpConfig } from "../../types.ts";
import { hostConfiguration } from "../fixtures/host-document.ts";
import { closeHosts, openHost } from "../fixtures/host-runtime.ts";
import {
  createClient,
  createConnection,
  createMockManager,
} from "../fixtures/strict-ui-boundaries-manager.ts";
import { createTestState } from "../test-state.ts";

afterEach(closeHosts);

type TestHost = Awaited<ReturnType<typeof openHost>>;

const DENIED_RESULT = {
  isError: true,
  content: [{ type: "text", text: "Tool call denied by user." }],
};

const TOOL_RESULT: Awaited<ReturnType<Client["callTool"]>> = {
  content: [{ type: "text", text: "result" }],
};

function requestToolCall(
  host: TestHost,
  id: string,
  name: string,
  args: Record<string, unknown> = {},
): void {
  host.dispatchWindow({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

function createPolicyHostHarness(initialPolicy: "once-per-server" | "always" | "never") {
  const callTool = vi.fn<Client["callTool"]>().mockResolvedValue(TOOL_RESULT);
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
    mcpServers: { "test-server": { command: "demo", uiToolConsent: initialPolicy } },
  };
  const state = createTestState({ config, manager });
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
  return { callTool, manager, state, setPolicy };
}

describe("host consent dialog and live policy enforcement", () => {
  it("renders a closed native dialog, escapes untrusted arguments, focuses Deny, and records denials", async () => {
    const consentManager = new ConsentManager();
    const registerDecision = vi.spyOn(consentManager, "registerDecision");
    const host = await openHost({ consentManager });
    const dialog = host.element("consent-dialog");
    expect(dialog.tagName).toBe("DIALOG");
    expect(dialog.hasAttribute("open")).toBe(false);
    expect(dialog.classList.contains("panel")).toBe(true);
    expect(host.element("consent-allow-btn").textContent).toBe("Allow");
    expect(host.element("consent-deny-btn").textContent).toBe("Deny");

    const args = {
      query: "hello",
      nested: { count: 1 },
      html: "<img src=x onerror=alert(1)>",
    };
    requestToolCall(host, "denied", "echo", args);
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
        expect.objectContaining({ id: "denied", result: DENIED_RESULT }),
      ),
    );
    expect(dialog.hasAttribute("open")).toBe(false);
    await host.settleRequests();
    expect(host.requests("/proxy/ui/consent").map((request) => request.status)).toEqual([200]);
    expect(registerDecision).toHaveBeenCalledExactlyOnceWith("test-server", false);
    expect(consentManager.requiresPrompt("test-server")).toBe(true);
    expect(host.requests("/proxy/tools/call").map((request) => request.status)).toEqual([403]);

    requestToolCall(host, "denied-again", "echo");
    await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
    host.element("consent-deny-btn").click();
    await vi.waitFor(() =>
      expect(host.appMessages).toContainEqual(
        expect.objectContaining({ id: "denied-again", result: DENIED_RESULT }),
      ),
    );
    await host.settleRequests();
    expect(host.requests("/proxy/tools/call").map((request) => request.status)).toEqual([403, 403]);
  });

  it("dismisses consent from cancel/close events without closing the session or settling a reopened prompt", async () => {
    const host = await openHost();
    const dialog = host.element("consent-dialog");

    requestToolCall(host, "cancelled", "echo");
    await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
    // Escape while consent is open must not trigger the host session close shortcut.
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
        expect.objectContaining({ id: "cancelled", result: DENIED_RESULT }),
      ),
    );
    expect(dialog.hasAttribute("open")).toBe(false);
    expect(host.requests("/proxy/ui/complete")).toHaveLength(0);
    await host.settleRequests();
    expect(host.requests("/proxy/ui/consent").map((request) => request.status)).toEqual([200]);

    requestToolCall(host, "reopened", "echo");
    await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
    // A queued close event from the previous dismissal must not settle the new prompt.
    dialog.dispatchEvent(new host.window.Event("close"));
    await host.settleRequests();
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(host.appMessages).not.toContainEqual(expect.objectContaining({ id: "reopened" }));
    host.element("consent-deny-btn").click();
    await vi.waitFor(() =>
      expect(host.appMessages).toContainEqual(
        expect.objectContaining({ id: "reopened", result: DENIED_RESULT }),
      ),
    );

    requestToolCall(host, "closed", "echo");
    await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
    dialog.removeAttribute("open");
    dialog.dispatchEvent(new host.window.Event("close"));
    await vi.waitFor(() =>
      expect(host.appMessages).toContainEqual(
        expect.objectContaining({ id: "closed", result: DENIED_RESULT }),
      ),
    );
    await host.settleRequests();
    expect(host.requests("/proxy/tools/call").map((request) => request.status)).toEqual([
      403, 403, 403,
    ]);
  });

  it("grants session consent once, retries the blocked tool call, and skips prompting when pre-approved", async () => {
    const manager = createMockManager();
    const consentManager = new ConsentManager();
    const registerDecision = vi.spyOn(consentManager, "registerDecision");
    const host = await openHost({ manager, consentManager });
    const dialog = host.element("consent-dialog");

    requestToolCall(host, "allowed", "some_tool", { query: "data" });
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
        result: TOOL_RESULT,
      }),
    );
    expect(dialog.hasAttribute("open")).toBe(false);
    await host.settleRequests();
    expect(registerDecision).toHaveBeenCalledExactlyOnceWith("test-server", true);
    expect(consentManager.requiresPrompt("test-server")).toBe(false);
    expect(host.requests("/proxy/ui/consent").map((request) => request.status)).toEqual([200]);

    requestToolCall(host, "allowed-again", "some_tool", { query: "again" });
    await vi.waitFor(() =>
      expect(host.appMessages).toContainEqual({
        jsonrpc: "2.0",
        id: "allowed-again",
        result: TOOL_RESULT,
      }),
    );
    await host.settleRequests();
    expect(dialog.hasAttribute("open")).toBe(false);
    expect(host.requests("/proxy/ui/consent")).toHaveLength(1);
    expect(host.requests("/proxy/tools/call").map((request) => request.status)).toEqual([
      403, 200, 200,
    ]);

    const preapproved = await openHost({ manager, consentManager });
    requestToolCall(preapproved, "preapproved", "some_tool");
    await vi.waitFor(() =>
      expect(preapproved.appMessages).toContainEqual({
        jsonrpc: "2.0",
        id: "preapproved",
        result: TOOL_RESULT,
      }),
    );
    await preapproved.settleRequests();
    expect(preapproved.element("consent-dialog").hasAttribute("open")).toBe(false);
    expect(preapproved.requests("/proxy/ui/consent")).toHaveLength(0);
    expect(preapproved.requests("/proxy/tools/call")).toHaveLength(1);
  });

  it("refreshes live consent policy and shares one decision across a concurrent batch", async () => {
    const { callTool, manager, state, setPolicy } = createPolicyHostHarness("always");
    const host = await openHost({ manager, state });
    expect(hostConfiguration(await (await fetch(host.handle.url)).text()).requireToolConsent).toBe(
      false,
    );

    setPolicy("once-per-server");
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
    requestToolCall(host, "first", "some_tool", { query: "one" });
    requestToolCall(host, "second", "some_tool", { query: "two" });
    await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
    host.element("consent-allow-btn").click();
    await vi.waitFor(() =>
      expect(host.appMessages).toContainEqual({
        jsonrpc: "2.0",
        id: "first",
        result: TOOL_RESULT,
      }),
    );
    delayedResponse.resolve(undefined);
    await vi.waitFor(() =>
      expect(host.appMessages).toContainEqual({
        jsonrpc: "2.0",
        id: "second",
        result: TOOL_RESULT,
      }),
    );
    await host.settleRequests();
    expect(dialog.hasAttribute("open")).toBe(false);
    expect(host.requests("/proxy/ui/consent").map((r) => r.status)).toEqual([200]);
    expect(host.requests("/proxy/tools/call").map((r) => r.status)).toEqual([403, 403, 200, 200]);
    expect(callTool).toHaveBeenCalledTimes(2);
  });

  it("follows live server policy changes and re-prompts after a prior denial", async () => {
    const { callTool, manager, state, setPolicy } = createPolicyHostHarness("once-per-server");
    const host = await openHost({ manager, state });
    expect(hostConfiguration(await (await fetch(host.handle.url)).text()).requireToolConsent).toBe(
      true,
    );
    const dialog = host.element("consent-dialog");

    requestToolCall(host, "denied", "some_tool");
    await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
    host.element("consent-deny-btn").click();
    await vi.waitFor(() =>
      expect(host.appMessages).toContainEqual(
        expect.objectContaining({ id: "denied", result: DENIED_RESULT }),
      ),
    );
    await host.settleRequests();
    expect(callTool).not.toHaveBeenCalled();

    setPolicy("always");
    requestToolCall(host, "always", "some_tool", { query: "always" });
    await vi.waitFor(() =>
      expect(host.appMessages).toContainEqual({
        jsonrpc: "2.0",
        id: "always",
        result: TOOL_RESULT,
      }),
    );
    expect(dialog.hasAttribute("open")).toBe(false);
    expect(callTool).toHaveBeenCalledTimes(1);

    setPolicy("never");
    requestToolCall(host, "never", "some_tool", { query: "never" });
    await vi.waitFor(() =>
      expect(host.appMessages).toContainEqual(
        expect.objectContaining({ id: "never", result: DENIED_RESULT }),
      ),
    );
    expect(dialog.hasAttribute("open")).toBe(false);
    await host.settleRequests();
    expect(callTool).toHaveBeenCalledTimes(1);

    setPolicy("once-per-server");
    requestToolCall(host, "reprompt", "some_tool", { query: "again" });
    await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(true));
    host.element("consent-allow-btn").click();
    await vi.waitFor(() =>
      expect(host.appMessages).toContainEqual({
        jsonrpc: "2.0",
        id: "reprompt",
        result: TOOL_RESULT,
      }),
    );
    await host.settleRequests();
    expect(dialog.hasAttribute("open")).toBe(false);
    expect(host.requests("/proxy/ui/consent").map((request) => request.status)).toEqual([200, 200]);
    expect(host.requests("/proxy/tools/call").map((request) => request.status)).toEqual([
      403, 200, 403, 403, 200,
    ]);
    expect(callTool).toHaveBeenCalledTimes(2);
  });

  it("closes an open consent dialog when the UI session finishes", async () => {
    const host = await openHost();
    const dialog = host.element("consent-dialog");
    requestToolCall(host, "pending", "echo");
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
