import { describe, expect, it, vi } from "vitest";
import { noop } from "./helpers.ts";
import { createMcpPanel } from "../../mcp-panel.ts";
import { computeServerHash, type MetadataCache } from "../../metadata-cache.ts";
import type { McpConfig, McpPanelCallbacks } from "../../types.ts";

function stripAnsi(input: string): string {
  return input.replace(/\x1b\[[0-9;]*m/g, "");
}

function createCache(config: McpConfig): MetadataCache {
  const github = config.mcpServers["github"];
  if (github === undefined) {
    throw new Error("Expected github server in panel test config");
  }
  return {
    version: 2,
    servers: {
      github: {
        configHash: computeServerHash(github),
        cachedAt: Date.now(),
        tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }],
        resources: [],
      },
    },
  };
}

function createCallbacks(
  status: "connected" | "idle" | "failed" | "needs-auth" | "disabled" = "needs-auth",
) {
  let currentStatus = status;
  const callbacks: McpPanelCallbacks = {
    reconnect: vi.fn<McpPanelCallbacks["reconnect"]>(async () => {
      currentStatus = "connected";
      return true;
    }),
    canAuthenticate: (serverName) => serverName === "github",
    authenticate: vi.fn<McpPanelCallbacks["authenticate"]>(async () => {
      currentStatus = "idle";
      return { ok: true };
    }),
    getConnectionStatus: () => currentStatus,
    refreshCacheAfterReconnect: () => null,
  };
  return callbacks;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("mcp-panel auth actions", () => {
  it("authenticates a needs-auth server when pressing enter", async () => {
    const config: McpConfig = {
      mcpServers: {
        github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" },
      },
    };
    const callbacks = createCallbacks("needs-auth");
    const tui = { requestRender: vi.fn<() => void>() };
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map(),
      callbacks,
      tui,
      done: noop,
    });

    panel.handleInput("\r");
    await Promise.resolve();

    expect(callbacks.authenticate).toHaveBeenCalledWith("github");
    const output = stripAnsi(panel.render(100).join("\n"));
    expect(output).toContain("OAuth finished for github");
    panel.dispose();
  });

  it("authenticates OAuth-capable idle servers with ctrl+a", async () => {
    const config: McpConfig = {
      mcpServers: {
        github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" },
      },
    };
    const callbacks = createCallbacks("idle");
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
    });

    panel.handleInput("\x01");
    await Promise.resolve();

    expect(callbacks.authenticate).toHaveBeenCalledWith("github");
    panel.dispose();
  });

  it("ignores the auth shortcut for a disabled server", async () => {
    const config: McpConfig = {
      mcpServers: {
        github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth", disabled: true },
      },
    };
    const callbacks = createCallbacks("disabled");
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
    });

    panel.handleInput("\x01");
    await Promise.resolve();

    expect(callbacks.authenticate).not.toHaveBeenCalled();
    panel.dispose();
  });

  it("automatically reconnects after successful OAuth", async () => {
    const config: McpConfig = {
      mcpServers: {
        github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" },
      },
    };
    const callbacks = createCallbacks("needs-auth");
    const panel = createMcpPanel({
      config,
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
    });

    panel.handleInput("\r");
    await Promise.resolve();
    await Promise.resolve();

    expect(callbacks.authenticate).toHaveBeenCalledWith("github");
    expect(callbacks.reconnect).toHaveBeenCalledWith("github", true);
    const output = stripAnsi(panel.render(100).join("\n"));
    expect(output).toContain("OAuth finished for github. Reconnected.");
    expect(output).toContain("connected");
    panel.dispose();
  });

  it("shows a retry notice when OAuth succeeds but reconnect does not", async () => {
    const config: McpConfig = {
      mcpServers: {
        github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" },
      },
    };
    const callbacks = createCallbacks("needs-auth");
    callbacks.reconnect = vi.fn<McpPanelCallbacks["reconnect"]>(async () => false);
    callbacks.getConnectionStatus = () => "needs-auth";
    const panel = createMcpPanel({
      config,
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
    });

    panel.handleInput("\r");
    await Promise.resolve();
    await Promise.resolve();

    expect(callbacks.authenticate).toHaveBeenCalledWith("github");
    expect(callbacks.reconnect).toHaveBeenCalledWith("github", true);
    const output = stripAnsi(panel.render(100).join("\n"));
    expect(output).toContain(
      "OAuth finished for github, but reconnect did not complete. Press ctrl+r to retry.",
    );
    panel.dispose();
  });

  it("uses the reconnect callback for ctrl+r", async () => {
    const config: McpConfig = {
      mcpServers: {
        github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" },
      },
    };
    const callbacks = createCallbacks("idle");
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
    });

    panel.handleInput("\x12");
    await Promise.resolve();

    expect(callbacks.reconnect).toHaveBeenCalledWith("github", undefined);
    expect(callbacks.authenticate).not.toHaveBeenCalled();
    panel.dispose();
  });

  it("shows concrete auth failure messages in the panel", async () => {
    const config: McpConfig = {
      mcpServers: {
        github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" },
      },
    };
    const callbacks = createCallbacks("needs-auth");
    callbacks.authenticate = vi.fn<McpPanelCallbacks["authenticate"]>(async () => ({
      ok: false,
      message: "browser launch failed",
    }));
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
    });

    panel.handleInput("\r");
    await Promise.resolve();

    const output = stripAnsi(panel.render(100).join("\n"));
    expect(output).toContain("OAuth failed for github: browser launch failed");
    expect(callbacks.reconnect).not.toHaveBeenCalled();
    panel.dispose();
  });

  it.each(["declined", "rejected"])(
    "refreshes the connection failure detail when auth is %s",
    async (outcome) => {
      const callbacks = createCallbacks("needs-auth");
      const auth = Promise.withResolvers<Awaited<ReturnType<McpPanelCallbacks["authenticate"]>>>();
      callbacks.authenticate = () => auth.promise;
      const panel = createMcpPanel({
        config: { mcpServers: { github: { url: "https://example.test/mcp", auth: "oauth" } } },
        cache: null,
        provenance: new Map(),
        callbacks,
        tui: { requestRender: noop },
        done: noop,
      });
      try {
        panel.handleInput("\r");
        callbacks.getConnectionStatus = () => "failed";
        callbacks.getFailureMessage = () => "Connection refused after revocation";
        if (outcome === "declined") {
          auth.resolve({ ok: false, message: "OAuth was declined" });
        } else {
          auth.reject(new Error("OAuth transport failed"));
        }
        await auth.promise.catch(noop);
        expect(stripAnsi(panel.render(100).join("\n"))).toContain(
          "Connection refused after revocation",
        );
        expect(callbacks.reconnect).not.toHaveBeenCalled();
      } finally {
        panel.dispose();
      }
    },
  );

  it.each(["success", "rejection"])(
    "ignores late auth %s after closing the panel",
    async (outcome) => {
      const callbacks = createCallbacks("needs-auth");
      const auth = Promise.withResolvers<Awaited<ReturnType<McpPanelCallbacks["authenticate"]>>>();
      callbacks.authenticate = () => auth.promise;
      const requestRender = vi.fn<() => void>();
      const done = vi.fn<() => void>();
      const panel = createMcpPanel({
        config: { mcpServers: { github: { url: "https://example.test/mcp", auth: "oauth" } } },
        cache: null,
        provenance: new Map(),
        callbacks,
        tui: { requestRender },
        done,
      });
      try {
        panel.handleInput("\r");
        expect(stripAnsi(panel.render(100).join("\n"))).toContain("Authenticating github");
        panel.handleInput("\x1b");
        expect(done).toHaveBeenCalledOnce();
        const closedRows = panel.render(100);
        requestRender.mockClear();
        callbacks.getConnectionStatus = () => "idle";
        if (outcome === "success") {
          auth.resolve({ ok: true });
        } else {
          auth.reject(new Error("late auth error"));
        }
        await auth.promise.catch(noop);
        expect(callbacks.reconnect).not.toHaveBeenCalled();
        expect(requestRender).not.toHaveBeenCalled();
        expect(panel.render(100)).toEqual(closedRows);
      } finally {
        panel.dispose();
      }
    },
  );

  it.each(["success", "rejection"])("ignores late reconnect %s after disposal", async (outcome) => {
    const callbacks = createCallbacks("idle");
    const reconnect = Promise.withResolvers<boolean>();
    callbacks.reconnect = () => reconnect.promise;
    const refresh = vi.fn<McpPanelCallbacks["refreshCacheAfterReconnect"]>(() => null);
    callbacks.refreshCacheAfterReconnect = refresh;
    const requestRender = vi.fn<() => void>();
    const panel = createMcpPanel({
      config: { mcpServers: { github: { command: "server" } } },
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender },
      done: noop,
    });
    panel.handleInput("\x12");
    const pendingRows = panel.render(100);
    expect(stripAnsi(pendingRows.join("\n"))).toContain("connecting");
    panel.dispose();
    requestRender.mockClear();
    callbacks.getConnectionStatus = () => "connected";
    if (outcome === "success") {
      reconnect.resolve(true);
    } else {
      reconnect.reject(new Error("late reconnect error"));
    }
    await reconnect.promise.catch(noop);
    expect(refresh).not.toHaveBeenCalled();
    expect(requestRender).not.toHaveBeenCalled();
    expect(panel.render(100)).toEqual(pendingRows);
  });

  it("sanitizes OSC sequences in auth notice server names and messages", async () => {
    const serverName = "git\x9d8;;https://example.invalid/server\x1b\\hub\x9d8;;\x1b\\";
    const config: McpConfig = {
      mcpServers: {
        [serverName]: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" },
      },
    };
    const callbacks = createCallbacks("needs-auth");
    callbacks.canAuthenticate = () => true;
    callbacks.authenticate = vi.fn<McpPanelCallbacks["authenticate"]>(async () => ({
      ok: false,
      message: "browser \x9d8;;https://example.invalid/error\x1b\\launch\x9d8;;\x1b\\ failed",
    }));
    callbacks.getConnectionStatus = () => "needs-auth";
    const panel = createMcpPanel({
      config,
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
    });

    panel.handleInput("\r");
    await Promise.resolve();

    const output = stripAnsi(panel.render(100).join("\n"));
    expect(output).toContain("OAuth failed for github: browser launch failed");
    expect(output).not.toContain("\x1b]");
    expect(output).not.toContain("\x9d");
    expect(output).not.toContain("https://example.invalid/server");
    expect(output).not.toContain("https://example.invalid/error");
    panel.dispose();
  });

  it("does not start duplicate auth while auth is already in flight", async () => {
    const config: McpConfig = {
      mcpServers: {
        github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" },
      },
    };
    const callbacks = createCallbacks("needs-auth");
    const auth = deferred<{ ok: boolean }>();
    callbacks.authenticate = vi.fn<McpPanelCallbacks["authenticate"]>(() => auth.promise);
    const panel = createMcpPanel({
      config,
      cache: createCache(config),
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
    });

    panel.handleInput("\r");
    panel.handleInput("\r");
    panel.handleInput("\x01");

    expect(callbacks.authenticate).toHaveBeenCalledTimes(1);
    auth.resolve({ ok: true });
    await Promise.resolve();
    panel.dispose();
  });

  it("filters the auth picker to OAuth-capable servers", () => {
    const config: McpConfig = {
      mcpServers: {
        github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" },
        local: { command: "node", args: ["server.js"] },
      },
    };
    const callbacks = createCallbacks("needs-auth");
    const panel = createMcpPanel({
      config,
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
      options: {
        authOnly: true,
        noticeLines: ["Select an OAuth MCP server"],
      },
    });

    const output = stripAnsi(panel.render(100).join("\n"));
    expect(output).toContain("MCP OAuth");
    expect(output).toContain("github");
    expect(output).not.toContain("local");
    panel.dispose();
  });

  it("treats Space as a no-op in auth-only mode", () => {
    const config: McpConfig = {
      mcpServers: {
        github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" },
      },
    };
    const callbacks = createCallbacks("needs-auth");
    const panel = createMcpPanel({
      config,
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
      options: {
        authOnly: true,
      },
    });

    panel.handleInput(" ");

    expect(callbacks.authenticate).not.toHaveBeenCalled();
    panel.dispose();
  });

  it("searches server rows directly in auth-only mode", () => {
    const config: McpConfig = {
      mcpServers: {
        github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" },
        gitlab: { url: "https://gitlab.example.com/mcp", auth: "oauth" },
      },
    };
    const callbacks = createCallbacks("needs-auth");
    callbacks.canAuthenticate = () => true;
    const panel = createMcpPanel({
      config,
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
      options: {
        authOnly: true,
      },
    });

    panel.handleInput("l");
    panel.handleInput("a");
    panel.handleInput("b");

    const output = stripAnsi(panel.render(100).join("\n"));
    expect(output).toContain("gitlab");
    expect(output).not.toContain("github");
    panel.dispose();
  });

  it("ignores description-search shortcut in auth-only mode", () => {
    const config: McpConfig = {
      mcpServers: {
        github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" },
        gitlab: { url: "https://gitlab.example.com/mcp", auth: "oauth" },
      },
    };
    const callbacks = createCallbacks("needs-auth");
    callbacks.canAuthenticate = () => true;
    const panel = createMcpPanel({
      config,
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
      options: {
        authOnly: true,
      },
    });

    panel.handleInput("?");
    panel.handleInput("l");
    panel.handleInput("a");
    panel.handleInput("b");

    const output = stripAnsi(panel.render(100).join("\n"));
    expect(output).not.toContain("desc:");
    expect(output).toContain("gitlab");
    expect(output).not.toContain("github");
    panel.dispose();
  });
});
