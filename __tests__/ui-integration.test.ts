/**
 * End-to-end integration tests for MCP UI flow across real UiResourceHandler,
 * UiServer HTTP routes, ConsentManager, and McpServerManager wire boundaries.
 */
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ConsentManager } from "../consent-manager.ts";
import { materializeUiMessages } from "../ui-message-history.ts";
import { UiResourceHandler } from "../ui-resource-handler.ts";
import { startUiServer, type UiServerHandle, type UiServerOptions } from "../ui-server.ts";
import { hostConfiguration } from "./fixtures/host-document.ts";
import { request } from "./fixtures/strict-ui-boundaries-http.ts";
import { UiBoundaryWire, connectUiBoundaryWire } from "./fixtures/strict-ui-boundaries-wire.ts";

async function createIntegrationManager(name = "test-server", toolError = false) {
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
  const manager = await connectUiBoundaryWire(wire, name);
  onTestFinished(async () => {
    await manager.closeAll();
    await wire.close();
  });
  const incrementInFlight = vi.spyOn(manager, "incrementInFlight");
  const decrementInFlight = vi.spyOn(manager, "decrementInFlight");
  return { manager, incrementInFlight, decrementInFlight };
}

async function startTrackedUiServer(options: UiServerOptions): Promise<UiServerHandle> {
  const handle = await startUiServer(options);
  onTestFinished(async () => {
    const ref = handle.getSessionMessages().historyRef;
    handle.close("test-cleanup");
    if (ref !== undefined) {
      await rm(dirname(ref), { recursive: true, force: true });
    }
  });
  return handle;
}

function postProxy(handle: UiServerHandle, path: string, params: Record<string, unknown>) {
  return request(`http://localhost:${handle.port}${path}`, {
    method: "POST",
    body: { token: handle.sessionToken, params },
  });
}

describe("MCP UI Integration", () => {
  it("runs a full resource, consent, tool call, message, and completion cycle", async () => {
    const { manager, incrementInFlight, decrementInFlight } = await createIntegrationManager();
    const consentManager = new ConsentManager();
    const onComplete = vi.fn<NonNullable<UiServerOptions["onComplete"]>>();

    const resource = await new UiResourceHandler(manager).readUiResource(
      "test-server",
      "ui://test/app",
    );
    expect(resource.html).toContain("Test MCP App");
    expect(resource.mimeType).toBe("text/html");

    const handle = await startTrackedUiServer({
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
    const blocked = await postProxy(handle, "/proxy/tools/call", {
      name: "get_data",
      arguments: { query: "test" },
    });
    expect(blocked.status).toBe(403);

    const consent = await postProxy(handle, "/proxy/ui/consent", { approved: true });
    expect(consent.status).toBe(200);

    const [firstCall, secondCall] = await Promise.all([
      postProxy(handle, "/proxy/tools/call", { name: "get_data", arguments: { query: "test" } }),
      postProxy(handle, "/proxy/tools/call", { name: "save_file", arguments: {} }),
    ]);
    const expectedToolBody = {
      ok: true,
      result: { content: [{ type: "text", text: JSON.stringify({ data: [1, 2, 3] }) }] },
    };
    expect(firstCall.status).toBe(200);
    expect(firstCall.body).toEqual(expectedToolBody);
    expect(secondCall.status).toBe(200);
    expect(secondCall.body).toEqual(expectedToolBody);
    expect(incrementInFlight).toHaveBeenCalledTimes(2);
    expect(decrementInFlight).toHaveBeenCalledTimes(2);

    expect(
      (await postProxy(handle, "/proxy/ui/message", { type: "prompt", prompt: "First question" }))
        .status,
    ).toBe(200);
    expect(
      (await postProxy(handle, "/proxy/ui/message", { type: "notify", message: "Working..." }))
        .status,
    ).toBe(200);
    expect(
      (await postProxy(handle, "/proxy/ui/message", { type: "prompt", prompt: "Follow-up" }))
        .status,
    ).toBe(200);
    expect(
      (
        await postProxy(handle, "/proxy/ui/message", {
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

    expect((await postProxy(handle, "/proxy/ui/complete", { reason: "user-done" })).status).toBe(
      200,
    );
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledWith("user-done"));
  });

  it("keeps the UI server healthy after an MCP server tool error", async () => {
    const { manager } = await createIntegrationManager("error-server", true);
    const consentManager = new ConsentManager();
    consentManager.registerDecision("error-server", true);

    const handle = await startTrackedUiServer({
      serverName: "error-server",
      toolName: "error_tool",
      toolArgs: {},
      resource: {
        uri: "ui://test/app",
        html: "<h1>App</h1>",
        mimeType: "text/html",
        meta: { permissions: {} },
      },
      manager,
      consentManager,
    });

    const failure = await postProxy(handle, "/proxy/tools/call", {
      name: "failing_tool",
      arguments: {},
    });
    expect(failure.status).toBe(500);

    const heartbeat = await postProxy(handle, "/proxy/ui/heartbeat", {});
    expect(heartbeat.status).toBe(200);
  });

  it("returns 503 when the backing MCP server disconnects", async () => {
    const { manager } = await createIntegrationManager("disconnected-server");
    await manager.close("disconnected-server");
    const consentManager = new ConsentManager();
    consentManager.registerDecision("disconnected-server", true);

    const handle = await startTrackedUiServer({
      serverName: "disconnected-server",
      toolName: "test_tool",
      toolArgs: {},
      resource: {
        uri: "ui://test/app",
        html: "<h1>App</h1>",
        mimeType: "text/html",
        meta: { permissions: {} },
      },
      manager,
      consentManager,
    });

    const response = await postProxy(handle, "/proxy/tools/call", {
      name: "get_data",
      arguments: {},
    });
    expect(response.status).toBe(503);
  });
});
