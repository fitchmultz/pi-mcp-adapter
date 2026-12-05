import { resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { McpHostRuntime } from "../host-runtime.ts";
import { disambiguateToolName, formatToolName } from "../tool-names.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";
import { createTestExtensionContext } from "./test-extension-context.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([false, true])(
  "registers the saved tool name for the target branch without reconnecting (frozen: %s)",
  async (freezeDirectTools) => {
    vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
    vi.stubEnv("MCP_DIRECT_TOOLS", undefined);
    const fixture = await createTestExtensionContext("builtin");
    const server = {
      command: process.execPath,
      args: [resolve("__tests__/fixtures/tools-only-server.mjs")],
      lifecycle: "lazy" as const,
    };
    const runtime = new McpHostRuntime(fixture.api, {
      config: {
        settings: { freezeDirectTools },
        mcpServers: { "foo-bar": server, foo_bar: server },
      },
    });
    runtime.install();
    const sessionManager = SessionManager.inMemory(fixture.context.cwd);
    const root = sessionManager.appendCustomEntry("tree-test-root");
    let pending: string[] = [];
    const ctx = { ...fixture.context, sessionManager, getPendingMcpTools: () => pending };
    vi.spyOn(fixture.runner, "createContext").mockImplementation(() => ({ ...ctx }));
    const hold = new AbortController();
    try {
      await fixture.runner.emit({ type: "session_start", reason: "resume" });
      await runtime.initPromise;
      const handlers = requireValue(fixture.resourceLoader.getExtensions().extensions[0]).handlers;
      const save = requireValue(handlers.get("working_session_save")?.[0]);
      const state = requireValue(runtime.state);
      const gateway = requireValue(fixture.runner.getToolDefinition("mcp"));
      async function connect(alias: string) {
        const result = await gateway.execute(
          alias,
          { action: "connect", server: alias },
          undefined,
          undefined,
          { ...fixture.runner.createToolContext(alias, undefined), ...ctx },
        );
        expect(result.isError).not.toBe(true);
        return requireValue(state.manager.getConnection(alias));
      }
      const owner = await connect("foo-bar");
      const name = formatToolName("noop", "foo-bar", "mcp");
      expect(fixture.runner.getToolDefinition(name)?.exposure).toBe("deferred");
      fixture.api.setActiveTools([name]);
      const snapshot = new AbortController();
      try {
        await save(
          {
            type: "working_session_save",
            boundary: "settled",
            signal: snapshot.signal,
            appendEntry: (type: string, data: unknown) =>
              sessionManager.appendCustomEntry(type, data),
          },
          ctx,
        );
      } finally {
        snapshot.abort();
      }
      const target = requireValue(sessionManager.getLeafId());
      sessionManager.branch(root);
      const oldLeafId = sessionManager.appendCustomEntry("other-branch");
      fixture.api.setActiveTools([]);
      const sibling = await connect("foo_bar");
      const hashed = disambiguateToolName(name, "foo-bar\0noop");
      expect(fixture.runner.getToolDefinition(hashed)?.exposure).toBe("deferred");
      expect(fixture.runner.getToolDefinition(name)?.exposure).not.toBe("deferred");
      expect(runtime.directToolsFrozen).toBe(freezeDirectTools);

      sessionManager.branch(target);
      pending = [name];
      if (freezeDirectTools) {
        await save({ type: "working_session_save", boundary: "settled", signal: hold.signal }, ctx);
      }
      await fixture.runner.emit({
        type: "session_tree",
        oldLeafId,
        newLeafId: target,
        fromExtension: true,
      });
      expect(fixture.runner.getToolDefinition(name)?.exposure).toBe(
        freezeDirectTools ? "hidden" : "deferred",
      );
      hold.abort();
      const restored = requireValue(fixture.runner.getToolDefinition(name));
      expect(restored.exposure).toBe("deferred");
      const result = await restored.execute("restored", {}, undefined, undefined, {
        ...fixture.runner.createToolContext("restored", undefined),
        ...ctx,
      });
      expect(result.details).toMatchObject({ server: "foo-bar", tool: "noop" });
      expect(state.manager.getConnection("foo-bar")).toBe(owner);
      expect(state.manager.getConnection("foo_bar")).toBe(sibling);
    } finally {
      hold.abort();
      await fixture.runner.emit({ type: "session_shutdown", reason: "quit" });
      await fixture.dispose();
    }
  },
);
