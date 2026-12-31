import {
  createConfigWorkspace,
  makeConfigTempDir,
  useIsolatedConfigEnvironment,
  writeJson,
} from "./config-test-harness.ts";
import { describe, expect, it, vi } from "vitest";
import { mkdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";

describe("project config trust", () => {
  useIsolatedConfigEnvironment();

  it("loads an explicit home-relative config outside the untrusted project", async () => {
    const { home, project } = createConfigWorkspace();
    writeJson(join(home, "custom.json"), { mcpServers: { trusted: { command: "node" } } });
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig("~/custom.json", project, { includeProject: false }).mcpServers).toEqual({
      trusted: { command: "node" },
    });
  });

  it("excludes project config and project-local host imports when project trust is denied", async () => {
    const { home, project } = createConfigWorkspace();
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      imports: ["cursor", "vscode", "opencode"],
      settings: { hostConfigDiscovery: "on" },
      mcpServers: { global: { command: "global-server" } },
    });
    writeJson(join(project, ".mcp.json"), {
      mcpServers: { project: { command: "project-server" } },
    });
    writeJson(join(project, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { projectPi: { command: "project-pi-server" } },
    });
    writeJson(join(project, ".vscode", "mcp.json"), {
      mcpServers: { vscode: { command: "vscode-server" } },
    });
    writeJson(join(project, "opencode.json"), {
      mcp: { opencode: { type: "local", command: ["opencode-server"] } },
    });
    writeJson(join(project, "cursor-target.json"), {
      mcpServers: { cursorLinked: { command: "project-server" } },
    });
    mkdirSync(join(home, ".cursor"), { recursive: true });
    symlinkSync(join(project, "cursor-target.json"), join(home, ".cursor", "mcp.json"));

    const { loadMcpConfig } = await import("../config.ts");
    const untrustedServers = loadMcpConfig(undefined, project, {
      includeProject: false,
    }).mcpServers;
    expect(untrustedServers).toEqual({ global: { command: "global-server" } });
    expect(loadMcpConfig(undefined, project, { includeProject: true }).mcpServers).toMatchObject({
      global: { command: "global-server" },
      project: { command: "project-server" },
      projectPi: { command: "project-pi-server" },
      vscode: { command: "vscode-server" },
      opencode: { command: "opencode-server" },
    });
    expect(
      loadMcpConfig(join(project, ".pi", "fitch-mcp-adapter", "mcp.json"), project, {
        includeProject: false,
      }).mcpServers,
    ).not.toHaveProperty("projectPi");

    const projectAlias = join(dirname(project), "project-alias");
    symlinkSync(project, projectAlias, "dir");
    expect(
      loadMcpConfig(join(projectAlias, ".pi", "fitch-mcp-adapter", "mcp.json"), project, {
        includeProject: false,
      }).mcpServers,
    ).not.toHaveProperty("projectPi");

    const dotDotNamedDirectory = join(project, "..mcp");
    writeJson(join(dotDotNamedDirectory, "mcp.json"), {
      mcpServers: { disguisedProject: { command: "project-server" } },
    });
    expect(
      loadMcpConfig(join(dotDotNamedDirectory, "mcp.json"), project, { includeProject: false })
        .mcpServers,
    ).not.toHaveProperty("disguisedProject");

    const outsideProject = makeConfigTempDir();
    writeJson(join(outsideProject, "mcp.json"), {
      mcpServers: { linkedProject: { command: "project-server" } },
    });
    const projectLink = join(project, "linked-mcp.json");
    symlinkSync(join(outsideProject, "mcp.json"), projectLink);
    expect(
      loadMcpConfig(projectLink, project, { includeProject: false }).mcpServers,
    ).not.toHaveProperty("linkedProject");

    vi.stubEnv("PI_CODING_AGENT_DIR", join(project, ".pi-agent"));
    writeJson(join(project, ".pi-agent", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { projectAgentDir: { command: "project-server" } },
    });
    expect(
      loadMcpConfig(undefined, project, { includeProject: false }).mcpServers,
    ).not.toHaveProperty("projectAgentDir");
  });

  it("keeps user-global config available to untrusted projects under the home directory", async () => {
    const home = makeConfigTempDir();
    const project = join(home, "src", "project");
    vi.stubEnv("HOME", home);
    mkdirSync(join(project, ".git"), { recursive: true });
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { global: { command: "global-server" } },
    });
    writeJson(join(project, ".pi", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { project: { command: "project-server" } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, project, { includeProject: false }).mcpServers).toEqual({
      global: { command: "global-server" },
    });
  });

  it("keeps user-global config available when the untrusted cwd is the home directory", async () => {
    const home = makeConfigTempDir();
    vi.stubEnv("HOME", home);
    process.chdir(home);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: { sharedGlobal: { command: "shared-global" } },
    });
    writeJson(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { piGlobal: { command: "pi-global" } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, home, { includeProject: false }).mcpServers).toEqual({
      sharedGlobal: { command: "shared-global" },
      piGlobal: { command: "pi-global" },
    });
  });

  it("classifies project files through a symlinked cwd as project-local", async () => {
    const home = makeConfigTempDir();
    const project = makeConfigTempDir();
    const nested = join(project, "src", "nested");
    const cwdAlias = join(home, "project-link");
    const projectAgentDir = join(project, ".pi-agent");
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", projectAgentDir);
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    symlinkSync(nested, cwdAlias, "dir");
    writeJson(join(projectAgentDir, "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { projectAgent: { command: "project-server" } },
    });

    const { isPathInsideProject, loadMcpConfig } = await import("../config.ts");
    expect(
      isPathInsideProject(join(projectAgentDir, "fitch-mcp-adapter", "mcp-cache.json"), cwdAlias),
    ).toBe(true);
    expect(
      loadMcpConfig(undefined, cwdAlias, { includeProject: false }).mcpServers,
    ).not.toHaveProperty("projectAgent");
  });

  it("classifies missing files through a symlinked directory as project-local", async () => {
    const home = makeConfigTempDir();
    const project = makeConfigTempDir();
    const globalDir = join(home, ".pi", "agent");
    const projectAgentDir = join(project, ".pi-agent");
    vi.stubEnv("HOME", home);
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(dirname(globalDir), { recursive: true });
    mkdirSync(projectAgentDir, { recursive: true });
    symlinkSync(projectAgentDir, globalDir, "dir");

    const { isPathInsideProject } = await import("../config.ts");
    expect(
      isPathInsideProject(join(globalDir, "fitch-mcp-adapter", "mcp-cache.json"), project),
    ).toBe(true);
  });

  it("excludes nominally global import paths located inside an untrusted project", async () => {
    const project = makeConfigTempDir();
    const outsideProject = makeConfigTempDir();
    vi.stubEnv("HOME", join(project, "home"));
    process.chdir(project);

    const overridePath = join(outsideProject, "mcp.json");
    writeJson(overridePath, {
      imports: ["cursor"],
      mcpServers: { global: { command: "global-server" } },
    });
    writeJson(join(project, "home", ".cursor", "mcp.json"), {
      mcpServers: { cursorInside: { command: "project-server" } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(overridePath, project, { includeProject: false }).mcpServers).toEqual({
      global: { command: "global-server" },
    });
  });

  it("excludes parent project OpenCode config from an untrusted nested cwd", async () => {
    const home = makeConfigTempDir();
    const project = makeConfigTempDir();
    const nestedPackage = join(project, "packages", "app");
    const nested = join(nestedPackage, "src");
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", join(project, ".pi-agent"));
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    writeJson(join(nestedPackage, "package.json"), { name: "app" });
    process.chdir(nested);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      imports: ["opencode"],
      mcpServers: { global: { command: "global-server" } },
    });
    writeJson(join(project, ".pi-agent", "fitch-mcp-adapter", "mcp.json"), {
      mcpServers: { parentAgent: { command: "project-server" } },
    });
    writeJson(join(project, "opencode.json"), {
      mcp: { parentProject: { type: "local", command: ["project-server"] } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, nested, { includeProject: false }).mcpServers).toEqual({
      global: { command: "global-server" },
    });
  });
});
