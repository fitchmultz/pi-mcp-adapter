import { KNOWN_SERVER_PRESETS, type McpDiscoverySummary } from "./config.ts";
import { readRawConfigObject } from "./config-file.ts";
import type { Action } from "./mcp-setup-contract.ts";

function repoPromptActions(discovery: McpDiscoverySummary): Action[] {
  const actions: Action[] = [];
  if (
    !discovery.repoPrompt.configured &&
    (discovery.repoPrompt.executablePath ?? "").length > 0 &&
    (discovery.repoPrompt.targetPath ?? "").length > 0 &&
    discovery.repoPrompt.entry &&
    (discovery.repoPrompt.serverName ?? "").length > 0
  ) {
    actions.push({
      id: "add-repoprompt",
      label: "Add RepoPrompt to shared MCP config",
      description:
        "Write a standard MCP entry for RepoPrompt to the recommended shared target, then reload MCP in-session.",
    });
  }

  return actions;
}

function readConfiguredServerNames(filePath: string | undefined): ReadonlySet<string> {
  if (filePath === undefined) {
    return new Set();
  }
  try {
    const raw = readRawConfigObject(filePath);
    const servers = raw["mcpServers"];
    if (servers === null || typeof servers !== "object" || Array.isArray(servers)) {
      return new Set();
    }
    return new Set(Object.keys(servers));
  } catch {
    // Preview and write actions surface the config read error with full context.
    return new Set();
  }
}

export function getSetupActions(discovery: McpDiscoverySummary): Action[] {
  const actions: Action[] = [];
  if (discovery.imports.length > 0) {
    actions.push({
      id: "adopt-imports",
      label: "Adopt detected compatibility imports",
      description: `Choose which host-specific MCP configs Pi should import into its own override file. ${discovery.imports.length} source${discovery.imports.length === 1 ? "" : "s"} found.`,
    });
  }
  actions.push({
    id: "view-example",
    label: "View example `.mcp.json`",
    description: "Preview a working shared MCP config you can paste or adapt.",
  });
  const project = discovery.sources.find((source) => source.id === "shared-project");
  if (project?.exists !== true) {
    actions.push({
      id: "scaffold-project",
      label: "Scaffold project `.mcp.json`",
      description:
        "Write a minimal project config using the standard shared MCP file path, then reload Pi.",
    });
  }
  actions.push({
    id: "show-precedence",
    label: "Explain config precedence",
    description: "Show the read order and where Pi writes compatibility settings.",
  });
  if (getDetectedPaths(discovery).length > 0) {
    actions.push({
      id: "open-paths",
      label: "Open detected config paths",
      description: "Browse the actual config files that Pi discovered on this machine.",
    });
  }
  const configuredServers = readConfiguredServerNames(
    project?.exists === true ? project.path : undefined,
  );
  for (const preset of KNOWN_SERVER_PRESETS) {
    if (configuredServers.has(preset.id)) {
      continue;
    }
    actions.push({
      id: "add-known-server",
      label: preset.name,
      description: preset.summary,
      preset,
    });
  }
  actions.push(...repoPromptActions(discovery));
  actions.push({ id: "close", label: "Close", description: "Exit the onboarding flow." });
  return actions;
}

export function getDetectedPaths(discovery: McpDiscoverySummary): string[] {
  const paths = [
    ...discovery.sources.filter((source) => source.exists).map((source) => source.path),
    ...discovery.imports.map((entry) => entry.path),
  ];
  return [...new Set(paths)];
}
