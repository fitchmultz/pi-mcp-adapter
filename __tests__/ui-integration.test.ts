/**
 * End-to-end integration tests for MCP UI flow across real UiResourceHandler,
 * UiServer HTTP routes, ConsentManager, and McpServerManager wire boundaries.
 */
import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { ConsentManager } from "../consent-manager.ts";
import { materializeUiMessages } from "../ui-message-history.ts";
import { UiResourceHandler } from "../ui-resource-handler.ts";
import type { UiServerOptions } from "../ui-server.ts";
import { hostConfiguration } from "./fixtures/host-document.ts";
import { request } from "./fixtures/strict-ui-boundaries-http.ts";
import { UiBoundaryWire } from "./fixtures/strict-ui-boundaries-wire.ts";
import { connectUiPeer, openUiServer, postUi } from "./ui-server.fixtures.ts";

async function createIntegrationManager(toolError = false) {
  const wire = new UiBoundaryWire();
  wire.tools = ["get_data", "save_file", "failing_tool"].map((toolName) => ({
    name: toolName,
    inputSchema: { type: "object" },
  }));
  wire.resultText = JSON.stringify({ data: [1, 2, 3] });
  wire.toolError = toolError;
  wire.resourceResult = {
    contents: [
      {
        uri: "ui://test/app",
        mimeType: "text/html",
        text: "<!doctype html><html><head><title>Test App</title></head><body><h1>Test MCP App</h1></body></html>",
      },
    ],
  };
  return connectUiPeer(wire);
}

describe("MCP UI Integration", () => {
  it("runs a full resource, consent, tool call, message, and completion cycle", async () => {
    const { manager, wire } = await createIntegrationManager();
    const consentManager = new ConsentManager();
    const onComplete = vi.fn<NonNullable<UiServerOptions["onComplete"]>>();

    const resource = await new UiResourceHandler(manager).readUiResource(
      "test-server",
      "ui://test/app",
    );
    expect(resource.html).toContain("Test MCP App");
    expect(resource.mimeType).toBe("text/html");

    const handle = await openUiServer({
      serverName: "test-server",
      toolName: "launch_app",
      toolArgs: { mode: "interactive" },
      resource,
      manager,
      consentManager,
      onComplete,
    });

    const page = await request(`http://localhost:${handle.port}/?session=${handle.sessionToken}`);
    expect(page.status).toBe(200);
    assert(typeof page.body === "string");
    expect(page.body).toContain("test-server");
    expect(page.body).toContain("launch_app");

    const resourceToken = hostConfiguration(page.body).uiResourceToken;
    const appResponse = await request(
      `http://localhost:${handle.port}/ui-app?resource=${encodeURIComponent(resourceToken)}`,
    );
    expect(appResponse.status).toBe(200);
    expect(appResponse.body).toBe(resource.html);

    // Tool calls require consent before approval.
    const blocked = await postUi(handle, "/proxy/tools/call", {
      name: "get_data",
      arguments: { query: "test" },
    });
    expect(blocked.status).toBe(403);
    expect(wire.calls.filter((call) => call.method === "tools/call")).toHaveLength(0);

    const connection = manager.getConnection("test-server");
    assert(connection !== undefined);
    const active: number[] = [];
    wire.beforeOperationReply = () => {
      active.push(manager.inFlightCount(connection));
    };

    const consent = await postUi(handle, "/proxy/ui/consent", { approved: true });
    expect(consent.status).toBe(200);

    const [firstCall, secondCall] = await Promise.all([
      postUi(handle, "/proxy/tools/call", { name: "get_data", arguments: { query: "test" } }),
      postUi(handle, "/proxy/tools/call", { name: "save_file", arguments: {} }),
    ]);
    const expectedToolBody = {
      ok: true,
      result: { content: [{ type: "text", text: JSON.stringify({ data: [1, 2, 3] }) }] },
    };
    expect(firstCall.status).toBe(200);
    expect(firstCall.body).toEqual(expectedToolBody);
    expect(secondCall.status).toBe(200);
    expect(secondCall.body).toEqual(expectedToolBody);
    expect(active).toHaveLength(2);
    expect(Math.min(...active)).toBeGreaterThan(0);
    expect(manager.inFlightCount(connection)).toBe(0);

    expect(
      (await postUi(handle, "/proxy/ui/message", { type: "prompt", prompt: "First question" }))
        .status,
    ).toBe(200);
    expect(
      (await postUi(handle, "/proxy/ui/message", { type: "notify", message: "Working..." })).status,
    ).toBe(200);
    expect(
      (await postUi(handle, "/proxy/ui/message", { type: "prompt", prompt: "Follow-up" })).status,
    ).toBe(200);
    expect(
      (
        await postUi(handle, "/proxy/ui/message", {
          type: "intent",
          intent: "show_map",
          params: { countries: ["France", "Germany"] },
        })
      ).status,
    ).toBe(200);

    const messages = await materializeUiMessages(handle.getSessionMessages());
    expect(messages.prompts).toEqual(["First question", "Follow-up"]);
    expect(messages.notifications).toEqual(["Working..."]);
    expect(messages.intents).toEqual([
      { intent: "show_map", params: { countries: ["France", "Germany"] } },
    ]);

    expect((await postUi(handle, "/proxy/ui/complete", { reason: "user-done" })).status).toBe(200);
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledWith("user-done"));
  });

  it("keeps the UI server healthy after an MCP server tool error", async () => {
    const { manager } = await createIntegrationManager(true);
    const consentManager = new ConsentManager();
    consentManager.registerDecision("test-server", true);

    const handle = await openUiServer({
      serverName: "test-server",
      toolName: "error_tool",
      toolArgs: {},
      manager,
      consentManager,
    });

    const failure = await postUi(handle, "/proxy/tools/call", {
      name: "failing_tool",
      arguments: {},
    });
    expect(failure.status).toBe(500);

    const heartbeat = await postUi(handle, "/proxy/ui/heartbeat", {});
    expect(heartbeat.status).toBe(200);
  });

  it("returns 503 when the backing MCP server disconnects", async () => {
    const { manager } = await createIntegrationManager();
    await manager.close("test-server");
    const consentManager = new ConsentManager();
    consentManager.registerDecision("test-server", true);

    const handle = await openUiServer({
      serverName: "test-server",
      toolName: "test_tool",
      toolArgs: {},
      manager,
      consentManager,
    });

    const response = await postUi(handle, "/proxy/tools/call", {
      name: "get_data",
      arguments: {},
    });
    expect(response.status).toBe(503);
  });
});
