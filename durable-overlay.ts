/**
 * Purpose: Pure settings-overlay composition helpers for the Pi-free durable MCP adapter.
 * Responsibilities: Merge live Roam/host settings overlays and settings-defined servers onto
 *   discovered MCP config bundles before and after ownership filtering.
 */
import { cloneMcpConfig } from "./config.ts";
import { copyServerDefinitionScope, setGlobalServerDefinition } from "./config-server-scope.ts";
import type { McpConfig, McpSettings, ServerEntry } from "./config-types.ts";
import type { DurableMcpSettingsOverlay } from "./durable-types.ts";
import { setLiteralSecretFields } from "./literal-secrets.ts";
import { bindServerWorkingDirectories } from "./metadata-cache.ts";

export interface OverlayConfigBundle {
  readonly config: McpConfig;
  readonly provenance: Map<string, string>;
}

function mergeOverlaySettings(
  base: McpSettings | undefined,
  overlay: Partial<McpSettings> | undefined,
): McpSettings | undefined {
  if (overlay === undefined) {
    return base;
  }
  const merged: McpSettings = { ...base, ...overlay };
  if (overlay.trace !== undefined) {
    merged.trace = { ...base?.trace, ...overlay.trace };
  }
  return merged;
}

export function applyPreFilterOverlay(
  bundle: OverlayConfigBundle,
  overlay: DurableMcpSettingsOverlay | undefined,
): OverlayConfigBundle {
  if (overlay === undefined) {
    return bundle;
  }
  const mcpServers: Record<string, ServerEntry> = { ...bundle.config.mcpServers };
  const provenance = new Map(bundle.provenance);
  if (overlay.servers !== undefined) {
    for (const [name, entry] of Object.entries(overlay.servers)) {
      const cloned = cloneMcpConfig({ mcpServers: { [name]: entry } }).mcpServers[name];
      if (cloned !== undefined) {
        setGlobalServerDefinition(cloned, true);
        const literal = overlay.literalSecrets?.[name];
        if (literal !== undefined) {
          setLiteralSecretFields(cloned, literal);
        }
        mcpServers[name] = cloned;
        provenance.set(name, "roam-settings");
      }
    }
  }
  const settings = mergeOverlaySettings(bundle.config.settings, overlay.settings);
  return {
    config: {
      ...bundle.config,
      mcpServers,
      ...(settings !== undefined ? { settings } : {}),
    },
    provenance,
  };
}

export function applyPostFilterOverlay(
  bundle: OverlayConfigBundle,
  overlay: DurableMcpSettingsOverlay | undefined,
  cwd: string,
): OverlayConfigBundle {
  if (overlay?.exposeResources === undefined) {
    return {
      config: bindServerWorkingDirectories(bundle.config, cwd),
      provenance: bundle.provenance,
    };
  }
  const mcpServers: Record<string, ServerEntry> = {};
  for (const [name, entry] of Object.entries(bundle.config.mcpServers)) {
    mcpServers[name] =
      entry.exposeResources === undefined
        ? copyServerDefinitionScope({ ...entry, exposeResources: overlay.exposeResources }, entry)
        : entry;
  }
  return {
    config: bindServerWorkingDirectories({ ...bundle.config, mcpServers }, cwd),
    provenance: bundle.provenance,
  };
}
