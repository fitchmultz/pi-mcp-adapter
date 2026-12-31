import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestState } from "./test-state.ts";
import type { ServerConnection } from "../server-manager.ts";
import {
  MCP_STATUS_EVENT,
  createMcpStatusSnapshot,
  publishMcpStatusShutdown,
  publishMcpStatusSnapshot,
  type McpStatusEventBus,
} from "../mcp-status.ts";

function ownedState(state: ReturnType<typeof createTestState>) {
  onTestFinished(async () => {
    await state.owner.stop();
    await state.manager.closeAll();
  });
  return state;
}

function createState() {
  const state = createTestState({
    config: {
      mcpServers: {
        connected: { command: "node", headers: { Authorization: "secret" } },
        cached: { command: "node" },
        failed: { command: "node" },
        auth: { url: "https://example.invalid" },
        idle: { command: "node" },
        disabled: { command: "node", disabled: true },
      },
    },
    toolMetadata: new Map([
      ["connected", [{ name: "search", originalName: "search", description: "" }]],
      [
        "cached",
        [
          { name: "cached_search", originalName: "cached_search", description: "" },
          {
            name: "read_doc",
            originalName: "read_doc",
            description: "",
            resourceUri: "docs://doc",
          },
        ],
      ],
      ["idle", [{ name: "old_search", originalName: "old_search", description: "" }]],
    ]),
    resourceCounts: new Map([
      ["connected", 2],
      ["cached", 1],
    ]),
    failureTracker: new Map([["failed", Date.now() - 4_000]]),
  });
  return ownedState(state);
}

function createConnection(status: ServerConnection["status"]): ServerConnection {
  return {
    status,
    client: new Client({ name: "status-projection-test", version: "1" }),
    transport: InMemoryTransport.createLinkedPair()[0],
    definition: { command: "node" },
    tools: [],
    resources: [],
    prompts: [],
    lastUsedAt: Date.now(),
  };
}

describe("MCP status snapshots", () => {
  it("projects every status without connecting or exposing configuration", () => {
    const state = createState();
    vi.spyOn(state.manager, "getConnection").mockImplementation((name) => {
      if (name === "connected") {
        return {
          ...createConnection("connected"),
          tools: [{ name: "search", inputSchema: { type: "object" } }],
          resources: [
            { name: "doc", uri: "file://doc" },
            { name: "other", uri: "file://other" },
          ],
        };
      }
      if (name === "auth") {
        return createConnection("needs-auth");
      }
      return;
    });

    const snapshot = createMcpStatusSnapshot(state);
    expect(snapshot).toMatchObject({
      version: 1,
      totalTools: 3,
      totalResources: 3,
      connectedCount: 1,
      disabledCount: 1,
    });
    expect(snapshot.servers).toEqual(
      expect.arrayContaining([
        {
          name: "connected",
          status: "connected",
          toolCount: 1,
          resourceCount: 2,
          disabled: false,
          catalogKnown: true,
        },
        {
          name: "cached",
          status: "cached",
          toolCount: 1,
          resourceCount: 1,
          disabled: false,
          catalogKnown: true,
        },
        expect.objectContaining({
          name: "failed",
          status: "failed",
          toolCount: 0,
          disabled: false,
        }),
        { name: "auth", status: "needs-auth", toolCount: 0, disabled: false, catalogKnown: false },
        { name: "idle", status: "cached", toolCount: 1, disabled: false, catalogKnown: true },
        { name: "disabled", status: "disabled", toolCount: 0, disabled: true, catalogKnown: false },
      ]),
    );
    const failed = snapshot.servers.find((server) => server.name === "failed");
    expect(failed?.failedAgoSeconds).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(snapshot)).not.toMatch(/secret|Authorization|transport|client|command/);
  });

  it("keeps configuration, transport and failure precedence in one derivation", () => {
    const state = ownedState(
      createTestState({
        config: {
          mcpServers: {
            disabled: { command: "node", disabled: true },
            auth: { url: "https://example.invalid" },
          },
        },
        failureTracker: new Map([
          ["disabled", Date.now()],
          ["auth", Date.now()],
        ]),
      }),
    );
    vi.spyOn(state.manager, "getConnection").mockImplementation((name) => {
      if (name === "disabled") {
        return createConnection("connected");
      }
      return name === "auth" ? createConnection("needs-auth") : undefined;
    });

    expect(createMcpStatusSnapshot(state).servers).toEqual([
      { name: "disabled", status: "disabled", toolCount: 0, catalogKnown: false, disabled: true },
      { name: "auth", status: "needs-auth", toolCount: 0, catalogKnown: false, disabled: false },
    ]);
  });

  it("publishes an empty snapshot at shutdown", () => {
    const emit = vi.fn<McpStatusEventBus["emit"]>();
    publishMcpStatusShutdown({ emit });

    expect(emit).toHaveBeenCalledWith(MCP_STATUS_EVENT, {
      version: 1,
      servers: [],
      totalTools: 0,
      totalResources: 0,
      connectedCount: 0,
      disabledCount: 0,
    });
  });

  it("publishes fresh snapshots and isolates event listener failures", () => {
    const state = createState();
    const emit = vi.fn<McpStatusEventBus["emit"]>(() => {
      throw new Error("consumer failed");
    });
    state.statusEvents = { emit };

    publishMcpStatusSnapshot(state);
    state.config.mcpServers["new"] = { command: "demo" };
    publishMcpStatusSnapshot(state);
    expect(emit.mock.calls.map(([channel]) => channel)).toEqual([
      MCP_STATUS_EVENT,
      MCP_STATUS_EVENT,
    ]);
    const before = emit.mock.calls[0]?.[1];
    const after = emit.mock.calls[1]?.[1];
    expect(before).toHaveProperty(
      "servers",
      expect.not.arrayContaining([expect.objectContaining({ name: "new" })]),
    );
    expect(after).toHaveProperty(
      "servers",
      expect.arrayContaining([expect.objectContaining({ name: "new", status: "not-connected" })]),
    );
  });
});
