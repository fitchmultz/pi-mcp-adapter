import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import {
  reconnectServer,
  reconnectServers,
  showPrompts,
  showStatus,
  showTools,
} from "../../commands.ts";
import { clearFailure } from "../../init-status.ts";
import { showDoctor } from "../../mcp-doctor.ts";
import type { ServerConnection } from "../../server-manager.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { createPanelHost } from "../fixtures/panel-host.ts";
import { createTestState } from "../test-state.ts";

async function createCommandFixture(options: Parameters<typeof createTestState>[0]) {
  const host = await createPanelHost();
  const state = createTestState(options);
  onTestFinished(async () => {
    for (const name of state.failureTracker.keys()) {
      clearFailure(state, name);
    }
    await state.owner.stop();
    await host.dispose();
  });
  return { host, state };
}

beforeAll(() => initTheme());

describe("MCP status, tools, prompts, and reconnect commands", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("explains that an otherwise declarable tool needs codemode", async () => {
    const { host, state } = await createCommandFixture({
      config: {
        mcpServers: {
          demo: { command: "node", toolExposure: { hidden: "hidden", script: "codemode" } },
        },
      },
      toolMetadata: new Map([
        [
          "demo",
          ["unsafe", "hidden", "script"].map((name) => ({
            name,
            originalName: name,
            description: name,
            inputSchema: { type: "object", properties: { "StartTime<": { type: "string" } } },
          })),
        ],
      ]),
    });
    await showStatus(state, host.context);
    expect(host.context.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining(
        "1 tool uses codemode because providers reject their parameter names.",
      ),
      "info",
    );
  });

  it("includes the bounded failure reason as a safe single-line status", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { host, state } = await createCommandFixture({
      config: { mcpServers: { demo: { command: "node" } } },
      failureTracker: new Map([["demo", Date.now() - 7000]]),
      failureMessages: new Map([
        ["demo", "stderr says\n\x1b]8;;https://secret.invalid/status\x07server failed\x1b]8;;\x07"],
      ]),
    });
    const { ui } = host.context;
    await showStatus(state, host.context);

    expect(ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("demo: failed 7s ago — stderr says server failed"),
      "info",
    );
    expect(requireValue(vi.mocked(ui.notify).mock.calls[0])[0]).not.toContain(
      "https://secret.invalid/status",
    );
  });

  it("reports real tool and resource counts while leaving cold catalogs undiscovered", async () => {
    const { host, state } = await createCommandFixture({
      config: { mcpServers: { docs: { command: "node" }, cold: { command: "node" } } },
      toolMetadata: new Map([
        [
          "docs",
          [
            { name: "docs_search", originalName: "search", description: "Search" },
            {
              name: "docs_read_guide",
              originalName: "read_guide",
              description: "Guide",
              resourceUri: "docs://guide",
            },
          ],
        ],
      ]),
    });
    const { ui } = host.context;
    await showStatus(state, host.context);
    const status = requireValue(vi.mocked(ui.notify).mock.calls[0])[0];
    expect(status).toContain("docs: cached (1 tool, 1 resource, cached)");
    expect(status).toContain("cold: not connected (undiscovered)");
    expect(status).not.toContain("0 tools");

    await showTools(state, host.context);
    const tools = requireValue(vi.mocked(ui.notify).mock.calls[1])[0];
    expect(tools).toContain("docs_search");
    expect(tools).toContain("Total: 1 tool");
    expect(tools).not.toContain("docs_read_guide");

    state.toolMetadata.clear();
    await showTools(state, host.context);
    expect(requireValue(vi.mocked(ui.notify).mock.calls[2])[0]).toBe(
      "No MCP tools discovered yet. Run /mcp reconnect to connect enabled servers and discover tools.",
    );
  });

  it("sanitizes server names and captured diagnostics across all reconnect notifications", async () => {
    const rawName = "demo\x1b[2J\x1b]52;c;c2VjcmV0\x07\nsrv";
    const disabledName = "off\x1b[2J\x1b]52;c;c2VjcmV0\x07\nsrv";
    const missingName = "missing\x1b[2J\x1b]52;c;c2VjcmV0\x07\nsrv";
    const definition = { command: "node" };
    const { host, state } = await createCommandFixture({
      programmaticConfig: true,
      config: {
        settings: {},
        mcpServers: {
          [rawName]: definition,
          [disabledName]: { command: "node", disabled: true },
        },
      },
    });
    const ctx = host.context;
    const makeConnection = (
      status: ServerConnection["status"],
      tools: ServerConnection["tools"] = [],
    ): ServerConnection => ({
      client: new Client({ name: "test", version: "1.0.0" }),
      transport: InMemoryTransport.createLinkedPair()[0],
      definition,
      tools,
      resources: [],
      prompts: [],
      lastUsedAt: 0,
      status,
    });

    const connect = vi.spyOn(state.manager, "connect");
    vi.spyOn(state.manager, "close").mockResolvedValue();

    await reconnectServer(state, ctx, missingName);
    await reconnectServers(state, ctx, missingName);
    await reconnectServer(state, ctx, disabledName);
    connect.mockRejectedValueOnce(new Error("stderr \x1b]52;c;clipboard-secret\x07server failed"));
    await reconnectServer(state, ctx, rawName);
    connect.mockResolvedValueOnce(makeConnection("needs-auth"));
    await reconnectServer(state, ctx, rawName, false);
    connect.mockResolvedValueOnce(makeConnection("needs-auth"));
    await reconnectServer(state, ctx, rawName, true);
    const connected = makeConnection("connected", [
      { name: "ping", description: "Ping", inputSchema: { type: "object" } },
      { name: "", description: "Unnamed", inputSchema: { type: "object" } },
    ]);
    connect.mockResolvedValueOnce(connected);
    await reconnectServer(state, ctx, rawName);
    connect.mockResolvedValueOnce(connected);
    await reconnectServers(state, ctx);

    const messages = ctx.ui.notify.mock.calls.map(([message]) => message);
    expect(messages).toEqual([
      'Server "missing srv" not found in config',
      'Server "missing srv" not found in config',
      "MCP: off srv is disabled. Run /mcp enable off srv.",
      "MCP: Failed to reconnect to demo srv: stderr server failed",
      "MCP: demo srv requires OAuth. Run /mcp-auth demo srv first.",
      "MCP: demo srv still requires OAuth after authentication. The server rejected the newly exchanged credentials; check the server's OAuth or account access.",
      "MCP: Reconnected to demo srv (2 tools, 0 resources)",
      "MCP: demo srv - 1 tools skipped",
      "MCP: Reconnected 1 server: demo srv (2 tools, 0 resources, 1 tools skipped)",
    ]);
    for (const message of messages) {
      expect(message).not.toMatch(/[\x1b\x07\r\n]|c2VjcmV0|clipboard-secret/);
    }
  });

  it.each<
    readonly [
      string,
      (
        state: ReturnType<typeof createTestState>,
        ctx: Awaited<ReturnType<typeof createPanelHost>>["context"],
      ) => Promise<unknown>,
    ]
  >([
    ["showDoctor", (state, ctx) => showDoctor(state, ctx, {}, "toString")],
    ["showTools", (state, ctx) => showTools(state, ctx, "toString")],
    ["reconnectServer", (state, ctx) => reconnectServer(state, ctx, "toString")],
    ["reconnectServers", (state, ctx) => reconnectServers(state, ctx, "toString")],
  ])("treats an inherited property as unknown in targeted %s", async (_label, run) => {
    const { host, state } = await createCommandFixture({
      config: { mcpServers: {} },
      programmaticConfig: true,
    });
    await run(state, host.context);
    expect(host.context.ui.notify).toHaveBeenCalledExactlyOnceWith(
      'Server "toString" not found in config',
      "error",
    );
  });

  it("sanitizes names and remote prompt metadata without changing printable spacing", async () => {
    const name = "docs\x1b[2J\nserver";
    const { host, state } = await createCommandFixture({
      config: { mcpServers: { [name]: { command: "node" } } },
      programmaticConfig: true,
      toolMetadata: new Map([
        [name, [{ name: "query\x07\nresults", originalName: "query", description: "Query" }]],
      ]),
      promptMetadata: new Map([
        [
          name,
          [
            {
              serverName: name,
              originalName: "guide",
              commandName: "guide\x1b[2J",
              description: "See  the guide",
              arguments: [{ name: "topic\nname", required: true }],
            },
          ],
        ],
      ]),
      configErrors: [
        {
          severity: "warning",
          kind: "invalid_server",
          filePath: "/tmp/mcp.json",
          message: "config\x1b]0;hidden title\x07\nissue",
        },
      ],
    });
    const ctx = host.context;
    await showStatus(state, ctx);
    await showDoctor(state, ctx);
    await showTools(state, ctx, name);
    await showPrompts(state, ctx);

    const messages = ctx.ui.notify.mock.calls.map(([message]) => message);
    expect(messages).toHaveLength(4);
    for (const message of messages) {
      expect(message).toContain("docs server");
      expect(message).not.toMatch(/[\x1b\x07]|^server|hidden title/m);
    }
    expect(messages[0]).toContain("[warning] config issue");
    expect(messages[1]).toContain("docs server: cached");
    expect(messages[2]).toContain("  query results (");
    expect(messages[3]).toContain("  /guide <topic name>\n      See  the guide");
  });
});
