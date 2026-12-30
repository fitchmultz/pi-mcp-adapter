import assert from "node:assert/strict";
import { hash } from "node:crypto";
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SUBSCRIPTION_ID_META_KEY } from "@modelcontextprotocol/client";
import {
  JSONRPCRequestSchema,
  SubscriptionsListenRequestSchema,
  type ServerCapabilitiesSchema,
} from "@modelcontextprotocol/core";
import type { z } from "zod";
import { ConnectionCatalogs } from "../../connection-catalogs.ts";
import { logger } from "../../logger.ts";
import * as metadataCache from "../../metadata-cache.ts";
import {
  computeServerHash,
  getMetadataCacheDiskRevision,
  loadMetadataCache,
  saveMetadataCache,
} from "../../metadata-cache.ts";
import { McpHostRuntime } from "../../host-runtime.ts";
import { executeCall } from "../../proxy-call.ts";
import { flushMetadataCache } from "../../init-metadata.ts";
import { registerServers } from "../../init-startup.ts";
import { computePriorDiscoveryKey, PRIOR_DISCOVERY_LEGACY_TTL_MS } from "../../prior-discovery.ts";
import { McpServerManager } from "../../server-manager.ts";
import { createActivationFixture } from "../fixtures/strict-activation-boundaries.ts";
import { MachineHttpServer, machineJson, readMachineBody } from "../fixtures/oauth-machine-wire.ts";

const subscriptionTiming = vi.hoisted(() => ({
  relistenBaseDelayMs: 15,
  stableOpenMs: 60,
}));

vi.mock("../../connection-subscription-timing.ts", () => ({
  get SUBSCRIPTION_RELISTEN_BASE_DELAY_MS() {
    return subscriptionTiming.relistenBaseDelayMs;
  },
  get SUBSCRIPTION_STABLE_OPEN_MS() {
    return subscriptionTiming.stableOpenMs;
  },
}));

interface HttpTestHarness {
  url: string;
  methods: string[];
  mode: "modern" | "legacy";
  toolNames: string[];
  resourceNames: string[];
  templateNames: string[];
  promptNames: string[];
  failResourcesList: boolean;
  capabilities: z.infer<typeof ServerCapabilitiesSchema>;
  subscriptionCount: () => number;
  notifyToolsListChanged: () => void;
  notifyResourcesListChanged: () => void;
  notifyPromptsListChanged: () => void;
  dropSubscriptionAbruptly: () => void;
  closeSubscriptionGracefully: () => void;
  close: () => Promise<void>;
}

function respondToSkillsRead(
  body: z.infer<typeof JSONRPCRequestSchema>,
  response: ServerResponse,
  mode: "modern" | "legacy",
  skills: { read: (uri: string) => string | undefined } | undefined,
): boolean {
  if (body.method !== "resources/read" || !skills) {
    return false;
  }
  const rawParams: unknown = body.params;
  if (
    typeof rawParams !== "object" ||
    rawParams === null ||
    !("uri" in rawParams) ||
    typeof rawParams.uri !== "string"
  ) {
    return false;
  }
  const text = skills.read(rawParams.uri);
  if (text === undefined) {
    return false;
  }
  machineJson(response, {
    jsonrpc: "2.0",
    id: body.id,
    result: {
      ...(mode === "modern" ? { resultType: "complete", ttlMs: 0, cacheScope: "private" } : {}),
      contents: [{ uri: rawParams.uri, text }],
    },
  });
  return true;
}

async function createHttpHarness(options?: {
  capabilities?: z.infer<typeof ServerCapabilitiesSchema>;
  failResourcesList?: boolean;
  failFirstListen?: boolean;
  dropFirstListenImmediately?: boolean;
  toolsListDelayMs?: number;
  onList?: (send: () => void) => void;
  ttlMs?: number;
  catalog?: { version?: string; required?: string; fail?: boolean; scope?: string };
  skills?: {
    list: () => readonly unknown[];
    read: (uri: string) => string | undefined;
  };
}): Promise<HttpTestHarness> {
  const methods: string[] = [];
  let mode: "modern" | "legacy" = "modern";
  let toolNames = ["initial_tool"];
  let resourceNames: string[] = [];
  let templateNames: string[] = [];
  let promptNames: string[] = [];
  let failResourcesList = options?.failResourcesList === true;
  let failRemainingListen = options?.failFirstListen === true ? 1 : 0;
  const dropFirstListenImmediately = options?.dropFirstListenImmediately === true;
  const toolsListDelayMs = options?.toolsListDelayMs ?? 0;
  const sendList =
    options?.onList ??
    ((send: () => void) => {
      if (toolsListDelayMs > 0) {
        setTimeout(send, toolsListDelayMs);
      } else {
        send();
      }
    });
  const catalog = options?.catalog ?? {};
  const capabilities: z.infer<typeof ServerCapabilitiesSchema> = options?.capabilities ?? {
    tools: { listChanged: true },
    resources: {},
    prompts: {},
  };
  let activeStream: ServerResponse | undefined;
  let activeSubId: string | number | undefined;
  let subscriptions = 0;
  let droppedFirstListen = false;
  let legacyInitialized = false;

  function buildResult(method: string): Record<string, unknown> {
    const complete =
      mode === "modern" ? { resultType: "complete", ttlMs: 1000, cacheScope: "private" } : {};
    switch (method) {
      case "tools/list":
        return {
          ...complete,
          ...(mode === "modern"
            ? { ttlMs: options?.ttlMs ?? 1000, cacheScope: catalog.scope ?? "private" }
            : {}),
          _meta: { "example.org/catalogVersion": catalog.version },
          tools: toolNames.map((name) => ({
            name,
            inputSchema: {
              type: "object",
              ...(catalog.required !== undefined ? { required: [catalog.required] } : {}),
            },
          })),
        };
      case "resources/list":
        return {
          ...complete,
          resources: resourceNames.map((name) => ({ name, uri: `docs://${name}` })),
        };
      case "resources/templates/list":
        return {
          ...complete,
          resourceTemplates: templateNames.map((name) => ({
            name,
            uriTemplate: `docs://${name}/{id}`,
          })),
        };
      case "prompts/list":
        return { ...complete, prompts: promptNames.map((name) => ({ name })) };
      case "skills/list":
        return { ...complete, skills: options?.skills?.list() ?? [] };
      default:
        return {
          ...(mode === "modern" ? { resultType: "complete" } : {}),
          _meta: { catalogVersion: catalog.version },
          content: [{ type: "text", text: "ok" }],
        };
    }
  }

  function respondToRequest(
    body: z.infer<typeof JSONRPCRequestSchema>,
    response: ServerResponse,
  ): void {
    if (body.method === "server/discover") {
      machineJson(
        response,
        mode === "legacy"
          ? { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } }
          : {
              jsonrpc: "2.0",
              id: body.id,
              result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities },
            },
      );
      return;
    }
    if (body.method === "initialize") {
      legacyInitialized = false;
      machineJson(response, {
        jsonrpc: "2.0",
        id: body.id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities,
          serverInfo: { name: "harness", version: "1.0.0" },
        },
      });
      return;
    }
    if (mode === "legacy" && !legacyInitialized) {
      machineJson(
        response,
        { jsonrpc: "2.0", id: body.id, error: { code: -32600, message: "Server not initialized" } },
        400,
      );
      return;
    }
    if (body.method === "subscriptions/listen") {
      const sub = SubscriptionsListenRequestSchema.parse(body);
      subscriptions++;
      if (failRemainingListen > 0) {
        failRemainingListen--;
        response.writeHead(503).end();
        return;
      }
      activeStream = response;
      activeSubId = body.id;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/subscriptions/acknowledged",
          params: {
            notifications: sub.params.notifications,
            _meta: { [SUBSCRIPTION_ID_META_KEY]: body.id },
          },
        })}\n\n`,
      );
      return;
    }
    if (body.method === "tools/list") {
      if (catalog.fail === true) {
        machineJson(response, {
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32603, message: "temporarily unavailable" },
        });
        return;
      }
      if (dropFirstListenImmediately && !droppedFirstListen && activeStream) {
        droppedFirstListen = true;
        const stream = activeStream;
        activeStream = undefined;
        stream.destroy();
      }
      const result = buildResult(body.method);
      sendList(() => machineJson(response, { jsonrpc: "2.0", id: body.id, result }));
      return;
    }
    if (body.method === "resources/list" && failResourcesList) {
      machineJson(response, {
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32603, message: "resources temporarily unavailable" },
      });
      return;
    }
    if (respondToSkillsRead(body, response, mode, options?.skills)) {
      return;
    }
    machineJson(response, { jsonrpc: "2.0", id: body.id, result: buildResult(body.method) });
  }

  const server = new MachineHttpServer(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const raw: unknown = JSON.parse(await readMachineBody(request));
    if (typeof raw === "object" && raw !== null && !("id" in raw)) {
      if ("method" in raw && raw.method === "notifications/initialized") {
        methods.push("notifications/initialized");
        legacyInitialized = true;
      }
      response.writeHead(202).end();
      return;
    }
    const body = JSONRPCRequestSchema.parse(raw);
    methods.push(body.method);
    respondToRequest(body, response);
  });

  const origin = await server.listen();
  const notifyCatalog = (method: string) => {
    assert.ok(activeStream && activeSubId !== undefined, "Expected active subscription stream");
    activeStream.write(
      `event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        method,
        params: { _meta: { [SUBSCRIPTION_ID_META_KEY]: activeSubId } },
      })}\n\n`,
    );
  };
  return {
    url: `${origin}/mcp`,
    methods,
    get mode() {
      return mode;
    },
    set mode(next) {
      mode = next;
      legacyInitialized = false;
    },
    get toolNames() {
      return toolNames;
    },
    set toolNames(next) {
      toolNames = next;
    },
    get resourceNames() {
      return resourceNames;
    },
    set resourceNames(next) {
      resourceNames = next;
    },
    get templateNames() {
      return templateNames;
    },
    set templateNames(next) {
      templateNames = next;
    },
    get promptNames() {
      return promptNames;
    },
    set promptNames(next) {
      promptNames = next;
    },
    get failResourcesList() {
      return failResourcesList;
    },
    set failResourcesList(next) {
      failResourcesList = next;
    },
    capabilities,
    subscriptionCount: () => subscriptions,
    notifyToolsListChanged: () => notifyCatalog("notifications/tools/list_changed"),
    notifyResourcesListChanged: () => notifyCatalog("notifications/resources/list_changed"),
    notifyPromptsListChanged: () => notifyCatalog("notifications/prompts/list_changed"),
    dropSubscriptionAbruptly: () => {
      assert.ok(activeStream, "Expected active subscription stream");
      const current = activeStream;
      activeStream = undefined;
      current.destroy();
    },
    closeSubscriptionGracefully: () => {
      assert.ok(activeStream && activeSubId !== undefined, "Expected active subscription stream");
      const current = activeStream;
      const id = activeSubId;
      activeStream = undefined;
      current.end(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: {} })}\n\n`,
      );
    },
    close: async () => {
      activeStream?.destroy();
      await server.close();
    },
  };
}

describe("MCP-213 cold-start performance, PriorDiscovery, and subscription resilience", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
    vi.restoreAllMocks();
  });

  it("only skips publication when discovery still matches the SDK accepted document", () => {
    const cache = new ConnectionCatalogs();
    const key = { method: "tools/list" };
    const tools = [{ name: "first", inputSchema: { type: "object" } }];
    cache.set(key, { value: JSON.stringify({ tools }) });
    expect(cache.tools(tools)).toBeUndefined();
    const refreshed = [{ name: "second", inputSchema: { type: "object" } }];
    cache.set(key, { value: JSON.stringify({ tools: refreshed }) });
    expect(cache.tools(tools)?.result.tools).toEqual(refreshed);
    expect(cache.tools()?.result.tools).toEqual(refreshed);
  });

  it("retains cache hints, coalesces overlapping refreshes only and skips unchanged writes", async () => {
    const catalog = { version: "stable", scope: "public" };
    const harness = await createHttpHarness({ catalog, ttlMs: 0, capabilities: { tools: {} } });
    cleanups.push(harness.close);
    const host = await createActivationFixture();
    cleanups.push(() => host.dispose());
    const state = await host.initialize({
      config: { mcpServers: { demo: { url: harness.url, auth: false, lifecycle: "eager" } } },
    });
    const connection = state.manager.getConnection("demo");
    assert.ok(connection);
    const original = connection.tools;
    expect(loadMetadataCache()?.servers["demo"]).toMatchObject({
      toolsTtlMs: 0,
      toolsCacheScope: "public",
      toolsFetchedAt: connection.toolsFetchedAt,
    });
    const revision = getMetadataCacheDiskRevision();
    const updated = vi.fn<() => void>();
    state.onToolMetadataUpdated = updated;
    const verifiedAt = Date.now() + 100;
    const clock = vi.spyOn(Date, "now").mockReturnValue(verifiedAt);
    await Promise.all([
      state.manager.refreshCatalogs("demo"),
      state.manager.refreshCatalogs("demo"),
    ]);
    expect(harness.methods.filter((method) => method === "tools/list")).toHaveLength(2);
    expect(connection.tools).toBe(original);
    expect(state.toolCatalogs?.get("demo")?.fetchedAt).toBe(verifiedAt);
    clock.mockReturnValue(verifiedAt - 1);
    await state.manager.refreshCatalogs("demo");
    expect(harness.methods.filter((method) => method === "tools/list")).toHaveLength(3);
    clock.mockReturnValue(verifiedAt + 1);
    expect(updated).not.toHaveBeenCalled();
    expect(getMetadataCacheDiskRevision()).toBe(revision);
    catalog.scope = "private";
    await state.manager.refreshCatalogs("demo");
    expect(connection.tools).toBe(original);
    expect(loadMetadataCache()?.servers["demo"]?.toolsCacheScope).toBe("private");
    expect(updated).toHaveBeenCalledTimes(1);
    updated.mockClear();
    harness.toolNames = ["added"];
    await state.manager.refreshCatalogs("demo");
    expect(updated).toHaveBeenCalledTimes(1);
    expect(state.manager.getConnection("demo")).toBe(connection);
    expect(loadMetadataCache()?.servers["demo"]?.tools[0]?.name).toBe("added");
    expect(harness.methods.filter((method) => method === "server/discover")).toHaveLength(1);
  });

  it.each(["call", "notification", "relisten", "drop", "drop then call"])(
    "does not lose an in-flight invalidation from a %s",
    async (source) => {
      const catalog = { version: "one" };
      const held = Promise.withResolvers<() => void>();
      let lists = 0;
      const harness = await createHttpHarness({
        catalog,
        onList(send) {
          lists++;
          if (lists === 2) {
            held.resolve(send);
          } else {
            send();
          }
        },
      });
      cleanups.push(harness.close);
      const manager = new McpServerManager();
      cleanups.push(() => manager.closeAll());
      const connection = await manager.connect("demo", { url: harness.url, auth: false });
      if (source === "drop then call") {
        catalog.version = "two";
      }
      const refresh = manager.refreshCatalogs("demo", { force: true });
      const release = await held.promise;
      harness.toolNames = ["latest"];
      if (source === "call") {
        catalog.version = "two";
        await connection.client.callTool({ name: "initial_tool" });
      } else if (source === "relisten") {
        harness.dropSubscriptionAbruptly();
        await vi.waitFor(() => {
          assert.equal(harness.subscriptionCount(), 2);
          assert.equal(connection.toolsSubscriptionActive, true);
          assert.equal(connection.toolsInvalidated, true);
        });
      } else if (source.startsWith("drop")) {
        harness.closeSubscriptionGracefully();
        await vi.waitFor(() => assert.equal(connection.toolsSubscriptionActive, false));
        if (source === "drop then call") {
          await connection.client.callTool({ name: "initial_tool" });
        }
      } else {
        harness.notifyToolsListChanged();
        await vi.waitFor(() => assert.equal(connection.toolsInvalidated, true));
      }
      release();
      await refresh;
      expect(connection.tools[0]?.name).toBe("latest");
      expect(lists).toBe(3);
      expect(connection.toolsInvalidated).toBe(false);
    },
  );

  it.each(["drop", "version", "second eviction"])(
    "fences an SDK notification refresh across a %s",
    async (source) => {
      const catalog = { version: "one" };
      const held = Promise.withResolvers<() => void>();
      let lists = 0;
      const harness = await createHttpHarness({
        catalog,
        ttlMs: 60_000,
        onList(send) {
          lists++;
          if (lists === 2) {
            held.resolve(send);
          } else {
            send();
          }
        },
      });
      cleanups.push(harness.close);
      const manager = new McpServerManager();
      cleanups.push(() => manager.closeAll());
      const connection = await manager.connect("demo", { url: harness.url, auth: false });
      const observed: string[] = [];
      manager.setMetadataListChangedListener(() => observed.push(connection.tools[0]?.name ?? ""));
      const clientLists = vi.spyOn(connection.client, "listTools");
      harness.toolNames = ["stale"];
      harness.notifyToolsListChanged();
      const release = await held.promise;
      try {
        harness.toolNames = ["latest"];
        if (source === "drop") {
          harness.closeSubscriptionGracefully();
          await vi.waitFor(() => assert.equal(connection.toolsSubscriptionActive, false));
        } else if (source === "version") {
          catalog.version = "two";
          await connection.client.callTool({ name: "initial_tool" });
          await vi.waitFor(() => assert.equal(connection.tools[0]?.name, "latest"));
        } else {
          const epoch = connection.toolsEpoch;
          harness.notifyToolsListChanged();
          await vi.waitFor(() => assert.notEqual(connection.toolsEpoch, epoch));
        }
      } finally {
        release();
      }
      await clientLists.mock.results[0]?.value;
      await expect.poll(() => lists).toBeGreaterThanOrEqual(3);
      await expect.poll(() => connection.tools[0]?.name).toBe("latest");
      expect(observed).not.toContain("stale");
      expect(connection.catalogVersion).toBe(catalog.version);
    },
  );

  it("refreshes on a changed call version and catches up on relisten without another notification", async () => {
    const catalog: { version?: string } = { version: "one" };
    const harness = await createHttpHarness({ catalog, ttlMs: 86_400_000 });
    cleanups.push(harness.close);
    const manager = new McpServerManager();
    cleanups.push(() => manager.closeAll());
    const changes = vi.fn<(name: string, reason: string, source?: string) => void>();
    manager.setMetadataListChangedListener(changes);
    const connection = await manager.connect("demo", { url: harness.url, auth: false });
    await manager.refreshCatalogs("demo");
    await connection.client.callTool({ name: "initial_tool" });
    expect(harness.methods.filter((method) => method === "tools/list")).toHaveLength(1);
    catalog.version = "two";
    harness.toolNames = ["on_call"];
    await connection.client.callTool({ name: "initial_tool" });
    await expect.poll(() => connection.tools[0]?.name).toBe("on_call");
    expect(connection.catalogVersion).toBe("two");
    expect(changes).toHaveBeenCalledWith("demo", "tools-list-changed", "refresh");
    delete catalog.version;
    harness.notifyToolsListChanged();
    await expect
      .poll(() => changes)
      .toHaveBeenCalledWith("demo", "tools-list-changed", "unchanged");
    expect(connection.catalogVersion).toBeUndefined();
    catalog.version = "three";
    harness.toolNames = ["on_list"];
    await connection.client.listTools(undefined, { cacheMode: "refresh" });
    await expect.poll(() => connection.tools[0]?.name).toBe("on_list");
    expect(connection.catalogVersion).toBe("three");
    harness.dropSubscriptionAbruptly();
    harness.toolNames = ["missed"];
    await expect.poll(() => connection.tools[0]?.name).toBe("missed");
    expect(harness.subscriptionCount()).toBe(2);
    expect(manager.getConnection("demo")).toBe(connection);
  });

  it("retries a refused initial modern subscription with bounded relisten", async () => {
    const harness = await createHttpHarness({
      failFirstListen: true,
      capabilities: { tools: { listChanged: true } },
    });
    cleanups.push(harness.close);
    const manager = new McpServerManager();
    cleanups.push(() => manager.closeAll());
    const connection = await manager.connect("demo", { url: harness.url, auth: false });
    expect(connection.status).toBe("connected");
    expect(harness.subscriptionCount()).toBe(1);
    await expect.poll(harness.subscriptionCount, { timeout: 2_500 }).toBe(2);
    harness.toolNames = ["after_relisten"];
    harness.notifyToolsListChanged();
    await expect.poll(() => connection.tools.map((tool) => tool.name)).toEqual(["after_relisten"]);
  });

  it("invalidates and refreshes resources, templates, and prompts after a subscription drop", async () => {
    const harness = await createHttpHarness({
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: true },
        prompts: { listChanged: true },
      },
    });
    cleanups.push(harness.close);
    const manager = new McpServerManager();
    cleanups.push(() => manager.closeAll());
    const connection = await manager.connect("demo", { url: harness.url, auth: false });
    await expect.poll(harness.subscriptionCount).toBe(1);
    harness.toolNames = ["tool_v2"];
    harness.resourceNames = ["resource_v2"];
    harness.templateNames = ["template_v2"];
    harness.promptNames = ["prompt_v2"];
    harness.dropSubscriptionAbruptly();
    await expect.poll(harness.subscriptionCount, { timeout: 2_500 }).toBe(2);
    await expect.poll(() => connection.tools.map((tool) => tool.name)).toEqual(["tool_v2"]);
    await expect
      .poll(() => connection.resources.map((resource) => resource.name))
      .toEqual(["resource_v2"]);
    await expect
      .poll(() => connection.resourceTemplates?.map((template) => template.name))
      .toEqual(["template_v2"]);
    await expect.poll(() => connection.prompts.map((prompt) => prompt.name)).toEqual(["prompt_v2"]);
    expect(connection.resourceTemplatesStale).toBe(false);
    expect(connection.promptsInvalidated).toBe(false);
  });

  it("rediscovers skills after a failed subscription catch-up without duplicate scans", async () => {
    const { skillEntry } = await import("@modelcontextprotocol/server/ext/skills");
    const v1Main = "---\nname: v1-skill\ndescription: Version 1 skill.\n---\nBody.\n";
    const v2Main = "---\nname: v2-skill\ndescription: Version 2 skill.\n---\nBody.\n";
    const v1Skill = await skillEntry("v1-skill", { "SKILL.md": v1Main });
    const v2Skill = await skillEntry("v2-skill", { "SKILL.md": v2Main });
    let currentSkill = v1Skill;
    let currentSkillText = v1Main;
    let skillListCount = 0;
    const harness = await createHttpHarness({
      capabilities: {
        tools: {},
        resources: { listChanged: true },
        extensions: { "io.modelcontextprotocol/skills": {} },
      },
      skills: {
        list: () => {
          skillListCount += 1;
          return [currentSkill];
        },
        read: (uri) => (uri === currentSkill.uri ? currentSkillText : undefined),
      },
    });
    cleanups.push(harness.close);
    const manager = new McpServerManager();
    cleanups.push(() => manager.closeAll());
    const published: Array<{
      readonly reason: string;
      readonly resources: readonly string[];
      readonly skills: readonly string[];
    }> = [];
    manager.setMetadataListChangedListener((name, reason) => {
      const connection = manager.getConnection(name);
      published.push({
        reason,
        resources: connection?.resources.map((resource) => resource.name) ?? [],
        skills: connection?.skills?.map((skill) => skill.name) ?? [],
      });
    });
    const connection = await manager.connect("skills", { url: harness.url, auth: false });
    await expect.poll(() => connection.skills?.map((skill) => skill.name)).toEqual(["v1-skill"]);
    expect(skillListCount).toBe(1);
    published.length = 0;

    const resourceListCalls = () =>
      harness.methods.filter((method) => method === "resources/list").length;
    const templateListCalls = () =>
      harness.methods.filter((method) => method === "resources/templates/list").length;
    harness.resourceNames = ["r2"];
    harness.templateNames = ["t2"];
    currentSkill = v2Skill;
    currentSkillText = v2Main;
    harness.failResourcesList = true;
    const resourceCallsBeforeDrop = resourceListCalls();
    harness.dropSubscriptionAbruptly();
    await expect.poll(harness.subscriptionCount, { timeout: 2_500 }).toBe(2);
    await expect.poll(resourceListCalls, { timeout: 2_500 }).toBe(resourceCallsBeforeDrop + 1);
    await manager.refreshStaleResourceCatalogs("skills");
    expect(skillListCount).toBe(1);
    expect(published).toEqual([]);
    expect(connection.resourceTemplatesStale).toBe(true);

    harness.failResourcesList = false;
    const resourceCallsBeforeRetry = resourceListCalls();
    const templateCallsBeforeRetry = templateListCalls();
    const skillListsBeforeRetry = skillListCount;
    await manager.refreshStaleResourceCatalogs("skills");
    await expect.poll(() => connection.skills?.map((skill) => skill.name)).toEqual(["v2-skill"]);
    expect(published).toEqual([
      { reason: "resources-list-changed", resources: ["r2"], skills: ["v1-skill"] },
      { reason: "skills-refresh", resources: ["r2"], skills: ["v2-skill"] },
    ]);
    expect(skillListCount).toBe(skillListsBeforeRetry + 1);
    expect(resourceListCalls()).toBe(resourceCallsBeforeRetry + 1);
    expect(templateListCalls()).toBe(templateCallsBeforeRetry + 1);
  });

  it("applies the configured timeout to notification-driven catalog refreshes", async () => {
    let listCalls = 0;
    const harness = await createHttpHarness({
      capabilities: { tools: { listChanged: true } },
      onList: (send) => {
        listCalls++;
        if (listCalls === 1) {
          send();
        }
      },
    });
    cleanups.push(harness.close);
    const manager = new McpServerManager();
    cleanups.push(() => manager.closeAll());
    manager.setDefaultRequestTimeoutMs(150);
    const debugSpy = vi.spyOn(logger, "debug");
    await manager.connect("demo", { url: harness.url, auth: false });
    await expect.poll(harness.subscriptionCount).toBe(1);
    harness.notifyToolsListChanged();
    await expect.poll(() => listCalls, { timeout: 2_000 }).toBe(2);
    await expect
      .poll(
        () =>
          debugSpy.mock.calls.some(
            ([message]) =>
              typeof message === "string" &&
              message.includes("tools/list_changed refresh failed for demo"),
          ),
        { timeout: 2_000 },
      )
      .toBe(true);
  });

  it.each([
    { mode: "legacy" as const, listChanged: false, lifetime: 300_000 },
    { mode: "legacy" as const, listChanged: true, lifetime: 900_000 },
    { mode: "modern" as const, listChanged: true, lifetime: 86_400_000 },
    { mode: "modern" as const, listChanged: false, lifetime: 3_000 },
  ])(
    "expires $mode discovery after $lifetime ms (listChanged: $listChanged)",
    async ({ mode, listChanged, lifetime }) => {
      const harness = await createHttpHarness({
        capabilities: { tools: { listChanged } },
        ttlMs: listChanged ? 172_800_000 : lifetime,
      });
      harness.mode = mode;
      cleanups.push(harness.close);
      const manager = new McpServerManager();
      cleanups.push(() => manager.closeAll());
      const connection = await manager.connect("demo", { url: harness.url, auth: false });
      const fetchedAt = connection.toolsFetchedAt;
      assert.ok(fetchedAt !== undefined);
      const now = vi.spyOn(Date, "now").mockReturnValue(fetchedAt + lifetime - 1);
      harness.toolNames = ["after_expiry"];
      await manager.refreshCatalogs("demo");
      expect(connection.tools[0]?.name).toBe("initial_tool");
      now.mockReturnValue(fetchedAt + lifetime);
      await manager.refreshCatalogs("demo");
      expect(connection.tools[0]?.name).toBe("after_expiry");
      now.mockReturnValue(fetchedAt - 1);
      harness.toolNames = ["after_clock_step"];
      await manager.refreshCatalogs("demo");
      expect(connection.tools[0]?.name).toBe("after_clock_step");
    },
  );

  it("expires a live list after five elapsed minutes despite a partial wall-clock rollback", async () => {
    const harness = await createHttpHarness({ ttlMs: 300_000, capabilities: { tools: {} } });
    cleanups.push(harness.close);
    const manager = new McpServerManager();
    cleanups.push(() => manager.closeAll());
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    try {
      const connection = await manager.connect("demo", { url: harness.url, auth: false });
      const start = Date.now();
      harness.toolNames = ["after_expiry"];
      vi.advanceTimersByTime(240_000);
      vi.setSystemTime(Date.now() - 180_000);
      vi.advanceTimersByTime(59_999);
      await manager.refreshCatalogs("demo");
      expect(connection.tools[0]?.name).toBe("initial_tool");
      vi.advanceTimersByTime(1);
      expect(Date.now() - start).toBe(120_000);
      await manager.refreshCatalogs("demo");
      expect(connection.tools[0]?.name).toBe("after_expiry");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["", "   "])(
    "treats server %j like an omitted server during search and negative recovery",
    async (server) => {
      const harness = await createHttpHarness({ ttlMs: 0, capabilities: { tools: {} } });
      cleanups.push(harness.close);
      const host = await createActivationFixture();
      cleanups.push(() => host.dispose());
      const runtime = new McpHostRuntime(host.api, {
        config: { mcpServers: { demo: { url: harness.url, auth: false, lifecycle: "eager" } } },
      });
      runtime.install();
      cleanups.push(async () => {
        await host.runner.emit({ type: "session_shutdown", reason: "quit" });
      });
      await host.runner.emit({ type: "session_start", reason: "startup" });
      const ready = await runtime.getToolState();
      assert.ok(!("content" in ready));
      const gateway = host.runner.getToolDefinition("mcp");
      assert.ok(gateway);
      harness.toolNames = ["fresh"];
      const result = await gateway.execute(
        "search",
        { action: "search", server, query: "fresh" },
        undefined,
        undefined,
        host.runner.createToolContext("search", undefined),
      );
      expect(JSON.stringify(result.details)).toContain("fresh");
      expect(ready.toolMetadata.get("demo")?.[0]?.originalName).toBe("fresh");
      harness.toolNames = ["after_search"];
      await ready.manager.refreshStaleCatalogs(undefined, server);
      expect(ready.toolMetadata.get("demo")?.[0]?.originalName).toBe("after_search");
      harness.toolNames = ["new_tool"];
      const call = await executeCall(ready, {
        toolName: "mcp__demo__new_tool",
        serverOverride: server,
        args: {},
      });
      expect(call.details["error"]).toBeUndefined();
      expect(harness.methods.filter((method) => method === "tools/call")).toHaveLength(1);
    },
  );

  it("refreshes silent servers through native discovery hooks and gateway, falling back on errors", async () => {
    const catalog = { version: "v1", fail: false };
    const harness = await createHttpHarness({ catalog, ttlMs: 0, capabilities: { tools: {} } });
    cleanups.push(harness.close);
    const host = await createActivationFixture();
    cleanups.push(() => host.dispose());
    const runtime = new McpHostRuntime(host.api, {
      config: {
        mcpServers: { demo: { url: harness.url, auth: false, lifecycle: "eager" } },
        settings: { toolPrefix: "none" },
      },
    });
    runtime.install();
    cleanups.push(async () => {
      await host.runner.emit({ type: "session_shutdown", reason: "quit" });
    });
    await host.runner.emit({ type: "session_start", reason: "startup" });
    await runtime.getToolState();
    for (const toolName of ["tool_search", "codemode"]) {
      const name = `after_${toolName}`;
      harness.toolNames = [name];
      await host.runner.emitToolCall({
        type: "tool_call",
        toolName,
        toolCallId: "discovery",
        input: {},
      });
      expect(host.runner.getToolDefinition(name)?.exposure).toBe("deferred");
    }
    const gateway = host.runner.getToolDefinition("mcp");
    assert.ok(gateway);
    for (const action of ["list", "search", "describe", "instructions"]) {
      const name = `after_${action}`;
      harness.toolNames = [name];
      const params = {
        action,
        server: "demo",
        ...(action === "search" ? { query: name } : {}),
        ...(action === "describe" ? { tool: name } : {}),
      };
      await gateway.execute(
        action,
        params,
        undefined,
        undefined,
        host.runner.createToolContext(action, undefined),
      );
      expect(runtime.state?.toolMetadata.get("demo")?.[0]?.originalName).toBe(name);
    }
    catalog.fail = true;
    const stale = await gateway.execute(
      "fallback",
      { action: "list", server: "demo" },
      undefined,
      undefined,
      host.runner.createToolContext("fallback", undefined),
    );
    expect(JSON.stringify(stale)).toContain("after_instructions");
    expect(harness.methods.filter((method) => method === "tools/list")).toHaveLength(8);
    expect(harness.methods.filter((method) => method === "server/discover")).toHaveLength(1);
  });

  it.each(["initial_tool", "new_tool"])(
    "rechecks %s if live preparation first exposes an outdated list",
    async (toolName) => {
      const catalog = { required: "old" };
      const harness = await createHttpHarness({ catalog, capabilities: { tools: {} } });
      cleanups.push(harness.close);
      const host = await createActivationFixture();
      cleanups.push(() => host.dispose());
      const definition = { url: harness.url, auth: false as const };
      const state = await host.initialize({ config: { mcpServers: { demo: definition } } });
      const connection = await state.manager.connect("demo", definition);
      expect(state.toolMetadata.has("demo")).toBe(false);
      harness.toolNames = [toolName];
      catalog.required = "new";
      const result = await executeCall(state, {
        serverOverride: "demo",
        toolName,
        args: { new: "value" },
      });
      expect(result.details["error"]).toBeUndefined();
      expect(state.manager.getConnection("demo")).toBe(connection);
      expect(harness.methods.filter((method) => method === "tools/list")).toHaveLength(2);
      expect(harness.methods.filter((method) => method === "tools/call")).toHaveLength(1);
    },
  );

  it("rechecks missing names and rejected arguments before a single dispatch, and protects newer disk tools at shutdown", async () => {
    const catalog = { version: "v1", required: "old" };
    const harness = await createHttpHarness({ catalog, capabilities: { tools: {} } });
    cleanups.push(harness.close);
    const host = await createActivationFixture();
    cleanups.push(() => host.dispose());
    const state = await host.initialize({
      config: { mcpServers: { demo: { url: harness.url, auth: false, lifecycle: "eager" } } },
    });
    harness.toolNames = ["new_tool"];
    const call = (key: string) =>
      executeCall(state, {
        serverOverride: "demo",
        toolName: "new_tool",
        args: { [key]: "value" },
      });
    expect((await call("old")).details["error"]).toBeUndefined();
    catalog.required = "new";
    expect((await call("new")).details["error"]).toBeUndefined();
    expect(harness.methods.filter((method) => method === "tools/call")).toHaveLength(2);
    expect(harness.methods.filter((method) => method === "tools/list")).toHaveLength(3);
    const entry = loadMetadataCache()?.servers["demo"];
    assert.ok(entry?.toolsFetchedAt !== undefined);
    const now = entry.toolsFetchedAt + 100;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    saveMetadataCache({
      version: 2,
      servers: {
        demo: {
          ...entry,
          cachedAt: now,
          toolsFetchedAt: now,
          tools: [{ name: "peer", inputSchema: { type: "object" } }],
        },
      },
    });
    const revision = getMetadataCacheDiskRevision();
    clock.mockReturnValue(now - 200);
    flushMetadataCache(state);
    expect(loadMetadataCache()?.servers["demo"]?.tools[0]?.name).toBe("peer");
    expect(getMetadataCacheDiskRevision()).toBe(revision);
  });

  it("uses the restored freshness verdict before seeding prior discovery", async () => {
    const fixture = await createActivationFixture();
    cleanups.push(() => fixture.dispose());
    const wire = await fixture.wire();
    const definition = wire.definition;
    const state = fixture.state({
      config: { mcpServers: { fresh: definition, stale: definition } },
    });
    const priorDiscovery = { kind: "legacy" as const, cachedAt: Date.now() };
    const fresh = {
      configHash: computeServerHash(definition),
      cachedAt: Date.now(),
      tools: [],
      resources: [],
      priorDiscovery,
    };
    const stale = { ...fresh, cachedAt: fresh.cachedAt - 8 * 24 * 60 * 60 * 1000 };
    const valid = vi.spyOn(metadataCache, "isServerCacheValid");
    const seed = vi.spyOn(state.manager, "seedPriorDiscovery");
    registerServers(state, Object.entries(state.config.mcpServers), {
      version: 2,
      servers: { fresh, stale },
    });
    expect(valid).toHaveBeenCalledTimes(2);
    expect(seed).toHaveBeenCalledExactlyOnceWith("fresh", definition, priorDiscovery);
    expect(state.toolMetadata.has("stale")).toBe(true);
    expect(state.staleCachedServers?.has("stale")).toBe(true);
  });

  it("keys prior discovery in code-unit order across header and nested OAuth reordering", () => {
    const url = "https://mcp.example.test/";
    const first = {
      url,
      headers: { "x-a": "one", "x-Z": "two" },
      oauth: { scope: "read", clientId: "client", authorizationParams: { b: "two", a: "one" } },
    };
    const reordered = {
      url,
      headers: { "x-Z": "two", "x-a": "one" },
      oauth: { authorizationParams: { a: "one", b: "two" }, clientId: "client", scope: "read" },
    };
    const expected = hash(
      "sha256",
      JSON.stringify([
        url,
        null,
        [
          ["x-Z", "two"],
          ["x-a", "one"],
        ],
        null,
        null,
        reordered.oauth,
        null,
      ]),
      "hex",
    );
    expect(computePriorDiscoveryKey(first)).toBe(expected);
    expect(computePriorDiscoveryKey(reordered)).toBe(expected);
    expect(
      computePriorDiscoveryKey({ ...first, oauth: { ...first.oauth, scope: "write" } }),
    ).not.toBe(expected);
  });

  it("skips redundant server/discover RTT across reconnects and sessions while retaining list_changed", async () => {
    const harness = await createHttpHarness();
    cleanups.push(harness.close);
    const manager = new McpServerManager();
    cleanups.push(() => manager.closeAll());
    const definition = { url: harness.url, auth: false as const };

    const first = await manager.connect("modern-srv", definition);
    expect(first.status).toBe("connected");
    expect(first.priorDiscovery?.kind).toBe("modern");
    expect(harness.methods.filter((method) => method === "server/discover")).toHaveLength(1);
    await expect.poll(harness.subscriptionCount).toBe(1);

    await manager.close("modern-srv");
    const second = await manager.connect("modern-srv", definition);
    expect(second.status).toBe("connected");
    expect(second.priorDiscovery?.kind).toBe("modern");
    expect(harness.methods.filter((method) => method === "server/discover")).toHaveLength(1);
    await expect.poll(harness.subscriptionCount).toBe(2);

    harness.toolNames = ["post_prior_tool"];
    harness.notifyToolsListChanged();
    await expect.poll(() => second.tools.map((tool) => tool.name)).toEqual(["post_prior_tool"]);

    // Verify metadata-cache persistence across fresh initializeMcp sessions.
    const host = await createActivationFixture();
    cleanups.push(() => host.dispose());
    const config = {
      mcpServers: {
        cachedSrv: { url: harness.url, auth: false as const, lifecycle: "eager" as const },
      },
      settings: {},
    };
    const session1 = await host.initialize({ config });
    expect(session1.manager.getConnection("cachedSrv")?.priorDiscovery?.kind).toBe("modern");
    expect(loadMetadataCache()?.servers["cachedSrv"]?.priorDiscovery?.kind).toBe("modern");
    const discoverAfterSession1 = harness.methods.filter(
      (method) => method === "server/discover",
    ).length;
    await session1.owner.stop("session 1 done");

    const session2 = await host.initialize({ config });
    expect(session2.manager.getConnection("cachedSrv")?.status).toBe("connected");
    expect(harness.methods.filter((method) => method === "server/discover")).toHaveLength(
      discoverAfterSession1,
    );
  });

  it("recovers from stale PriorDiscovery on downgrade, caches legacy, and re-probes after legacy TTL expiry", async () => {
    const harness = await createHttpHarness({ capabilities: { tools: {} } });
    cleanups.push(harness.close);
    const manager = new McpServerManager();
    cleanups.push(() => manager.closeAll());
    const definition = { url: harness.url, auth: false as const };

    const modern = await manager.connect("evolving", definition);
    expect(modern.priorDiscovery?.kind).toBe("modern");
    await manager.close("evolving");

    // Server downgrades to 2025-era legacy: stale modern prior fails on tools/list and recovers fresh.
    harness.mode = "legacy";
    const downgraded = await manager.connect("evolving", definition);
    expect(downgraded.status).toBe("connected");
    expect(downgraded.priorDiscovery?.kind).toBe("legacy");
    const discoversAfterDowngrade = harness.methods.filter(
      (method) => method === "server/discover",
    ).length;
    expect(discoversAfterDowngrade).toBe(2);
    expect(harness.methods.filter((method) => method === "initialize")).toHaveLength(1);

    // Next connect to legacy server skips server/discover completely.
    await manager.close("evolving");
    const cachedLegacy = await manager.connect("evolving", definition);
    expect(cachedLegacy.status).toBe("connected");
    expect(cachedLegacy.priorDiscovery?.kind).toBe("legacy");
    expect(harness.methods.filter((method) => method === "server/discover")).toHaveLength(
      discoversAfterDowngrade,
    );
    expect(harness.methods.filter((method) => method === "initialize")).toHaveLength(2);

    // Expired legacy prior (> 24h) re-probes server/discover and picks up an upgraded modern server.
    await manager.close("evolving");
    harness.mode = "modern";
    manager.invalidatePriorDiscovery("evolving");
    manager.seedPriorDiscovery("evolving", definition, {
      kind: "legacy",
      cachedAt: Date.now() - PRIOR_DISCOVERY_LEGACY_TTL_MS - 1_000,
    });
    const upgraded = await manager.connect("evolving", definition);
    expect(upgraded.priorDiscovery?.kind).toBe("modern");
    expect(harness.methods.filter((method) => method === "server/discover")).toHaveLength(
      discoversAfterDowngrade + 1,
    );
  });

  it(
    "coalesces list_changed bursts via debounceMs and recovers across stable-open remote drops",
    { timeout: 15_000 },
    async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      cleanups.push(async () => {
        process.off("unhandledRejection", onUnhandled);
      });

      const debugSpy = vi.spyOn(logger, "debug");
      const harness = await createHttpHarness();
      cleanups.push(harness.close);
      subscriptionTiming.relistenBaseDelayMs = 15;
      subscriptionTiming.stableOpenMs = 60;
      const manager = new McpServerManager();
      cleanups.push(() => manager.closeAll());

      const connection = await manager.connect("burst", { url: harness.url, auth: false });
      await expect.poll(harness.subscriptionCount).toBe(1);
      const initialToolsListCalls = harness.methods.filter(
        (method) => method === "tools/list",
      ).length;

      // Emit 5 rapid list_changed notifications; debounceMs (250ms) must coalesce into 1 refresh.
      harness.toolNames = ["debounced_tool"];
      for (let i = 0; i < 5; i++) {
        harness.notifyToolsListChanged();
      }
      await expect
        .poll(() => connection.tools.map((tool) => tool.name))
        .toEqual(["debounced_tool"]);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 350);
      });
      expect(harness.methods.filter((method) => method === "tools/list")).toHaveLength(
        initialToolsListCalls + 1,
      );

      // Unexpected remote closes reset the retry budget after a stable open,
      // so more than 3 independent remote drops over the connection lifetime keep recovering.
      for (let drop = 1; drop <= 3; drop++) {
        harness.dropSubscriptionAbruptly();
        await expect.poll(harness.subscriptionCount, { timeout: 2_500 }).toBe(1 + drop);
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 90);
      });
      harness.dropSubscriptionAbruptly();
      await expect.poll(harness.subscriptionCount, { timeout: 2_500 }).toBe(5);
      expect(debugSpy).toHaveBeenCalledWith(
        expect.stringContaining("list_changed subscription closed (remote)"),
      );

      harness.toolNames = ["recovered_tool"];
      harness.notifyToolsListChanged();
      await expect
        .poll(() => connection.tools.map((tool) => tool.name))
        .toEqual(["recovered_tool"]);

      // Graceful server close logs debug diagnostic without spurious re-listen.
      harness.closeSubscriptionGracefully();
      await expect
        .poll(() =>
          debugSpy.mock.calls.some(
            ([msg]) =>
              typeof msg === "string" &&
              msg.includes("list_changed subscription closed (graceful)"),
          ),
        )
        .toBe(true);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 90);
      });
      expect(harness.subscriptionCount()).toBe(5);
      expect(unhandled).toEqual([]);
    },
  );

  it(
    "stops re-listening after bounded retries when a server repeatedly acks and drops immediately",
    { timeout: 15_000 },
    async () => {
      const harness = await createHttpHarness();
      cleanups.push(harness.close);
      subscriptionTiming.relistenBaseDelayMs = 15;
      subscriptionTiming.stableOpenMs = 250;
      const manager = new McpServerManager();
      cleanups.push(() => manager.closeAll());

      await manager.connect("flapping", { url: harness.url, auth: false });
      await expect.poll(harness.subscriptionCount).toBe(1);

      // 3 rapid ack-then-drop cycles exhaust the bounded 3-attempt retry budget (1 initial + 3 re-listens = 4).
      for (let drop = 1; drop <= 3; drop++) {
        harness.dropSubscriptionAbruptly();
        await expect.poll(harness.subscriptionCount, { timeout: 2_500 }).toBe(1 + drop);
      }
      // 4th immediate drop without a stable open window must NOT trigger another re-listen.
      harness.dropSubscriptionAbruptly();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 150);
      });
      expect(harness.subscriptionCount()).toBe(4);
    },
  );

  it("bootstraps uncached directTools servers concurrently without waiting on slow eager servers", async () => {
    const host = await createActivationFixture();
    cleanups.push(() => host.dispose());
    const slowEager = await host.wire();
    const fastDirect = await host.wire();
    slowEager.delay("tools/list");

    const initialization = host.initialize({
      config: {
        mcpServers: {
          slowEager: { ...slowEager.definition, lifecycle: "eager" },
          fastDirect: { ...fastDirect.definition, lifecycle: "lazy", directTools: true },
        },
        settings: {},
      },
    });

    await expect.poll(slowEager.started).toBe(true);
    // fastDirect must complete discovery while slowEager is still blocked on tools/list.
    await expect
      .poll(() =>
        host.ui.notify.mock.calls.some(
          ([message]) =>
            typeof message === "string" && message.includes("tools discovered for fastDirect"),
        ),
      )
      .toBe(true);
    expect(fastDirect.methods).toContain("tools/list");

    slowEager.release();
    const state = await initialization;
    expect(state.toolMetadata.get("fastDirect")).toEqual([
      expect.objectContaining({ originalName: "echo" }),
    ]);
    expect(state.toolMetadata.get("slowEager")).toEqual([
      expect.objectContaining({ originalName: "echo" }),
    ]);
  });

  it("recovers list_changed when the initial listen stream ends after ack before connect resolves", async () => {
    const harness = await createHttpHarness({
      dropFirstListenImmediately: true,
      toolsListDelayMs: 60,
    });
    cleanups.push(harness.close);
    const manager = new McpServerManager();
    cleanups.push(() => manager.closeAll());

    const connection = await manager.connect("pre-pub-drop", { url: harness.url, auth: false });
    expect(connection.status).toBe("connected");
    // The initial stream dropped during discovery before publication; recovery must re-listen.
    await expect.poll(harness.subscriptionCount, { timeout: 2_500 }).toBe(2);

    harness.toolNames = ["post_pre_pub_recovery"];
    harness.notifyToolsListChanged();
    await expect
      .poll(() => connection.tools.map((tool) => tool.name))
      .toEqual(["post_pre_pub_recovery"]);
  });

  it("logs non-abort resources/list errors via logger.debug while keeping the server connected", async () => {
    const debugSpy = vi.spyOn(logger, "debug");
    const harness = await createHttpHarness({
      capabilities: { tools: {}, resources: {} },
      failResourcesList: true,
    });
    cleanups.push(harness.close);
    const manager = new McpServerManager();
    cleanups.push(() => manager.closeAll());

    const connection = await manager.connect("res-fail", { url: harness.url, auth: false });
    expect(connection.status).toBe("connected");
    expect(connection.tools.map((tool) => tool.name)).toEqual(["initial_tool"]);
    expect(connection.resources).toEqual([]);
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringMatching(/resources\/list failed:.*resources temporarily unavailable/),
    );
  });
});
