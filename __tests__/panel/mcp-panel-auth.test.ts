import { describe, expect, it, vi } from "vitest";
import { createMcpPanel } from "../../mcp-panel.ts";
import type { McpConfig, McpPanelCallbacks } from "../../types.ts";
import {
  createPanelCallbacks,
  createServerCacheEntry,
  flushMicrotasks,
  noop,
  stripSgr,
} from "./helpers.ts";

const GITHUB_URL = "https://api.githubcopilot.com/mcp";

function createAuthCallbacks(
  status: "connected" | "idle" | "failed" | "needs-auth" | "disabled" = "needs-auth",
  overrides: Partial<McpPanelCallbacks> = {},
): McpPanelCallbacks {
  let currentStatus = status;
  return createPanelCallbacks({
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
    ...overrides,
  });
}

describe("mcp-panel auth actions", () => {
  it.each([
    {
      label: "reconnects after successful OAuth",
      reconnectOk: true,
      finalStatus: "connected" as const,
      expectedNotice: "OAuth finished for github. Reconnected.",
    },
    {
      label: "shows retry notice when post-OAuth reconnect does not complete",
      reconnectOk: false,
      finalStatus: "needs-auth" as const,
      expectedNotice:
        "OAuth finished for github, but reconnect did not complete. Press ctrl+r to retry.",
    },
  ])(
    "handles post-OAuth reconnect ($label)",
    async ({ reconnectOk, finalStatus, expectedNotice }) => {
      const callbacks = createAuthCallbacks(
        "needs-auth",
        reconnectOk
          ? {}
          : {
              reconnect: vi.fn<McpPanelCallbacks["reconnect"]>(async () => false),
              getConnectionStatus: () => finalStatus,
            },
      );
      const panel = createMcpPanel({
        config: { mcpServers: { github: { url: GITHUB_URL, auth: "oauth" } } },
        cache: null,
        provenance: new Map(),
        callbacks,
        tui: { requestRender: noop },
        done: noop,
      });
      try {
        panel.handleInput("\r");
        await flushMicrotasks();

        expect(callbacks.authenticate).toHaveBeenCalledWith("github");
        expect(callbacks.reconnect).toHaveBeenCalledWith("github", true);
        const output = stripSgr(panel.render(100).join("\n"));
        expect(output).toContain(expectedNotice);
        expect(output).toContain(reconnectOk ? "connected" : "needs auth");
      } finally {
        panel.dispose();
      }
    },
  );

  it("preserves the post-auth Reconnecting notice across keypresses while reconnect is in flight", async () => {
    const reconnectDeferred = Promise.withResolvers<boolean>();
    const panel = createMcpPanel({
      config: {
        mcpServers: {
          github: { url: GITHUB_URL, auth: "oauth" },
          other: { url: "https://other.example.test/mcp" },
        },
      },
      cache: null,
      provenance: new Map(),
      callbacks: createAuthCallbacks("idle", {
        reconnect: () => reconnectDeferred.promise,
      }),
      tui: { requestRender: noop, terminal: { rows: 24, columns: 80 } },
      done: noop,
    });
    try {
      panel.handleInput("\x01");
      await flushMicrotasks();
      expect(stripSgr(panel.render(80).join("\n"))).toContain(
        "OAuth finished for github. Reconnecting...",
      );
      panel.handleInput("\x1b[B");
      expect(stripSgr(panel.render(80).join("\n"))).toContain(
        "OAuth finished for github. Reconnecting...",
      );
      reconnectDeferred.resolve(true);
      await flushMicrotasks();
      panel.handleInput("\x1b[A");
      expect(stripSgr(panel.render(80).join("\n"))).not.toContain("Reconnecting...");
    } finally {
      panel.dispose();
    }
  });

  it.each([
    {
      label: "ctrl+a authenticates an idle OAuth-capable server",
      status: "idle" as const,
      disabled: false,
      key: "\x01",
      expectAuth: true,
      expectReconnect: false,
    },
    {
      label: "ctrl+a ignores a disabled server",
      status: "disabled" as const,
      disabled: true,
      key: "\x01",
      expectAuth: false,
      expectReconnect: false,
    },
    {
      label: "ctrl+r reconnects without starting OAuth",
      status: "idle" as const,
      disabled: false,
      key: "\x12",
      expectAuth: false,
      expectReconnect: true,
    },
  ])(
    "handles auth and reconnect shortcuts ($label)",
    async ({ status, disabled, key, expectAuth, expectReconnect }) => {
      const github = { url: GITHUB_URL, auth: "oauth" as const, ...(disabled ? { disabled } : {}) };
      const auth = Promise.withResolvers<Awaited<ReturnType<McpPanelCallbacks["authenticate"]>>>();
      const callbacks = createAuthCallbacks(status, {
        authenticate: vi.fn<McpPanelCallbacks["authenticate"]>(() => auth.promise),
      });
      const panel = createMcpPanel({
        config: { mcpServers: { github } },
        cache: { version: 2, servers: { github: createServerCacheEntry(github, ["search"]) } },
        provenance: new Map(),
        callbacks,
        tui: { requestRender: noop },
        done: noop,
      });
      try {
        panel.handleInput(key);
        await flushMicrotasks();

        expect(vi.mocked(callbacks.authenticate).mock.calls).toEqual(
          expectAuth ? [["github"]] : [],
        );
        const output = stripSgr(panel.render(100).join("\n"));
        expect(output.includes("Authenticating github...")).toBe(expectAuth);
        expect(vi.mocked(callbacks.reconnect).mock.calls).toEqual(
          expectReconnect ? [["github", undefined]] : [],
        );
      } finally {
        panel.dispose();
        auth.resolve({ ok: false });
      }
    },
  );

  it.each(["declined", "rejected"])(
    "shows auth failure details and refreshes connection failure when auth is %s",
    async (outcome) => {
      const callbacks = createAuthCallbacks("needs-auth");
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
          auth.resolve({ ok: false, message: "browser launch failed" });
        } else {
          auth.reject(new Error("OAuth transport failed"));
        }
        await auth.promise.catch(noop);
        const output = stripSgr(panel.render(100).join("\n"));
        expect(output).toContain(
          outcome === "declined"
            ? "OAuth failed for github: browser launch failed"
            : "OAuth failed for github: OAuth transport failed",
        );
        expect(output).toContain("Connection refused after revocation");
        expect(callbacks.reconnect).not.toHaveBeenCalled();
      } finally {
        panel.dispose();
      }
    },
  );

  it.each(["success", "rejection"])(
    "ignores late auth %s after closing the panel",
    async (outcome) => {
      const callbacks = createAuthCallbacks("needs-auth");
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
        expect(stripSgr(panel.render(100).join("\n"))).toContain("Authenticating github");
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
    const callbacks = createAuthCallbacks("idle");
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
    expect(stripSgr(pendingRows.join("\n"))).toContain("connecting");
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
      mcpServers: { [serverName]: { url: GITHUB_URL, auth: "oauth" } },
    };
    const callbacks = createAuthCallbacks("needs-auth", {
      canAuthenticate: () => true,
      authenticate: vi.fn<McpPanelCallbacks["authenticate"]>(async () => ({
        ok: false,
        message: "browser \x9d8;;https://example.invalid/error\x1b\\launch\x9d8;;\x1b\\ failed",
      })),
    });
    const panel = createMcpPanel({
      config,
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      panel.handleInput("\r");
      await Promise.resolve();

      const output = stripSgr(panel.render(100).join("\n"));
      expect(output).toContain("OAuth failed for github: browser launch failed");
      expect(output).not.toContain("\x1b]");
      expect(output).not.toContain("\x9d");
      expect(output).not.toContain("https://example.invalid/server");
      expect(output).not.toContain("https://example.invalid/error");
    } finally {
      panel.dispose();
    }
  });

  it("does not start duplicate auth while auth is already in flight", async () => {
    const github = { url: GITHUB_URL, auth: "oauth" as const };
    const auth = Promise.withResolvers<{ ok: boolean }>();
    const callbacks = createAuthCallbacks("needs-auth", {
      authenticate: vi.fn<McpPanelCallbacks["authenticate"]>(() => auth.promise),
    });
    const panel = createMcpPanel({
      config: { mcpServers: { github } },
      cache: { version: 2, servers: { github: createServerCacheEntry(github, ["search"]) } },
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
    });
    try {
      panel.handleInput("\r");
      panel.handleInput("\r");
      panel.handleInput("\x01");

      expect(callbacks.authenticate).toHaveBeenCalledTimes(1);
      auth.resolve({ ok: true });
      await Promise.resolve();
    } finally {
      panel.dispose();
    }
  });

  it("filters to OAuth-capable servers, ignores Space and ?, and searches directly in auth-only mode", () => {
    const callbacks = createAuthCallbacks("needs-auth", {
      canAuthenticate: (name) => name !== "local",
    });
    const panel = createMcpPanel({
      config: {
        mcpServers: {
          github: { url: GITHUB_URL, auth: "oauth" },
          gitlab: { url: "https://gitlab.example.com/mcp", auth: "oauth" },
          local: { command: "node", args: ["server.js"] },
        },
      },
      cache: null,
      provenance: new Map(),
      callbacks,
      tui: { requestRender: noop },
      done: noop,
      options: { authOnly: true, noticeLines: ["Select an OAuth MCP server"] },
    });
    try {
      const initial = stripSgr(panel.render(100).join("\n"));
      expect(initial).toContain("MCP OAuth");
      expect(initial).toContain("github");
      expect(initial).not.toContain("local");

      panel.handleInput(" ");
      expect(callbacks.authenticate).not.toHaveBeenCalled();

      // `?` is ignored in auth-only mode; typed letters filter servers directly.
      panel.handleInput("?");
      for (const ch of "lab") {
        panel.handleInput(ch);
      }
      const filtered = stripSgr(panel.render(100).join("\n"));
      expect(filtered).not.toContain("desc:");
      expect(filtered).toContain("gitlab");
      expect(filtered).not.toContain("github");
    } finally {
      panel.dispose();
    }
  });
});
