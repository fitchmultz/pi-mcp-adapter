import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createConfigWorkspace,
  useIsolatedConfigEnvironment,
  writeJson,
} from "./config-test-harness.ts";

describe("native Pi source precedence and read-only inputs", () => {
  useIsolatedConfigEnvironment();

  it("identifies unsupported provider auth in the global native config", async () => {
    const { agentDir, project } = createConfigWorkspace();
    writeJson(join(agentDir, "mcp.json"), {
      mcpServers: {
        provider: { url: "https://provider.example.test/mcp", auth: { provider: "github" } },
      },
    });
    writeJson(join(project, ".pi", "mcp.json"), { mcpServers: {} });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, project).mcpServers).toEqual({});
    const messages = warn.mock.calls.flat().join("\n");
    expect(messages).toContain("provider-token auth");
    expect(messages).not.toContain("project native Pi auth");
  });

  it("replaces lower-precedence definitions wholesale while merging override-only entries", async () => {
    const { agentDir, project } = createConfigWorkspace();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      /* suppress expected warning */
    });
    writeJson(join(agentDir, "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: {
        globalStdio: { command: "global-cmd", directTools: true },
        globalDisabled: { command: "disabled-cmd", disabled: true },
        replacedStdio: {
          command: "node",
          args: ["old-server.js", "--legacy"],
          cwd: "/var/old-cwd",
          env: { SECRET: "keep-out" },
          disabled: true,
        },
        switched: {
          command: "old-stdio",
          args: ["--old"],
          cwd: "/var/old-cwd",
          env: { SECRET: "keep-out" },
        },
      },
    });
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        globalStdio: { enabled: false },
        globalDisabled: { enabled: true, exposure: "direct" },
        replacedStdio: { command: "python3", exposure: "direct" },
        switched: { url: "https://switched.example/mcp" },
        orphanOverride: { enabled: false },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(undefined, project);

    expect(config.mcpServers["globalStdio"]).toMatchObject({
      command: "global-cmd",
      disabled: true,
    });
    expect(config.mcpServers["globalDisabled"]).toMatchObject({
      command: "disabled-cmd",
      disabled: false,
      directTools: true,
    });
    expect(config.mcpServers["replacedStdio"]).toEqual({
      command: "python3",
      directTools: true,
    });
    expect(config.mcpServers["switched"]).toEqual({
      url: "https://switched.example/mcp",
    });
    expect(config.mcpServers["orphanOverride"]).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("orphanOverride"));
  });

  it("enforces precedence (.mcp.json < .pi/mcp.json < .pi/fitch-mcp-adapter/mcp.json), trust gating, and read-only writes", async () => {
    const { project } = createConfigWorkspace();
    const nativePath = join(project, ".pi", "mcp.json");
    const adapterProjectPath = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");

    writeJson(join(project, ".mcp.json"), {
      mcpServers: {
        layered: { command: "shared-project" },
        fromSharedOnly: { command: "shared-only" },
      },
    });
    const nativeContents = `${JSON.stringify(
      {
        mcpServers: {
          layered: { command: "native-pi", exposure: "direct" },
          nativeOnly: { command: "native-only" },
          nativeDisabled: { command: "native-disabled", enabled: false },
        },
      },
      null,
      2,
    )}\n`;
    mkdirSync(dirname(nativePath), { recursive: true });
    writeFileSync(nativePath, nativeContents, "utf-8");

    writeJson(adapterProjectPath, {
      mcpServers: {
        layered: { command: "adapter-project" },
      },
    });

    const {
      loadMcpConfig,
      getMcpDiscoverySummary,
      getServerProvenance,
      writeDirectToolsConfig,
      writeProjectServerDisabledOverride,
    } = await import("../config.ts");

    const trusted = loadMcpConfig(undefined, project, { includeProject: true });
    expect(trusted.mcpServers["layered"]).toMatchObject({ command: "adapter-project" });
    expect(trusted.mcpServers["fromSharedOnly"]).toMatchObject({ command: "shared-only" });
    expect(trusted.mcpServers["nativeOnly"]).toMatchObject({ command: "native-only" });
    expect(trusted.mcpServers["nativeDisabled"]).toMatchObject({
      command: "native-disabled",
      disabled: true,
    });

    const untrusted = loadMcpConfig(undefined, project, { includeProject: false });
    expect(untrusted.mcpServers).toEqual({});

    const summary = getMcpDiscoverySummary(undefined, project);
    expect(summary.sources).toContainEqual(
      expect.objectContaining({
        id: "native-pi-project",
        path: nativePath,
        exists: true,
        scope: "project",
        kind: "shared",
        serverCount: 3,
      }),
    );

    const provenance = getServerProvenance(undefined, project);
    expect(provenance.get("nativeOnly")).toEqual({
      path: adapterProjectPath,
      kind: "project",
    });

    writeDirectToolsConfig(new Map([["nativeOnly", true]]), provenance);
    writeProjectServerDisabledOverride(undefined, project, "nativeOnly", true);
    writeProjectServerDisabledOverride(undefined, project, "nativeDisabled", false);

    // Native .pi/mcp.json must never be mutated by adapter writes.
    expect(readFileSync(nativePath, "utf-8")).toBe(nativeContents);

    const afterWrites = loadMcpConfig(undefined, project);
    expect(afterWrites.mcpServers["nativeOnly"]).toMatchObject({
      command: "native-only",
      directTools: true,
      disabled: true,
    });
    expect(afterWrites.mcpServers["nativeDisabled"]).toMatchObject({
      command: "native-disabled",
      disabled: false,
    });
  });

  it("loads global <agentDir>/mcp.json read-only, lets project .pi/mcp.json override global entries, and preserves CIMD + wildcard-hidden toolExposure", async () => {
    const { agentDir, home, project } = createConfigWorkspace();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      /* suppress expected warning */
    });
    const globalNativePath = join(agentDir, "mcp.json");
    const globalNativePayload = {
      mcpServers: {
        globalDocs: {
          url: "https://docs.example.com/mcp",
          description: "Global company documentation",
          oauth: { clientRegistration: "cimd" },
          toolExposure: {
            "*": "hidden",
            search_docs: "direct",
            get_doc: "deferred",
          },
        },
        globalOnly: {
          command: "global-bin",
          description: "Global CLI server",
        },
        invalidOverride: {
          enabled: false,
        },
        badCimdSecret: {
          url: "https://bad-cimd.example.com/mcp",
          oauth: { clientRegistration: "cimd", clientSecret: "top-secret" },
        },
        badCimdPath: {
          url: "https://bad-cimd-path.example.com/mcp",
          oauth: {
            clientRegistration: "cimd",
            callbackUrl: "http://127.0.0.1:8765/custom-path",
          },
        },
      },
    };
    writeJson(globalNativePath, globalNativePayload);
    const beforeGlobalBytes = readFileSync(globalNativePath, "utf-8");

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        globalOnly: { command: "shared-lower-priority" },
      },
    });
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        globalOnly: { enabled: false },
      },
    });

    const { loadMcpConfig, getMcpDiscoverySummary, getServerProvenance, writeDirectToolsConfig } =
      await import("../config.ts");
    const config = loadMcpConfig(undefined, project);

    expect(config.mcpServers["globalDocs"]).toEqual({
      url: "https://docs.example.com/mcp",
      description: "Global company documentation",
      auth: "oauth",
      oauth: { clientRegistration: "cimd" },
      toolExposure: {
        "*": "hidden",
        search_docs: "direct",
        get_doc: "deferred",
      },
    });
    expect(config.mcpServers["globalOnly"]).toEqual({
      command: "global-bin",
      description: "Global CLI server",
      disabled: true,
    });
    expect(config.mcpServers["invalidOverride"]).toBeUndefined();
    expect(config.mcpServers["badCimdSecret"]).toBeUndefined();
    expect(config.mcpServers["badCimdPath"]).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("invalidOverride"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("badCimdSecret"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("badCimdPath"));

    // Coexistence option skips BOTH global and project native Pi configs.
    const skipped = loadMcpConfig(undefined, project, { includeNativePi: false });
    expect(skipped.mcpServers["globalDocs"]).toBeUndefined();
    expect(skipped.mcpServers["globalOnly"]).toEqual({ command: "shared-lower-priority" });

    const summary = getMcpDiscoverySummary(undefined, project);
    expect(summary.sources).toContainEqual(
      expect.objectContaining({
        id: "native-pi-global",
        path: globalNativePath,
        scope: "global",
        kind: "shared",
        serverCount: 2,
      }),
    );

    const provenance = getServerProvenance(undefined, project);
    writeDirectToolsConfig(new Map([["globalDocs", true]]), provenance);
    expect(readFileSync(globalNativePath, "utf-8")).toBe(beforeGlobalBytes);
    expect(
      JSON.parse(readFileSync(join(agentDir, "fitch-mcp-adapter", "mcp.json"), "utf-8")),
    ).toEqual({
      mcpServers: { globalDocs: { directTools: true } },
    });
  });

  it("matches Pi exposure/toolExposure precedence when project .pi/mcp.json overrides global <agentDir>/mcp.json", async () => {
    const { agentDir, project } = createConfigWorkspace();
    writeJson(join(agentDir, "mcp.json"), {
      mcpServers: {
        docs: {
          url: "https://docs.example.com/mcp",
          exposure: "hidden",
          toolExposure: { search: "direct" },
        },
        allHidden: {
          url: "https://hidden.example.com/mcp",
          exposure: "hidden",
        },
        disabledGlobal: {
          url: "https://disabled.example.com/mcp",
          enabled: false,
        },
        scoped: {
          url: "https://scoped.example.com/mcp",
          exposure: "hidden",
          toolExposure: { search: "direct" },
        },
      },
    });
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        docs: { exposure: "direct" },
        allHidden: { exposure: "direct" },
        disabledGlobal: { exposure: "direct" },
        scoped: { toolExposure: { ping: "direct" } },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(undefined, project);

    expect(config.mcpServers["docs"]).toEqual({
      url: "https://docs.example.com/mcp",
      toolExposure: {
        search: "direct",
        "*": "direct",
      },
    });
    expect(config.mcpServers["allHidden"]).toEqual({
      url: "https://hidden.example.com/mcp",
      directTools: true,
    });
    expect(config.mcpServers["disabledGlobal"]).toEqual({
      url: "https://disabled.example.com/mcp",
      directTools: true,
      disabled: true,
    });
    expect(config.mcpServers["scoped"]).toEqual({
      url: "https://scoped.example.com/mcp",
      toolExposure: {
        ping: "direct",
        "*": "hidden",
      },
    });
  });

  it("preserves global hidden exposure across adapter pins when project .pi/mcp.json overrides toolExposure", async () => {
    const { agentDir, project } = createConfigWorkspace();
    writeJson(join(agentDir, "mcp.json"), {
      mcpServers: {
        scoped: {
          url: "https://scoped.example.com/mcp",
          exposure: "hidden",
          toolExposure: { search: "direct" },
        },
        pinnedDisabled: {
          url: "https://disabled.example.com/mcp",
          exposure: "hidden",
          toolExposure: { search: "direct" },
        },
        reEnabled: {
          url: "https://reenabled.example.com/mcp",
          enabled: false,
        },
      },
    });
    writeJson(join(agentDir, "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: {
        scoped: { directTools: true },
        pinnedDisabled: { disabled: true },
        reEnabled: { directTools: true },
      },
    });
    writeJson(join(project, ".pi", "mcp.json"), {
      mcpServers: {
        scoped: { toolExposure: { ping: "direct" } },
        pinnedDisabled: { toolExposure: { ping: "direct" } },
        reEnabled: { enabled: true },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const { isServerToolAllowed } = await import("../tool-names.ts");
    const config = loadMcpConfig(undefined, project);

    const scoped = config.mcpServers["scoped"];
    expect(scoped).toEqual({
      url: "https://scoped.example.com/mcp",
      toolExposure: {
        ping: "direct",
        "*": "hidden",
      },
    });
    if (!scoped) {
      throw new Error("Expected scoped server entry");
    }
    expect(isServerToolAllowed("ping", "scoped", "server", scoped)).toBe(true);
    expect(isServerToolAllowed("other", "scoped", "server", scoped)).toBe(false);
    expect(config.mcpServers["pinnedDisabled"]).toEqual({
      url: "https://disabled.example.com/mcp",
      toolExposure: {
        ping: "direct",
        "*": "hidden",
      },
      disabled: true,
    });
    expect(config.mcpServers["reEnabled"]).toEqual({
      url: "https://reenabled.example.com/mcp",
      directTools: true,
      disabled: false,
    });
  });
});
