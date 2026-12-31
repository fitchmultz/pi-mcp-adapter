import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { McpHostRuntime } from "../host-runtime.ts";
import { WorkingSessionCoordinator } from "../host-working-session.ts";
import { catalogAuthHash } from "../catalog-auth.ts";
import { disambiguateToolName } from "../tool-names.ts";
import type { ServerEntry } from "../config-types.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";
import {
  FIXTURE_TOOLS_SERVER,
  HOST_PARITY_WAIT,
  SAVED_TOOL_OWNER_TYPE,
  saveCachedCatalog,
  useHostParityWorkspace,
} from "./host-parity-harness.ts";

describe("Pi host parity working session and frozen pins", () => {
  const createWorkspace = useHostParityWorkspace();

  it.each([
    { changed: false, saving: "none" },
    { changed: true, saving: "none" },
    { changed: true, saving: "before discovery" },
    { changed: true, saving: "after discovery" },
    { changed: true, saving: "during activation" },
  ])(
    "preserves frozen pins and resolves cached names on first live use (changed=$changed, saving=$saving)",
    async ({ changed, saving }) => {
      createWorkspace();
      const fixture = await createTestExtensionContext("builtin");
      const definition: ServerEntry = {
        url: "https://example.invalid/mcp",
        directTools: ["pin"],
      };
      const runtime = new McpHostRuntime(fixture.api, {
        config: {
          settings: { freezeDirectTools: true, toolPrefix: "none" },
          mcpServers: { docs: definition },
        },
      });
      const cache = (updated: boolean): void => {
        saveCachedCatalog({
          docs: {
            definition,
            authContextHash: requireValue(catalogAuthHash("docs", definition)),
            includePrompts: false,
            tools: [
              { name: "pin", description: updated ? "Changed pin" : "Original pin" },
              { name: "read", description: "Read docs" },
              ...(updated ? [{ name: "added", description: "New deferred tool" }] : []),
            ],
          },
        });
      };
      const hold = new AbortController();
      try {
        cache(false);
        runtime.install();
        if (saving === "after discovery") {
          await fixture.runner.emitResourcesDiscover(fixture.context.cwd, "startup");
        }
        const save = async () => {
          const callbacks = fixture.resourceLoader
            .getExtensions()
            .extensions.flatMap((ext) => ext.handlers.get("working_session_save") ?? []);
          await requireValue(callbacks[0])(
            { type: "working_session_save", boundary: "settled", signal: hold.signal },
            fixture.context,
          );
        };
        const heldAtStart = saving === "before discovery" || saving === "after discovery";
        if (heldAtStart) {
          await save();
        }
        await fixture.runner.emit({ type: "session_start", reason: "startup" });
        expect(runtime.state).toBeNull();
        expect(fixture.api.getActiveTools().includes("pin")).toBe(!heldAtStart);
        if (heldAtStart) {
          hold.abort();
        }
        const active = fixture.api.getActiveTools();
        expect(active).toContain("pin");
        expect(runtime.directToolsFrozen).toBe(true);
        const publicName = disambiguateToolName("read", "docs\0read");
        expect(fixture.runner.getToolDefinition(publicName)?.exposure).toBe("deferred");
        if (changed) {
          cache(true);
        }
        if (saving === "during activation") {
          await save();
        }
        const register = vi.spyOn(fixture.api, "registerTool");
        const gateway = requireValue(fixture.runner.getToolDefinition("mcp"));
        const result = await gateway.execute(
          "describe",
          { action: "describe", tool: publicName },
          undefined,
          undefined,
          fixture.runner.createToolContext("describe", undefined),
        );
        if (saving === "during activation") {
          assert.equal(register.mock.calls.length, 0);
        }
        hold.abort();
        expect
          .soft(result.details)
          .toMatchObject({ server: "docs", tool: { name: publicName, originalName: "read" } });
        expect
          .soft(runtime.state?.toolMetadata.get("docs")?.map((tool) => tool.name))
          .toContain(publicName);
        expect(fixture.runner.getToolDefinition("added")?.exposure).toBe(
          changed ? "deferred" : undefined,
        );
        expect(fixture.api.getActiveTools()).toEqual(active);
        expect(fixture.runner.getToolDefinition("pin")?.description).toContain("Original pin");
        expect(register.mock.calls.map(([tool]) => tool.name)).not.toContain("pin");
      } finally {
        hold.abort();
        await fixture.runner.emit({ type: "session_shutdown", reason: "quit" });
        await fixture.dispose();
      }
    },
  );

  it.each<{
    scenario: string;
    toolsByServer: Record<string, string[]>;
    omitted: string;
    exposesGateway: boolean;
    definition?: ServerEntry;
    activePin?: string;
  }>([
    {
      scenario: "frozen active pin",
      toolsByServer: { docs: ["pin", "read"] },
      omitted: "docs",
      exposesGateway: false,
    },
    {
      scenario: "genuinely missing live pin with another working pin",
      toolsByServer: { working: ["pin"], missing: ["other"] },
      omitted: "missing",
      exposesGateway: true,
    },
    {
      scenario: "directTools array with a deferred override and all effective pins registered",
      definition: {
        url: "https://example.invalid/mcp",
        directTools: ["pin", "read"],
        toolExposure: { pin: "deferred" },
      },
      toolsByServer: { docs: ["read"] },
      omitted: "docs",
      exposesGateway: false,
      activePin: disambiguateToolName("read", "docs\0read"),
    },
    {
      scenario: "directTools array with a hidden override and all effective pins registered",
      definition: {
        url: "https://example.invalid/mcp",
        directTools: ["pin", "read"],
        toolExposure: { pin: "hidden" },
      },
      toolsByServer: { docs: ["read"] },
      omitted: "docs",
      exposesGateway: false,
      activePin: disambiguateToolName("read", "docs\0read"),
    },
    {
      scenario: "directTools array with a missing explicit direct override",
      definition: {
        url: "https://example.invalid/mcp",
        directTools: ["pin"],
        toolExposure: { other: "direct" },
      },
      toolsByServer: { docs: ["pin"] },
      omitted: "docs",
      exposesGateway: true,
    },
  ])(
    "keeps the gateway hidden only when a missing configured pin is registered ($scenario)",
    async ({
      toolsByServer,
      omitted,
      exposesGateway,
      definition: configuredDefinition,
      activePin = "pin",
    }) => {
      createWorkspace();
      const fixture = await createTestExtensionContext("builtin");
      const definition: ServerEntry = configuredDefinition ?? {
        url: "https://example.invalid/mcp",
        directTools: ["pin"],
      };
      const servers = Object.keys(toolsByServer);
      const runtime = new McpHostRuntime(fixture.api, {
        config: {
          settings: { freezeDirectTools: true, disableProxyTool: true, toolPrefix: "none" },
          mcpServers: Object.fromEntries(servers.map((server) => [server, definition])),
        },
      });
      saveCachedCatalog(
        Object.fromEntries(
          Object.entries(toolsByServer).map(([server, tools]) => [
            server,
            {
              definition,
              authContextHash: requireValue(catalogAuthHash(server, definition)),
              includePrompts: false,
              tools: tools.map((name) => ({ name, description: name })),
            },
          ]),
        ),
      );
      runtime.install();
      try {
        await fixture.runner.emit({ type: "session_start", reason: "startup" });
        expect(runtime.directToolsFrozen).toBe(true);
        expect(fixture.api.getActiveTools()).toContain(activePin);
        expect(fixture.api.getActiveTools()).not.toContain("mcp");
        await runtime.getToolState();
        const state = requireValue(runtime.state);
        state.toolMetadata.set(omitted, []);
        await requireValue(state.onToolMetadataUpdated)(omitted, "tools-list-changed");
        expect(fixture.api.getActiveTools()).toContain(activePin);
        expect(fixture.api.getActiveTools().includes("mcp")).toBe(exposesGateway);
        expect(fixture.runner.getToolDefinition("mcp")?.exposure).toBe(
          exposesGateway ? undefined : "hidden",
        );
      } finally {
        await fixture.runner.emit({ type: "session_shutdown", reason: "quit" });
        await fixture.dispose();
      }
    },
  );

  it("defers tool-surface mutations during working_session_save and reports active blockers truthfully", async () => {
    const { project } = createWorkspace();
    const fixture = await createTestExtensionContext("builtin");
    const registerToolSpy = vi.spyOn(fixture.api, "registerTool");
    const registerCommandSpy = vi.spyOn(fixture.api, "registerCommand");
    const setActiveToolsSpy = vi.spyOn(fixture.api, "setActiveTools");
    const runtime = new McpHostRuntime(fixture.api, {
      config: {
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [FIXTURE_TOOLS_SERVER],
            lifecycle: "eager",
            directTools: true,
          },
        },
      },
    });
    runtime.install();
    try {
      const saveCallbacks = fixture.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("working_session_save") ?? []);
      expect(saveCallbacks).toHaveLength(1);
      const onSave = requireValue(saveCallbacks[0]);

      const startCallbacks = fixture.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => ext.handlers.get("session_start") ?? []);
      await requireValue(startCallbacks[0])(
        { type: "session_start", reason: "startup" },
        { ...fixture.context, cwd: project },
      );
      await vi.waitUntil(
        () => runtime.state !== null && fixture.api.getActiveTools().includes("mcp__demo__noop"),
        HOST_PARITY_WAIT,
      );
      const state = requireValue(runtime.state);
      const connection = requireValue(state.manager.getConnection("demo"));
      const manager = SessionManager.inMemory(project);
      const saveContext = { ...fixture.context, sessionManager: manager };
      const ownerEntries = () =>
        manager
          .getBranch()
          .flatMap((entry) =>
            entry.type === "custom" && entry.customType === SAVED_TOOL_OWNER_TYPE
              ? [entry.data]
              : [],
          );
      const appendEntry = (type: string, data: unknown) => manager.appendCustomEntry(type, data);

      // Idle save reports no blockers.
      const idleHold = new AbortController();
      expect(
        await onSave(
          {
            type: "working_session_save",
            boundary: "settled",
            signal: idleHold.signal,
            appendEntry,
          },
          saveContext,
        ),
      ).toEqual({ blockers: [] });
      const savedNoop = [{ name: "mcp__demo__noop", server: "demo" }];
      expect(ownerEntries()).toEqual([savedNoop]);

      // Tool-surface and prompt-command updates while saving are deferred until the hold signal aborts.
      registerToolSpy.mockClear();
      registerCommandSpy.mockClear();
      setActiveToolsSpy.mockClear();
      state.toolMetadata.set("demo", [
        { name: "mcp__demo__noop", originalName: "noop", description: "Noop" },
        { name: "mcp__demo__added", originalName: "added", description: "Added during save" },
      ]);
      state.promptMetadata.set("demo", [
        {
          serverName: "demo",
          originalName: "added",
          commandName: "mcp__demo__added",
          description: "Added prompt during save",
          arguments: [],
        },
      ]);
      state.promptMetadataLive.add("demo");
      await state.onToolMetadataUpdated?.("demo", "tools-list-changed");
      expect(registerToolSpy).not.toHaveBeenCalled();
      expect(registerCommandSpy).not.toHaveBeenCalled();
      expect(setActiveToolsSpy).not.toHaveBeenCalled();

      idleHold.abort();
      expect(registerToolSpy).toHaveBeenCalled();
      const addedPromptCall = registerCommandSpy.mock.calls.find(
        ([commandName]) => commandName === "mcp__demo__added",
      );
      expect(addedPromptCall?.[1].description).toContain("Added prompt during save");
      expect(fixture.api.getActiveTools()).toContain("mcp__demo__added");

      for (let save = 0; save < 2; save++) {
        const nextHold = new AbortController();
        try {
          await onSave(
            {
              type: "working_session_save",
              boundary: "settled",
              signal: nextHold.signal,
              appendEntry,
            },
            saveContext,
          );
          expect(ownerEntries()).toEqual([
            savedNoop,
            [...savedNoop, { name: "mcp__demo__added", server: "demo" }],
          ]);
        } finally {
          nextHold.abort();
        }
      }

      fixture.api.setActiveTools([]);
      const emptyHold = new AbortController();
      try {
        await onSave(
          {
            type: "working_session_save",
            boundary: "settled",
            signal: emptyHold.signal,
            appendEntry,
          },
          saveContext,
        );
        expect(ownerEntries().at(-1)).toEqual([]);
      } finally {
        emptyHold.abort();
      }

      // Active in-flight requests and scripts are reported as blockers.
      state.manager.incrementInFlight(connection);
      state.activeScripts = 1;
      const busyHold = new AbortController();
      try {
        const readiness = await onSave(
          { type: "working_session_save", boundary: "turn", signal: busyHold.signal },
          fixture.context,
        );
        expect(readiness).toEqual({
          blockers: ["MCP requests to demo are in progress", "MCP script execution is in progress"],
        });
      } finally {
        state.manager.decrementInFlight(connection);
        state.activeScripts = 0;
        busyHold.abort();
      }
    } finally {
      await fixture.runner.emit({ type: "session_shutdown", reason: "quit" });
      await fixture.dispose();
    }
  });

  it("walks saved owner entries incrementally with deferred media without copying the branch", async () => {
    const testHost = await createTestExtensionContext();
    try {
      const manager = testHost.context.sessionManager;
      const coordinator = new WorkingSessionCoordinator();
      const active = ["mcp__demo__ping"];
      const pi = {
        getAllTools: () => [],
        getActiveTools: () => active,
        setActiveTools: vi.fn<(toolNames: string[]) => void>(),
      };
      const loader = {
        serverForTool: (name: string) => (name === "mcp__demo__ping" ? "demo" : undefined),
      };
      const appended: Array<{ customType: string; data: unknown }> = [];
      const appendEntry = (customType: string, data: unknown) => {
        appended.push({ customType, data });
        testHost.api.appendEntry(customType, data);
      };
      const controller = new AbortController();
      const getBranchSpy = vi.spyOn(manager, "getBranch");
      const getEntrySpy = vi.spyOn(manager, "getEntry");

      coordinator.saveToolOwners(
        { type: "working_session_save", boundary: "turn", signal: controller.signal, appendEntry },
        manager,
        pi,
        loader,
      );
      expect(appended).toHaveLength(1);
      expect(getBranchSpy).not.toHaveBeenCalled();

      const savedId = requireValue(manager.getLeafId());
      testHost.api.appendEntry("unrelated:turn", { n: 1 });
      const turnId = requireValue(manager.getLeafId());

      getEntrySpy.mockClear();
      coordinator.saveToolOwners(
        { type: "working_session_save", boundary: "turn", signal: controller.signal, appendEntry },
        manager,
        pi,
        loader,
      );
      expect(appended).toHaveLength(1);
      expect(getBranchSpy).not.toHaveBeenCalled();
      expect(getEntrySpy.mock.calls).toEqual([
        [turnId, { images: "defer" }],
        [savedId, { images: "defer" }],
      ]);

      active.length = 0;
      coordinator.saveToolOwners(
        { type: "working_session_save", boundary: "turn", signal: controller.signal, appendEntry },
        manager,
        pi,
        loader,
      );
      expect(appended).toHaveLength(2);
      expect(appended[1]?.data).toEqual([]);
      expect(getBranchSpy).not.toHaveBeenCalled();

      coordinator.restoreBranch(testHost.context, {
        pi,
        serverForTool: loader.serverForTool,
      });
      testHost.api.appendEntry("unrelated:turn", { n: 2 });
      const nextTurnId = requireValue(manager.getLeafId());
      getEntrySpy.mockClear();
      coordinator.reserveForConfig({ mcpServers: {} });
      expect(getEntrySpy.mock.calls).toEqual([[nextTurnId, { images: "defer" }]]);
    } finally {
      await testHost.dispose();
    }
  });
});
