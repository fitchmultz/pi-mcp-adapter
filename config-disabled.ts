import type { McpConfig } from "./config-types.ts";
import type { ServerDisabledOverrideResult } from "./config-contracts.ts";
import { isServerDisabled } from "./config-protocol.ts";
import {
  getOwnRecordValue,
  isConfigObject,
  recognizedImportKinds,
  setOwnRecordValue,
} from "./config-validation.ts";
import { getProjectPiConfigPath, type getConfigSources } from "./config-paths.ts";
import { mergeConfigs, expandImports } from "./config-merge.ts";
import { mergeConfigLayers } from "./config-snapshot.ts";
import {
  readRawConfigSource,
  withConfigWrite,
  writeRawConfigUpdate,
  getServersObject,
  type RawConfigEdit,
  type RawConfigSource,
} from "./config-file.ts";

function readProjectOverrideSource(filePath: string): RawConfigSource {
  try {
    return readRawConfigSource(filePath);
  } catch (error) {
    throw new Error(
      `Failed to read project MCP override: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

type DisabledOverrideTarget =
  | string
  | {
      readonly path?: string | undefined;
      readonly includeNativePi?: boolean;
      readonly includeNativePiProject?: boolean;
    }
  | undefined;

function resolveDisabledOverrideTarget(target: DisabledOverrideTarget): {
  overridePath: string | undefined;
  includeNativePi: boolean;
  includeNativePiProject: boolean;
} {
  if (typeof target === "object") {
    const includeNativePi = target.includeNativePi !== false;
    return {
      overridePath: target.path,
      includeNativePi,
      includeNativePiProject: includeNativePi && target.includeNativePiProject !== false,
    };
  }
  return { overridePath: target, includeNativePi: true, includeNativePiProject: true };
}

function shouldIncludeLowerSource(
  source: ReturnType<typeof getConfigSources>[number],
  filePath: string,
  options: { readonly includeNativePi: boolean; readonly includeNativePiProject: boolean },
): boolean {
  if (source.readPath === filePath) {
    return false;
  }
  if (!options.includeNativePi && source.id === "native-pi-global") {
    return false;
  }
  return options.includeNativePiProject || source.id !== "native-pi-project";
}

function lowerPrecedenceConfig(
  target: DisabledOverrideTarget,
  cwd: string,
  raw: Record<string, unknown>,
): McpConfig {
  const resolved = resolveDisabledOverrideTarget(target);
  const filePath = getProjectPiConfigPath(cwd);
  const { config: lower } = mergeConfigLayers({
    overridePath: resolved.overridePath,
    cwd,
    sourceFilter: (source) => shouldIncludeLowerSource(source, filePath, resolved),
    includeHostDiscovery: false,
    pruneOrphans: false,
  });
  if (raw["imports"] === undefined) {
    return lower;
  }
  const imports = recognizedImportKinds(raw["imports"]);
  if (imports.length === 0) {
    return lower;
  }
  return mergeConfigs(lower, expandImports({ mcpServers: {}, imports }, cwd, true));
}

function nextEnabledOverride(
  existing: Record<string, unknown> | undefined,
  inheritedDisabled: boolean,
): Record<string, unknown> {
  if (inheritedDisabled) {
    return { ...existing, disabled: false };
  }
  return Object.fromEntries(Object.entries(existing ?? {}).filter(([key]) => key !== "disabled"));
}

/** Persist only the local disabled field; inherited definitions and credentials remain in their source. */
export function writeProjectServerDisabledOverride(
  overridePath: DisabledOverrideTarget,
  cwd: string,
  serverName: string,
  disabled: boolean,
): ServerDisabledOverrideResult {
  const filePath = getProjectPiConfigPath(cwd);
  return withConfigWrite(filePath, () =>
    updateProjectServerDisabledOverride(overridePath, cwd, serverName, disabled),
  );
}

function updateProjectServerDisabledOverride(
  overridePath: DisabledOverrideTarget,
  cwd: string,
  serverName: string,
  disabled: boolean,
): ServerDisabledOverrideResult {
  const filePath = getProjectPiConfigPath(cwd);
  const source = readProjectOverrideSource(filePath);
  const raw = source.raw;
  const servers = getServersObject(raw, filePath);
  const existing = getOwnRecordValue(servers, serverName);
  if (existing !== undefined && !isConfigObject(existing)) {
    throw new Error(
      `Failed to update project MCP override at ${filePath}: server "${serverName}" must be an object`,
    );
  }
  const next = disabled
    ? { ...existing, disabled: true }
    : nextEnabledOverride(
        existing,
        isServerDisabled(
          getOwnRecordValue(lowerPrecedenceConfig(overridePath, cwd, raw).mcpServers, serverName),
        ),
      );
  if (
    (existing === undefined && Object.keys(next).length === 0) ||
    JSON.stringify(existing) === JSON.stringify(next)
  ) {
    return { path: filePath, changed: false };
  }
  const nextServers: Record<string, unknown> = { ...servers };
  if (Object.keys(next).length === 0) {
    delete nextServers[serverName];
  } else {
    setOwnRecordValue(nextServers, serverName, next);
  }
  const nextRaw = { ...raw, mcpServers: nextServers };
  if (JSON.stringify(raw) === JSON.stringify(nextRaw)) {
    return { path: filePath, changed: false };
  }
  let edit: RawConfigEdit;
  if (Object.keys(next).length === 0) {
    edit = { path: ["mcpServers", serverName], value: undefined };
  } else if (existing === undefined) {
    edit = { path: ["mcpServers", serverName], value: next };
  } else {
    edit = { path: ["mcpServers", serverName, "disabled"], value: next["disabled"] };
  }
  writeRawConfigUpdate(filePath, source, nextRaw, [edit]);
  return { path: filePath, changed: true };
}
