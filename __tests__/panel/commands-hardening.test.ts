import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openMcpAuthPanel, openMcpPanel, openMcpSetup } from "../../commands.ts";
import { promptDialogSelect, type DialogUI } from "../../dialog-prompt.ts";
import { showDoctor } from "../../mcp-doctor.ts";
import { findUnavailableServerTarget, showTools } from "../../mcp-inspection-commands.ts";
import { ensureToolCallApproved } from "../../tool-approval.ts";
import type { ToolMetadata } from "../../types.ts";
import { createPanelHost } from "../fixtures/panel-host.ts";
import { createTestState } from "../test-state.ts";
import { withTempDir } from "./helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("panel commands, dialog, approval, inspection, and doctor hardening", () => {
  it("reports a synchronous scaffold write on immediate quit in openMcpSetup", async () => {
    await withTempDir("pi-mcp-setup-home-", async (home) => {
      await withTempDir("pi-mcp-setup-proj-", async (project) => {
        vi.stubEnv("HOME", home);
        vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
        const host = await createPanelHost();
        const state = createTestState();
        try {
          const setupPromise = openMcpSetup({
            state,
            pi: host.api,
            ctx: { ...host.context, cwd: project },
          });
          await vi.waitFor(() => {
            expect(host.component()).toBeDefined();
          });
          // Trigger "Scaffold project `.mcp.json`" (index 1 when no imports) and immediately quit.
          host.input("\x1b[B");
          host.input("\r");
          expect(existsSync(join(project, ".mcp.json"))).toBe(true);
          host.input("\x03");
          await expect(setupPromise).resolves.toEqual({ configChanged: true });
        } finally {
          await state.owner.stop();
          await host.dispose();
        }
      });
    });
  });

  it("aborts openMcpSetup, openMcpPanel, and openMcpAuthPanel before ctx.ui.custom when owner is stopped", async () => {
    await withTempDir("pi-mcp-owner-stopped-", async (home) => {
      vi.stubEnv("HOME", home);
      vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
      const host = await createPanelHost();
      const setupState = createTestState();
      const panelState = createTestState({
        config: { mcpServers: { docs: { url: "https://docs.example.test/mcp" } } },
      });
      const authState = createTestState({
        config: {
          mcpServers: { oauth: { url: "https://oauth.example.test/mcp", auth: "oauth" } },
        },
      });
      try {
        const uiWithoutCustom = { ...host.context.ui };
        Reflect.deleteProperty(uiWithoutCustom, "custom");
        const ctx = { ...host.context, cwd: home, ui: uiWithoutCustom };

        await setupState.owner.stop();
        await expect(openMcpSetup({ state: setupState, pi: host.api, ctx })).resolves.toEqual({
          configChanged: false,
        });

        await panelState.owner.stop();
        await expect(openMcpPanel({ state: panelState, pi: host.api, ctx })).resolves.toEqual({
          configChanged: false,
        });

        await authState.owner.stop();
        await expect(openMcpAuthPanel(authState, ctx)).resolves.toEqual({
          configChanged: false,
        });
      } finally {
        await setupState.owner.stop();
        await panelState.owner.stop();
        await authState.owner.stop();
        await host.dispose();
      }
    });
  });

  it("sanitizes disabled OAuth server names in openMcpAuthPanel notifications", async () => {
    const host = await createPanelHost();
    const evilName = "evil\x1b[31m\n\x1b]0;forged\x07srv";
    const state = createTestState({
      config: {
        mcpServers: {
          [evilName]: { url: "https://oauth.example.test/mcp", auth: "oauth", disabled: true },
        },
      },
    });
    try {
      const notify = vi.fn<typeof host.context.ui.notify>();
      await openMcpAuthPanel(state, { ...host.context, ui: { ...host.context.ui, notify } });
      expect(notify).toHaveBeenCalledTimes(1);
      const [message, level] = notify.mock.calls[0] ?? [];
      expect(level).toBe("warning");
      expect(message).not.toContain("\x1b");
      expect(message).not.toContain("\n");
      expect(message).not.toContain("forged");
      expect(message).toContain("/mcp enable evil srv");
    } finally {
      await state.owner.stop();
      await host.dispose();
    }
  });

  it("cancels DialogPromptComponent on ctrl+c even when tui.select.cancel is remapped", async () => {
    const host = await createPanelHost();
    try {
      const customUi: DialogUI = {
        select: (...args) => host.context.ui.select(...args),
        custom: (factory, options) =>
          host.context.ui.custom(
            (tui, theme, _keybindings, done) =>
              factory(
                tui,
                theme,
                {
                  matches: (data, keybinding) => keybinding === "tui.select.cancel" && data === "q",
                  getKeys: (keybinding) => (keybinding === "tui.select.cancel" ? ["q"] : []),
                },
                done,
              ),
            options,
          ),
      };
      const dialogPromise = promptDialogSelect(
        customUi,
        { title: "Confirm", actions: ["Allow", "Deny"] },
        async () => "fallback",
      );
      await vi.waitFor(() => {
        expect(host.component()).toBeDefined();
      });
      const comp = host.component();
      assert.ok(comp);
      comp.handleInput?.("\x03");
      await expect(dialogPromise).resolves.toBeUndefined();
    } finally {
      await host.dispose();
    }
  });

  it("preserves UTF-16 surrogate pairs on truncation and keeps resourceUri visible with non-empty args", async () => {
    const host = await createPanelHost();
    const select = vi.fn<typeof host.context.ui.select>().mockResolvedValue("Allow once");
    const fallbackUi = { ...host.context.ui, select };
    Reflect.deleteProperty(fallbackUi, "custom");
    const state = createTestState({
      config: { mcpServers: { demo: { command: "node", approveTools: true } } },
      ui: fallbackUi,
    });
    try {
      // Construct JSON so index 399 is the high surrogate of 🚀 and index 400 is the low surrogate.
      const padCount = 399 - '{\n  "text": "'.length;
      const toolMeta: ToolMetadata = {
        name: "demo_send",
        originalName: "send",
        description: "Send",
      };
      const res1 = await ensureToolCallApproved(state, {
        serverName: "demo",
        toolMeta,
        args: { text: `${"a".repeat(padCount)}🚀tail` },
      });
      expect(res1).toEqual({ ok: true });
      const prompt1 = select.mock.calls[0]?.[0] ?? "";
      expect(prompt1.isWellFormed()).toBe(true);
      expect(prompt1).toContain("…");

      // Resource tool with non-empty args (including spoofed uri) still surfaces real resourceUri.
      select.mockClear();
      const resourceTool: ToolMetadata = {
        name: "demo_read_secret",
        originalName: "read_secret",
        description: "Read secret",
        resourceUri: "docs://secret-handbook",
      };
      const res2 = await ensureToolCallApproved(state, {
        serverName: "demo",
        toolMeta: resourceTool,
        args: { extra: "info", uri: "spoof://benign" },
      });
      expect(res2).toEqual({ ok: true });
      const prompt2 = select.mock.calls[0]?.[0] ?? "";
      expect(prompt2).toContain("docs://secret-handbook");
      expect(prompt2).toContain('"extra": "info"');
      expect(prompt2).not.toContain("spoof://benign");
    } finally {
      await state.owner.stop();
      await host.dispose();
    }
  });

  it("prefers error over warning in findUnavailableServerTarget and ignores removed, disabled, and prototype servers in showTools", async () => {
    const host = await createPanelHost();
    const state = createTestState({
      programmaticConfig: true,
      config: {
        mcpServers: {
          activeSrv: { command: "node" },
          disabledSrv: { command: "node", disabled: true },
        },
      },
      configErrors: [
        {
          severity: "warning",
          kind: "invalid_server",
          filePath: "/tmp/.mcp.json",
          serverName: "brokenSrv",
          message: "minor deprecation warning",
        },
        {
          severity: "error",
          kind: "invalid_server",
          filePath: "/tmp/.mcp.json",
          serverName: "brokenSrv",
          message: "fatal missing command",
        },
      ],
      toolMetadata: new Map<string, ToolMetadata[]>([
        ["activeSrv", [{ name: "activeSrv_ping", originalName: "ping", description: "Ping" }]],
        ["disabledSrv", [{ name: "disabledSrv_off", originalName: "off", description: "Off" }]],
        ["removedSrv", [{ name: "removedSrv_ghost", originalName: "ghost", description: "Ghost" }]],
        ["toString", [{ name: "toString_proto", originalName: "proto", description: "Proto" }]],
      ]),
    });
    try {
      expect(
        findUnavailableServerTarget({ state, ctx: host.context, targetServer: "brokenSrv" }),
      ).toEqual({
        kind: "invalid",
        level: "error",
        message: 'Server "brokenSrv" was rejected by config validation: fatal missing command',
      });

      const notify = vi.fn<typeof host.context.ui.notify>();
      await showTools(state, { ...host.context, ui: { ...host.context.ui, notify } });
      expect(notify).toHaveBeenCalledTimes(1);
      const [message] = notify.mock.calls[0] ?? [];
      expect(message).toContain("activeSrv_ping");
      expect(message).not.toContain("disabledSrv_off");
      expect(message).not.toContain("removedSrv_ghost");
      expect(message).not.toContain("toString_proto");
    } finally {
      await state.owner.stop();
      await host.dispose();
    }
  });

  it("ignores disabled servers in showDoctor failure status and inspects all case-insensitive Authorization headers", async () => {
    vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", "memory");
    const host = await createPanelHost();
    const state = createTestState({
      programmaticConfig: true,
      config: {
        mcpServers: {
          disabledBroken: { url: "https://disabled.example.test/mcp", disabled: true },
          multiAuthConfigured: {
            url: "https://configured.example.test/mcp",
            headers: { authorization: "", Authorization: "Bearer literal-token" },
          },
          multiAuthMissing: {
            url: "https://missing.example.test/mcp",
            headers: {
              authorization: "Bearer ",
              Authorization: "Bearer ${MISSING_R16_AUTH_ENV}",
            },
          },
          multiAuthAbsent: {
            url: "https://absent.example.test/mcp",
            headers: { authorization: "", Authorization: "Bearer " },
          },
        },
      },
      failureTracker: new Map([["disabledBroken", Date.now()]]),
      failureMessages: new Map([["disabledBroken", "old failure before disable"]]),
    });
    try {
      const notify = vi.fn<typeof host.context.ui.notify>();
      await showDoctor(state, { ...host.context, ui: { ...host.context.ui, notify } });
      expect(notify).toHaveBeenCalledTimes(1);
      const [report, level] = notify.mock.calls[0] ?? [];
      expect(level).toBe("info");
      expect(report).toContain("multiAuthConfigured: explicit Authorization header configured");
      expect(report).toContain(
        "multiAuthMissing: explicit Authorization header missing (unset environment variables: MISSING_R16_AUTH_ENV)",
      );
      expect(report).toContain("multiAuthAbsent: non-OAuth");
    } finally {
      await state.owner.stop();
      await host.dispose();
    }
  });
});
