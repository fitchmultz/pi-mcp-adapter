import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { showStatus, showTools } from "../../commands.ts";
import { showDoctor } from "../../mcp-doctor.ts";
import { createPanelHost } from "../fixtures/panel-host.ts";
import { createTestState } from "../test-state.ts";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function createDoctorFixture(options: Parameters<typeof createTestState>[0]) {
  const host = await createPanelHost();
  const state = createTestState(options);
  onTestFinished(async () => {
    await state.owner.stop();
    await host.dispose();
  });
  return { host, state };
}

beforeAll(() => initTheme());

describe("MCP doctor diagnostics and auth credential checks", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("only includes servers whose stderr still has content after sanitization", async () => {
    const controls = "\x1b[2J\x1b]0;hidden title\x07\r\n\x07";
    const recentStderr = new Map([
      ["empty", controls],
      ["warning", `${controls}\n accepted \x1b[31mwarning\x1b[0m \n${controls}`],
    ]);
    const { host, state } = await createDoctorFixture({
      config: { mcpServers: { empty: { command: "node" }, warning: { command: "node" } } },
      programmaticConfig: true,
      recentStderr,
    });
    const ctx = host.context;
    await showDoctor(state, ctx);
    expect(ctx.ui.notify.mock.calls.at(-1)?.[0].split("Recent Stderr:").at(-1)).toBe(
      "\n  • warning:\n    accepted warning",
    );

    recentStderr.set("warning", controls);
    await showDoctor(state, ctx);
    expect(ctx.ui.notify.mock.calls.at(-1)?.[0]).toMatch(/Recent Stderr: none$/);
  });

  it("reports targeted doctor validation rejections directly", async () => {
    const { host, state } = await createDoctorFixture({
      programmaticConfig: true,
      config: { mcpServers: {} },
      configErrors: [
        {
          severity: "error",
          kind: "invalid_server",
          filePath: "/tmp/mcp.json",
          serverName: "broken\x1b[2J\nserver",
          field: "command",
          message: "command must be a string",
        },
      ],
    });
    await showDoctor(state, host.context, {}, "broken\x1b[2J\nserver");
    expect(host.context.ui.notify).toHaveBeenCalledWith(
      'Server "broken server" was rejected by config validation: command must be a string',
      "error",
    );
  });

  it("reports a targeted blocked project server and prototype-key blocked servers", async () => {
    const project = makeTempDir("pi-mcp-ws2-doctor-blocked-");
    writeFileSync(
      join(project, ".mcp.json"),
      JSON.stringify({
        mcpServers: { blockedSrv: { command: "node" }, constructor: { command: "node" } },
      }),
      "utf-8",
    );
    const { host, state } = await createDoctorFixture({
      config: { mcpServers: {} },
      programmaticConfig: false,
      configPath: join(project, ".mcp.json"),
    });
    const ctx = { ...host.context, cwd: project, isProjectTrusted: () => false };

    await showDoctor(state, ctx, {}, "blockedSrv");
    const call = host.context.ui.notify.mock.calls.at(-1);
    expect(call?.[0]).toContain('Server "blockedSrv" is blocked in');
    expect(call?.[0]).toContain("Project is not trusted");
    expect(call?.[1]).toBe("warning");

    await showDoctor(state, ctx);
    expect(host.context.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("⊘ constructor: blocked"),
      "info",
    );
    await showStatus(state, ctx);
    expect(host.context.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("⊘ constructor: blocked"),
      "info",
    );
  });

  it("respects disabled native Pi discovery when status, doctor, and tools explain unavailable targets", async () => {
    const root = makeTempDir("pi-mcp-tools-native-pi-");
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
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

    const { host, state: disabled } = await createDoctorFixture({
      config: { mcpServers: {} },
      includeNativePi: false,
    });
    const ctx = { ...host.context, cwd: project, isProjectTrusted: () => false };

    await showStatus(disabled, ctx);
    expect(host.context.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("⊘ blockedSrv: blocked"),
      "info",
    );
    await showDoctor(disabled, ctx, {}, "blockedSrv");
    expect(host.context.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('Server "blockedSrv" is blocked in'),
      "warning",
    );
    await showDoctor(disabled, ctx, { discoveryOptions: { includeNativePi: true } }, "blockedSrv");
    expect(host.context.ui.notify).toHaveBeenLastCalledWith(
      'Server "blockedSrv" not found in config',
      "error",
    );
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

    const active = createTestState({ config: { mcpServers: {} }, includeNativePi: true });
    onTestFinished(() => active.owner.stop());
    await showTools(active, ctx, "blockedSrv");
    expect(host.context.ui.notify).toHaveBeenLastCalledWith(
      'Server "blockedSrv" not found in config',
      "error",
    );
  });

  it("checks only the credentials used by each HTTP auth mode", async () => {
    vi.stubEnv("PI_MCP_DOCTOR_MISSING_TOKEN", undefined);
    vi.stubEnv("PI_MCP_DOCTOR_EMPTY_TOKEN", "");
    const { host, state } = await createDoctorFixture({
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
  });
});
