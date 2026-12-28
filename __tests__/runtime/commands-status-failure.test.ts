import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconnectServer, showStatus, showTools } from "../../commands.ts";
import { clearFailure } from "../../init-status.ts";
import { showDoctor } from "../../mcp-doctor.ts";
import { createPanelHost } from "../fixtures/panel-host.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { createTestState } from "../test-state.ts";

let host: Awaited<ReturnType<typeof createPanelHost>>;
const states: ReturnType<typeof createTestState>[] = [];
beforeAll(() => initTheme());
beforeEach(async () => {
  host = await createPanelHost();
});
afterEach(async () => {
  for (const state of states.splice(0)) {
    for (const name of state.failureTracker.keys()) {
      clearFailure(state, name);
    }
    await state.owner.stop();
  }
  await host.dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("MCP status failure reasons", () => {
  it("explains that an otherwise declarable tool needs codemode", async () => {
    const state = createTestState({
      config: {
        mcpServers: {
          demo: { command: "node", toolExposure: { hidden: "hidden", script: "codemode" } },
        },
      },
      toolMetadata: new Map([
        [
          "demo",
          ["unsafe", "hidden", "script"].map((name) => ({
            name,
            originalName: name,
            description: name,
            inputSchema: { type: "object", properties: { "StartTime<": { type: "string" } } },
          })),
        ],
      ]),
    });
    states.push(state);
    await showStatus(state, host.context);
    expect(host.context.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining(
        "1 tool uses codemode because providers reject their parameter names.",
      ),
      "info",
    );
  });

  it("includes the bounded failure reason as a safe single-line status", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const state = createTestState({
      config: { mcpServers: { demo: { command: "node" } } },
      failureTracker: new Map([["demo", Date.now() - 7000]]),
      failureMessages: new Map([
        ["demo", "stderr says\n\x1b]8;;https://secret.invalid/status\x07server failed\x1b]8;;\x07"],
      ]),
    });
    states.push(state);
    const { ui } = host.context;
    await showStatus(state, host.context);

    expect(ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("demo: failed 7s ago — stderr says server failed"),
      "info",
    );
    expect(requireValue(vi.mocked(ui.notify).mock.calls[0])[0]).not.toContain(
      "https://secret.invalid/status",
    );
  });

  it("reports real tool and resource counts while leaving cold catalogs undiscovered", async () => {
    const state = createTestState({
      config: { mcpServers: { docs: { command: "node" }, cold: { command: "node" } } },
      toolMetadata: new Map([
        [
          "docs",
          [
            { name: "docs_search", originalName: "search", description: "Search" },
            {
              name: "docs_read_guide",
              originalName: "read_guide",
              description: "Guide",
              resourceUri: "docs://guide",
            },
          ],
        ],
      ]),
    });
    states.push(state);
    const { ui } = host.context;
    await showStatus(state, host.context);
    const status = requireValue(vi.mocked(ui.notify).mock.calls[0])[0];
    expect(status).toContain("docs: cached (1 tool, 1 resource, cached)");
    expect(status).toContain("cold: not connected (undiscovered)");
    expect(status).not.toContain("0 tools");
    await showTools(state, host.context);
    const tools = requireValue(vi.mocked(ui.notify).mock.calls[1])[0];
    expect(tools).toContain("docs_search");
    expect(tools).toContain("Total: 1 tool");
    expect(tools).not.toContain("docs_read_guide");
    state.toolMetadata.clear();
    await showTools(state, host.context);
    expect(requireValue(vi.mocked(ui.notify).mock.calls[2])[0]).toBe(
      "No MCP tools discovered yet. Run /mcp reconnect to connect enabled servers and discover tools.",
    );
  });

  it("sanitizes captured diagnostics in reconnect notifications", async () => {
    const state = createTestState({
      config: { settings: {}, mcpServers: { demo: { command: "node" } } },
    });
    states.push(state);
    vi.spyOn(state.manager, "connect").mockRejectedValueOnce(
      new Error("stderr \x1b]52;c;clipboard-secret\x07server failed"),
    );
    await reconnectServer(state, host.context, "demo");

    expect(host.context.ui.notify).toHaveBeenCalledWith(
      "MCP: Failed to reconnect to demo: stderr server failed",
      "error",
    );
    expect(requireValue(vi.mocked(host.context.ui.notify).mock.calls[0])[0]).not.toContain(
      "clipboard-secret",
    );
  });

  it("reports targeted doctor validation rejections directly", async () => {
    const state = createTestState({
      programmaticConfig: true,
      config: { mcpServers: {} },
      configErrors: [
        {
          severity: "error",
          kind: "invalid_server",
          filePath: "/tmp/mcp.json",
          serverName: "broken",
          field: "command",
          message: "command must be a string",
        },
      ],
    });
    states.push(state);

    await showDoctor(state, host.context, {}, "broken");

    expect(host.context.ui.notify).toHaveBeenCalledWith(
      'Server "broken" was rejected by config validation: command must be a string',
      "error",
    );
  });

  it("reports a targeted blocked project server with its reason", async () => {
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-ws2-doctor-blocked-"));
    try {
      writeFileSync(
        join(project, ".mcp.json"),
        JSON.stringify({ mcpServers: { blockedSrv: { command: "node" } } }),
        "utf-8",
      );
      const state = createTestState({
        config: { mcpServers: {} },
        programmaticConfig: false,
        configPath: join(project, ".mcp.json"),
      });
      states.push(state);
      const ctx = { ...host.context, cwd: project, isProjectTrusted: () => false };

      await showDoctor(state, ctx, {}, "blockedSrv");

      const call = host.context.ui.notify.mock.calls.at(-1);
      expect(call?.[0]).toContain('Server "blockedSrv" is blocked in');
      expect(call?.[0]).toContain("Project is not trusted");
      expect(call?.[1]).toBe("warning");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("respects disabled native Pi discovery when /mcp tools explains an unavailable target", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-tools-native-pi-"));
    const previousHome = process.env.HOME;
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    try {
      const home = join(root, "home");
      const agentDir = join(home, ".pi", "agent");
      const project = join(root, "project");
      mkdirSync(join(agentDir, "fitch-mcp-adapter"), { recursive: true });
      mkdirSync(project, { recursive: true });
      writeFileSync(
        join(agentDir, "mcp.json"),
        JSON.stringify({ mcpServers: { blockedSrv: { command: "node" } } }),
        "utf-8",
      );
      writeFileSync(
        join(agentDir, "fitch-mcp-adapter", "mcp.json"),
        JSON.stringify({ mcpServers: { brokenSrv: { command: 99 } } }),
        "utf-8",
      );
      writeFileSync(
        join(project, ".mcp.json"),
        JSON.stringify({ mcpServers: { blockedSrv: { command: "node" } } }),
        "utf-8",
      );
      process.env.HOME = home;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const ctx = { ...host.context, cwd: project, isProjectTrusted: () => false };

      const disabled = createTestState({
        config: { mcpServers: {} },
        includeNativePi: false,
      });
      states.push(disabled);
      await showTools(disabled, ctx, "blockedSrv");
      expect(host.context.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('Server "blockedSrv" is blocked in'),
        "warning",
      );

      await showTools(disabled, ctx, "brokenSrv");
      expect(host.context.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("was rejected by config validation"),
        "error",
      );

      const active = createTestState({
        config: { mcpServers: {} },
        includeNativePi: true,
      });
      states.push(active);
      await showTools(active, ctx, "blockedSrv");
      expect(host.context.ui.notify).toHaveBeenLastCalledWith(
        'Server "blockedSrv" not found in config',
        "error",
      );
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
      if (previousAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("checks only the credentials used by each HTTP auth mode", async () => {
    const previous = process.env.PI_MCP_DOCTOR_MISSING_TOKEN;
    const previousEmpty = process.env.PI_MCP_DOCTOR_EMPTY_TOKEN;
    delete process.env.PI_MCP_DOCTOR_MISSING_TOKEN;
    process.env.PI_MCP_DOCTOR_EMPTY_TOKEN = "";
    try {
      const state = createTestState({
        programmaticConfig: true,
        config: {
          mcpServers: {
            implicit: {
              url: "https://implicit.example.test/mcp",
              bearerTokenEnv: "PI_MCP_DOCTOR_MISSING_TOKEN",
            },
            oauth: {
              url: "https://oauth.example.test/mcp",
              auth: "oauth",
              bearerTokenEnv: "PI_MCP_DOCTOR_MISSING_TOKEN",
            },
            bearer: {
              url: "https://bearer.example.test/mcp",
              auth: "bearer",
              bearerTokenEnv: "PI_MCP_DOCTOR_MISSING_TOKEN",
            },
            interpolated: {
              url: "https://interpolated.example.test/mcp",
              auth: "bearer",
              bearerToken: "secret-${PI_MCP_DOCTOR_MISSING_TOKEN}",
            },
            missingHeader: {
              url: "https://missing-header.example.test/mcp",
              headers: { Authorization: "Bearer ${PI_MCP_DOCTOR_MISSING_TOKEN}" },
            },
            missingBearerHeader: {
              url: "https://missing-bearer-header.example.test/mcp",
              auth: "bearer",
              bearerToken: "",
              headers: { Authorization: "Bearer ${PI_MCP_DOCTOR_MISSING_TOKEN}" },
            },
            commandHeader: {
              url: "https://command-header.example.test/mcp",
              headers: { Authorization: '!node -e "process.exit(1)"' },
            },
            bareBearerHeader: {
              url: "https://bare-bearer-header.example.test/mcp",
              headers: { Authorization: "Bearer ${PI_MCP_DOCTOR_EMPTY_TOKEN}" },
            },
            stdioHeader: {
              command: "node",
              headers: { Authorization: "Bearer ${PI_MCP_DOCTOR_MISSING_TOKEN}" },
            },
            socketHeader: {
              socket: "/tmp/pi-mcp-doctor.sock",
              headers: { Authorization: "Bearer ${PI_MCP_DOCTOR_MISSING_TOKEN}" },
            },
          },
        },
      });
      states.push(state);

      await showDoctor(state, host.context);

      const output = host.context.ui.notify.mock.calls.at(-1)?.[0] ?? "";
      expect(output).toContain("implicit: unauthenticated (run /mcp-auth implicit)");
      expect(output).toContain("oauth: unauthenticated (run /mcp-auth oauth)");
      expect(output).toContain(
        "bearer: bearer credentials missing (environment variable PI_MCP_DOCTOR_MISSING_TOKEN is not set)",
      );
      expect(output).toContain(
        "interpolated: bearer credentials missing (unset environment variables: PI_MCP_DOCTOR_MISSING_TOKEN)",
      );
      expect(output).toContain(
        "missingHeader: explicit Authorization header missing (unset environment variables: PI_MCP_DOCTOR_MISSING_TOKEN)",
      );
      expect(output).toContain(
        "missingBearerHeader: bearer credentials missing (unset environment variables: PI_MCP_DOCTOR_MISSING_TOKEN)",
      );
      expect(output).toContain("commandHeader: explicit Authorization header configured");
      expect(output).toContain("bareBearerHeader: non-OAuth");
      expect(output).toContain("stdioHeader: non-OAuth");
      expect(output).toContain("socketHeader: non-OAuth");
      expect(output).not.toContain("stdioHeader: explicit Authorization header");
      expect(output).not.toContain("socketHeader: explicit Authorization header");
      expect(output).not.toContain("secret-");
    } finally {
      if (previous !== undefined) {
        process.env.PI_MCP_DOCTOR_MISSING_TOKEN = previous;
      }
      if (previousEmpty === undefined) {
        delete process.env.PI_MCP_DOCTOR_EMPTY_TOKEN;
      } else {
        process.env.PI_MCP_DOCTOR_EMPTY_TOKEN = previousEmpty;
      }
    }
  });
});
