import assert from "node:assert/strict";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ConsentManager } from "../consent-manager.ts";
import type { McpConfig, ServerDefinition } from "../types.ts";
import { hostConfiguration } from "./fixtures/host-document.ts";
import { request } from "./fixtures/strict-ui-boundaries-http.ts";
import { UiBoundaryWire } from "./fixtures/strict-ui-boundaries-wire.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { createTestState } from "./test-state.ts";
import { connectUiPeer, openUiServer, postUi } from "./ui-server.fixtures.ts";

const toolRoute = "/proxy/tools/call";
const consentRoute = "/proxy/ui/consent";
const tool = { name: "some_tool" };

function configFor(definition: ServerDefinition): McpConfig {
  return { mcpServers: { "test-server": definition } };
}

function toolCalls(wire: UiBoundaryWire) {
  return wire.calls.filter(({ method }) => method === "tools/call");
}

describe("UI server tool dispatch", () => {
  it("forwards supplied and defaulted arguments through the SDK and returns the peer result", async () => {
    const { manager, wire } = await connectUiPeer();
    const connection = manager.getConnection("test-server");
    assert(connection !== undefined);
    const callTool = vi.spyOn(connection.client, "callTool");
    const handle = await openUiServer({
      manager,
      config: configFor({ ...wire.definition(), uiToolConsent: "always" }),
    });
    const host = await request(handle.url);
    assert(typeof host.body === "string");
    expect(hostConfiguration(host.body).requireToolConsent).toBe(false);
    for (const params of [{ ...tool, arguments: { arg1: "value1" } }, tool]) {
      const res = await postUi(handle, toolRoute, params);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        result: { content: [{ type: "text", text: "tool result" }] },
      });
    }
    expect(callTool.mock.calls.map(([params]) => params)).toEqual([
      { ...tool, arguments: { arg1: "value1" } },
      { ...tool, arguments: {} },
    ]);
    expect(toolCalls(wire)).toHaveLength(2);
  });

  it("rejects tools excluded by filters, model-only visibility, or an absent catalog entry", async () => {
    const peer = new UiBoundaryWire();
    peer.tools = [
      ...["some_tool", "excluded", "not_included"].map((name) => ({
        name,
        inputSchema: { type: "object" as const },
      })),
      {
        name: "model_only",
        inputSchema: { type: "object" },
        _meta: { ui: { visibility: ["model"] } },
      },
    ];
    const { manager, wire } = await connectUiPeer(peer);
    const handle = await openUiServer({
      manager,
      config: configFor({
        ...wire.definition(),
        includeTools: ["some_tool", "excluded", "model_only", "unknown"],
        excludeTools: ["excluded"],
        uiToolConsent: "always",
      }),
    });
    for (const name of ["excluded", "not_included", "model_only", "unknown"]) {
      const res = await postUi(handle, toolRoute, { name });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ ok: false, error: `MCP tool "${name}" is not callable by apps` });
    }
    expect(toolCalls(wire)).toHaveLength(0);
    expect((await postUi(handle, toolRoute, tool)).status).toBe(200);
    expect(toolCalls(wire)).toHaveLength(1);
  });

  it.each([
    { name: "" },
    { ...tool, arguments: null },
    { ...tool, arguments: [] },
    { ...tool, arguments: "str" },
    { ...tool, arguments: 42 },
    { ...tool, arguments: true },
  ])("rejects malformed tool call params: %j", async (params) => {
    const handle = await openUiServer({
      config: configFor({ command: "demo", uiToolConsent: "always" }),
    });
    const res = await postUi(handle, toolRoute, params);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: "Invalid tools/call params" });
  });

  it("reports that a missing MCP connection is unavailable", async () => {
    const handle = await openUiServer({
      config: configFor({ command: "demo", uiToolConsent: "always" }),
    });
    const res = await postUi(handle, toolRoute, tool);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ ok: false, error: 'Server "test-server" is not connected' });
  });
});

describe("UI server app consent", () => {
  it.each([true, false])(
    "uses a recorded consent decision of %s when dispatching tools",
    async (approved) => {
      const { manager, wire } = await connectUiPeer();
      const handle = await openUiServer({ manager });
      const before = await postUi(handle, toolRoute, tool);
      expect(before.status).toBe(403);
      expect(before.body).toMatchObject({ ok: false, code: "consent_required" });
      expect(toolCalls(wire)).toHaveLength(0);

      const consent = await postUi(handle, consentRoute, { approved });
      expect(consent.status).toBe(200);
      expect(consent.body).toEqual({ ok: true, result: { approved } });
      expect((await postUi(handle, toolRoute, tool)).status).toBe(approved ? 200 : 403);
      expect(toolCalls(wire)).toHaveLength(approved ? 1 : 0);
    },
  );

  it.each([
    { params: {}, status: 400 },
    { params: { approved: "false" }, status: 400 },
    { params: { approved: "true" }, status: 400 },
    { params: { approved: 1 }, status: 400 },
    { params: { approved: 0 }, status: 400 },
    { params: { approved: null }, status: 400 },
    { params: "not-an-object", status: 400 },
    { params: ["true"], status: 400 },
    { params: { approved: true }, status: 403 },
  ])(
    "does not record invalid or anonymous consent: $params ($status)",
    async ({ params, status }) => {
      const consentManager = new ConsentManager();
      const handle = await openUiServer({ consentManager });
      const res =
        status === 400
          ? await postUi(handle, consentRoute, params)
          : await request(new URL(consentRoute, handle.url).href, {
              method: "POST",
              body: { params },
            });
      expect(res.status).toBe(status);
      expect(consentManager.hasDecisions()).toBe(false);
    },
  );

  it("blocks consent and tool calls when a server opts out of UI tools", async () => {
    const { manager, wire } = await connectUiPeer();
    const handle = await openUiServer({
      manager,
      config: {
        ...configFor({ ...wire.definition(), uiToolConsent: "never" }),
        settings: { uiToolConsent: "always" },
      },
    });
    expect((await postUi(handle, consentRoute, { approved: true })).status).toBe(403);
    const res = await postUi(handle, toolRoute, tool);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ ok: false, code: "consent_denied" });
    expect(toolCalls(wire)).toHaveLength(0);
  });
});

describe("UI server independent tool approval", () => {
  it.each([
    { headless: false, error: "approval_denied" },
    { headless: true, error: "approval_required" },
  ])("reports $error even when app consent is automatic", async ({ headless, error }) => {
    const { manager, wire } = await connectUiPeer();
    const config = configFor({ ...wire.definition(), approveTools: true, uiToolConsent: "always" });
    const extension = headless ? undefined : await createTestExtensionContext();
    if (extension !== undefined) {
      onTestFinished(extension.dispose);
      vi.spyOn(extension.context.ui, "select").mockResolvedValue("Deny");
    }
    const handle = await openUiServer({
      manager,
      config,
      ...(extension === undefined
        ? {}
        : { state: createTestState({ config, manager, ui: extension.context.ui }) }),
    });
    const res = await postUi(handle, toolRoute, tool);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      result: { isError: true, details: { error, server: "test-server", tool: tool.name } },
    });
    expect(toolCalls(wire)).toHaveLength(0);
  });

  it.each([
    { change: "consent", status: 403 },
    { change: "disabled", status: 503 },
    { change: "closed", status: 503 },
    { change: "visibility", status: 403 },
  ])("rechecks $change after a pending approval", async ({ change, status }) => {
    const { manager, wire } = await connectUiPeer();
    const definition: ServerDefinition = {
      ...wire.definition(),
      approveTools: true,
      uiToolConsent: "always",
    };
    const config = configFor(definition);
    const connection = manager.getConnection("test-server");
    assert(connection !== undefined);
    const extension = await createTestExtensionContext();
    onTestFinished(extension.dispose);
    const opened = Promise.withResolvers<undefined>();
    const decision = Promise.withResolvers<string>();
    vi.spyOn(extension.context.ui, "select").mockImplementationOnce(async () => {
      opened.resolve(undefined);
      return decision.promise;
    });
    onTestFinished(() => decision.resolve("Deny"));
    const handle = await openUiServer({
      manager,
      config,
      state: createTestState({ config, manager, ui: extension.context.ui }),
    });
    const pending = postUi(handle, toolRoute, tool);
    await opened.promise;
    switch (change) {
      case "consent":
        definition.uiToolConsent = "never";
        break;
      case "disabled":
        definition.disabled = true;
        break;
      case "closed":
        await connection.client.close();
        break;
      case "visibility":
        wire.tools = [
          { ...tool, inputSchema: { type: "object" }, _meta: { ui: { visibility: ["model"] } } },
        ];
        await manager.refreshCatalogs("test-server", { force: true });
        break;
    }
    decision.resolve("Allow once");
    expect((await pending).status).toBe(status);
    expect(toolCalls(wire)).toHaveLength(0);
  });
});
