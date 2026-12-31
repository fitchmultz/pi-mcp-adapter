import assert from "node:assert/strict";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ConnectionCatalogs } from "../../connection-catalogs.ts";
import { logger } from "../../logger.ts";
import { openManagedHarness } from "./cold-start-http-harness.ts";

const DEFAULT_RELISTEN_BASE_DELAY_MS = 15;
const DEFAULT_STABLE_OPEN_MS = 60;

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

describe("subscription invalidation, fencing, and relisten resilience", () => {
  afterEach(() => {
    subscriptionTiming.relistenBaseDelayMs = DEFAULT_RELISTEN_BASE_DELAY_MS;
    subscriptionTiming.stableOpenMs = DEFAULT_STABLE_OPEN_MS;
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

  it.each(["call", "notification", "relisten", "drop", "drop then call"])(
    "does not lose an in-flight invalidation from a %s",
    async (source) => {
      const catalog = { version: "one" };
      const held = Promise.withResolvers<() => void>();
      let lists = 0;
      const { harness, manager } = await openManagedHarness({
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
      const { harness, manager } = await openManagedHarness({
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
    const { harness, manager } = await openManagedHarness({ catalog, ttlMs: 86_400_000 });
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
    const { harness, manager } = await openManagedHarness({
      failFirstListen: true,
      capabilities: { tools: { listChanged: true } },
    });
    const connection = await manager.connect("demo", { url: harness.url, auth: false });
    expect(connection.status).toBe("connected");
    expect(harness.subscriptionCount()).toBe(1);
    await expect.poll(harness.subscriptionCount, { timeout: 2_500 }).toBe(2);
    harness.toolNames = ["after_relisten"];
    harness.notifyToolsListChanged();
    await expect.poll(() => connection.tools.map((tool) => tool.name)).toEqual(["after_relisten"]);
  });

  it("invalidates and refreshes resources, templates, and prompts after a subscription drop", async () => {
    const { harness, manager } = await openManagedHarness({
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: true },
        prompts: { listChanged: true },
      },
    });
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
    const { harness, manager } = await openManagedHarness({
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
    const { harness, manager } = await openManagedHarness({
      capabilities: { tools: { listChanged: true } },
      onList: (send) => {
        listCalls++;
        if (listCalls === 1) {
          send();
        }
      },
    });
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

  it(
    "coalesces list_changed bursts via debounceMs and recovers across stable-open remote drops",
    { timeout: 15_000 },
    async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      onTestFinished(() => {
        process.off("unhandledRejection", onUnhandled);
      });

      const debugSpy = vi.spyOn(logger, "debug");
      const { harness, manager } = await openManagedHarness();
      const connection = await manager.connect("burst", { url: harness.url, auth: false });
      await expect.poll(harness.subscriptionCount).toBe(1);
      const initialToolsListCalls = harness.methods.filter(
        (method) => method === "tools/list",
      ).length;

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
      subscriptionTiming.stableOpenMs = 250;
      const { harness, manager } = await openManagedHarness();
      await manager.connect("flapping", { url: harness.url, auth: false });
      await expect.poll(harness.subscriptionCount).toBe(1);

      for (let drop = 1; drop <= 3; drop++) {
        harness.dropSubscriptionAbruptly();
        await expect.poll(harness.subscriptionCount, { timeout: 2_500 }).toBe(1 + drop);
      }
      harness.dropSubscriptionAbruptly();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 150);
      });
      expect(harness.subscriptionCount()).toBe(4);
    },
  );

  it("recovers list_changed when the initial listen stream ends after ack before connect resolves", async () => {
    const { harness, manager } = await openManagedHarness({
      dropFirstListenImmediately: true,
      toolsListDelayMs: 60,
    });
    const connection = await manager.connect("pre-pub-drop", { url: harness.url, auth: false });
    expect(connection.status).toBe("connected");
    await expect.poll(harness.subscriptionCount, { timeout: 2_500 }).toBe(2);

    harness.toolNames = ["post_pre_pub_recovery"];
    harness.notifyToolsListChanged();
    await expect
      .poll(() => connection.tools.map((tool) => tool.name))
      .toEqual(["post_pre_pub_recovery"]);
  });
});
