import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
} from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { McpAdapterHost } from "../host-contract.ts";
import { executeGateway } from "../host-gateway.ts";
import { executeCall } from "../proxy-call.ts";
import { toolCallResult } from "../proxy-call-result.ts";
import { executeConnect, prepareMcpConnection } from "../proxy-connection.ts";
import type { McpExtensionState } from "../state.ts";
import { trackToolTransportFailure } from "../tool-transport.ts";
import { firstText, proxyRuntimeState } from "./fixtures/proxy-runtime.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";

const call = { toolName: "tool", serverOverride: "demo" };
const schema = { type: "object" as const, properties: { query: { type: "string" } } };

async function outputDirectory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "proxy-call-connect-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function gateway(state: McpExtensionState) {
  const host = await createTestExtensionContext();
  onTestFinished(() => host.dispose());
  const adapter: McpAdapterHost = {
    state,
    owner: state.owner,
    initPromise: null,
    config: state.config,
    configPath: undefined,
    programmaticConfig: true,
    directToolsFrozen: false,
    syncToolSurface: vi.fn<() => void>(),
    applyDirectToolConfigChanges: () => undefined,
    setServerDisabled: async () => ({ applied: false }),
    syncWorkingDirectory: vi.fn<McpAdapterHost["syncWorkingDirectory"]>(async (ctx) => ctx),
    ensureCommandState: async () => state,
    getToolState: async () => state,
  };
  return {
    host,
    adapter,
    run: (params: Record<string, unknown>) =>
      executeGateway(host.api, adapter, {}, [
        "proxy-call-connect",
        params,
        undefined,
        undefined,
        host.runner.createToolContext("proxy-call-connect", undefined),
      ]),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("proxy call capture, errors, and UI lifecycle", () => {
  it.each(["inline", "oversized"] as const)(
    "keeps %s completed outcomes recoverable without replaying the tool call",
    async (size) => {
      const large = size === "oversized";
      const structuredContent = { marker: "recover me", data: "é".repeat(large ? 1000 : 2) };
      const { state, connection } = await proxyRuntimeState({
        result: { content: [], structuredContent },
      });
      state.outputDirectory = await outputDirectory();
      state.config.settings = { outputGuard: { detailsMaxBytes: 512 } };
      state.onToolCall = async (event) => {
        if (event.phase === "after") {
          throw new Error("capture store failed");
        }
      };
      const dispatch = vi.spyOn(connection.client, "callTool");
      const result = await executeCall(state, { ...call, identity: { toolCallId: "capture-id" } });
      expect(firstText(result)).toContain("retained outcome");
      expect(result.details).toMatchObject({
        error: "call_capture_failed",
        recovery: {
          phase: "after",
          toolCallId: "capture-id",
          result: large ? { omitted: true } : { structuredContent },
        },
      });
      const ref = result.details["resultRef"];
      assert.ok(typeof ref === "string");
      expect(await readFile(ref, "utf8")).toContain(structuredContent.data);
      expect(JSON.stringify(result.details).includes(structuredContent.data)).toBe(!large);
      expect(dispatch).toHaveBeenCalledOnce();
    },
  );

  it("preserves the primary protocol error if after-capture also fails", async () => {
    const { state, connection } = await proxyRuntimeState();
    state.onToolCall = async (event) => {
      if (event.phase === "after") {
        throw new Error("capture store failed");
      }
    };
    vi.spyOn(connection.client, "callTool").mockRejectedValue(
      new ProtocolError(ProtocolErrorCode.InvalidParams, "provider rejected input"),
    );
    const result = await executeCall(state, call);
    expect(result.details["error"]).toBe("call_failed");
    expect(firstText(result)).toContain("provider rejected input");
    expect(firstText(result)).not.toContain("retained outcome");
  });

  it.each(["abort", "before capture fails"] as const)(
    "closes a fresh UI before dispatch when %s",
    async (reason) => {
      const uiResourceUri = "ui://demo/view";
      const { state, connection } = await proxyRuntimeState({
        uiResourceUri,
        readResource: () => ({
          contents: [
            { uri: uiResourceUri, mimeType: "text/html;profile=mcp-app", text: "<p>Demo</p>" },
          ],
        }),
      });
      state.outputDirectory = await outputDirectory();
      state.config.settings = { uiViewer: "browser" };
      const controller = new AbortController();
      let opened = false;
      state.onToolCall = async (event) => {
        if (event.phase !== "before") {
          return;
        }
        opened = state.uiServer !== null;
        if (reason === "abort") {
          controller.abort(new Error("cancelled before dispatch"));
        } else {
          throw new Error("before capture failed");
        }
      };
      onTestFinished(() => state.uiServer?.close());
      const dispatch = vi.spyOn(connection.client, "callTool");
      const result = await executeCall(state, { ...call, signal: controller.signal });
      expect(opened).toBe(true);
      expect(dispatch).not.toHaveBeenCalled();
      expect(state.uiServer).toBeNull();
      expect(result.details["error"]).toBe(reason === "abort" ? "aborted" : "call_capture_failed");
    },
  );

  it("includes the request timeout hint for an unwrapped interrupted SDK timeout", async () => {
    const { state, connection } = await proxyRuntimeState();
    vi.spyOn(state.manager, "getRequestOptions").mockReturnValue({ timeout: 3500 });
    vi.spyOn(connection.client, "callTool").mockImplementation(() =>
      trackToolTransportFailure(
        "https://example.test/mcp",
        { method: "POST", headers: { "Mcp-Method": "tools/call" } },
        async () => {
          throw new SdkError(SdkErrorCode.RequestTimeout, "SDK timed out");
        },
      ).then(() => {
        throw new Error("Unexpected response");
      }),
    );
    const result = await executeCall(state, call);
    expect(result.details["error"]).toBe("ambiguous_outcome");
    expect(firstText(result)).toContain("timed out after 3500ms");
    expect(firstText(result)).toContain("requestTimeoutMs");
  });

  it("displays expected parameters when only stderr mentions the output schema", async () => {
    const { state, connection } = await proxyRuntimeState();
    connection.getStderrTail = () => "output schema compilation was successful";
    vi.spyOn(connection.client, "callTool").mockImplementation(async () => {
      connection.status = "closed";
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "incorrect query");
    });
    const result = await executeCall(state, call);
    expect(firstText(result)).toContain("Expected parameters:");
    expect(result.details["stderr"]).toContain("output schema");
  });

  it("renders validation hints and UI status on errors with rendered-only diagnostics", async () => {
    const result = await toolCallResult(
      {
        isError: true,
        contents: [{ uri: "demo://diagnostic", text: "Missing required argument: query" }],
        structuredContent: { code: "missing_query" },
      },
      {
        target: { inputSchema: schema },
        uiSummary: { message: "Interactive UI is open.", uiOpen: true },
        detailsBase: { server: "demo", tool: "tool" },
        outputGuardOptions: { outputDirectory: await outputDirectory() },
      },
    );
    const text = result.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n");
    expect(text).toContain("Expected parameters:");
    expect(text).toContain("Interactive UI is open.");
    expect(text).toContain("missing_query");
  });

  it("points to the persistence error when truncated diagnostics cannot be written", async () => {
    const { state, connection } = await proxyRuntimeState();
    state.outputDirectory = join(await outputDirectory(), "not-a-directory");
    await writeFile(state.outputDirectory, "occupied");
    state.config.settings = { outputGuard: { maxBytes: 160 } };
    vi.spyOn(connection.client, "callTool").mockRejectedValue(new Error("failed ".repeat(100)));
    const result = await executeCall(state, call);
    expect(result.details["message"]).toBe("output truncated; see outputGuard.writeError");
    expect(result.details["outputGuard"]).toHaveProperty(
      "writeError",
      expect.stringContaining("EEXIST"),
    );
    expect(result.details["outputGuard"]).not.toHaveProperty("fullOutputPath");
  });
});

describe("proxy connect and config lifecycle races", () => {
  it("rejects closed connections without publishing a catalog or syncing the tool surface", async () => {
    const { state, connection } = await proxyRuntimeState();
    const { adapter, run } = await gateway(state);
    state.toolMetadata.delete("demo");
    const closed = { ...connection, status: "closed" as const };
    vi.spyOn(state.manager, "reconnect").mockResolvedValue(closed);
    const notify = vi.fn<NonNullable<McpExtensionState["onToolMetadataUpdated"]>>();
    state.onToolMetadataUpdated = notify;
    const result = await run({ action: "connect", server: "demo" });
    expect(result.details["error"]).toBe("connect_failed");
    expect(state.toolMetadata.has("demo")).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(adapter.syncToolSurface).not.toHaveBeenCalled();
  });

  it.each(["caller", "owner"] as const)(
    "reports %s cancellation during connect without recording a failure",
    async (cancel) => {
      const { state, connection } = await proxyRuntimeState();
      const { host } = await gateway(state);
      state.ui = host.context.ui;
      state.config.settings = { showStatusIcon: false, mcpFooterStatus: "off" };
      const status = vi.spyOn(state.ui, "setStatus");
      const controller = new AbortController();
      vi.spyOn(state.manager, "reconnect").mockImplementation(async () => {
        if (cancel === "owner") {
          await state.owner.stop("owner cancelled");
        } else {
          controller.abort(new Error("caller cancelled"));
        }
        return connection;
      });
      await expect(
        executeConnect(state, { serverName: "demo", signal: controller.signal }),
      ).resolves.toMatchObject({
        details: { error: "aborted", message: `${cancel} cancelled` },
      });
      expect(state.failureMessages.has("demo")).toBe(false);
      expect(status).toHaveBeenCalledTimes(cancel === "owner" ? 1 : 2);
    },
  );

  it.each(["connect", "call"] as const)(
    "%s uses the current config after awaited connection work",
    async (mode) => {
      const { state, connection } = await proxyRuntimeState();
      const run = async () =>
        mode === "connect"
          ? executeConnect(state, { serverName: "demo" })
          : (await prepareMcpConnection(state, "demo")).error;
      const definition = connection.definition;
      const reconnect = vi.spyOn(state.manager, "reconnect");
      for (const disabled of [false, true]) {
        state.config.mcpServers["demo"] = definition;
        const change = () => {
          if (disabled) {
            state.config.mcpServers["demo"] = { ...definition, disabled: true };
          } else {
            delete state.config.mcpServers["demo"];
          }
        };
        reconnect.mockImplementation(async () => {
          change();
          return connection;
        });
        if (mode === "call") {
          state.staleCachedServers?.add("demo");
          state.onToolMetadataUpdated = change;
        }
        expect((await run())?.details["error"]).toBe(
          disabled ? "server_disabled" : "server_not_found",
        );
      }
    },
  );

  it("returns the replacement connection published during stale catalog refresh", async () => {
    const { state, connection } = await proxyRuntimeState();
    const replacement = { ...connection };
    const current = vi.spyOn(state.manager, "getConnection");
    state.staleCachedServers?.add("demo");
    state.onToolMetadataUpdated = () => {
      current.mockReturnValue(replacement);
    };
    const prepared = await prepareMcpConnection(state, "demo");
    expect(prepared.connection).toBe(replacement);
  });
});
