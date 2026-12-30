import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client,
  InMemoryTransport,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UrlElicitationRequiredError,
  type JSONRPCMessage,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionDisposal } from "../../connection-disposal.ts";
import { StdioDiagnostics } from "../../connection-stdio.ts";
import { logger } from "../../logger.ts";
import { createOAuthRuntime, getRuntimeState, shutdownOAuth } from "../../mcp-oauth-runtime.ts";
import { McpServerManager, type ServerConnection } from "../../server-manager.ts";
import { formatFailureSummary, inspectionStatus } from "../../server-status.ts";
import { withSessionRecovery } from "../../session-recovery.ts";
import type { McpConfig, ServerDefinition } from "../../types.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { createCallbackHttpFixture } from "./fixtures/callback-http.ts";

type RequestHandler = (
  method: string,
  params: Record<string, unknown>,
  id: string | number,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

interface InMemoryPeerOptions {
  capabilities?: Record<string, unknown>;
  onRequest?: RequestHandler;
  onResponse?: (id: string | number, payload: Record<string, unknown>) => void;
}

interface InMemoryPeer {
  clientTransport: InMemoryTransport;
  serverTransport: InMemoryTransport;
  notify: (method: string, params?: Record<string, unknown>) => Promise<void>;
  request: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function createInMemoryPeer(options: InMemoryPeerOptions = {}): InMemoryPeer {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const capabilities = options.capabilities ?? {
    tools: {},
    resources: {},
    prompts: {},
    completions: {},
  };
  let nextId = 1;
  const pendingReplies = new Map<string, (payload: Record<string, unknown>) => void>();

  Object.assign(serverTransport, {
    onmessage: (message: JSONRPCMessage) => {
      if (!isObjectRecord(message)) {
        return;
      }
      if ("id" in message && !("method" in message)) {
        const key = String(message.id);
        const resolver = pendingReplies.get(key);
        pendingReplies.delete(key);
        if (resolver) {
          resolver(message);
        }
        if (typeof message.id === "string" || typeof message.id === "number") {
          options.onResponse?.(message.id, message);
        }
        return;
      }
      if (!("id" in message) || !("method" in message) || typeof message.method !== "string") {
        return;
      }
      const id = message.id;
      if (typeof id !== "string" && typeof id !== "number") {
        return;
      }
      const method = message.method;
      const params = isObjectRecord(message.params) ? message.params : {};
      void Promise.resolve()
        .then(async (): Promise<Record<string, unknown>> => {
          if (options.onRequest) {
            return await options.onRequest(method, params, id);
          }
          return defaultPeerReply(method, capabilities);
        })
        .then(
          (result) => serverTransport.send({ jsonrpc: "2.0", id, result }),
          (error: unknown) => {
            const text = error instanceof Error ? error.message : String(error);
            return serverTransport.send({
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: text },
            });
          },
        )
        .catch(() => undefined);
    },
  });

  return {
    clientTransport,
    serverTransport,
    notify: async (method, params = {}) => {
      await serverTransport.send({ jsonrpc: "2.0", method, params });
    },
    request: async (method, params) => {
      const id = `srv-${nextId++}`;
      const deferred = Promise.withResolvers<Record<string, unknown>>();
      pendingReplies.set(id, deferred.resolve);
      await serverTransport.send({ jsonrpc: "2.0", id, method, params });
      return await deferred.promise;
    },
    close: async () => {
      await serverTransport.close();
      await clientTransport.close();
    },
  };
}

function defaultPeerReply(
  method: string,
  capabilities: Record<string, unknown>,
): Record<string, unknown> {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: "2025-11-25",
        capabilities,
        serverInfo: { name: "in-memory-peer", version: "1.0.0" },
      };
    case "tools/list":
      return { tools: [{ name: "ping", inputSchema: { type: "object" } }] };
    case "resources/list":
      return { resources: [{ uri: "file:///a", name: "a" }] };
    case "resources/templates/list":
      return { resourceTemplates: [] };
    case "prompts/list":
      return { prompts: [{ name: "hello" }] };
    case "prompts/get":
      return { messages: [{ role: "user", content: { type: "text", text: "hi" } }] };
    case "completion/complete":
      return { completion: { values: ["alpha"] } };
    case "resources/read":
      return { contents: [{ uri: "file:///a", text: "body" }] };
    case "ping":
      return {};
    default:
      return {};
  }
}

function createMockUi(selectImpl: () => Promise<string | undefined> = async () => "Open"): {
  select: ReturnType<typeof vi.fn<() => Promise<string | undefined>>>;
  input: ReturnType<typeof vi.fn<() => Promise<string | undefined>>>;
  notify: ReturnType<typeof vi.fn<(message: string, level?: "info" | "warning" | "error") => void>>;
} {
  return {
    select: vi.fn<() => Promise<string | undefined>>().mockImplementation(selectImpl),
    input: vi.fn<() => Promise<string | undefined>>().mockResolvedValue(undefined),
    notify: vi.fn<(message: string, level?: "info" | "warning" | "error") => void>(),
  };
}

const stdioDef: ServerDefinition = { command: "synthetic-stdio", protocolVersion: "legacy" };

describe("manager and session recovery hardening (R03-01..R03-17)", () => {
  let directory: string;
  const cleanups: Array<() => Promise<unknown>> = [];

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), "mcp-manager-hardening-")));
    vi.stubEnv("HOME", directory);
    vi.stubEnv("PI_CODING_AGENT_DIR", directory);
    vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", "memory");
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  function createManager(cwd?: string): McpServerManager {
    const manager = new McpServerManager(cwd);
    cleanups.push(() => manager.closeAll());
    return manager;
  }

  it("R03-01: isolates throwing connectionChangeListener and connectionStateListener independently", async () => {
    const manager = createManager();
    const peer = createInMemoryPeer();
    cleanups.push(peer.close);
    manager.setTransportHooks({
      createStdioTransport: () => peer.clientTransport,
    });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const stateEvents: string[] = [];
    manager.setConnectionChangeListener(() => {
      throw new Error("change listener failed");
    });
    manager.setConnectionStateListener((name) => {
      stateEvents.push(name);
      throw new Error("state listener failed");
    });

    const connection = await manager.connect("demo", stdioDef);
    expect(connection.status).toBe("connected");
    expect(stateEvents).toEqual(["demo"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("change listener failed"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("state listener failed"));

    expect(() => manager.retire("demo", connection)).not.toThrow();
    expect(stateEvents).toEqual(["demo", "demo"]);
  });

  it("R03-02: clears hook fetch while preserving and restoring runtime-level baseline fetch", () => {
    const manager = createManager();
    const defaultRuntime = createOAuthRuntime();
    cleanups.push(() => shutdownOAuth(defaultRuntime));
    manager.setOAuthRuntime(defaultRuntime);

    const hookFetch: typeof globalThis.fetch = async () => new Response("hook");
    manager.setTransportHooks({ fetch: hookFetch });
    expect(getRuntimeState(defaultRuntime).fetch).toBe(hookFetch);

    manager.setTransportHooks(undefined);
    expect(getRuntimeState(defaultRuntime).fetch).toBeUndefined();

    manager.setTransportHooks({ fetch: hookFetch });
    expect(getRuntimeState(defaultRuntime).fetch).toBe(hookFetch);

    manager.setTransportHooks({});
    expect(getRuntimeState(defaultRuntime).fetch).toBeUndefined();

    // Runtime-level fetch configured via createOAuthRuntime({ fetch }) must survive hook clears.
    const baselineFetch: typeof globalThis.fetch = async () => new Response("baseline");
    const runtimeWithFetch = createOAuthRuntime({ fetch: baselineFetch });
    cleanups.push(() => shutdownOAuth(runtimeWithFetch));
    manager.setOAuthRuntime(runtimeWithFetch);
    expect(getRuntimeState(runtimeWithFetch).fetch).toBe(baselineFetch);

    manager.setTransportHooks({});
    expect(getRuntimeState(runtimeWithFetch).fetch).toBe(baselineFetch);

    manager.setTransportHooks({ fetch: hookFetch });
    expect(getRuntimeState(runtimeWithFetch).fetch).toBe(hookFetch);

    manager.setTransportHooks(undefined);
    expect(getRuntimeState(runtimeWithFetch).fetch).toBe(baselineFetch);
  });

  it("R03-03: late-settling operations on a retired connection never refresh a replacement's lastUsedAt", async () => {
    const manager = createManager();
    const promptGate = Promise.withResolvers<undefined>();
    const completeGate = Promise.withResolvers<undefined>();
    const resourceGate = Promise.withResolvers<undefined>();
    const inFlightGate = Promise.withResolvers<undefined>();

    const peer1 = createInMemoryPeer({
      onRequest: async (method) => {
        if (method === "prompts/get") {
          await promptGate.promise;
        }
        if (method === "completion/complete") {
          await completeGate.promise;
        }
        if (method === "resources/read") {
          await resourceGate.promise;
        }
        return defaultPeerReply(method, {
          tools: {},
          resources: {},
          prompts: {},
          completions: {},
        });
      },
    });
    const peer2 = createInMemoryPeer();
    cleanups.push(peer1.close, peer2.close);

    let index = 0;
    manager.setTransportHooks({
      createStdioTransport: () => (index++ === 0 ? peer1.clientTransport : peer2.clientTransport),
    });

    const conn1 = await manager.connect("demo", stdioDef);
    const pendingPrompt = manager.getPrompt("demo", "hello");
    const pendingComplete = manager.complete("demo", {
      ref: { type: "ref/prompt", name: "hello" },
      argument: { name: "x", value: "" },
    });
    const pendingResource = manager.readResource("demo", "file:///a");
    const pendingInFlight = manager.withInFlight("demo", conn1, async () => {
      await inFlightGate.promise;
      return "done";
    });

    manager.retire("demo", conn1);
    const conn2 = await manager.connect("demo", stdioDef);
    const frozenTimestamp = 123_456;
    conn2.lastUsedAt = frozenTimestamp;

    promptGate.resolve(undefined);
    completeGate.resolve(undefined);
    resourceGate.resolve(undefined);
    inFlightGate.resolve(undefined);

    expect((await pendingPrompt).messages).toHaveLength(1);
    await expect(pendingComplete).resolves.toMatchObject({ completion: { values: ["alpha"] } });
    expect((await pendingResource).contents).toHaveLength(1);
    await expect(pendingInFlight).resolves.toBe("done");

    expect(conn2.lastUsedAt).toBe(frozenTimestamp);
  });

  it("R03-04: complete() enforces abort before the missing-completions fast path", async () => {
    const manager = createManager();
    const peer = createInMemoryPeer({ capabilities: { tools: {} } });
    cleanups.push(peer.close);
    manager.setTransportHooks({ createStdioTransport: () => peer.clientTransport });
    await manager.connect("demo", stdioDef);

    const params = {
      ref: { type: "ref/prompt" as const, name: "hello" },
      argument: { name: "q", value: "a" },
    };

    await expect(manager.complete("demo", params)).resolves.toEqual({
      completion: { values: [] },
    });

    const callerAbort = AbortSignal.abort(new Error("caller aborted complete"));
    await expect(manager.complete("demo", params, callerAbort)).rejects.toThrow(
      "caller aborted complete",
    );

    const runtimeController = new AbortController();
    manager.setRuntimeSignal(runtimeController.signal);
    runtimeController.abort(new Error("runtime aborted complete"));
    await expect(manager.complete("demo", params)).rejects.toThrow("runtime aborted complete");
  });

  it("R03-05: guards throwing metadataListChangedListener across tools, prompts, resources, and skills", async () => {
    const fixture = await createCallbackHttpFixture(directory, {
      legacy: true,
      inbound: true,
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: true },
        prompts: { listChanged: true },
      },
    });
    cleanups.push(fixture.close);
    const manager = createManager();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const seenReasons: string[] = [];
    manager.setMetadataListChangedListener((_name, reason) => {
      seenReasons.push(reason);
      throw new Error(`listener boom on ${reason}`);
    });

    await manager.connect("demo", fixture.definition);
    const connection = requireValue(manager.getConnection("demo"));
    fixture.updateCatalogs("fresh");
    fixture.notify("notifications/prompts/list_changed", {});
    fixture.notify("notifications/resources/list_changed", {});
    fixture.notify("notifications/tools/list_changed", {});

    await expect.poll(() => connection.prompts).toEqual([{ name: "fresh" }]);
    expect(connection.promptsInvalidated).toBe(false);
    expect(connection.promptDiscoveryFailed).toBe(false);

    await expect.poll(() => connection.resources).toEqual([{ uri: "file://fresh", name: "fresh" }]);
    // Throwing in resources-list-changed must not skip post-refresh skill rediscovery.
    await expect.poll(() => connection.skillDiscoveryFailed).toBe(false);

    await expect.poll(() => connection.tools.map((t) => t.name)).toEqual(["fresh"]);
    expect(seenReasons).toContain("prompts-list-changed");
    expect(seenReasons).toContain("resources-list-changed");
    expect(seenReasons).toContain("tools-list-changed");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("listener boom"));
  });

  it("R03-06: handleUrlElicitationRequired returns cancel cleanly when elicitationConfig is cleared mid-flow", async () => {
    const manager = createManager();
    const opened: string[] = [];
    const ui = createMockUi(async () => {
      manager.setElicitationConfig(undefined);
      return "Open";
    });
    manager.setElicitationConfig({
      allowUrl: true,
      ui,
      openBrowser: async (url) => {
        opened.push(url);
      },
    });

    const result = await manager.handleUrlElicitationRequired(
      "demo",
      new UrlElicitationRequiredError([
        { mode: "url", message: "First", elicitationId: "u1", url: "https://example.test/one" },
        { mode: "url", message: "Second", elicitationId: "u2", url: "https://example.test/two" },
      ]),
    );

    expect(result).toBe("cancel");
    expect(opened).toEqual(["https://example.test/one"]);
    expect(ui.select).toHaveBeenCalledTimes(1);
  });

  it("R03-07: late onUrlAccepted from a retired connection cannot repopulate acceptedUrlElicitations for replacement", async () => {
    const manager = createManager();
    const browserGate = Promise.withResolvers<undefined>();
    const browserStarted = Promise.withResolvers<undefined>();
    const ui = createMockUi(async () => "Open");

    let openCall = 0;
    manager.setElicitationConfig({
      allowUrl: true,
      ui,
      openBrowser: async () => {
        openCall += 1;
        if (openCall === 1) {
          browserStarted.resolve(undefined);
          await browserGate.promise;
        }
      },
    });

    const peer1 = createInMemoryPeer();
    const peer2 = createInMemoryPeer();
    cleanups.push(peer1.close, peer2.close);
    let transportIndex = 0;
    manager.setTransportHooks({
      createStdioTransport: () =>
        transportIndex++ === 0 ? peer1.clientTransport : peer2.clientTransport,
    });

    const conn1 = await manager.connect("demo", stdioDef);
    const elicitationReply = peer1.request("elicitation/create", {
      mode: "url",
      message: "Sign in on old connection",
      elicitationId: "stale-elicit-id",
      url: "https://example.test/old",
    });

    await browserStarted.promise;
    // Retiring calls clearServer("demo"), bumping the per-server elicitation generation before conn2 connects.
    manager.retire("demo", conn1);
    await manager.connect("demo", stdioDef);

    // Now the old connection's browser open finishes and invokes onUrlAccepted("stale-elicit-id").
    browserGate.resolve(undefined);
    await elicitationReply;

    // A completion notification on the replacement connection for the stale ID must not fire a notify.
    await peer2.notify("notifications/elicitation/complete", { elicitationId: "stale-elicit-id" });
    await requireValue(manager.getConnection("demo")).client.ping();

    const completedNotifications = ui.notify.mock.calls.filter(([message]) =>
      message.includes("MCP browser interaction for demo completed"),
    );
    expect(completedNotifications).toHaveLength(0);
  });

  it("R03-07b: equivalent setElicitationConfig objects during reconcile do not invalidate live connections", async () => {
    const manager = createManager();
    const ui = createMockUi(async () => "Open");
    const openBrowser = async () => {};
    const runtimeController = new AbortController();
    manager.setElicitationConfig({
      allowUrl: true,
      ui,
      openBrowser,
      signal: runtimeController.signal,
    });

    const peer = createInMemoryPeer();
    cleanups.push(peer.close);
    manager.setTransportHooks({ createStdioTransport: () => peer.clientTransport });
    await manager.connect("demo", stdioDef);

    // Simulate host-reconcile passing a brand new equivalent config object literal.
    manager.setElicitationConfig({
      allowUrl: true,
      ui,
      openBrowser,
      signal: runtimeController.signal,
    });

    const reply = await peer.request("elicitation/create", {
      mode: "url",
      message: "Sign in after reconcile",
      elicitationId: "post-reconcile-id",
      url: "https://example.test/reconcile",
    });
    expect(reply).toMatchObject({ result: { action: "accept" } });

    await peer.notify("notifications/elicitation/complete", {
      elicitationId: "post-reconcile-id",
    });
    await requireValue(manager.getConnection("demo")).client.ping();
    expect(
      ui.notify.mock.calls.filter(([msg]) =>
        msg.includes("MCP browser interaction for demo completed"),
      ),
    ).toHaveLength(1);
  });

  it("R03-08b: preserves early completion for URL #1 arriving while prompting URL #2 without leaking", async () => {
    const manager = createManager();
    const peer = createInMemoryPeer();
    cleanups.push(peer.close);
    manager.setTransportHooks({ createStdioTransport: () => peer.clientTransport });

    const secondPromptStarted = Promise.withResolvers<undefined>();
    const secondPromptDecision = Promise.withResolvers<string | undefined>();
    let selectCall = 0;
    const ui = createMockUi(async () => {
      selectCall += 1;
      if (selectCall === 1) {
        return "Open";
      }
      if (selectCall === 2) {
        secondPromptStarted.resolve(undefined);
        return await secondPromptDecision.promise;
      }
      if (selectCall === 3) {
        return "Open";
      }
      return "Decline";
    });
    manager.setElicitationConfig({ allowUrl: true, ui, openBrowser: async () => {} });
    await manager.connect("demo", stdioDef);

    // Case 1: URL #1 completes while URL #2 is being prompted, then URL #2 is accepted.
    const acceptedFlow = manager.handleUrlElicitationRequired(
      "demo",
      new UrlElicitationRequiredError([
        { mode: "url", message: "First", elicitationId: "early-1", url: "https://example.test/1" },
        { mode: "url", message: "Second", elicitationId: "early-2", url: "https://example.test/2" },
      ]),
    );
    await secondPromptStarted.promise;
    await peer.notify("notifications/elicitation/complete", { elicitationId: "early-1" });
    await requireValue(manager.getConnection("demo")).client.ping();
    // Not notified yet while URL #2 is still pending.
    expect(
      ui.notify.mock.calls.filter(([msg]) =>
        msg.includes("MCP browser interaction for demo completed"),
      ),
    ).toHaveLength(0);

    secondPromptDecision.resolve("Open");
    await expect(acceptedFlow).resolves.toBe("accept");

    // Early completion for early-1 is delivered immediately upon commit.
    expect(
      ui.notify.mock.calls.filter(([msg]) =>
        msg.includes("MCP browser interaction for demo completed"),
      ),
    ).toHaveLength(1);

    // A duplicate completion for early-1 must NOT fire again (proving no ID leak).
    await peer.notify("notifications/elicitation/complete", { elicitationId: "early-1" });
    await peer.notify("notifications/elicitation/complete", { elicitationId: "early-2" });
    await requireValue(manager.getConnection("demo")).client.ping();
    expect(
      ui.notify.mock.calls.filter(([msg]) =>
        msg.includes("MCP browser interaction for demo completed"),
      ),
    ).toHaveLength(2);

    // Case 2: URL #1 completes while URL #2 is declined -> early completion is discarded.
    const declinedFlow = manager.handleUrlElicitationRequired(
      "demo",
      new UrlElicitationRequiredError([
        { mode: "url", message: "First", elicitationId: "drop-1", url: "https://example.test/1" },
        { mode: "url", message: "Second", elicitationId: "drop-2", url: "https://example.test/2" },
      ]),
    );
    await expect(declinedFlow).resolves.toBe("decline");
    await peer.notify("notifications/elicitation/complete", { elicitationId: "drop-1" });
    await requireValue(manager.getConnection("demo")).client.ping();
    expect(
      ui.notify.mock.calls.filter(([msg]) =>
        msg.includes("MCP browser interaction for demo completed"),
      ),
    ).toHaveLength(2);
  });

  it.each(["accept", "decline", "cancel"] as const)(
    "R03-08c: handles completion during browser launch when the batch ends in %s",
    async (outcome) => {
      const manager = createManager();
      const peer = createInMemoryPeer();
      cleanups.push(peer.close);
      manager.setTransportHooks({ createStdioTransport: () => peer.clientTransport });

      const firstUrl = {
        mode: "url" as const,
        message: "First",
        elicitationId: "launch-1",
        url: "https://example.test/1",
      };
      const elicitations = [firstUrl];
      if (outcome === "decline") {
        elicitations.push({
          ...firstUrl,
          message: "Second",
          elicitationId: "launch-2",
          url: "https://example.test/2",
        });
      }
      const decisions = ["Open", outcome === "decline" ? "Decline" : "Cancel"];
      const ui = createMockUi(async () => decisions.shift());
      const completionCount = () =>
        ui.notify.mock.calls.filter(([msg]) =>
          msg.includes("MCP browser interaction for demo completed"),
        ).length;
      const completionHandled = Promise.withResolvers<undefined>();
      const launch = Promise.withResolvers<undefined>();
      const sendCompletion = async () => {
        await peer.notify("notifications/elicitation/complete", {
          elicitationId: firstUrl.elicitationId,
        });
        await requireValue(manager.getConnection("demo")).client.ping();
      };
      manager.setElicitationConfig({
        allowUrl: true,
        ui,
        openBrowser: async () => {
          await sendCompletion();
          completionHandled.resolve(undefined);
          await launch.promise;
        },
      });
      await manager.connect("demo", stdioDef);
      const flow = manager.handleUrlElicitationRequired(
        "demo",
        new UrlElicitationRequiredError(elicitations),
      );

      await completionHandled.promise;
      const countBeforeCommit = completionCount();
      if (outcome === "cancel") {
        launch.reject(new Error("browser launch failed"));
      } else {
        launch.resolve(undefined);
      }
      await expect(flow).resolves.toBe(outcome);
      expect(countBeforeCommit).toBe(0);
      const expectedCount = outcome === "accept" ? 1 : 0;
      expect(completionCount()).toBe(expectedCount);
      await sendCompletion();
      expect(completionCount()).toBe(expectedCount);
    },
  );

  it("R03-08: multi-URL elicitation commits accepted IDs only when every URL is accepted", async () => {
    const manager = createManager();
    const decisions = ["Open", "Decline"];
    const ui = createMockUi(async () => decisions.shift());
    manager.setElicitationConfig({
      allowUrl: true,
      ui,
      openBrowser: async () => {},
    });

    const peer = createInMemoryPeer();
    cleanups.push(peer.close);
    manager.setTransportHooks({ createStdioTransport: () => peer.clientTransport });
    await manager.connect("demo", stdioDef);

    const partial = await manager.handleUrlElicitationRequired(
      "demo",
      new UrlElicitationRequiredError([
        {
          mode: "url",
          message: "First",
          elicitationId: "partial-1",
          url: "https://example.test/1",
        },
        {
          mode: "url",
          message: "Second",
          elicitationId: "partial-2",
          url: "https://example.test/2",
        },
      ]),
    );
    expect(partial).toBe("decline");

    // First URL was opened before second was declined; its ID must NOT be committed.
    await peer.notify("notifications/elicitation/complete", { elicitationId: "partial-1" });
    await requireValue(manager.getConnection("demo")).client.ping();
    expect(
      ui.notify.mock.calls.filter(([msg]) =>
        msg.includes("MCP browser interaction for demo completed"),
      ),
    ).toHaveLength(0);

    // When all URLs are accepted, their IDs ARE committed.
    decisions.push("Open", "Open");
    const full = await manager.handleUrlElicitationRequired(
      "demo",
      new UrlElicitationRequiredError([
        { mode: "url", message: "First", elicitationId: "full-1", url: "https://example.test/1" },
        { mode: "url", message: "Second", elicitationId: "full-2", url: "https://example.test/2" },
      ]),
    );
    expect(full).toBe("accept");

    await peer.notify("notifications/elicitation/complete", { elicitationId: "full-1" });
    await peer.notify("notifications/elicitation/complete", { elicitationId: "full-2" });
    await requireValue(manager.getConnection("demo")).client.ping();
    expect(
      ui.notify.mock.calls.filter(([msg]) =>
        msg.includes("MCP browser interaction for demo completed"),
      ),
    ).toHaveLength(2);
  });

  it("R03-10: createClient does not claim client into disposal when handler registration throws", async () => {
    const manager = createManager();
    const ui = createMockUi();
    manager.setElicitationConfig({ allowUrl: true, ui });
    const ownSpy = vi.spyOn(ConnectionDisposal.prototype, "own");
    vi.spyOn(Client.prototype, "setRequestHandler").mockImplementationOnce(() => {
      throw new Error("elicitation handler registration failed");
    });

    await expect(manager.connect("demo", stdioDef)).rejects.toThrow(
      "elicitation handler registration failed",
    );
    expect(ownSpy).not.toHaveBeenCalled();
  });

  it("R03-11: createClient failure invalidates cached stdioSecrets", async () => {
    const manager = createManager(directory);
    const counterPath = join(directory, "secret-counter.txt");
    const secretScript = `const fs=require("node:fs");const p=${JSON.stringify(counterPath)};const n=(fs.existsSync(p)?Number(fs.readFileSync(p,"utf8")):0)+1;fs.writeFileSync(p,String(n));process.stdout.write("tok-"+n);`;
    const secretDef: ServerDefinition = {
      command: "synthetic-stdio",
      protocolVersion: "legacy",
      env: { API_TOKEN: `!${process.execPath} -e ${JSON.stringify(secretScript)}` },
    };

    const peer1 = createInMemoryPeer();
    const peer2 = createInMemoryPeer();
    cleanups.push(peer1.close, peer2.close);
    let transportIndex = 0;
    manager.setTransportHooks({
      createStdioTransport: () =>
        transportIndex++ === 0 ? peer1.clientTransport : peer2.clientTransport,
    });

    // First connect resolves and caches the command secret (count = 1).
    const conn1 = await manager.connect("demo", secretDef);
    expect(await readFile(counterPath, "utf8")).toBe("1");

    // Retire without clearing secrets; then fail inside createClient() on next connect.
    manager.retire("demo", conn1);
    manager.setElicitationConfig({ allowUrl: true, ui: createMockUi() });
    vi.spyOn(Client.prototype, "setRequestHandler").mockImplementationOnce(() => {
      throw new Error("createClient handler boom");
    });
    await expect(manager.connect("demo", secretDef)).rejects.toThrow("createClient handler boom");

    // Because createClient() ran inside the guarded try block, stdioSecrets was invalidated,
    // so the subsequent connect re-executes the command secret (count = 2).
    manager.setElicitationConfig(undefined);
    await manager.connect("demo", secretDef);
    expect(await readFile(counterPath, "utf8")).toBe("2");
  });

  it("R03-12: failSetup records stderr, detaches diagnostics, releases client, and aggregates failure on callback drain timeout", async () => {
    const manager = createManager();
    const stuckCallback = Promise.withResolvers<undefined>();
    const callbackStarted = Promise.withResolvers<undefined>();
    const ownSpy = vi.spyOn(ConnectionDisposal.prototype, "own");
    const detachSpy = vi.spyOn(StdioDiagnostics.prototype, "detach");
    const releaseSpy = vi.spyOn(ConnectionDisposal.prototype, "releaseWhenSettled");

    const peer = createInMemoryPeer({
      onRequest: (method) => {
        if (method === "tools/list") {
          const client = requireValue(ownSpy.mock.calls[0]?.[0]);
          client
            .ownCallback("elicitation callback", () => stuckCallback.promise)
            .catch(() => undefined);
          callbackStarted.resolve(undefined);
          throw new Error("setup tools/list failed");
        }
        return defaultPeerReply(method, { tools: {} });
      },
    });
    cleanups.push(async () => {
      stuckCallback.resolve(undefined);
      await peer.close();
    });

    manager.setTransportHooks({
      createStdioTransport: (input) => {
        input.onStderr?.("fatal stderr before drain timeout\n");
        return peer.clientTransport;
      },
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const connecting = manager.connect("demo", stdioDef);
    const settled = connecting.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    await callbackStarted.promise;
    await vi.advanceTimersByTimeAsync(30_000);

    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    assert(!outcome.ok);
    expect(outcome.error).toBeInstanceOf(Error);
    const err = outcome.error;
    assert(err instanceof Error);
    // StdioDiagnostics.report wraps AggregateError in Error with .cause = AggregateError.
    const aggregate = err instanceof AggregateError ? err : err.cause;
    expect(aggregate).toBeInstanceOf(AggregateError);
    assert(aggregate instanceof AggregateError);
    const messages = aggregate.errors.map((item: unknown) =>
      item instanceof Error ? item.message : String(item),
    );
    expect(messages.some((text) => text.includes("setup tools/list failed"))).toBe(true);
    expect(messages.some((text) => text.includes("timed out draining"))).toBe(true);
    expect(manager.getStderrTail("demo")).toContain("fatal stderr before drain timeout");
    expect(detachSpy).toHaveBeenCalled();
    expect(releaseSpy).toHaveBeenCalled();

    // Release hung callback so afterEach closeAll drains cleanly.
    stuckCallback.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
  });

  it("R03-12b: failSetup preserves both client.close() failure and callback drain timeout", async () => {
    const manager = createManager();
    const stuckCallback = Promise.withResolvers<undefined>();
    const callbackStarted = Promise.withResolvers<undefined>();
    const ownSpy = vi.spyOn(ConnectionDisposal.prototype, "own");

    const peer = createInMemoryPeer({
      onRequest: (method) => {
        if (method === "tools/list") {
          const client = requireValue(ownSpy.mock.calls[0]?.[0]);
          client
            .ownCallback("elicitation callback", () => stuckCallback.promise)
            .catch(() => undefined);
          vi.spyOn(client, "close").mockRejectedValueOnce(new Error("transport close exploded"));
          callbackStarted.resolve(undefined);
          throw new Error("setup tools/list failed");
        }
        return defaultPeerReply(method, { tools: {} });
      },
    });
    cleanups.push(async () => {
      stuckCallback.resolve(undefined);
      await peer.close();
    });

    manager.setTransportHooks({
      createStdioTransport: () => peer.clientTransport,
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const settled = manager.connect("demo", stdioDef).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    await callbackStarted.promise;
    await vi.advanceTimersByTimeAsync(30_000);

    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    assert(!outcome.ok);
    const err = outcome.error;
    assert(err instanceof Error);
    const aggregate = err instanceof AggregateError ? err : err.cause;
    expect(aggregate).toBeInstanceOf(AggregateError);
    assert(aggregate instanceof AggregateError);
    const messages = aggregate.errors.map((item: unknown) =>
      item instanceof Error ? item.message : String(item),
    );
    expect(messages.some((text) => text.includes("setup tools/list failed"))).toBe(true);
    expect(messages.some((text) => text.includes("transport close exploded"))).toBe(true);
    expect(messages.some((text) => text.includes("timed out draining"))).toBe(true);

    stuckCallback.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
  });

  it("R03-13: prepare() abort after stdio transport creation records stderr tail and detaches diagnostics", async () => {
    const manager = createManager();
    const detachSpy = vi.spyOn(StdioDiagnostics.prototype, "detach");
    const controller = new AbortController();
    const peer = createInMemoryPeer();
    cleanups.push(peer.close);

    manager.setTransportHooks({
      createStdioTransport: (input) => {
        input.onStderr?.("stdio prepare failure output\n");
        controller.abort(new Error("aborted right after transport creation"));
        return peer.clientTransport;
      },
    });

    await expect(manager.connect("demo", stdioDef, controller.signal)).rejects.toThrow(
      "aborted right after transport creation",
    );
    expect(manager.getStderrTail("demo")).toBe("stdio prepare failure output");
    expect(detachSpy).toHaveBeenCalledTimes(1);
  });

  it("R03-14: hasFreshOAuthCredentials honors AbortSignal and RecoveryAttempt.reconnect forwards signal", async () => {
    const manager = createManager();
    const stale: ServerConnection = {
      client: new Client({ name: "oauth-abort-test", version: "1" }),
      transport: new StreamableHTTPClientTransport(new URL("https://example.test/mcp")),
      definition: { url: "https://example.test/mcp" },
      tools: [],
      resources: [],
      prompts: [],
      lastUsedAt: Date.now(),
      status: "needs-auth",
    };

    // Pre-aborted caller signal rejects immediately.
    await expect(
      manager.hasFreshOAuthCredentials(
        "demo",
        stale.definition,
        stale,
        AbortSignal.abort(new Error("oauth check cancelled")),
      ),
    ).rejects.toThrow("oauth check cancelled");

    // Aborting during async dynamic import races and rejects cleanly.
    const importController = new AbortController();
    const pendingImportCheck = manager.hasFreshOAuthCredentials(
      "demo",
      stale.definition,
      stale,
      importController.signal,
    );
    importController.abort(new Error("aborted during oauth import"));
    await expect(pendingImportCheck).rejects.toThrow("aborted during oauth import");

    // RecoveryAttempt.reconnect forwards this.deps.signal to manager.hasFreshOAuthCredentials.
    const recoveryController = new AbortController();
    vi.spyOn(manager, "getConnection").mockReturnValue(stale);
    const hasFreshSpy = vi
      .spyOn(manager, "hasFreshOAuthCredentials")
      .mockImplementation(async (_name, _def, _conn, sig) => {
        expect(sig).toBe(recoveryController.signal);
        recoveryController.abort(new Error("recovery signal aborted"));
        sig?.throwIfAborted();
        return false;
      });
    const config: McpConfig = { mcpServers: { demo: stale.definition } };

    await expect(
      withSessionRecovery(
        { manager, config, signal: recoveryController.signal },
        "demo",
        async () => "ok",
      ),
    ).rejects.toThrow("recovery signal aborted");
    expect(hasFreshSpy).toHaveBeenCalledWith(
      "demo",
      stale.definition,
      stale,
      recoveryController.signal,
    );
  });

  it("R03-15: empty string sessionId does not trigger HTTP 404 session-expired reconnect/replay", async () => {
    const manager = createManager();
    const connection: ServerConnection = {
      client: new Client({ name: "empty-session-id", version: "1" }),
      transport: new StreamableHTTPClientTransport(new URL("https://example.test/mcp"), {
        sessionId: "",
      }),
      definition: { url: "https://example.test/mcp" },
      tools: [],
      resources: [],
      prompts: [],
      lastUsedAt: Date.now(),
      status: "connected",
    };
    vi.spyOn(manager, "getConnection").mockReturnValue(connection);
    const reconnectSpy = vi.spyOn(manager, "reconnect");
    const config: McpConfig = { mcpServers: { demo: connection.definition } };
    const dispatch = vi
      .fn<() => Promise<string>>()
      .mockRejectedValue(
        new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "Not Found", { status: 404 }),
      );

    await expect(withSessionRecovery({ manager, config }, "demo", dispatch)).rejects.toThrow(
      "Not Found",
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(reconnectSpy).not.toHaveBeenCalled();
  });

  it("R03-16: inspectionStatus sanitizes and bounds failure messages via formatFailureSummary", () => {
    const longAnsiFailure = `\u001b[31m${"x".repeat(700)}\u001b[0m`;
    const expectedSummary = requireValue(formatFailureSummary(longAnsiFailure));
    expect(expectedSummary.length).toBe(500);
    expect(expectedSummary.endsWith("...")).toBe(true);

    const bounded = inspectionStatus("failed", 12, longAnsiFailure);
    expect(bounded).toEqual({
      status: `failed 12s ago — ${expectedSummary}`,
      statusIcon: "✗",
      failed: true,
    });

    const emptyAfterSanitize = inspectionStatus("failed", 7, "\u001b[31m\u001b[0m");
    expect(emptyAfterSanitize).toEqual({
      status: "failed 7s ago",
      statusIcon: "✗",
      failed: true,
    });
  });

  it("R03-17: withSessionRecovery returns a rejected Promise instead of throwing synchronously when recoveryFingerprint fails", async () => {
    const manager = createManager();
    delete process.env["R03_17_MISSING_CWD_ENV"];
    const config: McpConfig = {
      mcpServers: {
        demo: {
          command: "node",
          cwd: "${R03_17_MISSING_CWD_ENV}/subdir",
        },
      },
    };

    let resultPromise: Promise<string> | undefined;
    expect(() => {
      resultPromise = withSessionRecovery({ manager, config }, "demo", async () => "ok");
    }).not.toThrow();

    expect(resultPromise).toBeInstanceOf(Promise);
    await expect(requireValue(resultPromise)).rejects.toThrow(/R03_17_MISSING_CWD_ENV/);
  });
});
