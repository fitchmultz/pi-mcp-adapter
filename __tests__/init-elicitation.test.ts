import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as configModule from "../config.ts";
import { McpServerManager } from "../server-manager.ts";
import { createActivationFixture } from "./fixtures/strict-activation-boundaries.ts";
import { elicitationRequest } from "./runtime/fixtures/callback-http.ts";

async function openHost() {
  const host = await createActivationFixture();
  onTestFinished(() => host.dispose());
  return host;
}

describe("MCP host callbacks and browser handoff", () => {
  it.each(["tui", "rpc"] as const)("offers form and URL elicitation in %s mode", async (mode) => {
    const host = await openHost();
    host.runner.setUIContext(host.ui, mode);
    const wire = await host.wire({ inbound: true });
    await host.initialize({
      config: { mcpServers: { demo: { ...wire.definition, lifecycle: "eager" } } },
    });

    expect(wire.clientCapabilities()).toMatchObject({ elicitation: { form: {}, url: {} } });
    await expect.poll(wire.streamReady).toBe(true);
    expect(await wire.callback("elicitation/create", elicitationRequest).response).toMatchObject({
      result: { action: "cancel" },
    });
  });

  it.each([
    { mode: "print", enabled: true },
    { mode: "tui", enabled: false },
  ] as const)(
    "omits elicitation capabilities for $mode with setting $enabled",
    async ({ mode, enabled }) => {
      const host = await openHost();
      host.runner.setUIContext(mode === "print" ? undefined : host.ui, mode);
      const wire = await host.wire({ legacy: true });
      await host.initialize({
        config: {
          mcpServers: { demo: { ...wire.definition, lifecycle: "eager" } },
          settings: { elicitation: enabled },
        },
      });

      expect(wire.clientCapabilities()).toBeDefined();
      expect(wire.clientCapabilities()).not.toHaveProperty("elicitation");
    },
  );

  it("launches stdio servers in the SDK session cwd", async () => {
    const host = await openHost();
    const state = await host.initialize({
      config: {
        mcpServers: {
          local: {
            command: process.execPath,
            args: [join(import.meta.dirname, "runtime/fixtures/manager-cwd-server.ts")],
            lifecycle: "eager",
          },
        },
      },
    });

    const connection = state.manager.getConnection("local");
    assert(connection !== undefined);
    const cwd = await connection.client.callTool({ name: "cwd", arguments: {} });
    expect(cwd.content).toEqual([{ type: "text", text: await realpath(host.context.cwd) }]);
  });

  it("uses an isolated programmatic config without reading flags or files", async () => {
    const host = await openHost();
    const config = {
      mcpServers: {},
      settings: { sampling: false },
    };
    const getFlag = vi.spyOn(host.api, "getFlag");
    const loadMcpConfig = vi.spyOn(configModule, "loadMcpConfig");
    host.runner.setUIContext(undefined, "print");
    const state = await host.initialize({ config });

    expect(getFlag).not.toHaveBeenCalled();
    expect(loadMcpConfig).not.toHaveBeenCalled();
    expect(state.config).toEqual(config);
    expect(state.config).not.toBe(config);
  });

  it("keeps sampling bound to the current model and turn signal while the runtime is active", async () => {
    const host = await openHost();
    const [first, second] = host.context.modelRegistry.getAll();
    assert(first !== undefined && second !== undefined);
    const model = vi.spyOn(host.context, "model", "get").mockReturnValue(first);
    const firstSignal = new AbortController();
    const secondSignal = new AbortController();
    const signal = vi.spyOn(host.context, "signal", "get").mockReturnValue(firstSignal.signal);
    const sampling = vi.spyOn(McpServerManager.prototype, "setSamplingConfig");
    const state = await host.initialize({ config: { mcpServers: {} } });
    const callbacks = sampling.mock.calls[0]?.[0];
    assert(callbacks !== undefined);

    model.mockReturnValue(second);
    signal.mockReturnValue(secondSignal.signal);
    expect(callbacks.getCurrentModel()).toEqual(second);
    const activeSignal = callbacks.getSignal();
    assert(activeSignal !== undefined);
    expect(activeSignal.aborted).toBe(false);
    secondSignal.abort(new Error("turn cancelled"));
    expect(activeSignal.aborted).toBe(true);

    await state.owner.stop("reload");
    expect(callbacks.getCurrentModel()).toBeUndefined();
    expect(callbacks.getSignal()?.aborted).toBe(true);
  });

  it.skipIf(process.platform === "win32")("uses the configured BROWSER to open a URL", async () => {
    const host = await openHost();
    vi.stubEnv("BROWSER", "custom-test-browser");
    const execSpy = vi.spyOn(host.api, "exec").mockResolvedValue({
      stdout: "",
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    });
    try {
      const state = await host.initialize({ config: { mcpServers: {} } });
      await state.openBrowser("https://example.com/oauth-browser");
      const targetUrl = "https://example.com/oauth-browser";
      const [expectedCommand, expectedArgs]: [string, string[]] =
        process.platform === "darwin"
          ? ["open", ["-a", "custom-test-browser", targetUrl]]
          : ["custom-test-browser", [targetUrl]];
      expect(execSpy).toHaveBeenCalledWith(expectedCommand, expectedArgs, {
        signal: state.owner.signal,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("opens both default and configured Windows browsers without pi.exec", async () => {
    const host = await openHost();
    const open = vi.fn<
      (target: string, options?: { app: { name: string } }) => Promise<{ exitCode: number }>
    >(async () => ({ exitCode: 0 }));
    const exec = vi.spyOn(host.api, "exec");
    vi.resetModules();
    vi.doMock(import("node:os"), async (importOriginal) => ({
      ...(await importOriginal()),
      platform: () => "win32",
    }));
    vi.doMock("open", () => ({ default: open }));
    try {
      const { openUrl } = await import("../host-open.ts");
      const url = "https://example.com/oauth-browser";
      await openUrl(host.api, url);
      await openUrl(host.api, url, "custom-test-browser");
      expect(open.mock.calls).toEqual([
        [url, undefined],
        [url, { app: { name: "custom-test-browser" } }],
      ]);
      expect(exec).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("node:os");
      vi.doUnmock("open");
    }
  });
});
