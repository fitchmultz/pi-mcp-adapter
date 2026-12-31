import assert from "node:assert/strict";
import { describe, expect, it, onTestFinished, vi, type MockInstance } from "vitest";
import { type Client, ProtocolErrorCode } from "@modelcontextprotocol/client";
import type { ServerConnection } from "../server-manager.ts";
import { executeCall } from "../proxy-modes.ts";
import { createDirectToolExecutor } from "../direct-tools.ts";
import { withSessionRecovery } from "../session-recovery.ts";
import { WorkingSessionCoordinator } from "../host-working-session.ts";
import { reconcileSessionState, type ReconcileSessionResult } from "../host-reconcile.ts";
import { createTestState } from "./test-state.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import { firstText } from "./fixtures/proxy-runtime.ts";
import {
  MachineHttpServer,
  machineJson,
  machineMessageSchema,
  machineResult,
  readMachineBody,
} from "./fixtures/oauth-machine-wire.ts";

async function createRecoveryHost() {
  const host = await createTestExtensionContext();
  onTestFinished(host.dispose);
  return host;
}

async function recoveryFixture(
  kind: "terminated" | "uninitialized" | "invalid-arguments" | "rate-limited",
  repeat = false,
  onRetry: () => Promise<void> = () => Promise.resolve(),
  onReconnectInitialize?: (state: ReturnType<typeof createTestState>) => Promise<void>,
) {
  let sessions = 0;
  const toolCallSessionIds: string[] = [];
  const http = new MachineHttpServer(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(request.method === "DELETE" ? 200 : 405).end();
      return;
    }
    const message = machineMessageSchema.parse(JSON.parse(await readMachineBody(request)));
    if (!("id" in message)) {
      response.writeHead(202).end();
      return;
    }
    if (message.method === "initialize") {
      if (sessions === 1 && onReconnectInitialize) {
        await onReconnectInitialize(state);
      }
      response.setHeader("Mcp-Session-Id", `session-${++sessions}`);
    }
    if (message.method === "tools/call") {
      const session = request.headers["mcp-session-id"];
      toolCallSessionIds.push(Array.isArray(session) ? (session[0] ?? "") : (session ?? ""));
      if (kind === "rate-limited") {
        machineJson(response, { error: "Too Many Requests" }, 429);
        return;
      }
      if (kind === "invalid-arguments") {
        machineJson(response, {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: ProtocolErrorCode.InvalidParams, message: "Missing key: query" },
        });
        return;
      }
      if (toolCallSessionIds.length === 1 || repeat) {
        if (kind === "terminated") {
          machineJson(response, { error: "Session not found" }, 404);
        } else {
          machineJson(
            response,
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32000, message: "Bad Request: Server not initialized" },
            },
            400,
          );
        }
        return;
      }
      await onRetry();
      machineJson(response, {
        jsonrpc: "2.0",
        id: message.id,
        result: { isError: false, content: [{ type: "text", text: "ok" }] },
      });
      return;
    }
    const result =
      message.method === "tools/list"
        ? { tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }] }
        : machineResult(message.method, "stale-session", "ok");
    machineJson(response, { jsonrpc: "2.0", id: message.id, result });
  });
  const origin = await http.listen();
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  onTestFinished(() => http.close());
  const definition = { url: `${origin}/mcp`, protocolVersion: "legacy" as const };
  const state = createTestState({ config: { settings: {}, mcpServers: { demo: definition } } });
  onTestFinished(() => state.manager.closeAll());
  onTestFinished(() => state.owner.stop());
  const stale = await state.manager.connect("demo", definition);
  const staleCall = vi.spyOn(stale.client, "callTool");
  let freshCall: MockInstance<Client["callTool"]> | undefined;
  const original = state.manager.reconnect.bind(state.manager);
  const reconnect = vi
    .spyOn(state.manager, "reconnect")
    .mockImplementation(async (name, entry, previous, signal) => {
      const fresh = await original(name, entry, previous, signal);
      freshCall = vi.spyOn(fresh.client, "callTool");
      return fresh;
    });
  return {
    state,
    toolCallSessionIds,
    stale,
    staleCall,
    reconnect,
    freshCall: () => {
      assert.ok(freshCall);
      return freshCall;
    },
  };
}

async function directCall(
  host: Awaited<ReturnType<typeof createTestExtensionContext>>,
  state: ReturnType<typeof createTestState>,
  args: Record<string, unknown>,
) {
  return createDirectToolExecutor(
    () => state,
    () => null,
    {
      serverName: "demo",
      originalName: "search",
      prefixedName: "demo_search",
      description: "Search",
    },
  )("id", args, undefined, undefined, host.runner.createToolContext("id", state.owner.signal));
}
function assertOneRecovery(fixture: Awaited<ReturnType<typeof recoveryFixture>>): void {
  expect(fixture.staleCall).toHaveBeenCalledTimes(1);
  expect(fixture.freshCall()).toHaveBeenCalledTimes(1);
  expect(fixture.reconnect).toHaveBeenCalledTimes(1);
}
function assertRecoveryArguments(fixture: Awaited<ReturnType<typeof recoveryFixture>>): void {
  const signal: unknown = expect.any(AbortSignal);
  expect(fixture.reconnect).toHaveBeenCalledWith(
    "demo",
    fixture.state.config.mcpServers["demo"],
    fixture.stale,
    signal,
  );
}

describe("session recovery — Streamable HTTP wire path", () => {
  it("moves the active request's idle and restart veto to the recovered connection", async () => {
    const started: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const { state, stale } = await recoveryFixture("terminated", false, () => {
      started.resolve();
      return release.promise;
    });
    const call = executeCall(state, { toolName: "mcp__demo__search", args: {} });
    await started.promise;
    const fresh = state.manager.getConnection("demo");
    const coordinator = new WorkingSessionCoordinator();
    try {
      assert.ok(fresh && fresh !== stale);
      expect.soft(state.manager.inFlightCount(stale)).toBe(0);
      expect.soft(state.manager.inFlightCount(fresh)).toBe(1);
      expect.soft(state.manager.isIdle("demo", 0)).toBe(false);
      expect
        .soft(coordinator.collectBlockers(state, false))
        .toEqual(["MCP requests to demo are in progress"]);
    } finally {
      release.resolve();
      await call;
    }
    expect(state.manager.inFlightCount(fresh)).toBe(0);
    expect(coordinator.collectBlockers(state, false)).toEqual([]);
  });

  it("recovers a JSON-RPC server-not-initialized response from the SDK transport", async () => {
    const fixture = await recoveryFixture("uninitialized");
    const result = await withSessionRecovery(
      { manager: fixture.state.manager, config: fixture.state.config },
      "demo",
      (connection: ServerConnection) =>
        connection.client.callTool({ name: "search", arguments: {} }),
    );
    expect(result.content[0]).toMatchObject({ type: "text", text: "ok" });
    expect(fixture.toolCallSessionIds.length).toBe(2);
    expect(fixture.toolCallSessionIds).toHaveLength(2);
    expect(fixture.toolCallSessionIds[0]).not.toBe(fixture.toolCallSessionIds[1]);
  });

  it("publishes replacement metadata once after session recovery", async () => {
    const fixture = await recoveryFixture("terminated");
    const reasons: string[] = [];
    const notifiedConnections: ServerConnection[] = [];
    fixture.state.onToolMetadataUpdated = () => {
      const connection = fixture.state.manager.getConnection("demo");
      reasons.push("updated");
      if (connection) {
        notifiedConnections.push(connection);
      }
    };
    const result = await executeCall(fixture.state, {
      toolName: "mcp__demo__search",
      args: {},
      serverOverride: "demo",
    });
    expect(result.details["error"]).toBeUndefined();
    expect(reasons).toEqual(["updated"]);
    expect(notifiedConnections[0]).toBe(fixture.state.manager.getConnection("demo"));
    expect(fixture.state.toolMetadata.get("demo")?.[0]?.originalName).toBe("search");
  });

  it("publishes replacement metadata from the live definition after a filter change during recovery", async () => {
    const host = await createRecoveryHost();
    let reconcileResult: ReconcileSessionResult | undefined;
    const fixture = await recoveryFixture("terminated", false, undefined, async (state) => {
      const previousConfig = state.config;
      const previousDefinition = previousConfig.mcpServers["demo"];
      assert.ok(previousDefinition);
      reconcileResult = await reconcileSessionState({
        state,
        owner: state.owner,
        ctx: host.context,
        cwd: host.context.cwd,
        cwdChanged: false,
        previousConfig,
        nextConfig: {
          ...previousConfig,
          mcpServers: {
            ...previousConfig.mcpServers,
            demo: { ...previousDefinition, excludeTools: ["search"] },
          },
        },
        cacheEnabled: false,
        envRaw: undefined,
        envDirectToolOverride: undefined,
        onSurfaceChanged: () => {},
      });
    });
    const publishedTools: string[][] = [];
    fixture.state.onToolMetadataUpdated = () => {
      publishedTools.push(
        (fixture.state.toolMetadata.get("demo") ?? []).map((tool) => tool.originalName),
      );
    };
    const result = await executeCall(fixture.state, {
      toolName: "mcp__demo__search",
      args: {},
      serverOverride: "demo",
    });
    expect(result.details["error"]).toBeUndefined();
    expect(firstText(result)).toContain("ok");
    expect(reconcileResult?.reconfiguredServers.has("demo")).toBe(false);
    expect(fixture.state.config.mcpServers["demo"]?.excludeTools).toEqual(["search"]);
    expect(fixture.state.toolMetadata.get("demo") ?? []).not.toContainEqual(
      expect.objectContaining({ originalName: "search" }),
    );
    expect(publishedTools).toEqual([[]]);
  });
});

describe("session recovery — proxy path (proxy-modes.ts executeCall)", () => {
  it.each([
    { kind: "invalid-arguments", message: "Missing key: query", hint: true },
    { kind: "rate-limited", message: "Too Many Requests", hint: false },
  ] as const)("returns $kind from the wire without reconnect or replay", async (test) => {
    const fixture = await recoveryFixture(test.kind);
    const result = await executeCall(fixture.state, { toolName: "mcp__demo__search", args: {} });

    expect(fixture.toolCallSessionIds).toEqual(["session-1"]);
    expect(fixture.reconnect).not.toHaveBeenCalled();
    expect(result).toMatchObject({ isError: true, details: { error: "call_failed" } });
    expect(firstText(result)).toContain(test.message);
    expect(firstText(result).includes("Expected parameters:")).toBe(test.hint);
    expect(result.details["message"]).not.toContain("Expected parameters:");
  });

  it.each([
    {
      label: "recovers a terminated Streamable HTTP session transparently mid tool-call",
      kind: "terminated" as const,
    },
    {
      label: "recovers a server-not-initialized MCP error transparently mid tool-call",
      kind: "uninitialized" as const,
    },
  ])("$label", async ({ kind }) => {
    const fixture = await recoveryFixture(kind);
    const result = await executeCall(fixture.state, {
      toolName: "mcp__demo__search",
      args: { q: "hello" },
      serverOverride: "demo",
    });
    assertOneRecovery(fixture);
    assertRecoveryArguments(fixture);
    expect(firstText(result)).toContain("ok");
  });
  it.each([
    {
      label:
        "gives up after one reconnect attempt: a second server-not-initialized MCP error propagates as call_failed",
      kind: "uninitialized" as const,
    },
    {
      label:
        "gives up after one reconnect attempt: a second terminated session propagates as call_failed",
      kind: "terminated" as const,
    },
  ])("$label", async ({ kind }) => {
    const fixture = await recoveryFixture(kind, true);
    const result = await executeCall(fixture.state, {
      toolName: "mcp__demo__search",
      args: {},
      serverOverride: "demo",
    });
    assertOneRecovery(fixture);
    expect(result.details).toMatchObject({ mode: "call", error: "call_failed" });
  });
});

describe("session recovery — direct-tools path (direct-tools.ts createDirectToolExecutor)", () => {
  it.each([
    {
      label: "recovers a terminated Streamable HTTP session transparently for a direct tool call",
      kind: "terminated" as const,
    },
    {
      label: "recovers a server-not-initialized MCP error transparently for a direct tool call",
      kind: "uninitialized" as const,
    },
  ])("$label", async ({ kind }) => {
    const host = await createRecoveryHost();
    const fixture = await recoveryFixture(kind);
    const result = await directCall(host, fixture.state, { q: "hello" });
    assertOneRecovery(fixture);
    assertRecoveryArguments(fixture);
    expect(firstText(result)).toContain("ok");
  });
  it("gives up after one reconnect attempt: a second terminated session propagates as call_failed", async () => {
    const host = await createRecoveryHost();
    const fixture = await recoveryFixture("terminated", true);
    const result = await directCall(host, fixture.state, {});
    assertOneRecovery(fixture);
    expect(result.details).toMatchObject({ error: "call_failed", server: "demo" });
  });
});
