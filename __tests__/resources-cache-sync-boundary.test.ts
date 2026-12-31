import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/client";
import { SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestExtensionContext } from "./test-extension-context.ts";
import {
  connectInMemory,
  connectWithProductionRuntime,
  createInMemoryServer,
  interceptNextClientConnect,
  readColdResourceList,
  useTempAgentDir,
  type TestExtensionHost,
} from "./resources-prompts-harness.ts";
import { executeResourceList } from "../resource-tools.ts";
import { executePromptList } from "../prompt-tools.ts";
import { flushMetadataCache, updateMetadataCache } from "../init-metadata.ts";
import { computeServerHash, loadMetadataCache, saveMetadataCache } from "../metadata-cache.ts";
import { createInitialState } from "../init-state.ts";
import { createMcpRuntimeOwner } from "../runtime-owner.ts";
import type { ServerDefinition } from "../types.ts";

describe("resource and template cache sync, list_changed invalidation, and refresh races", () => {
  let host: TestExtensionHost;

  beforeAll(async () => {
    host = await createTestExtensionContext();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await host.dispose();
  });

  it("keeps cached resources and templates when tools/list_changed follows empty resource discovery", async () => {
    await useTempAgentDir("mcp-resource-cache-");
    const definition: ServerDefinition = { url: "https://docs.invalid/mcp", auth: false };
    const resources = [{ name: "guide", uri: "docs://guide" }];
    const resourceTemplates = [{ name: "template", uriTemplate: "docs://{id}" }];
    saveMetadataCache({
      version: 2,
      servers: {
        docs: {
          configHash: computeServerHash(definition),
          cachedAt: Date.now(),
          tools: [],
          resources,
          resourceTemplates,
        },
      },
    });

    let toolName = "initial";
    const server = createInMemoryServer(
      "docs",
      { tools: { listChanged: true }, resources: { listChanged: true } },
      (s) => {
        s.setRequestHandler("tools/list", () => ({
          tools: [{ name: toolName, inputSchema: { type: "object" } }],
        }));
        s.setRequestHandler("resources/list", () => ({ resources: [] }));
        s.setRequestHandler("resources/templates/list", () => ({ resourceTemplates: [] }));
      },
    );
    const { connection } = await connectWithProductionRuntime(host, "docs", server, definition);
    expect(connection.resources).toEqual([]);
    expect(connection.resourceTemplates).toEqual([]);

    const cached = () => loadMetadataCache()?.servers["docs"];
    toolName = "updated";
    await server.server.sendToolListChanged();
    await expect.poll(() => cached()?.tools[0]?.name).toBe("updated");
    expect(cached()).toMatchObject({ resources, resourceTemplates });
  });

  it("ignores MethodNotFound for resources/templates/list, caches templates, and reflects live changes", async () => {
    await useTempAgentDir("mcp-210-cache-");

    // Server A advertises resources capability without implementing resources/templates/list.
    const noTemplatesServer = createInMemoryServer("no-templates", { resources: {} }, (s) => {
      s.setRequestHandler("resources/list", () => ({
        resources: [{ name: "readme", uri: "docs://readme" }],
      }));
    });
    const noTemplates = await connectInMemory("plain", noTemplatesServer);
    expect(noTemplates.connection.resourceTemplates).toEqual([]);
    expect(
      (await executeResourceList(noTemplates.state, { server: "plain" })).details,
    ).toMatchObject({
      items: [{ name: "readme", uri: "docs://readme" }],
      resourceTemplates: [],
    });

    // Server B serves dynamic templates and persists updates/clears/MethodNotFound in cache.
    let resources = [{ name: "index", uri: "docs://index" }];
    let templates = [{ name: "doc", uriTemplate: "docs://v1/{slug}" }];
    let rejectTemplatesMethodNotFound = false;
    const templateServer = createInMemoryServer(
      "with-templates",
      { resources: { listChanged: true } },
      (s) => {
        s.setRequestHandler("resources/list", () => ({ resources }));
        s.setRequestHandler("resources/templates/list", () => {
          if (rejectTemplatesMethodNotFound) {
            throw new ProtocolError(
              ProtocolErrorCode.MethodNotFound,
              "resources/templates/list not supported",
            );
          }
          return { resourceTemplates: templates };
        });
      },
    );

    const def: ServerDefinition = { url: "https://templates.invalid/mcp", auth: false };
    const { state, connection } = await connectWithProductionRuntime(
      host,
      "docs",
      templateServer,
      def,
    );
    updateMetadataCache(state, "docs");

    expect((await readColdResourceList("docs", def)).details).toMatchObject({
      items: [{ name: "index", uri: "docs://index" }],
      resourceTemplates: [{ name: "doc", uriTemplate: "docs://v1/{slug}" }],
    });

    resources = [{ name: "index_v2", uri: "docs://index-v2" }];
    templates = [{ name: "doc_v2", uriTemplate: "docs://v2/{slug}" }];
    await templateServer.server.sendResourceListChanged();
    await expect
      .poll(() => state.resourceTemplates.get("docs")?.[0]?.uriTemplate)
      .toBe("docs://v2/{slug}");
    expect(connection.resourceTemplatesStale).toBe(false);
    expect((await readColdResourceList("docs", def)).details).toMatchObject({
      items: [{ name: "index_v2", uri: "docs://index-v2" }],
      resourceTemplates: [{ name: "doc_v2", uriTemplate: "docs://v2/{slug}" }],
    });

    templates = [];
    await templateServer.server.sendResourceListChanged();
    await expect.poll(() => state.resourceTemplates.get("docs")).toEqual([]);
    expect(connection.resourceTemplatesStale).toBe(false);
    expect((await readColdResourceList("docs", def)).details).toMatchObject({
      resourceTemplates: [],
    });

    templates = [{ name: "doc_v3", uriTemplate: "docs://v3/{slug}" }];
    await templateServer.server.sendResourceListChanged();
    await expect
      .poll(() => state.resourceTemplates.get("docs")?.[0]?.uriTemplate)
      .toBe("docs://v3/{slug}");

    rejectTemplatesMethodNotFound = true;
    await templateServer.server.sendResourceListChanged();
    await expect.poll(() => state.resourceTemplates.get("docs")).toEqual([]);
    expect(connection.resourceTemplatesStale).toBe(false);
    expect((await readColdResourceList("docs", def)).details).toMatchObject({
      resourceTemplates: [],
    });
  });

  it("retries transient template refresh failures atomically while updating skills once", async () => {
    await useTempAgentDir("mcp-210-transient-cache-");

    let version = 1;
    let failTemplateList = false;
    let listChangedNotifications = 0;
    let templateAttempts = 0;
    let skillListAttempts = 0;
    const oldSkillText = "---\nname: old-skill\ndescription: Original skill.\n---\nOld.\n";
    const currentSkillText =
      "---\nname: current-skill\ndescription: Current skill.\n---\nCurrent.\n";
    const oldSkill = await skillEntry("old-skill", { "SKILL.md": oldSkillText });
    const currentSkill = await skillEntry("current-skill", { "SKILL.md": currentSkillText });
    const initialSkillRead = Promise.withResolvers<AbortSignal>();
    const releaseOldSkill = Promise.withResolvers<undefined>();
    onTestFinished(() => {
      releaseOldSkill.resolve(undefined);
    });

    const retrySkills = new SkillsExtension({
      source: {
        list: async () => {
          skillListAttempts += 1;
          return { skills: [version === 1 ? oldSkill : currentSkill] };
        },
        get: async (uri) => [oldSkill, currentSkill].find((skill) => skill.uri === uri),
        read: async (uri, ctx) => {
          if (uri === oldSkill.uri) {
            initialSkillRead.resolve(ctx.mcpReq.signal);
            await releaseOldSkill.promise;
            return { text: oldSkillText };
          }
          return uri === currentSkill.uri ? { text: currentSkillText } : undefined;
        },
      },
    });
    const retryServer = createInMemoryServer(
      "template-retry",
      { resources: { listChanged: true } },
      (s) => {
        s.setRequestHandler("resources/list", () => ({
          resources: [{ name: `index_v${version}`, uri: `docs://index-v${version}` }],
        }));
        s.setRequestHandler("resources/templates/list", () => {
          templateAttempts += 1;
          if (failTemplateList) {
            throw new Error("transient template backend failure");
          }
          return {
            resourceTemplates: [{ name: "doc", uriTemplate: `docs://v${version}/{slug}` }],
          };
        });
      },
      { extensions: [retrySkills] },
    );

    const retryDef: ServerDefinition = { url: "https://retry.invalid/mcp", auth: false };
    const { state } = await connectWithProductionRuntime(host, "docs", retryServer, retryDef);
    updateMetadataCache(state, "docs");
    state.onToolMetadataUpdated = (_server, reason) => {
      if (reason === "resources-list-changed") {
        listChangedNotifications += 1;
      }
    };
    const initialSkillSignal = await initialSkillRead.promise;

    version = 2;
    failTemplateList = true;
    const attemptsBefore = templateAttempts;
    await retryServer.server.sendResourceListChanged();
    await expect.poll(() => templateAttempts).toBeGreaterThan(attemptsBefore);
    expect(state.manager.getConnection("docs")?.resourceTemplatesStale).toBe(true);
    expect(listChangedNotifications).toBe(0);
    await expect.poll(() => initialSkillSignal.aborted).toBe(true);
    releaseOldSkill.resolve(undefined);
    await expect
      .poll(() => state.skillMetadata?.get("docs")?.map((skill) => skill.name))
      .toEqual(["current-skill"]);
    expect(state.manager.getConnection("docs")?.resourceTemplatesStale).toBe(true);
    expect(skillListAttempts).toBe(2);

    // Flushing cache or starting cold before retry never mixes index-v2 with v1 templates.
    flushMetadataCache(state);
    expect((await readColdResourceList("docs", retryDef)).details).toMatchObject({
      items: [{ name: "index_v1", uri: "docs://index-v1" }],
      resourceTemplates: [{ name: "doc", uriTemplate: "docs://v1/{slug}" }],
    });

    const afterFailure = await executeResourceList(state, { server: "docs" });
    expect(afterFailure.details).toMatchObject({
      items: [{ name: "index_v1", uri: "docs://index-v1" }],
      resourceTemplates: [{ name: "doc", uriTemplate: "docs://v1/{slug}" }],
    });
    expect(state.manager.getConnection("docs")?.resourceTemplatesStale).toBe(true);

    failTemplateList = false;
    const afterRetry = await executeResourceList(state, { server: "docs" });
    expect(afterRetry.details).toMatchObject({
      items: [{ name: "index_v2", uri: "docs://index-v2" }],
      resourceTemplates: [{ name: "doc", uriTemplate: "docs://v2/{slug}" }],
    });
    expect(state.manager.getConnection("docs")?.resourceTemplatesStale).toBe(false);
    await state.manager.waitForSkills(["docs"]);
    expect(skillListAttempts).toBe(2);
    expect(state.skillMetadata?.get("docs")?.map((skill) => skill.name)).toEqual(["current-skill"]);

    expect((await readColdResourceList("docs", retryDef)).details).toMatchObject({
      items: [{ name: "index_v2", uri: "docs://index-v2" }],
      resourceTemplates: [{ name: "doc", uriTemplate: "docs://v2/{slug}" }],
    });
  });

  it("retains resource and prompt invalidation after failed list-change refreshes and retries on listing", async () => {
    let version = 1;
    let failResources = false;
    let failPrompts = false;
    const server = createInMemoryServer(
      "retry-list",
      { resources: { listChanged: true }, prompts: { listChanged: true } },
      (s) => {
        s.setRequestHandler("resources/list", () => {
          if (failResources) {
            throw new Error("resources temporarily unavailable");
          }
          return {
            resources: [{ name: `res_v${version}`, uri: `docs://res/v${version}` }],
          };
        });
        s.setRequestHandler("resources/templates/list", () => ({
          resourceTemplates: [
            { name: `tpl_v${version}`, uriTemplate: `docs://v${version}/{slug}` },
          ],
        }));
        s.setRequestHandler("prompts/list", () => {
          if (failPrompts) {
            throw new Error("prompts temporarily unavailable");
          }
          return { prompts: [{ name: `prompt_v${version}` }] };
        });
      },
    );

    const definition: ServerDefinition = { url: "https://retry-list.invalid/mcp", auth: false };
    const { state, connection } = await connectWithProductionRuntime(
      host,
      "retry-list",
      server,
      definition,
    );
    expect(connection.resources[0]?.name).toBe("res_v1");
    expect(connection.resourceTemplates?.[0]?.name).toBe("tpl_v1");
    expect(connection.prompts[0]?.name).toBe("prompt_v1");
    expect(state.promptMetadata.get("retry-list")?.[0]?.originalName).toBe("prompt_v1");

    version = 2;
    failResources = true;
    failPrompts = true;
    await server.server.sendResourceListChanged();
    await server.server.sendPromptListChanged();
    await expect.poll(() => connection.resourceTemplatesStale).toBe(true);
    await expect.poll(() => connection.promptsInvalidated).toBe(true);

    expect((await executeResourceList(state, { server: "retry-list" })).details).toMatchObject({
      items: [{ name: "res_v1", uri: "docs://res/v1" }],
      resourceTemplates: [{ name: "tpl_v1", uriTemplate: "docs://v1/{slug}" }],
    });
    expect((await executePromptList(state, { server: "retry-list" })).details).toMatchObject({
      items: [expect.objectContaining({ server: "retry-list", name: "prompt_v1" })],
    });
    expect(connection.resourceTemplatesStale).toBe(true);
    expect(connection.promptsInvalidated).toBe(true);

    failResources = false;
    failPrompts = false;
    expect((await executeResourceList(state, { server: "retry-list" })).details).toMatchObject({
      items: [{ name: "res_v2", uri: "docs://res/v2" }],
      resourceTemplates: [{ name: "tpl_v2", uriTemplate: "docs://v2/{slug}" }],
    });
    expect((await executePromptList(state, { server: "retry-list" })).details).toMatchObject({
      items: [expect.objectContaining({ server: "retry-list", name: "prompt_v2" })],
    });
    expect(connection.resourceTemplatesStale).toBe(false);
    expect(connection.promptsInvalidated).toBe(false);
  });

  it("stages startup resource invalidation and refreshes templates after activation", async () => {
    let version = 1;
    let resourceCalls = 0;
    const toolsStarted = Promise.withResolvers<undefined>();
    const releaseTools = Promise.withResolvers<undefined>();
    const server = createInMemoryServer(
      "startup-resources",
      { resources: { listChanged: true }, prompts: {} },
      (s) => {
        s.setRequestHandler("tools/list", async () => {
          toolsStarted.resolve(undefined);
          await releaseTools.promise;
          return { tools: [] };
        });
        s.setRequestHandler("resources/list", () => {
          resourceCalls += 1;
          return { resources: [{ name: `res_v${version}`, uri: `docs://res/v${version}` }] };
        });
        s.setRequestHandler("resources/templates/list", () => ({
          resourceTemplates: [
            { name: `tpl_v${version}`, uriTemplate: `docs://v${version}/{slug}` },
          ],
        }));
        s.setRequestHandler("prompts/list", () => ({ prompts: [] }));
      },
    );

    const owner = createMcpRuntimeOwner();
    const definition: ServerDefinition = { url: "https://startup.invalid/mcp", auth: false };
    const state = createInitialState(host.api, host.context, owner, {
      config: { settings: {}, mcpServers: { startup: definition } },
    });
    onTestFinished(async () => {
      releaseTools.resolve(undefined);
      await state.owner.stop();
      await state.manager.closeAll();
      await server.close();
    });
    const restore = await interceptNextClientConnect(server);

    let established:
      | {
          resources: string | undefined;
          templates: string | undefined;
          stale: boolean | undefined;
        }
      | undefined;
    state.manager.setConnectionChangeListener(() => {
      const current = state.manager.getConnection("startup");
      if (current) {
        established = {
          resources: current.resources[0]?.name,
          templates: current.resourceTemplates?.[0]?.name,
          stale: current.resourceTemplatesStale,
        };
      }
    });

    const connecting = state.manager.connect("startup", definition);
    try {
      await toolsStarted.promise;
      await expect.poll(() => resourceCalls).toBeGreaterThanOrEqual(1);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      version = 2;
      await server.server.sendResourceListChanged();
      await expect.poll(() => resourceCalls).toBeGreaterThanOrEqual(2);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20);
      });
      releaseTools.resolve(undefined);
      const connection = await connecting;
      expect(established).toEqual({
        resources: "res_v1",
        templates: "tpl_v1",
        stale: true,
      });
      await expect.poll(() => connection.resourceTemplates?.[0]?.name).toBe("tpl_v2");
      expect(connection.resources[0]?.name).toBe("res_v2");
      expect(connection.resourceTemplatesStale).toBe(false);
    } finally {
      releaseTools.resolve(undefined);
      await connecting.catch(() => {
        // Join failed setup cleanup.
      });
      restore();
    }
  });

  it("drops stale overlapping executeResourceList template refreshes when a newer resources/list_changed arrives", async () => {
    await useTempAgentDir("mcp-210-overlap-cache-");

    let version = 1;
    let holdTemplates = false;
    const heldTemplates: Array<PromiseWithResolvers<undefined>> = [];
    const server = createInMemoryServer(
      "overlap-templates",
      { resources: { listChanged: true } },
      (s) => {
        s.setRequestHandler("resources/list", () => ({
          resources: [{ name: `index_v${version}`, uri: `docs://index-v${version}` }],
        }));
        s.setRequestHandler("resources/templates/list", async () => {
          const captured = version;
          if (holdTemplates) {
            const held = Promise.withResolvers<undefined>();
            heldTemplates.push(held);
            await held.promise;
          }
          return {
            resourceTemplates: [
              { name: `doc_v${captured}`, uriTemplate: `docs://v${captured}/{slug}` },
            ],
          };
        });
      },
    );

    const def: ServerDefinition = { url: "https://overlap.invalid/mcp", auth: false };
    const { state } = await connectWithProductionRuntime(host, "overlap", server, def);
    updateMetadataCache(state, "overlap");

    version = 2;
    holdTemplates = true;
    await server.server.sendResourceListChanged();
    await expect.poll(() => heldTemplates.length).toBe(1);

    const refreshSpy = vi.spyOn(state.manager, "refreshStaleResourceCatalogs");
    const inFlightList = executeResourceList(state, { server: "overlap" });
    await expect.poll(() => refreshSpy.mock.calls.length).toBe(1);
    expect(heldTemplates).toHaveLength(1);

    version = 3;
    await server.server.sendResourceListChanged();
    await expect.poll(() => heldTemplates.length).toBe(2);

    // Resolving v2 first must not mix index-v3 with v2 templates in live state or disk cache.
    heldTemplates[0]?.resolve(undefined);
    const listResult = await inFlightList;
    expect(listResult.details).toMatchObject({
      items: [{ name: "index_v1", uri: "docs://index-v1" }],
      resourceTemplates: [{ name: "doc_v1", uriTemplate: "docs://v1/{slug}" }],
    });
    expect((await readColdResourceList("overlap", def)).details).toMatchObject({
      items: [{ name: "index_v1", uri: "docs://index-v1" }],
      resourceTemplates: [{ name: "doc_v1", uriTemplate: "docs://v1/{slug}" }],
    });

    // Resolving v3 commits (index-v3, v3) atomically to live state and disk cache.
    heldTemplates[1]?.resolve(undefined);
    await expect
      .poll(() => state.resourceTemplates.get("overlap")?.[0]?.uriTemplate)
      .toBe("docs://v3/{slug}");
    expect((await readColdResourceList("overlap", def)).details).toMatchObject({
      items: [{ name: "index_v3", uri: "docs://index-v3" }],
      resourceTemplates: [{ name: "doc_v3", uriTemplate: "docs://v3/{slug}" }],
    });
  });
});
