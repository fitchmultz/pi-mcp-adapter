import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, onTestFinished, beforeAll, vi } from "vitest";
import { initTheme, type AgentToolResult } from "@earendil-works/pi-coding-agent";
import { McpServerManager } from "../server-manager.ts";
import { executeCall } from "../proxy-modes.ts";
import { createTestState } from "./test-state.ts";

import { executeGateway } from "../host-gateway.ts";
import { executeResourceRead } from "../resource-tools.ts";
import { buildToolMetadata } from "../tool-metadata.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { startModernServer, updateTexts, writeSseEvent } from "./timeouts-and-progress-fixture.ts";

beforeAll(() => {
  initTheme();
});

describe("MCP gateway progress and timeout diagnostics", () => {
  it("preserves ambiguous_outcome without replay and reports clear timeout diagnostics when a dispatched tool stalls", async () => {
    let mutations = 0;
    const server = await startModernServer((_req, res, body) => {
      if (body.method !== "tools/call") {
        return false;
      }
      mutations += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": accepted\n\n");
      return true;
    });

    const manager = new McpServerManager();
    onTestFinished(() => manager.closeAll());
    const definition = {
      url: server.url,
      auth: false as const,
      requestTimeoutMs: 250,
      retryOnTransportFailure: true,
    };
    const connection = await manager.connect("billing", definition);
    const state = createTestState({
      manager,
      config: { mcpServers: { billing: definition }, settings: { toolPrefix: "server" } },
      toolMetadata: new Map([
        [
          "billing",
          buildToolMetadata({
            tools: connection.tools,
            resources: [],
            definition,
            serverName: "billing",
            prefix: "server",
          }).metadata,
        ],
      ]),
    });

    const output = await executeCall(state, {
      toolName: "billing_mutate_and_hang",
      args: { amount: 42 },
    });

    expect(mutations).toBe(1);
    expect(output.isError).toBe(true);
    expect(output.details).toMatchObject({
      error: "ambiguous_outcome",
      server: "billing",
      tool: "mutate_and_hang",
      recovery: { server: "billing", tool: "mutate_and_hang", action: "readback" },
    });
    const first = output.content[0];
    assert(first?.type === "text");
    expect(first.text).toContain('"mutate_and_hang"');
    expect(first.text).toContain('"billing"');
    expect(first.text).toContain("250ms");
    expect(first.text).toContain("requestTimeoutMs");
    expect(first.text).toContain("Read back the original operation");
    expect(first.text).toContain("Do not blindly repeat the call");
  });

  it("reports clear server, resource, timeout duration, and requestTimeoutMs diagnostics when a resource read times out", async () => {
    const server = await startModernServer((_req, res, body) => {
      if (body.method !== "resources/read") {
        return false;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": stalled\n\n");
      return true;
    });

    const manager = new McpServerManager();
    onTestFinished(() => manager.closeAll());
    const definition = { url: server.url, auth: false as const, requestTimeoutMs: 250 };
    const connection = await manager.connect("docs", definition);
    const state = createTestState({
      manager,
      config: { mcpServers: { docs: definition }, settings: { toolPrefix: "server" } },
      toolMetadata: new Map([
        [
          "docs",
          buildToolMetadata({
            tools: connection.tools,
            resources: connection.resources,
            definition,
            serverName: "docs",
            prefix: "server",
          }).metadata,
        ],
      ]),
    });

    const output = await executeResourceRead(state, {
      server: "docs",
      uri: "report://slow",
    });

    expect(output.isError).toBe(true);
    expect(output.details["error"]).toBe("call_failed");
    const first = output.content[0];
    assert(first?.type === "text");
    expect(first.text).toContain('"report://slow"');
    expect(first.text).toContain('"docs"');
    expect(first.text).toContain("250ms");
    expect(first.text).toContain("requestTimeoutMs");
  });

  it("forwards onUpdate through executeGateway for connect, call, and read-resource actions", async () => {
    const server = await startModernServer(async (_req, res, body) => {
      if (body.method !== "tools/call" && body.method !== "resources/read") {
        return false;
      }
      const token = body.params?._meta?.progressToken;
      assert(token !== undefined);
      res.writeHead(200, { "content-type": "text/event-stream" });
      writeSseEvent(res, {
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: {
          progressToken: token,
          progress: 1,
          total: 1,
          message: body.method === "tools/call" ? "Gateway tool step" : "Gateway resource step",
        },
      });
      await delay(20);
      writeSseEvent(res, {
        jsonrpc: "2.0",
        id: body.id,
        result:
          body.method === "tools/call"
            ? { resultType: "complete", content: [{ type: "text", text: "gateway ok" }] }
            : {
                resultType: "complete",
                ttlMs: 60_000,
                cacheScope: "private",
                contents: [{ uri: "report://slow", text: "gateway resource" }],
              },
      });
      res.end();
      return true;
    });

    const host = await createTestExtensionContext();
    onTestFinished(host.dispose);
    const manager = new McpServerManager();
    onTestFinished(() => manager.closeAll());
    const definition = { url: server.url, auth: false as const, requestTimeoutMs: 500 };
    const state = createTestState({
      manager,
      config: { mcpServers: { gw: definition }, settings: { toolPrefix: "server" } },
    });
    const adapterHost = {
      state,
      owner: state.owner,
      initPromise: null,
      config: state.config,
      configPath: undefined,
      programmaticConfig: true,
      directToolsFrozen: false,
      syncToolSurface: vi.fn<() => void>(),
      applyDirectToolConfigChanges: vi.fn<() => void>(),
      ensureCommandState: vi.fn<() => Promise<typeof state>>(async () => state),
      getToolState: vi.fn<() => Promise<typeof state>>(async () => state),
      syncWorkingDirectory: () => Promise.resolve(host.context),
      setServerDisabled: vi.fn<() => Promise<{ applied: boolean }>>(() =>
        Promise.resolve({ applied: false }),
      ),
    };
    const updates: Array<AgentToolResult<Record<string, unknown>>> = [];
    const onUpdate = (partial: AgentToolResult<Record<string, unknown>>) => {
      updates.push(partial);
    };
    const ctx = host.runner.createToolContext("gw-call", state.owner.signal);

    await executeGateway(host.api, adapterHost, {}, [
      "gw-connect",
      { action: "connect", server: "gw" },
      undefined,
      onUpdate,
      ctx,
    ]);
    await executeGateway(host.api, adapterHost, {}, [
      "gw-call",
      { action: "call", server: "gw", tool: "slow_work", args: {} },
      undefined,
      onUpdate,
      ctx,
    ]);
    const readRes = await executeGateway(host.api, adapterHost, {}, [
      "gw-read",
      { action: "read-resource", server: "gw", uri: "report://slow" },
      undefined,
      onUpdate,
      ctx,
    ]);
    expect(readRes.details["error"], String(readRes.details["message"])).toBeUndefined();

    expect(updateTexts(updates)).toEqual([
      "Connecting to gw…",
      "Gateway tool step",
      "Gateway resource step",
    ]);
  });
});
